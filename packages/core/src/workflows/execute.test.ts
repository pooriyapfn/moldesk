import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { adapterCatalog } from "@moldesk/adapters";
import { listAvailableModels } from "@moldesk/registry";
import { getMoldeskPaths, modelInstallDir, type ExecuteRequest, type MoldeskPaths } from "@moldesk/runtime";
import { MoldeskError } from "../errors.js";
import { digest } from "../hash.js";
import { writeInstallState, type InstalledModel } from "../install-state.js";
import { proteinCif } from "../testSupport/interface.js";
import { fakeProvider } from "../testSupport/run-fixture.js";
import { planWorkflow } from "./compiler.js";
import { createWorkflowApproval, storeWorkflowPlan, WorkflowStore } from "./store.js";
import {
  cancelWorkflowRun,
  executeWorkflowRun,
  getWorkflowArtifacts,
  getWorkflowStatus,
  pruneWorkflowData,
  resumeWorkflowRun,
  startWorkflowRun,
  submitWorkflowRun,
  type WorkflowExecutionOptions,
} from "./execute.js";

// Pass-through wrapper so Boltz-bridge tests can reject, or corrupt the returned child record of,
// a run that otherwise went through the real runModel and a fake runtime provider.
const modelHook = vi.hoisted(() => ({
  throwError: undefined as unknown,
  mutate: undefined as undefined | ((result: { record: { outputs: Array<Record<string, unknown>> } }) => void),
}));
vi.mock("../run.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../run.js")>();
  return {
    ...actual,
    runModel: async (...args: Parameters<typeof actual.runModel>) => {
      if (modelHook.throwError) throw modelHook.throwError;
      const result = await actual.runModel(...args);
      modelHook.mutate?.(result as never);
      return result;
    },
  };
});

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");
const EXAMPLES = path.join(REPO_ROOT, "examples/workflows");
const FIXTURE = path.join(REPO_ROOT, "packages/visualizer/test/fixtures/1CRN.pdb");

const temporaries: string[] = [];

function tempPaths() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "moldesk-workflow-execute-"));
  temporaries.push(home);
  return getMoldeskPaths({ MOLDESK_HOME: home });
}

afterEach(() => {
  vi.restoreAllMocks();
  modelHook.throwError = undefined;
  modelHook.mutate = undefined;
  for (const dir of temporaries.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

type TempPaths = ReturnType<typeof tempPaths>;

async function submitApproved(paths: TempPaths, source: string, inputs: Record<string, string> = { structure: FIXTURE }) {
  const planned = await planWorkflow(source, { inputs, paths });
  expect(planned.valid, JSON.stringify(planned.diagnostics)).toBe(true);
  storeWorkflowPlan(source, planned.plan!, { paths });
  const approval = createWorkflowApproval(planned.plan!.planId, { paths });
  const submitted = await submitWorkflowRun(approval.approvalId, { paths });
  return { planned: planned.plan!, approval, submitted };
}

async function approvedRun(
  paths: TempPaths,
  source: string,
  inputs: Record<string, string> = { structure: FIXTURE },
  options: WorkflowExecutionOptions = {},
) {
  const { planned, approval, submitted } = await submitApproved(paths, source, inputs);
  const summary = await executeWorkflowRun(submitted.runId, { paths, ...options });
  return { planned, approval, submitted, summary };
}

function exampleSource(name = "structure-analysis.yaml"): string {
  return fs.readFileSync(path.join(EXAMPLES, name), "utf8");
}

function attempts(paths: TempPaths, runId: string) {
  const store = WorkflowStore.open(paths);
  try {
    return store.listAttempts(runId);
  } finally {
    store.close();
  }
}

/**
 * Simulates a process death at the Nth `finishAttempt`: the call throws before its transaction,
 * so everything written to disk by that step stays unpublished. `before` runs ahead of the real
 * call for the calls that should go through.
 */
function crashAtFinish(nth: number, after?: (call: number) => void) {
  const original = WorkflowStore.prototype.finishAttempt;
  let call = 0;
  return vi.spyOn(WorkflowStore.prototype, "finishAttempt").mockImplementation(function (this: WorkflowStore, ...args) {
    call += 1;
    if (call === nth) {
      throw new MoldeskError({ code: "WORKFLOW_OWNER_LOST", message: "simulated crash", remediation: "none" });
    }
    const result = original.apply(this, args);
    after?.(call);
    return result;
  });
}

function installFakeBoltz(paths: MoldeskPaths, fingerprint = `python-${"a".repeat(64)}`): string {
  const manifest = listAvailableModels().find((entry) => entry.name === "boltz")!;
  const installDir = modelInstallDir(manifest.name, manifest.modelVersion, fingerprint, { MOLDESK_HOME: paths.home });
  fs.mkdirSync(installDir, { recursive: true });
  const record: InstalledModel = {
    schemaVersion: 1,
    installationId: `installation-${fingerprint.slice(-8)}`,
    model: manifest.name,
    displayName: manifest.displayName,
    modelVersion: manifest.modelVersion,
    adapterVersion: manifest.adapterVersion,
    runtime: {
      kind: "python",
      fingerprint,
      python: {
        version: "3.11",
        executable: "/usr/bin/python3",
        lockSha256: "a".repeat(64),
        platform: "darwin-arm64",
        platformSelected: true,
        postInstall: [],
      },
    },
    environmentFingerprint: `environment-${fingerprint.slice(-8)}`,
    installDir,
    ...(manifest.source
      ? { source: { repository: manifest.source.repository, revision: manifest.source.revision } }
      : {}),
    assets: (manifest.assets ?? []).map((asset) => ({
      id: asset.id,
      path: path.join(installDir, "assets", asset.target),
      sha256: asset.sha256,
      sizeBytes: asset.sizeBytes ?? 0,
    })),
    manifestSha256: digest(manifest),
    verification: { passed: true },
    dependencyLock: [],
    installedAt: "2026-01-01T00:00:00.000Z",
    verifiedAt: "2026-01-01T00:00:00.000Z",
    status: "ready",
  };
  fs.writeFileSync(path.join(installDir, "installation.json"), JSON.stringify(record));
  writeInstallState({ schemaVersion: 1, installations: [record] }, paths);
  return installDir;
}

const SEQUENCE = "TTCCPSIVARSNFNVCRLPGTPEAICATYTGCIIIPGATCPGDYAN";

function writeBoltzOutputs(request: ExecuteRequest, records = ["rec"]): void {
  for (const record of records) {
    const dir = path.join(request.cwd, "output", "boltz_results_protein", "predictions", record);
    fs.mkdirSync(dir, { recursive: true });
    const stem = `${record}_model_0`;
    fs.writeFileSync(path.join(dir, `${stem}.cif`), proteinCif());
    fs.writeFileSync(path.join(dir, `confidence_${stem}.json`), JSON.stringify({ confidence_score: 0.9 }));
    fs.writeFileSync(path.join(dir, `pae_${stem}.npz`), "synthetic");
  }
}

function boltzProvider(behavior: (request: ExecuteRequest) => void | Promise<void> = writeBoltzOutputs) {
  return fakeProvider(async (request) => {
    await behavior(request);
    return { exitCode: 0, stdoutPath: path.join(request.cwd, "stdout.log"), stderrPath: path.join(request.cwd, "stderr.log") };
  });
}

async function boltzRun(paths: TempPaths, options: WorkflowExecutionOptions = {}) {
  installFakeBoltz(paths);
  const { submitted } = await submitApproved(paths, exampleSource("boltz-analysis.yaml"), { sequence: SEQUENCE });
  return { submitted, execute: () => executeWorkflowRun(submitted.runId, { paths, ...options }) };
}

describe("workflow execution", () => {
  it("runs import and analysis, records artifacts, and exposes durable status", async () => {
    const paths = tempPaths();
    const source = fs.readFileSync(path.join(EXAMPLES, "structure-analysis.yaml"), "utf8");
    const { planned, approval, submitted, summary } = await approvedRun(paths, source);

    expect(summary.status).toBe("succeeded");
    expect(summary.steps.map((step) => [step.id, step.status])).toEqual([
      ["import", "succeeded"],
      ["analyze", "succeeded"],
    ]);
    expect(summary.artifacts.map((artifact) => [artifact.producerStepId, artifact.type, artifact.format])).toEqual([
      ["import", "protein_structure", "pdb"],
      ["analyze", "json", "json"],
    ]);

    const report = summary.artifacts.find((artifact) => artifact.type === "json")!;
    const envelope = JSON.parse(fs.readFileSync(path.join(summary.runDir, report.relativePath), "utf8"));
    expect(envelope.kind).toBe("moldesk.analysis");
    expect(envelope.input.sha256).toBe(planned.inputs.structure!.sha256);
    expect(fs.readFileSync(path.join(summary.runDir, "workflow.yaml"), "utf8")).toBe(source);

    const duplicate = await submitWorkflowRun(approval.approvalId, { paths });
    expect(duplicate).toMatchObject({ runId: submitted.runId, duplicate: true });

    const views = await getWorkflowArtifacts(submitted.runId, { paths });
    expect(views.every((artifact) => artifact.verified)).toBe(true);
    expect(getWorkflowStatus(submitted.runId, { paths }).run.status).toBe("succeeded");
  });

  it("serves identical CPU steps from the cross-run cache with current-run report provenance", async () => {
    const paths = tempPaths();
    const source = fs.readFileSync(path.join(EXAMPLES, "structure-analysis.yaml"), "utf8");

    const first = await approvedRun(paths, source);
    const second = await approvedRun(paths, source);

    expect(first.summary.status).toBe("succeeded");
    expect(second.summary.status).toBe("succeeded");
    expect(second.summary.steps.map((step) => step.status)).toEqual(["cached", "cached"]);

    const firstImport = first.summary.artifacts.find((artifact) => artifact.type === "protein_structure")!;
    const secondImport = second.summary.artifacts.find((artifact) => artifact.type === "protein_structure")!;
    const firstReport = first.summary.artifacts.find((artifact) => artifact.type === "json")!;
    const secondReport = second.summary.artifacts.find((artifact) => artifact.type === "json")!;
    expect(secondImport.sha256).toBe(firstImport.sha256);

    const firstEnvelope = JSON.parse(fs.readFileSync(path.join(first.summary.runDir, firstReport.relativePath), "utf8"));
    const secondPath = path.join(second.summary.runDir, secondReport.relativePath);
    const secondEnvelope = JSON.parse(fs.readFileSync(secondPath, "utf8"));
    expect(secondEnvelope.result).toEqual(firstEnvelope.result);
    expect(secondEnvelope.input.path).toBe(path.join(second.submitted.runDir, "steps/import/attempt-1/structure.pdb"));
    expect(secondEnvelope.input.path).not.toBe(firstEnvelope.input.path);

    // The materialized report is hashed and sized after rewriting its provenance.
    expect(secondReport.sha256).toBe(digestFile(secondPath));
    expect(secondReport.sizeBytes).toBe(fs.statSync(secondPath).size);
    expect(secondReport.sha256).not.toBe(firstReport.sha256);
  });

  it("rejects a file that changed between planning and submission", async () => {
    const paths = tempPaths();
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "moldesk-workflow-input-"));
    temporaries.push(work);
    const input = path.join(work, "1CRN.pdb");
    fs.copyFileSync(FIXTURE, input);
    const source = fs.readFileSync(path.join(EXAMPLES, "structure-analysis.yaml"), "utf8");
    const planned = await planWorkflow(source, { inputs: { structure: input }, paths });
    expect(planned.valid, JSON.stringify(planned.diagnostics)).toBe(true);
    storeWorkflowPlan(source, planned.plan!, { paths });
    const approval = createWorkflowApproval(planned.plan!.planId, { paths });

    fs.appendFileSync(input, "\nREM tampered\n");

    await expect(submitWorkflowRun(approval.approvalId, { paths })).rejects.toThrow(/changed after planning/);
    const store = WorkflowStore.open(paths);
    try {
      expect(store.getApproval(approval.approvalId)?.runId).toBeNull();
      expect(store.getApproval(approval.approvalId)?.consumedAt).toBeNull();
    } finally {
      store.close();
    }
  });

  it("keeps one run and unchanged attempt counts on duplicate submission, and never restarts an executor", async () => {
    const paths = tempPaths();
    const { approval, submitted } = await approvedRun(paths, exampleSource());
    const before = attempts(paths, submitted.runId);
    expect(before).toHaveLength(2);

    expect(await submitWorkflowRun(approval.approvalId, { paths })).toMatchObject({ runId: submitted.runId, duplicate: true });
    expect(await startWorkflowRun(approval.approvalId, { paths })).toMatchObject({ runId: submitted.runId, duplicate: true });
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(attempts(paths, submitted.runId)).toEqual(before);
    expect(getWorkflowStatus(submitted.runId, { paths }).run.status).toBe("succeeded");
  });

  it("starts a run in the background and returns its run ID immediately", async () => {
    const paths = tempPaths();
    const source = exampleSource();
    const planned = await planWorkflow(source, { inputs: { structure: FIXTURE }, paths });
    storeWorkflowPlan(source, planned.plan!, { paths });
    const approval = createWorkflowApproval(planned.plan!.planId, { paths });

    const started = await startWorkflowRun(approval.approvalId, { paths });
    expect(started.duplicate).toBe(false);
    const deadline = Date.now() + 15000;
    while (getWorkflowStatus(started.runId, { paths }).run.status !== "succeeded") {
      if (Date.now() > deadline) throw new Error("background run did not finish");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }, 20000);

  describe("approval and input integrity", () => {
    it("refuses an approval for a different plan before staging or consuming it", async () => {
      const paths = tempPaths();
      const source = exampleSource();
      const planned = await planWorkflow(source, { inputs: { structure: FIXTURE }, paths });
      storeWorkflowPlan(source, planned.plan!, { paths });
      const approval = createWorkflowApproval(planned.plan!.planId, { paths });

      await expect(submitWorkflowRun(approval.approvalId, { paths, planId: "f".repeat(64) })).rejects.toThrow(
        expect.objectContaining({ code: "WORKFLOW_APPROVAL_PLAN_MISMATCH" }),
      );
      const store = WorkflowStore.open(paths);
      try {
        expect(store.getApproval(approval.approvalId)).toMatchObject({ runId: null, consumedAt: null });
        expect(store.getRun("f".repeat(64))).toBeUndefined();
      } finally {
        store.close();
      }
    });

    it("rejects a Studio submission whose input is outside the current workspace", async () => {
      const paths = tempPaths();
      const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "moldesk-workflow-workspace-"));
      temporaries.push(workspace);
      const input = path.join(workspace, "1CRN.pdb");
      fs.copyFileSync(FIXTURE, input);
      const other = fs.mkdtempSync(path.join(os.tmpdir(), "moldesk-workflow-other-"));
      temporaries.push(other);
      const source = exampleSource();
      const planned = await planWorkflow(source, { inputs: { structure: input }, workspaceRoot: workspace, paths });
      expect(planned.valid, JSON.stringify(planned.diagnostics)).toBe(true);
      storeWorkflowPlan(source, planned.plan!, { paths });
      const approval = createWorkflowApproval(planned.plan!.planId, { paths });

      await expect(submitWorkflowRun(approval.approvalId, { paths, workspaceRoot: other })).rejects.toThrow(
        expect.objectContaining({ code: "WORKFLOW_INPUT_OUTSIDE_WORKSPACE" }),
      );
    });

    it("rejects a staged input snapshot whose bytes changed after submission", async () => {
      const paths = tempPaths();
      const { submitted } = await submitApproved(paths, exampleSource());
      fs.appendFileSync(path.join(submitted.runDir, "inputs/structure.pdb"), "\nREM tampered snapshot\n");

      await expect(executeWorkflowRun(submitted.runId, { paths })).rejects.toMatchObject({
        code: "WORKFLOW_INPUT_CHANGED",
      });
      expect(attempts(paths, submitted.runId).every((attempt) => attempt.status === "pending")).toBe(true);
    });

    it("rejects a staged scalar value that no longer matches the plan", async () => {
      const paths = tempPaths();
      installFakeBoltz(paths);
      const source = exampleSource("boltz-analysis.yaml");
      const planned = await planWorkflow(source, { inputs: { sequence: SEQUENCE }, paths });
      expect(planned.valid, JSON.stringify(planned.diagnostics)).toBe(true);
      storeWorkflowPlan(source, planned.plan!, { paths });
      const approval = createWorkflowApproval(planned.plan!.planId, { paths });
      const submitted = await submitWorkflowRun(approval.approvalId, { paths });
      fs.writeFileSync(path.join(submitted.runDir, "inputs/sequence.txt"), "AAAA");

      await expect(executeWorkflowRun(submitted.runId, { paths })).rejects.toMatchObject({
        code: "WORKFLOW_INPUT_CHANGED",
      });
    });

    it("resumes from verified snapshots after the original inputs are moved", async () => {
      const paths = tempPaths();
      const work = fs.mkdtempSync(path.join(os.tmpdir(), "moldesk-workflow-moved-"));
      temporaries.push(work);
      const original = path.join(work, "1CRN.pdb");
      fs.copyFileSync(FIXTURE, original);
      const source = exampleSource();
      const planned = await planWorkflow(source, { inputs: { structure: original }, paths });
      storeWorkflowPlan(source, planned.plan!, { paths });
      const approval = createWorkflowApproval(planned.plan!.planId, { paths });
      const submitted = await submitWorkflowRun(approval.approvalId, { paths });

      const crash = crashAtFinish(2);
      await expect(executeWorkflowRun(submitted.runId, { paths })).rejects.toMatchObject({ code: "WORKFLOW_OWNER_LOST" });
      crash.mockRestore();

      fs.renameSync(original, path.join(work, "moved-away.pdb"));
      const resumed = await resumeWorkflowRun(submitted.runId, { paths });
      expect(resumed.status).toBe("succeeded");
      expect(resumed.artifacts).toHaveLength(2);
    });
  });

  describe("crash consistency", () => {
    it("publishes no artifact for an attempt that never reached its status transaction, then closes it on resume", async () => {
      const paths = tempPaths();
      const { submitted } = await submitApproved(paths, exampleSource());
      const crash = crashAtFinish(1);
      await expect(executeWorkflowRun(submitted.runId, { paths })).rejects.toMatchObject({ code: "WORKFLOW_OWNER_LOST" });
      crash.mockRestore();

      // The staged file exists but is invisible: no artifact row, attempt still `running`.
      expect(fs.existsSync(path.join(submitted.runDir, "steps/import/attempt-1/structure.pdb"))).toBe(true);
      expect(await getWorkflowArtifacts(submitted.runId, { paths })).toEqual([]);
      expect(attempts(paths, submitted.runId).map((attempt) => [attempt.stepId, attempt.status])).toEqual([
        ["import", "running"],
        ["analyze", "pending"],
      ]);

      const resumed = await resumeWorkflowRun(submitted.runId, { paths });
      expect(resumed.status).toBe("succeeded");
      const all = attempts(paths, submitted.runId);
      const imports = all.filter((attempt) => attempt.stepId === "import");
      expect(imports.map((attempt) => [attempt.attemptNumber, attempt.status])).toEqual([
        [1, "failed"],
        [2, "succeeded"],
      ]);
      expect(imports[0]!.error?.code).toBe("WORKFLOW_ATTEMPT_INTERRUPTED");
      expect(all.filter((attempt) => attempt.stepId === "analyze")).toHaveLength(1);

      // Event IDs are ordered and the last event per attempt agrees with its persisted status.
      const view = getWorkflowStatus(submitted.runId, { paths });
      const ids = view.events.map((event) => event.id);
      expect(ids).toEqual([...ids].sort((a, b) => a - b));
      expect(new Set(ids).size).toBe(ids.length);
      for (const attempt of all) {
        const last = view.events.filter((event) => event.attemptId === attempt.attemptId).at(-1);
        expect(last?.status, attempt.attemptId).toBe(attempt.status);
      }
    });

    it("publishes cache-hit artifacts only with the attempt's status transaction", async () => {
      const paths = tempPaths();
      await approvedRun(paths, exampleSource());
      const { submitted } = await submitApproved(paths, exampleSource());
      const crash = crashAtFinish(1);
      await expect(executeWorkflowRun(submitted.runId, { paths })).rejects.toMatchObject({ code: "WORKFLOW_OWNER_LOST" });
      crash.mockRestore();

      expect(fs.existsSync(path.join(submitted.runDir, "steps/import/attempt-1/structure.pdb"))).toBe(true);
      expect(await getWorkflowArtifacts(submitted.runId, { paths })).toEqual([]);
    });
  });

  describe("resume verification", () => {
    async function interruptedAfterImport(paths: TempPaths) {
      const { submitted } = await submitApproved(paths, exampleSource());
      const crash = crashAtFinish(2);
      await expect(executeWorkflowRun(submitted.runId, { paths })).rejects.toMatchObject({ code: "WORKFLOW_OWNER_LOST" });
      crash.mockRestore();
      return submitted;
    }

    it("reuses a verified import and runs analysis once", async () => {
      const paths = tempPaths();
      const submitted = await interruptedAfterImport(paths);
      const resumed = await resumeWorkflowRun(submitted.runId, { paths });
      expect(resumed.status).toBe("succeeded");
      const all = attempts(paths, submitted.runId);
      expect(all.filter((attempt) => attempt.stepId === "import")).toHaveLength(1);
      expect(all.filter((attempt) => attempt.stepId === "analyze" && attempt.status === "succeeded")).toHaveLength(1);
    });

    it("rejects a tampered prior output instead of reusing or recomputing it", async () => {
      const paths = tempPaths();
      const submitted = await interruptedAfterImport(paths);
      fs.appendFileSync(path.join(submitted.runDir, "steps/import/attempt-1/structure.pdb"), "REMARK tampered\n");
      const before = attempts(paths, submitted.runId);

      await expect(resumeWorkflowRun(submitted.runId, { paths })).rejects.toMatchObject({
        code: "WORKFLOW_ARTIFACT_DAMAGED",
        remediation: expect.stringContaining("will not reuse or recompute"),
      });
      expect(attempts(paths, submitted.runId).map((attempt) => [attempt.stepId, attempt.attemptNumber, attempt.status])).toEqual(
        before.map((attempt) => [attempt.stepId, attempt.attemptNumber, attempt.status]),
      );
    });

    it("rejects a prior output replaced by a symlink with identical content", async () => {
      const paths = tempPaths();
      const submitted = await interruptedAfterImport(paths);
      const file = path.join(submitted.runDir, "steps/import/attempt-1/structure.pdb");
      const copy = path.join(paths.home, "elsewhere.pdb");
      fs.copyFileSync(file, copy);
      fs.rmSync(file);
      fs.symlinkSync(copy, file);

      await expect(resumeWorkflowRun(submitted.runId, { paths })).rejects.toMatchObject({
        code: "WORKFLOW_ARTIFACT_DAMAGED",
      });
    });

    it("rejects an output whose directory is a symlink out of the run", async () => {
      const paths = tempPaths();
      const submitted = await interruptedAfterImport(paths);
      const dir = path.join(submitted.runDir, "steps/import/attempt-1");
      const moved = path.join(paths.home, "moved-attempt");
      fs.renameSync(dir, moved);
      fs.symlinkSync(moved, dir);

      await expect(resumeWorkflowRun(submitted.runId, { paths })).rejects.toMatchObject({
        code: "WORKFLOW_ARTIFACT_OUTSIDE_RUN",
      });
    });

    it("verifies an upstream artifact before the next step consumes it", async () => {
      const paths = tempPaths();
      const { submitted } = await submitApproved(paths, exampleSource());
      const imported = path.join(submitted.runDir, "steps/import/attempt-1/structure.pdb");
      const tamper = crashAtFinish(99, (call) => {
        if (call === 1) fs.appendFileSync(imported, "REMARK tampered after commit\n");
      });
      await expect(executeWorkflowRun(submitted.runId, { paths })).rejects.toMatchObject({
        code: "WORKFLOW_ARTIFACT_DAMAGED",
      });
      tamper.mockRestore();
      expect(attempts(paths, submitted.runId).map((attempt) => [attempt.stepId, attempt.status])).toEqual([
        ["import", "succeeded"],
        ["analyze", "pending"],
      ]);
      expect((await getWorkflowArtifacts(submitted.runId, { paths })).filter((a) => a.producerStepId === "analyze")).toEqual([]);
    });
  });

  describe("ownership", () => {
    it("stops without marking another owner's run when ownership is lost mid-run", async () => {
      const paths = tempPaths();
      const { submitted } = await submitApproved(paths, exampleSource());
      const original = WorkflowStore.prototype.finishAttempt;
      vi.spyOn(WorkflowStore.prototype, "finishAttempt").mockImplementation(function (this: WorkflowStore, ...args) {
        const other = WorkflowStore.open(paths);
        try {
          other.markInterrupted(submitted.runId);
          expect(
            other.acquireRun(submitted.runId, { id: "other-owner", pid: process.pid, host: os.hostname() }).acquired,
          ).toBe(true);
        } finally {
          other.close();
        }
        return original.apply(this, args);
      });

      await expect(executeWorkflowRun(submitted.runId, { paths })).rejects.toMatchObject({ code: "WORKFLOW_OWNER_LOST" });
      vi.restoreAllMocks();
      const view = getWorkflowStatus(submitted.runId, { paths });
      expect(view.run).toMatchObject({ status: "running", ownerId: "other-owner" });
      expect(view.artifacts).toEqual([]);
    });

    it("treats an owner on another host as alive and explains why in the error", async () => {
      const paths = tempPaths();
      const { submitted } = await submitApproved(paths, exampleSource());
      const store = WorkflowStore.open(paths);
      try {
        expect(store.acquireRun(submitted.runId, { id: "remote", pid: 4242, host: "another-host.invalid" }).acquired).toBe(true);
      } finally {
        store.close();
      }
      await expect(resumeWorkflowRun(submitted.runId, { paths })).rejects.toMatchObject({
        code: "WORKFLOW_OWNER_BUSY",
        message: expect.stringContaining("another host"),
      });
      await expect(executeWorkflowRun(submitted.runId, { paths })).rejects.toMatchObject({
        code: "WORKFLOW_OWNER_BUSY",
        message: expect.stringContaining("another-host.invalid"),
      });
      expect(getWorkflowStatus(submitted.runId, { paths }).run.ownerId).toBe("remote");
    });

    it("lets only one of two separate processes race a resume to completion", async () => {
      const paths = tempPaths();
      const { submitted } = await submitApproved(paths, exampleSource());
      const script = path.join(paths.home, "resume-race.mjs");
      const moduleUrl = pathToFileURL(path.resolve(import.meta.dirname, "execute.ts")).href;
      fs.writeFileSync(
        script,
        `import { resumeWorkflowRun } from ${JSON.stringify(moduleUrl)};
const [pathsJson, runId] = process.argv.slice(2);
try {
  const summary = await resumeWorkflowRun(runId, { paths: JSON.parse(pathsJson) });
  console.log(JSON.stringify({ ok: true, status: summary.status }));
} catch (error) {
  console.log(JSON.stringify({ ok: false, code: error?.code ?? "UNKNOWN" }));
}
`,
      );
      const runChild = () =>
        new Promise<{ code: number | null; output: Array<{ ok: boolean; status?: string; code?: string }> }>((resolve, reject) => {
          const child = spawn(process.execPath, ["--import", "tsx", script, JSON.stringify(paths), submitted.runId], {
            cwd: REPO_ROOT,
            stdio: ["ignore", "pipe", "pipe"],
          });
          let stdout = "";
          child.stdout.on("data", (chunk) => (stdout += String(chunk)));
          child.stderr.on("data", () => undefined);
          child.on("error", reject);
          child.on("close", (code) => {
            const output = stdout
              .split("\n")
              .filter((line) => line.trim().startsWith("{"))
              .map((line) => JSON.parse(line) as { ok: boolean; status?: string; code?: string });
            resolve({ code, output });
          });
        });

      const results = await Promise.all([runChild(), runChild()]);
      for (const result of results) expect(result.code).toBe(0);
      const outcomes = results.flatMap((result) => result.output);
      expect(outcomes.length).toBe(2);
      expect(outcomes.every((outcome) => outcome.ok || outcome.code === "WORKFLOW_OWNER_BUSY")).toBe(true);

      expect(getWorkflowStatus(submitted.runId, { paths }).run.status).toBe("succeeded");
      expect(attempts(paths, submitted.runId).map((attempt) => [attempt.stepId, attempt.status])).toEqual([
        ["import", "succeeded"],
        ["analyze", "succeeded"],
      ]);
    }, 30000);
  });

  describe("cache", () => {
    function cacheFiles(paths: TempPaths): string[] {
      const root = path.join(paths.cache, "workflows");
      return fs.existsSync(root) ? fs.readdirSync(root, { recursive: true, encoding: "utf8" }) : [];
    }

    it("recomputes when the input hash changes", async () => {
      const paths = tempPaths();
      const changed = path.join(paths.home, "changed.pdb");
      fs.writeFileSync(changed, `REMARK   9 variant\n${fs.readFileSync(FIXTURE, "utf8")}`);
      await approvedRun(paths, exampleSource());
      const second = await approvedRun(paths, exampleSource(), { structure: changed });
      expect(second.summary.steps.map((step) => step.status)).toEqual(["succeeded", "succeeded"]);
    });

    it("recomputes when caching is disabled", async () => {
      const paths = tempPaths();
      const source = exampleSource();
      expect(source).toContain("cache: true");
      await approvedRun(paths, source);
      const second = await approvedRun(paths, source.replace("cache: true", "cache: false"));
      expect(second.summary.steps.map((step) => step.status)).toEqual(["succeeded", "succeeded"]);
    });

    it("recomputes a corrupt cache entry, writes cache files atomically, and isolates run copies", async () => {
      const paths = tempPaths();
      const first = await approvedRun(paths, exampleSource());
      expect(cacheFiles(paths).filter((name) => name.includes(".tmp-"))).toEqual([]);

      // A run's own copy can be damaged without touching the cache or another run.
      fs.appendFileSync(path.join(first.submitted.runDir, first.summary.artifacts[0]!.relativePath), "x");
      const second = await approvedRun(paths, exampleSource());
      expect(second.summary.steps.map((step) => step.status)).toEqual(["cached", "cached"]);
      expect((await getWorkflowArtifacts(second.submitted.runId, { paths })).every((artifact) => artifact.verified)).toBe(true);

      const cacheRoot = path.join(paths.cache, "workflows");
      for (const name of fs.readdirSync(cacheRoot, { recursive: true, encoding: "utf8" })) {
        const file = path.join(cacheRoot, name);
        if (fs.statSync(file).isFile()) fs.appendFileSync(file, "corrupt");
      }
      const third = await approvedRun(paths, exampleSource());
      expect(third.summary.status).toBe("succeeded");
      expect(third.summary.steps.map((step) => step.status)).toEqual(["succeeded", "succeeded"]);
      expect(cacheFiles(paths).filter((name) => name.includes(".tmp-"))).toEqual([]);
    });
  });

  describe("retention", () => {
    it("distinguishes a damaged artifact from a pruned one", async () => {
      const paths = tempPaths();
      const run = await approvedRun(paths, exampleSource());
      const artifact = run.summary.artifacts[0]!;
      fs.rmSync(path.join(run.summary.runDir, artifact.relativePath));

      const views = await getWorkflowArtifacts(run.submitted.runId, { paths });
      expect(views[0]).toMatchObject({ verified: false, pruned: false });
    });

    it("reports retention without removal, then prunes cache and terminal artifacts only with apply", async () => {
      const paths = tempPaths();
      const run = await approvedRun(paths, exampleSource());
      const future = new Date(Date.now() + 120 * 24 * 60 * 60 * 1000).toISOString();

      const dry = pruneWorkflowData({ paths, now: future });
      expect(dry.applied).toBe(false);
      expect(dry.artifacts).toHaveLength(2);
      expect(dry.cacheEntries.length).toBeGreaterThan(0);
      for (const artifact of run.summary.artifacts) {
        expect(fs.existsSync(path.join(run.summary.runDir, artifact.relativePath))).toBe(true);
      }

      const applied = pruneWorkflowData({ paths, now: future, apply: true });
      expect(applied.applied).toBe(true);
      const views = await getWorkflowArtifacts(run.submitted.runId, { paths });
      expect(views.map((artifact) => artifact.pruned)).toEqual([true, true]);
      expect(views.every((artifact) => artifact.verified === false)).toBe(true);
      for (const artifact of run.summary.artifacts) {
        expect(fs.existsSync(path.join(run.summary.runDir, artifact.relativePath))).toBe(false);
      }
      const cacheRoot = path.join(paths.cache, "workflows");
      expect(fs.existsSync(cacheRoot) ? fs.readdirSync(cacheRoot) : []).toEqual([]);

      // Run history, plans, approvals and events are preserved.
      const status = getWorkflowStatus(run.submitted.runId, { paths });
      expect(status.run.status).toBe("succeeded");
      expect(status.artifacts).toHaveLength(2);
      expect(status.events.length).toBeGreaterThan(0);
    });

    it("retains pending work after EACCES and completes it on a second apply", async () => {
      const paths = tempPaths();
      const run = await approvedRun(paths, exampleSource());
      const artifact = run.summary.artifacts.find((entry) => entry.producerStepId === "import")!;
      const file = path.join(run.summary.runDir, artifact.relativePath);
      const parent = path.dirname(file);
      const future = new Date(Date.now() + 120 * 24 * 60 * 60 * 1000).toISOString();

      fs.chmodSync(parent, 0o500);
      try {
        const failed = pruneWorkflowData({ paths, now: future, apply: true });
        expect(failed.errors).toContainEqual(
          expect.objectContaining({ kind: "artifact", id: artifact.id }),
        );
        expect(failed.removedArtifacts).toBeLessThan(2);
        expect(fs.existsSync(file)).toBe(true);
        expect((await getWorkflowArtifacts(run.submitted.runId, { paths })).find((entry) => entry.id === artifact.id))
          .toMatchObject({ pruned: false });
      } finally {
        fs.chmodSync(parent, 0o700);
      }

      const retried = pruneWorkflowData({ paths, now: future, apply: true });
      expect(retried.errors).toEqual([]);
      expect(retried.removedArtifacts).toBeGreaterThanOrEqual(1);
      expect(fs.existsSync(file)).toBe(false);
    });

    it("refuses to delete through a symlinked attempt directory and keeps the external file", async () => {
      const paths = tempPaths();
      const run = await approvedRun(paths, exampleSource());
      const artifact = run.summary.artifacts.find((entry) => entry.producerStepId === "import")!;
      const attemptDir = path.dirname(path.join(run.summary.runDir, artifact.relativePath));
      const external = fs.mkdtempSync(path.join(os.tmpdir(), "moldesk-prune-external-"));
      temporaries.push(external);
      const moved = path.join(external, "attempt");
      fs.renameSync(attemptDir, moved);
      fs.symlinkSync(moved, attemptDir);
      const externalFile = path.join(moved, path.basename(artifact.relativePath));

      const future = new Date(Date.now() + 120 * 24 * 60 * 60 * 1000).toISOString();
      const result = pruneWorkflowData({ paths, now: future, apply: true });
      expect(result.errors).toContainEqual(
        expect.objectContaining({ kind: "artifact", id: artifact.id, code: "WORKFLOW_PRUNE_UNSAFE_PATH" }),
      );
      expect(fs.existsSync(externalFile)).toBe(true);
      expect(result.outcomes.find((outcome) => outcome.id === artifact.id)?.state).toBe("pending");
    });

    it("refuses to delete through a symlinked run directory", async () => {
      const paths = tempPaths();
      const run = await approvedRun(paths, exampleSource());
      const external = fs.mkdtempSync(path.join(os.tmpdir(), "moldesk-prune-run-"));
      temporaries.push(external);
      const moved = path.join(external, "run");
      fs.renameSync(run.summary.runDir, moved);
      fs.symlinkSync(moved, run.summary.runDir);
      const externalFile = path.join(moved, run.summary.artifacts[0]!.relativePath);

      const future = new Date(Date.now() + 120 * 24 * 60 * 60 * 1000).toISOString();
      const result = pruneWorkflowData({ paths, now: future, apply: true });
      expect(result.errors.some((error) => error.code === "WORKFLOW_PRUNE_UNSAFE_PATH")).toBe(true);
      expect(fs.existsSync(externalFile)).toBe(true);
    });

    it("refuses to delete through a symlinked cache ancestor", async () => {
      const paths = tempPaths();
      await approvedRun(paths, exampleSource());
      const cacheRoot = path.join(paths.cache, "workflows");
      const key = fs.readdirSync(cacheRoot)[0]!;
      const external = fs.mkdtempSync(path.join(os.tmpdir(), "moldesk-prune-cache-"));
      temporaries.push(external);
      const moved = path.join(external, key);
      fs.renameSync(path.join(cacheRoot, key), moved);
      fs.symlinkSync(moved, path.join(cacheRoot, key));
      const externalFiles = fs.readdirSync(moved);

      const future = new Date(Date.now() + 120 * 24 * 60 * 60 * 1000).toISOString();
      const result = pruneWorkflowData({ paths, now: future, apply: true });
      expect(result.errors.some((error) => error.kind === "cache" && error.code === "WORKFLOW_PRUNE_UNSAFE_PATH")).toBe(
        true,
      );
      expect(fs.readdirSync(moved)).toEqual(externalFiles);
    });

    it("retains a replacement regular file with a different hash", async () => {
      const paths = tempPaths();
      const run = await approvedRun(paths, exampleSource());
      const artifact = run.summary.artifacts.find((entry) => entry.type === "json")!;
      const file = path.join(run.summary.runDir, artifact.relativePath);
      fs.writeFileSync(file, "{}\n");

      const future = new Date(Date.now() + 120 * 24 * 60 * 60 * 1000).toISOString();
      const result = pruneWorkflowData({ paths, now: future, apply: true });
      expect(result.errors).toContainEqual(
        expect.objectContaining({ kind: "artifact", id: artifact.id, code: "WORKFLOW_PRUNE_TARGET_CHANGED" }),
      );
      expect(fs.readFileSync(file, "utf8")).toBe("{}\n");
      const view = (await getWorkflowArtifacts(run.submitted.runId, { paths })).find((entry) => entry.id === artifact.id);
      expect(view).toMatchObject({ pruned: false, verified: false });
    });

    it("completes an already absent target after validating its parent", async () => {
      const paths = tempPaths();
      const run = await approvedRun(paths, exampleSource());
      const artifact = run.summary.artifacts.find((entry) => entry.producerStepId === "import")!;
      fs.rmSync(path.join(run.summary.runDir, artifact.relativePath));

      const future = new Date(Date.now() + 120 * 24 * 60 * 60 * 1000).toISOString();
      const result = pruneWorkflowData({ paths, now: future, apply: true });
      expect(result.errors).toEqual([]);
      expect(result.outcomes.find((outcome) => outcome.id === artifact.id)?.state).toBe("completed");
      expect((await getWorkflowArtifacts(run.submitted.runId, { paths })).find((entry) => entry.id === artifact.id))
        .toMatchObject({ pruned: true, verified: false });
    });

    it("recovers a pending deletion when the file vanished before completion was recorded", async () => {
      const paths = tempPaths();
      const run = await approvedRun(paths, exampleSource());
      const artifact = run.summary.artifacts.find((entry) => entry.producerStepId === "import")!;
      const file = path.join(run.summary.runDir, artifact.relativePath);
      const future = new Date(Date.now() + 120 * 24 * 60 * 60 * 1000).toISOString();
      const store = WorkflowStore.open(paths);
      const planned = store.planPrune(future);
      store.beginPrune(planned, future);
      store.close();
      // Interruption after filesystem removal but before completion was recorded.
      fs.rmSync(file);

      const retried = pruneWorkflowData({ paths, now: future, apply: true });
      expect(retried.errors).toEqual([]);
      expect(retried.outcomes.find((outcome) => outcome.id === artifact.id)?.state).toBe("completed");
      expect((await getWorkflowArtifacts(run.submitted.runId, { paths })).find((entry) => entry.id === artifact.id))
        .toMatchObject({ pruned: true, verified: false });
    });

    it("recomputes normally after a completed cache prune", async () => {
      const paths = tempPaths();
      await approvedRun(paths, exampleSource());
      const future = new Date(Date.now() + 120 * 24 * 60 * 60 * 1000).toISOString();
      const pruned = pruneWorkflowData({ paths, now: future, apply: true });
      expect(pruned.removedCacheEntries).toBeGreaterThan(0);

      const recomputed = await approvedRun(paths, exampleSource());
      expect(recomputed.summary.steps.map((step) => step.status)).toEqual(["succeeded", "succeeded"]);
      const cached = await approvedRun(paths, exampleSource());
      expect(cached.summary.steps.map((step) => step.status)).toEqual(["cached", "cached"]);
    });

    it("supersedes an old cache selection when a new generation is published", async () => {
      const paths = tempPaths();
      await approvedRun(paths, exampleSource());
      const future = new Date(Date.now() + 120 * 24 * 60 * 60 * 1000).toISOString();
      const store = WorkflowStore.open(paths);
      try {
        const planned = store.planPrune(future);
        const selected = planned.cacheEntries[0]!;
        const before = store.getCache(selected.cacheKey)!;
        const cacheDir = path.join(paths.cache, "workflows", selected.cacheKey);
        const names = before.files.map((file) => file.relativeName);

        const published = store.publishCache(selected.cacheKey, before.files, () => undefined);
        expect(published.generationId).not.toBe(before.generationId);
        store.beginPrune(planned, future);
        const outcome = store.applyCacheDeletion(
          selected.cacheKey,
          planned.cacheCutoff,
          () => {
            throw new Error("must not remove a refreshed generation");
          },
          future,
        );
        expect(outcome.state).toBe("superseded");
        expect(store.getCache(selected.cacheKey)?.generationId).toBe(published.generationId);
        for (const name of names) expect(fs.existsSync(path.join(cacheDir, name))).toBe(true);
      } finally {
        store.close();
      }
    });

    it("applies the generation check to pending deletions left by an interrupted apply", async () => {
      const paths = tempPaths();
      await approvedRun(paths, exampleSource());
      const future = new Date(Date.now() + 120 * 24 * 60 * 60 * 1000).toISOString();
      const first = WorkflowStore.open(paths);
      const planned = first.planPrune(future);
      const selected = planned.cacheEntries[0]!;
      const before = first.getCache(selected.cacheKey)!;
      first.beginPrune(planned, future);
      first.close();

      const pruner = WorkflowStore.open(paths);
      const publisher = WorkflowStore.open(paths);
      try {
        const published = publisher.publishCache(selected.cacheKey, before.files, () => undefined);
        const retryPlan = pruner.planPrune(future);
        const outcome = pruner.applyCacheDeletion(
          selected.cacheKey,
          retryPlan.cacheCutoff,
          () => {
            throw new Error("must not remove a refreshed generation");
          },
          future,
        );
        expect(outcome.state).toBe("superseded");
        expect(pruner.getCache(selected.cacheKey)?.generationId).toBe(published.generationId);
        const cacheDir = path.join(paths.cache, "workflows", selected.cacheKey);
        for (const file of before.files) expect(fs.existsSync(path.join(cacheDir, file.relativeName))).toBe(true);
      } finally {
        publisher.close();
        pruner.close();
      }
    });
  });

  describe("Boltz bridge", () => {
    it("renders a single-chain one-sample job and links the verified CIF to analysis", async () => {
      const paths = tempPaths();
      let jobText = "";
      let args: string[] = [];
      const { execute } = await boltzRun(paths, {
        runtimeProvider: boltzProvider((request) => {
          args = request.args;
          jobText = fs.readFileSync(request.args[1]!, "utf8");
          writeBoltzOutputs(request);
        }),
      });
      const summary = await execute();

      expect(summary.status, JSON.stringify(summary.error)).toBe("succeeded");
      expect(jobText).toContain(SEQUENCE);
      expect(args).toEqual(expect.arrayContaining(["--diffusion_samples", "1"]));
      expect(summary.steps.map((step) => [step.id, step.status])).toEqual([
        ["predict", "succeeded"],
        ["analyze", "succeeded"],
      ]);
      expect(summary.artifacts.map((artifact) => [artifact.producerStepId, artifact.type, artifact.format])).toEqual([
        ["predict", "protein_structure", "mmcif"],
        ["analyze", "json", "json"],
      ]);
      const store = WorkflowStore.open(paths);
      try {
        const childRunId = store.latestAttempt(summary.runId, "predict")?.outputs?.childRunId;
        expect(childRunId).toEqual(expect.any(String));
        expect(summary.steps.find((step) => step.id === "predict")?.childRunId).toBe(childRunId);
        expect(summary.steps.find((step) => step.id === "analyze")?.childRunId).toBeUndefined();
      } finally {
        store.close();
      }
    }, 20000);

    it("exposes the child run ID while the model is still running and after it finishes", async () => {
      const paths = tempPaths();
      let runId = "";
      let earlyChildRunId: string | undefined;
      const { submitted, execute } = await boltzRun(paths, {
        runtimeProvider: boltzProvider((request) => {
          const view = getWorkflowStatus(runId, { paths });
          earlyChildRunId = view.steps.find((step) => step.id === "predict")?.childRunId;
          writeBoltzOutputs(request);
        }),
      });
      runId = submitted.runId;
      const summary = await execute();

      expect(summary.status).toBe("succeeded");
      expect(earlyChildRunId).toEqual(expect.any(String));
      expect(summary.steps.find((step) => step.id === "predict")?.childRunId).toBe(earlyChildRunId);
      const store = WorkflowStore.open(paths);
      try {
        expect(store.latestAttempt(runId, "predict")?.childRunId).toBe(earlyChildRunId);
      } finally {
        store.close();
      }
    }, 20000);

    const malformed: Array<[string, (result: { record: { outputs: Array<Record<string, unknown>> } }, outside: string) => void]> = [
      ["zero structures entries", (result) => void (result.record.outputs = result.record.outputs.filter((o) => o["id"] !== "structures"))],
      [
        "multiple structures entries",
        (result) => void result.record.outputs.push({ ...result.record.outputs.find((o) => o["id"] === "structures")! }),
      ],
      ["a bad output hash", (result) => void (result.record.outputs.find((o) => o["id"] === "structures")!["sha256"] = "0".repeat(64))],
      [
        "an out-of-root path",
        (result, outside) => {
          const entry = result.record.outputs.find((o) => o["id"] === "structures")!;
          fs.writeFileSync(outside, proteinCif());
          entry["path"] = outside;
          entry["sha256"] = digestFile(outside);
        },
      ],
    ];

    it.each(malformed)("blocks downstream execution on %s", async (_name, mutate) => {
      const paths = tempPaths();
      modelHook.mutate = (result) => mutate(result, path.join(paths.home, "outside.cif"));
      const { execute } = await boltzRun(paths, { runtimeProvider: boltzProvider() });
      const summary = await execute();

      expect(summary.status).toBe("failed");
      expect(summary.error?.code).toBe("WORKFLOW_MODEL_OUTPUT_INVALID");
      expect(summary.steps.map((step) => [step.id, step.status])).toEqual([
        ["predict", "failed"],
        ["analyze", "skipped"],
      ]);
      expect(summary.artifacts).toEqual([]);
    }, 20000);

    it("records a preflight rejection as a step failure and skips dependents", async () => {
      const paths = tempPaths();
      modelHook.throwError = new MoldeskError({
        code: "MODEL_PREFLIGHT_REJECTED",
        message: "Boltz preflight rejected the job.",
        remediation: "Fix the environment.",
      });
      const { execute } = await boltzRun(paths, { runtimeProvider: boltzProvider() });
      const summary = await execute();

      expect(summary.status).toBe("failed");
      expect(summary.error).toMatchObject({ code: "MODEL_PREFLIGHT_REJECTED" });
      expect(summary.error?.message).toContain('Step "predict"');
      expect(summary.steps.map((step) => step.status)).toEqual(["failed", "skipped"]);
    });

    it("records a failed returned RunModelResult with its child run and skips dependents", async () => {
      const paths = tempPaths();
      const { execute } = await boltzRun(paths, {
        runtimeProvider: fakeProvider((request) => ({
          exitCode: 1,
          stdoutPath: path.join(request.cwd, "stdout.log"),
          stderrPath: path.join(request.cwd, "stderr.log"),
        })),
      });
      const summary = await execute();

      expect(summary.status).toBe("failed");
      expect(summary.error?.code).toBe("WORKFLOW_MODEL_FAILED");
      expect(summary.error?.message).toMatch(/child run /);
      expect(summary.steps.map((step) => step.status)).toEqual(["failed", "skipped"]);
    });

    it("keeps independent branches runnable when another step fails", async () => {
      const paths = tempPaths();
      installFakeBoltz(paths);
      const source = `apiVersion: moldesk.ai/v1alpha1
kind: Workflow
metadata:
  name: branching
  version: 0.1.0
spec:
  inputs:
    structure:
      type: structure_file
      required: true
    sequence:
      type: protein_sequence
      required: true
  execution:
    backend: local
    cache: false
    max_parallel: 1
  steps:
    - id: predict
      uses: moldesk/boltz@1
      with:
        sequence: \${inputs.sequence}
      outputs:
        structure: protein_structure
    - id: import
      uses: moldesk/import-structure@1
      with:
        file: \${inputs.structure}
      outputs:
        structure: protein_structure
    - id: analyze
      uses: moldesk/structure-analysis@1
      needs: [import]
      with:
        structure: \${steps.import.outputs.structure}
      outputs:
        report: json
`;
      const { submitted } = await submitApproved(paths, source, { structure: FIXTURE, sequence: SEQUENCE });
      modelHook.throwError = new MoldeskError({
        code: "MODEL_PREFLIGHT_REJECTED",
        message: "Boltz preflight rejected the job.",
        remediation: "Fix the environment.",
      });
      const summary = await executeWorkflowRun(submitted.runId, { paths, runtimeProvider: boltzProvider() });

      expect(summary.status).toBe("failed");
      expect(summary.error?.code).toBe("MODEL_PREFLIGHT_REJECTED");
      expect(summary.steps.map((step) => [step.id, step.status])).toEqual([
        ["predict", "failed"],
        ["import", "succeeded"],
        ["analyze", "succeeded"],
      ]);
      expect(summary.artifacts.map((artifact) => artifact.producerStepId)).toEqual(["import", "analyze"]);
    });

    it("records a model installation mismatch as a step failure and keeps independent branches runnable", async () => {
      const paths = tempPaths();
      const installDir = installFakeBoltz(paths);
      const source = `apiVersion: moldesk.ai/v1alpha1
kind: Workflow
metadata:
  name: preflight-branching
  version: 0.1.0
spec:
  inputs:
    structure:
      type: structure_file
      required: true
    sequence:
      type: protein_sequence
      required: true
  execution:
    backend: local
    cache: false
    max_parallel: 1
  steps:
    - id: predict
      uses: moldesk/boltz@1
      with:
        sequence: \${inputs.sequence}
      outputs:
        structure: protein_structure
    - id: import
      uses: moldesk/import-structure@1
      with:
        file: \${inputs.structure}
      outputs:
        structure: protein_structure
    - id: analyze-prediction
      uses: moldesk/structure-analysis@1
      needs: [predict]
      with:
        structure: \${steps.predict.outputs.structure}
      outputs:
        report: json
    - id: analyze-import
      uses: moldesk/structure-analysis@1
      needs: [import]
      with:
        structure: \${steps.import.outputs.structure}
      outputs:
        report: json
`;
      const { submitted } = await submitApproved(paths, source, { structure: FIXTURE, sequence: SEQUENCE });
      fs.rmSync(path.join(installDir, "installation.json"));
      let calls = 0;
      const provider = boltzProvider((request) => {
        calls += 1;
        writeBoltzOutputs(request);
      });
      const failed = await executeWorkflowRun(submitted.runId, { paths, runtimeProvider: provider });

      expect(calls).toBe(0);
      expect(failed.status).toBe("failed");
      expect(failed.error?.code).toBe("WORKFLOW_MODEL_INSTALLATION_MISMATCH");
      expect(failed.error?.message).toContain('Step "predict"');
      expect(failed.steps.map((step) => [step.id, step.status])).toEqual([
        ["predict", "failed"],
        ["import", "succeeded"],
        ["analyze-prediction", "skipped"],
        ["analyze-import", "succeeded"],
      ]);
      const view = getWorkflowStatus(submitted.runId, { paths });
      for (const attempt of attempts(paths, submitted.runId)) {
        const last = view.events.filter((event) => event.attemptId === attempt.attemptId).at(-1);
        expect(last?.status, attempt.attemptId).toBe(attempt.status);
      }
      const beforeResume = attempts(paths, submitted.runId).filter((attempt) =>
        ["import", "analyze-import"].includes(attempt.stepId),
      );

      installFakeBoltz(paths);
      const resumed = await resumeWorkflowRun(submitted.runId, { paths, runtimeProvider: provider });
      expect(resumed.status).toBe("succeeded");
      expect(calls).toBe(1);
      const afterResume = attempts(paths, submitted.runId).filter((attempt) =>
        ["import", "analyze-import"].includes(attempt.stepId),
      );
      expect(afterResume).toEqual(beforeResume);
    });

    it("publishes nothing and starts no later step when cancelled during a model step", async () => {
      const paths = tempPaths();
      let runId = "";
      const { submitted, execute } = await boltzRun(paths, {
        runtimeProvider: boltzProvider(async (request) => {
          writeBoltzOutputs(request);
          cancelWorkflowRun(runId, { paths });
          // Hold the fake model open until the executor's cancel poll aborts the signal.
          await new Promise<void>((resolve) => {
            if (request.signal?.aborted) resolve();
            else request.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
        }),
      });
      runId = submitted.runId;
      const summary = await execute();

      expect(summary.status).toBe("cancelled");
      expect(summary.steps.map((step) => [step.id, step.status])).toEqual([
        ["predict", "cancelled"],
        ["analyze", "skipped"],
      ]);
      expect(summary.artifacts).toEqual([]);
      expect(attempts(paths, runId).filter((attempt) => attempt.stepId === "analyze")).toHaveLength(1);
    }, 20000);

    it("does not resume an in-flight model attempt or call the runtime again", async () => {
      const paths = tempPaths();
      let calls = 0;
      const provider = boltzProvider(() => {
        calls += 1;
      });
      const { submitted } = await boltzRun(paths, { runtimeProvider: provider });
      const store = WorkflowStore.open(paths);
      try {
        const owner = { id: "dead-owner", pid: 2147483646, host: os.hostname() };
        store.acquireRun(submitted.runId, owner);
        store.beginAttempt(store.latestAttempt(submitted.runId, "predict")!.attemptId, owner);
      } finally {
        store.close();
      }
      await expect(resumeWorkflowRun(submitted.runId, { paths, runtimeProvider: provider })).rejects.toMatchObject({
        code: "WORKFLOW_MODEL_ATTEMPT_UNRESOLVED",
      });
      expect(calls).toBe(0);
    });
  });
});

describe("workflow execution through the generic model runner", () => {
  it("runs the legacy Boltz workflow through the adapter preset and output-group hook, publishing one structure", async () => {
    const paths = tempPaths();
    const preset = adapterCatalog["boltz"]!.operationRuntime!.presets![0]!;
    const prepare = vi.spyOn(preset, "prepareInput");
    const groups = vi.spyOn(adapterCatalog["boltz"]!.operationRuntime!, "describeOutputGroups");
    const { execute } = await boltzRun(paths, { runtimeProvider: boltzProvider() });
    const summary = await execute();

    expect(summary.status).toBe("succeeded");
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(groups).toHaveBeenCalledTimes(1);
    const structure = summary.artifacts.find((artifact) => artifact.producerStepId === "predict")!;
    expect(structure).toMatchObject({ type: "protein_structure", format: "mmcif" });
    expect(structure.relativePath).toBe(path.join("steps", "predict", "attempt-1", "structure.cif"));
    expect(summary.artifacts.filter((artifact) => artifact.producerStepId === "predict")).toHaveLength(1);
    const store = WorkflowStore.open(paths);
    try {
      const outputs = store.latestAttempt(summary.runId, "predict")!.outputs!;
      expect(Object.keys(outputs.outputs)).toEqual(["structure"]);
      expect(outputs.fingerprints?.["operationContractSha256"]).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      store.close();
    }
  }, 20000);

  it("does not publish a new model operation when an unselected recorded sidecar is corrupt", async () => {
    const paths = tempPaths();
    modelHook.mutate = (result) => {
      const sidecar = result.record.outputs.find((output) => output["id"] === "confidence")!;
      fs.writeFileSync(sidecar["path"] as string, "corrupted");
    };
    const { execute } = await boltzRun(paths, { runtimeProvider: boltzProvider() });
    const summary = await execute();
    const predict = summary.steps.find((step) => step.id === "predict")!;
    expect(summary.status).toBe("failed");
    expect(predict.error?.code).toBe("WORKFLOW_MODEL_OUTPUT_INVALID");
    expect(summary.artifacts.filter((artifact) => artifact.producerStepId === "predict")).toEqual([]);
    expect(summary.steps.find((step) => step.id === "analyze")?.status).toBe("skipped");
  }, 20000);

  it("exposes the durable child of a failed snapshot, but none for a preflight rejection", async () => {
    const paths = tempPaths();
    // The staged job changes after the runner verified it and before the snapshot copy.
    const validate = vi.spyOn(adapterCatalog["boltz"]!, "validateInput").mockImplementation(async (inputPath) => {
      fs.appendFileSync(inputPath, "# tampered\n");
    });
    const { execute } = await boltzRun(paths, { runtimeProvider: boltzProvider() });
    const failed = await execute();
    validate.mockRestore();
    const predict = failed.steps.find((step) => step.id === "predict")!;
    expect(predict.status).toBe("failed");
    expect(predict.error?.code).toBe("WORKFLOW_MODEL_FAILED");
    expect(predict.childRunId).toEqual(expect.any(String));
    expect(fs.existsSync(path.join(paths.runs, predict.childRunId!, "run.json"))).toBe(true);

    const second = tempPaths();
    modelHook.throwError = new MoldeskError({ code: "MODEL_NOT_INSTALLED", message: "gone", remediation: "install" });
    const rejected = await (await boltzRun(second, { runtimeProvider: boltzProvider() })).execute();
    const rejectedStep = rejected.steps.find((step) => step.id === "predict")!;
    expect(rejectedStep.status).toBe("failed");
    expect(rejectedStep.childRunId).toBeUndefined();
  }, 30000);

  it("starts no model process and keeps the interruption path when the child link fails or ownership is lost", async () => {
    const paths = tempPaths();
    let launched = false;
    vi.spyOn(WorkflowStore.prototype, "recordChildRun").mockImplementation(() => {
      throw new MoldeskError({ code: "WORKFLOW_OWNER_LOST", message: "lost", remediation: "none" });
    });
    const { submitted, execute } = await boltzRun(paths, {
      runtimeProvider: boltzProvider(() => {
        launched = true;
      }),
    });
    await expect(execute()).rejects.toMatchObject({ code: "WORKFLOW_OWNER_LOST" });
    expect(launched).toBe(false);
    expect(getWorkflowStatus(submitted.runId, { paths }).run.status).toBe("interrupted");
  }, 20000);

  it("reuses old completed model attempts without the contract fingerprint: no rerun, regrouping or fingerprint backfill", async () => {
    const paths = tempPaths();
    let calls = 0;
    const provider = boltzProvider((request) => {
      calls += 1;
      writeBoltzOutputs(request);
    });
    const { submitted, execute } = await boltzRun(paths, { runtimeProvider: provider });
    const first = await execute();
    expect(first.status).toBe("succeeded");
    expect(calls).toBe(1);

    const db = new Database(path.join(paths.state, "workflows.sqlite"));
    try {
      const row = db.prepare("SELECT attempt_id, output_json FROM step_attempts WHERE step_id = 'predict'").get() as { attempt_id: string; output_json: string };
      const stored = JSON.parse(row.output_json);
      delete stored.fingerprints.operationContractSha256;
      db.prepare("UPDATE step_attempts SET output_json = ? WHERE attempt_id = ?").run(JSON.stringify(stored), row.attempt_id);
    } finally {
      db.close();
    }
    // Force a resume of the whole run by reopening it as interrupted.
    const store = WorkflowStore.open(paths);
    try {
      const run = store.getRun(submitted.runId)!;
      expect(run.status).toBe("succeeded");
    } finally {
      store.close();
    }
    const resumed = await resumeWorkflowRun(submitted.runId, { paths, runtimeProvider: provider });
    expect(resumed.status).toBe("succeeded");
    expect(calls).toBe(1);
    const check = WorkflowStore.open(paths);
    try {
      expect(check.latestAttempt(submitted.runId, "predict")!.outputs!.fingerprints).not.toHaveProperty("operationContractSha256");
    } finally {
      check.close();
    }
  }, 30000);

  it("never caches model results while CPU steps still hit their cache", async () => {
    const paths = tempPaths();
    let calls = 0;
    const provider = boltzProvider((request) => {
      calls += 1;
      writeBoltzOutputs(request);
    });
    installFakeBoltz(paths);
    const run = async () => {
      const { submitted } = await submitApproved(paths, exampleSource("boltz-analysis.yaml"), { sequence: SEQUENCE });
      return executeWorkflowRun(submitted.runId, { paths, runtimeProvider: provider });
    };
    const first = await run();
    const second = await run();
    expect(calls).toBe(2);
    expect(first.steps.find((step) => step.id === "predict")?.status).toBe("succeeded");
    expect(second.steps.find((step) => step.id === "predict")?.status).toBe("succeeded");
    expect(second.steps.find((step) => step.id === "analyze")?.status).toBe("cached");
  }, 40000);

  it("rejects a valid workflow when only its operation is changed to a native model ID", async () => {
    const paths = tempPaths();
    const source = exampleSource("boltz-analysis.yaml");
    expect((await planWorkflow(source, { inputs: { sequence: SEQUENCE }, paths })).diagnostics.filter((d) => d.code !== "WORKFLOW_MODEL_NOT_INSTALLED")).toEqual([]);
    const native = source.replace("moldesk/boltz@1", "moldesk/model/boltz@1");
    expect(native).not.toBe(source);
    const result = await planWorkflow(native, { inputs: { sequence: SEQUENCE }, paths });
    expect(result.valid).toBe(false);
    expect(result.diagnostics.length).toBeGreaterThan(0);
  });
});

function digestFile(file: string): string {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}
