/**
 * Integration tests for native (v1alpha2) workflow execution. Inference is SIMULATED: models are
 * "installed" with installFakeModel and an injected runtime provider writes the outputs. They use
 * the real contracts, adapters, planner, store and executor ("end-to-end workflow integration using
 * the real contract/adapter and simulated inference") but are NOT actual model inference runs.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getMoldeskPaths, modelInstallDir, type ExecuteRequest } from "@moldesk/runtime";
import { proteinCif } from "../testSupport/interface.js";
import { installFakeModel } from "../testSupport/operation-fixture.js";
import { fakeProvider, writeSequenceOutput } from "../testSupport/run-fixture.js";
import { planWorkflow } from "./compiler.js";
import { getToolHandler } from "./tool-handlers.js";
import {
  cancelWorkflowRun,
  executeWorkflowRun,
  getWorkflowArtifacts,
  getWorkflowStatus,
  resumeWorkflowRun,
  submitWorkflowRun,
} from "./execute.js";
import { createWorkflowApproval, storeWorkflowPlan, WorkflowStore } from "./store.js";

const identity = vi.hoisted(() => ({ version: undefined as string | undefined }));
vi.mock("./implementation-identity.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./implementation-identity.js")>();
  return {
    ...actual,
    currentWorkflowImplementationIdentity: () => {
      const base = actual.currentWorkflowImplementationIdentity();
      return identity.version ? { ...base, version: identity.version } : base;
    },
  };
});

// Pass-through wrapper: the real runModel and generic verification run; a test may corrupt the
// returned child record's files after their identity was recorded.
const modelHook = vi.hoisted(() => ({
  mutate: undefined as undefined | ((result: { record: { outputs: Array<Record<string, unknown>> } }) => void),
}));
vi.mock("../run.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../run.js")>();
  return {
    ...actual,
    runModel: async (...args: Parameters<typeof actual.runModel>) => {
      const result = await actual.runModel(...args);
      modelHook.mutate?.(result as never);
      return result;
    },
  };
});

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");
const PDB = path.join(REPO_ROOT, "packages/visualizer/test/fixtures/1CRN.pdb");
const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  identity.version = undefined;
  modelHook.mutate = undefined;
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function temp(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "moldesk-native-run-")));
  dirs.push(dir);
  return dir;
}
const tempPaths = () => getMoldeskPaths({ MOLDESK_HOME: temp() });

const MPNN = `apiVersion: moldesk.ai/v1alpha2
kind: Workflow
metadata:
  name: native-mpnn
  version: "1"
spec:
  inputs:
    backbone:
      value:
        kind: file
        semantic: structure
        formats: [.pdb]
  execution:
    backend: local
  steps:
    - id: design
      uses: moldesk/model/proteinmpnn@1
      with:
        input: \${inputs.backbone}
      parameters:
        num_seq_per_target: "2"
`;
const TOOLS = `apiVersion: moldesk.ai/v1alpha2
kind: Workflow
metadata:
  name: native-tools
  version: "1"
spec:
  inputs:
    structure:
      value:
        kind: file
        semantic: structure
        formats: [.pdb, .cif]
  execution:
    backend: local
    cache: true
  steps:
    - id: import
      uses: moldesk/import-structure@1
      with:
        file: \${inputs.structure}
    - id: analyze
      uses: moldesk/structure-analysis@1
      needs: [import]
      with:
        structure: \${steps.import.outputs.structure}
`;

function provider(calls: ExecuteRequest[] = []) {
  return fakeProvider(async (request) => {
    calls.push(request);
    writeSequenceOutput(request);
    return { exitCode: 0, stdoutPath: path.join(request.cwd, "stdout.log"), stderrPath: path.join(request.cwd, "stderr.log") };
  });
}

async function submit(paths: ReturnType<typeof tempPaths>, source: string, inputs: Record<string, string>) {
  const planned = await planWorkflow(source, { inputs, paths });
  expect(planned.valid, JSON.stringify(planned.diagnostics)).toBe(true);
  storeWorkflowPlan(source, planned.plan!, { paths });
  const approval = createWorkflowApproval(planned.plan!.planId, { paths });
  const submitted = await submitWorkflowRun(approval.approvalId, { paths });
  return { planned: planned.plan!, approval, submitted };
}

describe("native (v1alpha2) workflow execution", () => {
  it("end-to-end workflow integration of ProteinMPNN with no preset, using the real contract/adapter and simulated inference: plan, approval, submit, execute, status and artifact enumeration", async () => {
    const paths = tempPaths();
    installFakeModel(paths, "proteinmpnn");
    const calls: ExecuteRequest[] = [];
    const { submitted } = await submit(paths, MPNN, { backbone: PDB });
    expect(fs.existsSync(path.join(submitted.runDir, "inputs", "design", "input", "1CRN.pdb"))).toBe(true);

    const summary = await executeWorkflowRun(submitted.runId, { paths, runtimeProvider: provider(calls) });
    expect(summary.status, JSON.stringify(summary.error ?? summary.steps)).toBe("succeeded");
    expect(calls).toHaveLength(1);
    const step = summary.steps[0]!;
    expect(step.outputs).toBeUndefined();
    expect(Object.keys(step.collections!)).toEqual(["sequences"]);
    expect(step.collections!["sequences"]!.items).toEqual([
      expect.objectContaining({ extension: ".fa", relativePath: path.join("steps", "design", "attempt-1", "outputs", "sequences", "0.fa") }),
    ]);
    expect(step.childRunId).toEqual(expect.any(String));

    const artifacts = await getWorkflowArtifacts(submitted.runId, { paths });
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]).toMatchObject({
      outputName: "sequences",
      outputIndex: 0,
      type: "sequence",
      format: ".fa",
      verified: true,
      pruned: false,
    });
    expect(artifacts[0]!.id).toBe(`${submitted.runId}:design.sequences.0`);
    expect(artifacts[0]!.valueDescriptor).toMatchObject({ kind: "file", semantic: "sequence" });

    const status = getWorkflowStatus(submitted.runId, { paths });
    expect(status.steps[0]!.collections!["sequences"]!.items).toHaveLength(1);
    const store = WorkflowStore.open(paths);
    try {
      const outputs = store.latestAttempt(submitted.runId, "design")!.outputs as { schemaVersion: number; parameters: { supplied: Record<string, string> } };
      expect(outputs.schemaVersion).toBe(2);
      expect(outputs.parameters.supplied).toEqual({ num_seq_per_target: "2" });
    } finally {
      store.close();
    }
  }, 30000);

  it("consumes only the managed snapshot: moved originals do not break a resume", async () => {
    const paths = tempPaths();
    installFakeModel(paths, "proteinmpnn");
    const dir = temp();
    const original = path.join(dir, "backbone.pdb");
    fs.copyFileSync(PDB, original);
    const { submitted } = await submit(paths, MPNN, { backbone: original });
    fs.rmSync(dir, { recursive: true, force: true });
    const summary = await resumeWorkflowRun(submitted.runId, { paths, runtimeProvider: provider() });
    expect(summary.status).toBe("succeeded");
  }, 30000);

  it("fails before any provider start when the staged primary is tampered, and reuse never recomputes", async () => {
    const paths = tempPaths();
    installFakeModel(paths, "proteinmpnn");
    const calls: ExecuteRequest[] = [];
    const { submitted } = await submit(paths, MPNN, { backbone: PDB });
    fs.appendFileSync(path.join(submitted.runDir, "inputs", "design", "input", "1CRN.pdb"), "REMARK tampered\n");
    await expect(executeWorkflowRun(submitted.runId, { paths, runtimeProvider: provider(calls) })).rejects.toMatchObject({
      code: "WORKFLOW_INPUT_CHANGED",
    });
    expect(calls).toHaveLength(0);
  }, 30000);

  it("rejects a symlinked staging directory even when the leaf bytes are right", async () => {
    const paths = tempPaths();
    installFakeModel(paths, "proteinmpnn");
    const { submitted } = await submit(paths, MPNN, { backbone: PDB });
    const packageDir = path.join(submitted.runDir, "inputs", "design", "input");
    const moved = `${packageDir}-moved`;
    fs.renameSync(packageDir, moved);
    fs.symlinkSync(moved, packageDir);
    await expect(executeWorkflowRun(submitted.runId, { paths, runtimeProvider: provider() })).rejects.toMatchObject({
      code: expect.stringMatching(/WORKFLOW_INPUT_CHANGED|WORKFLOW_ARTIFACT_/),
    });
  }, 30000);

  it("a changed companion-less input before submit fails without consuming the approval", async () => {
    const paths = tempPaths();
    installFakeModel(paths, "proteinmpnn");
    const dir = temp();
    const original = path.join(dir, "backbone.pdb");
    fs.copyFileSync(PDB, original);
    const planned = await planWorkflow(MPNN, { inputs: { backbone: original }, paths });
    storeWorkflowPlan(MPNN, planned.plan!, { paths });
    const approval = createWorkflowApproval(planned.plan!.planId, { paths });
    fs.appendFileSync(original, "REMARK changed after planning\n");
    await expect(submitWorkflowRun(approval.approvalId, { paths })).rejects.toThrowError(expect.objectContaining({ code: "WORKFLOW_INPUT_CHANGED" }));
    const store = WorkflowStore.open(paths);
    try {
      expect(store.getApproval(approval.approvalId)?.runId).toBeNull();
    } finally {
      store.close();
    }
    expect(fs.existsSync(path.join(paths.runs, "workflows")) ? fs.readdirSync(path.join(paths.runs, "workflows")) : []).toEqual([]);
  }, 30000);

  it("runs CPU tools natively with singleton collections and reuses a verified cache entry", async () => {
    const paths = tempPaths();
    const first = await submit(paths, TOOLS, { structure: PDB });
    const one = await executeWorkflowRun(first.submitted.runId, { paths });
    expect(one.status, JSON.stringify(one.error ?? one.steps)).toBe("succeeded");
    expect(one.steps.map((s) => s.status)).toEqual(["succeeded", "succeeded"]);
    expect(one.steps[1]!.collections!["report"]!.items[0]).toMatchObject({ extension: ".json" });
    expect(one.artifacts.map((a) => [a.outputName, a.outputIndex, a.type])).toEqual([
      ["structure", 0, "structure"],
      ["report", 0, "json"],
    ]);
    const report = JSON.parse(fs.readFileSync(path.join(one.runDir, one.artifacts[1]!.relativePath), "utf8"));
    expect(report.kind).toBe("moldesk.analysis");

    const second = await submit(paths, TOOLS, { structure: PDB });
    const two = await executeWorkflowRun(second.submitted.runId, { paths });
    expect(two.steps.map((s) => s.status)).toEqual(["cached", "cached"]);
    // The cached report names this run's managed input, not the first run's.
    const cachedReport = JSON.parse(fs.readFileSync(path.join(two.runDir, two.artifacts[1]!.relativePath), "utf8"));
    expect(cachedReport.input.path).toContain(second.submitted.runId);
  }, 60000);

  it("keeps a corrupt cache entry from being reused", async () => {
    const paths = tempPaths();
    const first = await submit(paths, TOOLS, { structure: PDB });
    await executeWorkflowRun(first.submitted.runId, { paths });
    const cacheRoot = path.join(paths.cache, "workflows");
    for (const key of fs.readdirSync(cacheRoot)) {
      for (const file of fs.readdirSync(path.join(cacheRoot, key))) fs.appendFileSync(path.join(cacheRoot, key, file), "x");
    }
    const second = await submit(paths, TOOLS, { structure: PDB });
    const summary = await executeWorkflowRun(second.submitted.runId, { paths });
    expect(summary.steps.map((s) => s.status)).toEqual(["succeeded", "succeeded"]);
  }, 60000);
});


const BOLTZ = `apiVersion: moldesk.ai/v1alpha2
kind: Workflow
metadata:
  name: native-boltz
  version: "1"
spec:
  inputs:
    job:
      value:
        kind: file
        semantic: model_input
        formats: [.yaml, .yml, .fasta]
  execution:
    backend: local
  steps:
    - id: predict
      uses: moldesk/model/boltz@1
      with:
        input: \${inputs.job}
`;

describe("native Boltz collections and groups", () => {
  it("keeps every verified item, preserves empty collections and remaps groups to durable references", async () => {
    const paths = tempPaths();
    installFakeModel(paths, "boltz");
    const dir = temp();
    const job = path.join(dir, "job.fasta");
    fs.writeFileSync(job, ">A|protein|\nTTCCPSIVARSNFNVCRLPGTPEAICATYTGCIIIPGATCPGDYAN\n");
    const { submitted } = await submit(paths, BOLTZ, { job });
    const records = ["rec_a", "rec_b"];
    const runtimeProvider = fakeProvider(async (request) => {
      for (const record of records) {
        const out = path.join(request.cwd, "output", "boltz_results_protein", "predictions", record);
        fs.mkdirSync(out, { recursive: true });
        const stem = `${record}_model_0`;
        fs.writeFileSync(path.join(out, `${stem}.cif`), proteinCif());
        fs.writeFileSync(path.join(out, `confidence_${stem}.json`), JSON.stringify({ confidence_score: 0.9 }));
        fs.writeFileSync(path.join(out, `pae_${stem}.npz`), "synthetic");
      }
      return { exitCode: 0, stdoutPath: path.join(request.cwd, "stdout.log"), stderrPath: path.join(request.cwd, "stderr.log") };
    });
    const summary = await executeWorkflowRun(submitted.runId, { paths, runtimeProvider });
    expect(summary.status, JSON.stringify(summary.error ?? summary.steps)).toBe("succeeded");

    const step = summary.steps[0]!;
    const collections = step.collections!;
    expect(collections["structures"]!.items).toHaveLength(2);
    expect(collections["structures"]!.items.map((i) => i.extension)).toEqual([".cif", ".cif"]);
    expect(collections["confidence"]!.items).toHaveLength(2);
    expect(collections["affinity"]!.items).toEqual([]); // declared but not produced: still present
    expect(Object.keys(collections).sort()).toEqual(["affinity", "confidence", "pae", "plddt", "structures"]);

    expect(step.groups!.length).toBeGreaterThan(0);
    for (const group of step.groups!) {
      for (const member of group.members) {
        const item = collections[member.collection]!.items[member.index];
        expect(item, `${group.id}:${member.role}`).toBeDefined();
      }
    }
    // Every produced file has its own artifact row with membership and a unique stable ID.
    const rows = summary.artifacts.filter((a) => a.stepId === "predict");
    expect(rows).toHaveLength(2 + 2 + 2);
    expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
    expect(rows.filter((r) => r.outputName === "structures").map((r) => r.outputIndex)).toEqual([0, 1]);
    const views = await getWorkflowArtifacts(submitted.runId, { paths });
    expect(views.every((view) => view.verified)).toBe(true);
    // Copies live at the deterministic layout and do not point into the child run.
    expect(rows[0]!.relativePath.startsWith(path.join("steps", "predict", "attempt-1", "outputs"))).toBe(true);
  }, 60000);
});

const DIFFDOCK = `apiVersion: moldesk.ai/v1alpha2
kind: Workflow
metadata:
  name: native-diffdock
  version: "1"
spec:
  inputs:
    job:
      value:
        kind: file
        semantic: model_input
        formats: [.json]
  execution:
    backend: local
  steps:
    - id: dock
      uses: moldesk/model/diffdock@1
      with:
        input: \${inputs.job}
`;

function installDiffdockSource(paths: ReturnType<typeof tempPaths>, record: { model: string; modelVersion: string; runtime: { fingerprint: string } }): void {
  const source = path.join(modelInstallDir(record.model, record.modelVersion, record.runtime.fingerprint, { MOLDESK_HOME: paths.home }), "source");
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, "inference.py"), "# fixture\n");
  fs.writeFileSync(
    path.join(source, "default_inference_args.yaml"),
    "actual_steps: 19\nckpt: a.pt\nconfidence_ckpt: b.pt\nconfidence_model_dir: ./workdir/v1.1/confidence_model\nmodel_dir: ./workdir/v1.1/score_model\nsamples_per_complex: 10\ninference_steps: 20\nsigma_schedule: expbeta\n",
  );
}

describe("native DiffDock companion job", () => {
  function jobDir(): string {
    const dir = temp();
    fs.copyFileSync(PDB, path.join(dir, "protein.pdb"));
    fs.writeFileSync(path.join(dir, "ligand.sdf"), "ligand\n  MoleculeDesk\n\n  0  0  0  0  0  0  0  0  0  0999 V2000\nM  END\n$$$$\n");
    // Absolute references to the original locations must never be reopened after staging.
    fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify({ proteinPath: path.join(dir, "protein.pdb"), ligand: { path: "ligand.sdf" } }));
    return dir;
  }
  const dockProvider = (calls: ExecuteRequest[] = []) =>
    fakeProvider(async (request) => {
      calls.push(request);
      const out = path.join(request.cwd, "output", "complex_0");
      fs.mkdirSync(out, { recursive: true });
      const sdf = "pose\n  MoleculeDesk\n\n  1  0  0  0  0  0  0  0  0  0999 V2000\n    0.0000    0.0000    0.0000 C   0  0  0  0  0  0  0  0  0  0  0  0\nM  END\n$$$$\n";
      fs.writeFileSync(path.join(out, "rank1.sdf"), sdf);
      fs.writeFileSync(path.join(out, "rank1_confidence0.90.sdf"), sdf);
      fs.writeFileSync(path.join(out, "rank2_confidence-0.10.sdf"), sdf);
      return { exitCode: 0, stdoutPath: path.join(request.cwd, "stdout.log"), stderrPath: path.join(request.cwd, "stderr.log") };
    });

  it("stages the primary and the frozen companions, runs after the originals are gone, and records them", async () => {
    const paths = tempPaths();
    const record = installFakeModel(paths, "diffdock");
    installDiffdockSource(paths, record);
    const dir = jobDir();
    const { planned, submitted } = await submit(paths, DIFFDOCK, { job: path.join(dir, "job.json") });
    if (planned.schemaVersion !== 3) throw new Error("unreachable");
    expect(planned.companions[0]!.files.map((f) => f.id)).toEqual(["ligand", "protein"]);
    const staged = path.join(submitted.runDir, "inputs", "dock", "input");
    expect(fs.existsSync(path.join(staged, "job.json"))).toBe(true);
    expect(fs.existsSync(path.join(staged, "companions", "protein", "protein.pdb"))).toBe(true);
    expect(fs.existsSync(path.join(staged, "companions", "ligand", "ligand.sdf"))).toBe(true);

    fs.rmSync(dir, { recursive: true, force: true });
    const calls: ExecuteRequest[] = [];
    const summary = await executeWorkflowRun(submitted.runId, { paths, runtimeProvider: dockProvider(calls) });
    expect(summary.status, JSON.stringify(summary.error ?? summary.steps)).toBe("succeeded");
    expect(calls).toHaveLength(1);
    expect(Object.keys(summary.steps[0]!.collections!).sort()).toEqual(["poses_summary", "ranked_poses", "top_pose"]);
  }, 60000);

  it("fails before any provider start when a staged companion is tampered", async () => {
    const paths = tempPaths();
    installFakeModel(paths, "diffdock");
    const dir = jobDir();
    const { submitted } = await submit(paths, DIFFDOCK, { job: path.join(dir, "job.json") });
    fs.appendFileSync(path.join(submitted.runDir, "inputs", "dock", "input", "companions", "ligand", "ligand.sdf"), "$$$$\n");
    const calls: ExecuteRequest[] = [];
    await expect(executeWorkflowRun(submitted.runId, { paths, runtimeProvider: dockProvider(calls) })).rejects.toMatchObject({
      code: "WORKFLOW_INPUT_CHANGED",
    });
    expect(calls).toHaveLength(0);
  }, 60000);

  it("refuses a companion changed after planning without consuming the approval", async () => {
    const paths = tempPaths();
    installFakeModel(paths, "diffdock");
    const dir = jobDir();
    const planned = await planWorkflow(DIFFDOCK, { inputs: { job: path.join(dir, "job.json") }, paths });
    storeWorkflowPlan(DIFFDOCK, planned.plan!, { paths });
    const approval = createWorkflowApproval(planned.plan!.planId, { paths });
    fs.appendFileSync(path.join(dir, "protein.pdb"), "REMARK changed\n");
    await expect(submitWorkflowRun(approval.approvalId, { paths })).rejects.toThrowError(expect.objectContaining({ code: "WORKFLOW_INPUT_CHANGED" }));
    const store = WorkflowStore.open(paths);
    try {
      expect(store.getApproval(approval.approvalId)?.runId).toBeNull();
    } finally {
      store.close();
    }
  }, 60000);
});

describe("native recovery, drift and cancellation", () => {
  const dead = () => ({ id: "dead-owner", pid: 2147483646, host: os.hostname() });

  it("keeps an unresolved in-flight model attempt blocked, without starting a provider", async () => {
    const paths = tempPaths();
    installFakeModel(paths, "proteinmpnn");
    const { submitted } = await submit(paths, MPNN, { backbone: PDB });
    const store = WorkflowStore.open(paths);
    try {
      store.acquireRun(submitted.runId, dead());
      store.beginAttempt(store.latestAttempt(submitted.runId, "design")!.attemptId, dead());
    } finally {
      store.close();
    }
    const calls: ExecuteRequest[] = [];
    await expect(executeWorkflowRun(submitted.runId, { paths, runtimeProvider: provider(calls) })).rejects.toMatchObject({
      code: "WORKFLOW_MODEL_ATTEMPT_UNRESOLVED",
    });
    expect(calls).toHaveLength(0);
  }, 30000);

  it("closes and restarts an interrupted restartable CPU attempt as a fresh attempt", async () => {
    const paths = tempPaths();
    const { submitted } = await submit(paths, TOOLS, { structure: PDB });
    const store = WorkflowStore.open(paths);
    try {
      store.acquireRun(submitted.runId, dead());
      store.beginAttempt(store.latestAttempt(submitted.runId, "import")!.attemptId, dead());
    } finally {
      store.close();
    }
    const summary = await executeWorkflowRun(submitted.runId, { paths });
    expect(summary.status).toBe("succeeded");
    expect(summary.steps.find((step) => step.id === "import")!.attempt).toBe(2);
  }, 30000);

  it("refuses a drifted implementation before submit consumes the approval and before resume reuses anything", async () => {
    const paths = tempPaths();
    installFakeModel(paths, "proteinmpnn");
    const planned = await planWorkflow(MPNN, { inputs: { backbone: PDB }, paths });
    storeWorkflowPlan(MPNN, planned.plan!, { paths });
    const approval = createWorkflowApproval(planned.plan!.planId, { paths });
    identity.version = "9.9.9";
    await expect(submitWorkflowRun(approval.approvalId, { paths })).rejects.toThrowError(
      expect.objectContaining({ code: "WORKFLOW_OPERATION_CONTRACT_MISMATCH" }),
    );
    const store = WorkflowStore.open(paths);
    try {
      expect(store.getApproval(approval.approvalId)?.runId).toBeNull();
    } finally {
      store.close();
    }

    identity.version = undefined;
    const submitted = await submitWorkflowRun(approval.approvalId, { paths });
    identity.version = "9.9.9";
    const calls: ExecuteRequest[] = [];
    await expect(executeWorkflowRun(submitted.runId, { paths, runtimeProvider: provider(calls) })).rejects.toMatchObject({
      code: "WORKFLOW_OPERATION_CONTRACT_MISMATCH",
    });
    expect(calls).toHaveLength(0);
  }, 30000);

  it("publishes nothing when the run is cancelled while the model runs", async () => {
    const paths = tempPaths();
    installFakeModel(paths, "proteinmpnn");
    const { submitted } = await submit(paths, MPNN, { backbone: PDB });
    const runtimeProvider = fakeProvider(async (request) => {
      writeSequenceOutput(request);
      cancelWorkflowRun(submitted.runId, { paths });
      return { exitCode: 0, stdoutPath: path.join(request.cwd, "stdout.log"), stderrPath: path.join(request.cwd, "stderr.log") };
    });
    const summary = await executeWorkflowRun(submitted.runId, { paths, runtimeProvider });
    expect(summary.status).toBe("cancelled");
    expect(summary.artifacts).toEqual([]);
    expect(summary.steps[0]!.collections).toBeUndefined();
  }, 30000);
});

describe("native Boltz publication integrity (real contract/adapter, controlled provider)", () => {
  it("fails without publishing anything when a recorded sidecar is corrupted before acceptance", async () => {
    const paths = tempPaths();
    installFakeModel(paths, "boltz");
    const dir = temp();
    const job = path.join(dir, "job.fasta");
    fs.writeFileSync(job, ">A|protein|\nTTCCPSIVARSNFNVCRLPGTPEAICATYTGCIIIPGATCPGDYAN\n");
    const { submitted } = await submit(paths, BOLTZ, { job });
    modelHook.mutate = (result) => {
      const sidecar = result.record.outputs.find((output) => output["id"] === "confidence")!;
      fs.writeFileSync(sidecar["path"] as string, "corrupted");
    };
    const runtimeProvider = fakeProvider(async (request) => {
      const out = path.join(request.cwd, "output", "boltz_results_protein", "predictions", "rec");
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, "rec_model_0.cif"), proteinCif());
      fs.writeFileSync(path.join(out, "confidence_rec_model_0.json"), JSON.stringify({ confidence_score: 0.9 }));
      fs.writeFileSync(path.join(out, "pae_rec_model_0.npz"), "synthetic");
      return { exitCode: 0, stdoutPath: path.join(request.cwd, "stdout.log"), stderrPath: path.join(request.cwd, "stderr.log") };
    });
    const summary = await executeWorkflowRun(submitted.runId, { paths, runtimeProvider });
    const predict = summary.steps[0]!;
    expect(summary.status).toBe("failed");
    expect(predict.status).toBe("failed");
    expect(predict.error, "step error").toMatchObject({ code: "WORKFLOW_MODEL_OUTPUT_INVALID" });
    expect(predict.collections).toBeUndefined();
    expect(summary.artifacts).toEqual([]);
    expect((await getWorkflowArtifacts(submitted.runId, { paths }))).toEqual([]);
    // The failed child stays inspectable.
    expect(predict.childRunId).toEqual(expect.any(String));
    expect(fs.existsSync(path.join(paths.runs, predict.childRunId!, "run.json"))).toBe(true);
    // Nothing was copied into the attempt's output area either.
    expect(fs.existsSync(path.join(submitted.runDir, "steps", "predict", "attempt-1", "outputs", "structures", "0.cif"))).toBe(false);
  }, 60000);
});

describe("native CPU-tool output confinement and cache-hit cancellation", () => {
  type Paths = ReturnType<typeof tempPaths>;
  const listing = (dir: string): string[] => fs.readdirSync(dir, { recursive: true }).map(String).sort();

  /** An external directory holding one sentinel that must never change or gain siblings. */
  function externalTarget(): { dir: string; snapshot: () => { files: string[]; sentinel: string } } {
    const dir = temp();
    fs.writeFileSync(path.join(dir, "sentinel.txt"), "untouched");
    return { dir, snapshot: () => ({ files: listing(dir), sentinel: fs.readFileSync(path.join(dir, "sentinel.txt"), "utf8") }) };
  }

  const sabotage: Record<string, (runDir: string, external: string) => void> = {
    "the attempt directory is an external symlink": (runDir, ext) => {
      fs.mkdirSync(path.join(runDir, "steps", "import"), { recursive: true });
      fs.symlinkSync(ext, path.join(runDir, "steps", "import", "attempt-1"));
    },
    "an ancestor directory is an external symlink": (runDir, ext) => {
      fs.mkdirSync(path.join(runDir, "steps"), { recursive: true });
      fs.symlinkSync(ext, path.join(runDir, "steps", "import"));
    },
    "the steps directory is an external symlink": (runDir, ext) => {
      fs.symlinkSync(ext, path.join(runDir, "steps"));
    },
    "the outputs directory is an external symlink": (runDir, ext) => {
      fs.mkdirSync(path.join(runDir, "steps", "import", "attempt-1"), { recursive: true });
      fs.symlinkSync(ext, path.join(runDir, "steps", "import", "attempt-1", "outputs"));
    },
    "a collection directory is an external symlink": (runDir, ext) => {
      fs.mkdirSync(path.join(runDir, "steps", "import", "attempt-1", "outputs"), { recursive: true });
      fs.symlinkSync(ext, path.join(runDir, "steps", "import", "attempt-1", "outputs", "structure"));
    },
    "the attempt directory is a symlink to another directory inside the run": (runDir) => {
      fs.mkdirSync(path.join(runDir, "steps", "import"), { recursive: true });
      fs.mkdirSync(path.join(runDir, "elsewhere"));
      fs.symlinkSync(path.join(runDir, "elsewhere"), path.join(runDir, "steps", "import", "attempt-1"));
    },
  };

  for (const [name, plant] of Object.entries(sabotage)) {
    it(`fresh CPU execution refuses when ${name}, writing nothing outside and publishing nothing`, async () => {
      const paths = tempPaths();
      const { submitted } = await submit(paths, TOOLS, { structure: PDB });
      const external = externalTarget();
      const before = external.snapshot();
      plant(submitted.runDir, external.dir);
      const summary = await executeWorkflowRun(submitted.runId, { paths });
      expect(summary.status).not.toBe("succeeded");
      expect(summary.steps.find((step) => step.id === "import")!.status).toBe("failed");
      expect(summary.steps.find((step) => step.id === "import")!.error?.code).toBe("WORKFLOW_ARTIFACT_OUTSIDE_RUN");
      expect(summary.steps.find((step) => step.id === "analyze")!.status).toBe("skipped");
      expect(summary.artifacts).toEqual([]);
      expect(external.snapshot()).toEqual(before);
    }, 30000);
  }

  it("structure-analysis cannot write its report.json (or anything) through a symlinked attempt directory", async () => {
    const paths = tempPaths();
    const { submitted } = await submit(paths, TOOLS, { structure: PDB });
    const external = externalTarget();
    const before = external.snapshot();
    fs.mkdirSync(path.join(submitted.runDir, "steps", "analyze"), { recursive: true });
    fs.symlinkSync(external.dir, path.join(submitted.runDir, "steps", "analyze", "attempt-1"));
    const summary = await executeWorkflowRun(submitted.runId, { paths });
    expect(summary.steps.find((step) => step.id === "import")!.status).toBe("succeeded");
    expect(summary.steps.find((step) => step.id === "analyze")!.status).toBe("failed");
    expect(summary.status).toBe("failed");
    expect(external.snapshot()).toEqual(before);
    expect(summary.artifacts.map((a) => a.stepId)).toEqual(["import"]); // only the earlier, clean step
  }, 30000);

  it("cache-hit materialization refuses the same symlinks and leaves the external directory and cache intact", async () => {
    const paths = tempPaths();
    const warm = await submit(paths, TOOLS, { structure: PDB });
    expect((await executeWorkflowRun(warm.submitted.runId, { paths })).status).toBe("succeeded");
    for (const [name, plant] of Object.entries(sabotage)) {
      const next = await submit(paths, TOOLS, { structure: PDB });
      const external = externalTarget();
      const before = external.snapshot();
      plant(next.submitted.runDir, external.dir);
      const summary = await executeWorkflowRun(next.submitted.runId, { paths });
      expect(summary.status, name).not.toBe("succeeded");
      expect(summary.steps.find((step) => step.id === "import")!.status, name).toBe("failed");
      expect(summary.artifacts, name).toEqual([]);
      expect(external.snapshot(), name).toEqual(before);
    }
    // The analysis rematerialization (written before the final copy) is confined too.
    const next = await submit(paths, TOOLS, { structure: PDB });
    const external = externalTarget();
    const before = external.snapshot();
    fs.mkdirSync(path.join(next.submitted.runDir, "steps", "analyze"), { recursive: true });
    fs.symlinkSync(external.dir, path.join(next.submitted.runDir, "steps", "analyze", "attempt-1"));
    const summary = await executeWorkflowRun(next.submitted.runId, { paths });
    expect(summary.steps.find((step) => step.id === "analyze")!.status).toBe("failed");
    expect(external.snapshot()).toEqual(before);
    // An untouched run after all of this still reuses the cache.
    const clean = await submit(paths, TOOLS, { structure: PDB });
    expect((await executeWorkflowRun(clean.submitted.runId, { paths })).steps.map((s) => s.status)).toEqual(["cached", "cached"]);
  }, 120000);

  it("still runs with ordinary directories, including an OS-aliased temporary home (/var or /tmp)", async () => {
    const aliased = fs.mkdtempSync(path.join(os.tmpdir(), "moldesk-alias-")); // deliberately not realpath'd
    dirs.push(aliased);
    const paths = getMoldeskPaths({ MOLDESK_HOME: aliased });
    const { submitted } = await submit(paths, TOOLS, { structure: PDB });
    const summary = await executeWorkflowRun(submitted.runId, { paths });
    expect(summary.status, JSON.stringify(summary.error ?? summary.steps)).toBe("succeeded");
    expect(summary.artifacts).toHaveLength(2);
    expect((await getWorkflowArtifacts(submitted.runId, { paths })).every((view) => view.verified)).toBe(true);
  }, 30000);

  // --- cancellation immediately before cache-hit publication ---------------------------------

  async function warmed() {
    const paths = tempPaths();
    const first = await submit(paths, TOOLS, { structure: PDB });
    expect((await executeWorkflowRun(first.submitted.runId, { paths })).status).toBe("succeeded");
    const second = await submit(paths, TOOLS, { structure: PDB });
    return { paths, second };
  }

  function expectNothingPublished(summary: Awaited<ReturnType<typeof executeWorkflowRun>>, paths: Paths, runId: string): void {
    expect(summary.status).toBe("cancelled");
    expect(summary.steps.find((step) => step.id === "import")!.status).toBe("cancelled");
    expect(summary.steps.find((step) => step.id === "analyze")!.status).toBe("skipped");
    expect(summary.artifacts).toEqual([]);
    expect(summary.steps.every((step) => step.collections === undefined)).toBe(true);
    const store = WorkflowStore.open(paths);
    try {
      expect(store.latestAttempt(runId, "import")).toMatchObject({ status: "cancelled", outputs: null });
      expect(store.listArtifacts(runId)).toEqual([]);
    } finally {
      store.close();
    }
  }

  it("an abort during cached-file copying cancels the attempt and publishes nothing", async () => {
    const { paths, second } = await warmed();
    const controller = new AbortController();
    const original = fs.copyFileSync.bind(fs);
    vi.spyOn(fs, "copyFileSync").mockImplementation(((src: fs.PathLike, dest: fs.PathLike, mode?: number) => {
      if (String(dest).includes(second.submitted.runId) && String(dest).includes(`${path.sep}outputs${path.sep}`)) controller.abort();
      return original(src, dest, mode);
    }) as typeof fs.copyFileSync);
    const analyze = vi.spyOn(getToolHandler("structure-analysis"), "run");
    const summary = await executeWorkflowRun(second.submitted.runId, { paths, signal: controller.signal });
    expectNothingPublished(summary, paths, second.submitted.runId);
    expect(analyze).not.toHaveBeenCalled();
  }, 60000);

  it("a durable cancellation request during cache materialization prevents publication", async () => {
    const { paths, second } = await warmed();
    const original = fs.copyFileSync.bind(fs);
    let requested = false;
    vi.spyOn(fs, "copyFileSync").mockImplementation(((src: fs.PathLike, dest: fs.PathLike, mode?: number) => {
      if (!requested && String(dest).includes(second.submitted.runId) && String(dest).includes(`${path.sep}outputs${path.sep}`)) {
        requested = true;
        cancelWorkflowRun(second.submitted.runId, { paths });
      }
      return original(src, dest, mode);
    }) as typeof fs.copyFileSync);
    const analyze = vi.spyOn(getToolHandler("structure-analysis"), "run");
    const summary = await executeWorkflowRun(second.submitted.runId, { paths });
    expect(requested).toBe(true);
    expectNothingPublished(summary, paths, second.submitted.runId);
    expect(analyze).not.toHaveBeenCalled();
  }, 60000);

  it("a cancellation during a failed cache lookup never falls through to recomputation", async () => {
    const { paths, second } = await warmed();
    // Corrupt every cached file so the lookup is a miss, then cancel while it is being looked up.
    const cacheRoot = path.join(paths.cache, "workflows");
    for (const key of fs.readdirSync(cacheRoot)) {
      for (const file of fs.readdirSync(path.join(cacheRoot, key))) fs.appendFileSync(path.join(cacheRoot, key, file), "x");
    }
    const controller = new AbortController();
    const getCache = WorkflowStore.prototype.getCache;
    vi.spyOn(WorkflowStore.prototype, "getCache").mockImplementation(function (this: WorkflowStore, key: string) {
      controller.abort();
      return getCache.call(this, key);
    });
    const importRun = vi.spyOn(getToolHandler("import-structure"), "run");
    const analyzeRun = vi.spyOn(getToolHandler("structure-analysis"), "run");
    const summary = await executeWorkflowRun(second.submitted.runId, { paths, signal: controller.signal });
    expectNothingPublished(summary, paths, second.submitted.runId);
    expect(importRun).not.toHaveBeenCalled();
    expect(analyzeRun).not.toHaveBeenCalled();
  }, 60000);

  it("ordinary cache hits and corrupt-cache recomputation still work", async () => {
    const { paths, second } = await warmed();
    expect((await executeWorkflowRun(second.submitted.runId, { paths })).steps.map((s) => s.status)).toEqual(["cached", "cached"]);
  }, 60000);
});
