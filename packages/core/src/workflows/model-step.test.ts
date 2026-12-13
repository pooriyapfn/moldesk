import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelAdapterDefinition, ModelOperationPreset } from "@moldesk/adapters";
import type { ExecuteRequest } from "@moldesk/runtime";
import { MoldeskError } from "../errors.js";
import { createOperationRegistry } from "../operations/registry.js";
import { installFakeBoltz, scriptedRunModel, sha256Of, type ScriptedChildOptions } from "../testSupport/operation-fixture.js";
import { fakeProvider, homes, tempPaths } from "../testSupport/run-fixture.js";
import { syntheticManifest, syntheticMetadata, throwingAdapter } from "../operations/testSupport.js";
import { resolveWorkflowModelRequirement, type WorkflowModelRequirement, type WorkflowPlanStep } from "./compiler.js";
import type { WorkflowStageInput } from "./execute.js";
import { executeWorkflowModelStep, getWorkflowExecutionPolicies, type WorkflowModelStepDeps } from "./model-step.js";
import { createWorkflowOperationCatalog, type WorkflowOperation } from "./operations.js";

const SEQUENCE = "TTCCPSIVARSNFNVCRLPGTPEAICATYTGCIIIPGATCPGDYAN";
const scratch: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

interface Layout {
  runDir: string;
  attemptDir: string;
  bindings: Record<string, WorkflowStageInput>;
  sequenceFile: string;
}

function layout(sequence = SEQUENCE): Layout {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "moldesk model step "));
  scratch.push(runDir);
  const attemptDir = path.join(runDir, "steps", "predict", "attempt-1");
  fs.mkdirSync(attemptDir, { recursive: true });
  fs.mkdirSync(path.join(runDir, "inputs"));
  const sequenceFile = path.join(runDir, "inputs", "sequence.txt");
  fs.writeFileSync(sequenceFile, sequence);
  return {
    runDir,
    attemptDir,
    sequenceFile,
    bindings: {
      sequence: {
        type: "protein_sequence",
        relativePath: "inputs/sequence.txt",
        sha256: sha256Of(sequence),
        sizeBytes: Buffer.byteLength(sequence),
        value: sequence,
      },
    },
  };
}

const step = (uses: string): WorkflowPlanStep => ({
  id: "predict",
  uses: uses as WorkflowPlanStep["uses"],
  operationVersion: 1,
  needs: [],
  bindings: [{ input: "sequence", type: "protein_sequence", source: { kind: "input", name: "sequence" } }],
  outputs: [{ name: "structure", type: "protein_structure" }],
});

const codeOf = async (promise: Promise<unknown>): Promise<MoldeskError> => {
  try {
    await promise;
  } catch (error) {
    return error as MoldeskError;
  }
  throw new Error("expected rejection");
};

describe("executeWorkflowModelStep with real Boltz", () => {
  let paths: ReturnType<typeof tempPaths>;
  let requirement: WorkflowModelRequirement;
  beforeEach(() => {
    paths = tempPaths();
    installFakeBoltz(paths);
    requirement = resolveWorkflowModelRequirement("boltz", paths).requirement!;
  });

  const provider = (behavior: (request: ExecuteRequest) => void = writeOutputs) =>
    fakeProvider(async (request) => {
      behavior(request);
      return { exitCode: 0, stdoutPath: path.join(request.cwd, "stdout.log"), stderrPath: path.join(request.cwd, "stderr.log") };
    });

  function writeOutputs(request: ExecuteRequest, indices = [0]): void {
    const dir = path.join(request.cwd, "output", "boltz_results_protein", "predictions", "rec");
    fs.mkdirSync(dir, { recursive: true });
    for (const i of indices) {
      fs.writeFileSync(path.join(dir, `rec_model_${i}.cif`), `data_${i}\n`);
      fs.writeFileSync(path.join(dir, `confidence_rec_model_${i}.json`), "{}");
      fs.writeFileSync(path.join(dir, `pae_rec_model_${i}.npz`), "pae");
    }
  }

  it("prepares protein.yaml from the verified staged sequence and publishes the legacy structure output", async () => {
    const l = layout();
    let args: string[] = [];
    let job = "";
    const childIds: string[] = [];
    const out = await executeWorkflowModelStep(
      { step: step("moldesk/boltz@1"), requirement, runDir: l.runDir, attemptDir: l.attemptDir, bindings: l.bindings },
      {
        paths,
        runtimeProvider: provider((request) => {
          args = request.args;
          job = fs.readFileSync(request.args[1]!, "utf8");
          writeOutputs(request);
        }),
      },
      (id) => childIds.push(id),
    );
    expect(job).toBe(`${JSON.stringify({ version: 1, sequences: [{ protein: { id: "A", sequence: SEQUENCE, msa: "empty" } }] }, null, 2)}\n`);
    expect(fs.readFileSync(path.join(l.attemptDir, "job", "protein.yaml"), "utf8")).toBe(job);
    expect(args).toEqual(expect.arrayContaining(["--diffusion_samples", "1"]));
    expect(Object.keys(out.outputs)).toEqual(["structure"]);
    expect(out.outputs["structure"]).toMatchObject({
      type: "protein_structure",
      format: "mmcif",
      relativePath: path.join("steps", "predict", "attempt-1", "structure.cif"),
      sha256: sha256Of("data_0\n"),
      sizeBytes: 7,
    });
    expect(fs.readFileSync(path.join(l.runDir, out.outputs["structure"]!.relativePath), "utf8")).toBe("data_0\n");
    expect(childIds).toEqual([out.childRunId]);
    expect(out.fingerprints).toMatchObject({
      installationFingerprint: expect.any(String),
      manifestSha256: expect.any(String),
      operationContractSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });

  it("passes the plan's installation expectation through and maps a mismatch", async () => {
    const l = layout();
    const error = await codeOf(
      executeWorkflowModelStep(
        { step: step("moldesk/boltz@1"), requirement: { ...requirement, environmentFingerprint: "stale" }, runDir: l.runDir, attemptDir: l.attemptDir, bindings: l.bindings },
        { paths, runtimeProvider: provider() },
        () => undefined,
      ),
    );
    expect(error.code).toBe("WORKFLOW_MODEL_INSTALLATION_MISMATCH");
  });

  it("does not depend on any original external sequence file and verifies the staged one", async () => {
    const l = layout();
    // The binding's recorded identity is the only authority: replacing the staged file is detected.
    fs.writeFileSync(l.sequenceFile, "AAAA");
    const damaged = await codeOf(
      executeWorkflowModelStep({ step: step("moldesk/boltz@1"), requirement, runDir: l.runDir, attemptDir: l.attemptDir, bindings: l.bindings }, { paths, runtimeProvider: provider() }, () => undefined),
    );
    expect(damaged.code).toBe("WORKFLOW_ARTIFACT_DAMAGED");
    expect(fs.existsSync(path.join(l.attemptDir, "job"))).toBe(false);
  });

  it("rejects a conflicting staged scalar value and a binding outside the run directory", async () => {
    const l = layout();
    const conflicting = { sequence: { ...l.bindings["sequence"]!, value: "OTHER" } };
    expect((await codeOf(executeWorkflowModelStep({ step: step("moldesk/boltz@1"), requirement, runDir: l.runDir, attemptDir: l.attemptDir, bindings: conflicting }, { paths }, () => undefined))).code).toBe("WORKFLOW_INPUT_CHANGED");
    const escaping = { sequence: { ...l.bindings["sequence"]!, relativePath: "../outside.txt" } };
    expect((await codeOf(executeWorkflowModelStep({ step: step("moldesk/boltz@1"), requirement, runDir: l.runDir, attemptDir: l.attemptDir, bindings: escaping }, { paths }, () => undefined))).code).toBe("WORKFLOW_ARTIFACT_OUTSIDE_RUN");
  });

  it("rejects a missing required binding and a run with several structures", async () => {
    const l = layout();
    expect((await codeOf(executeWorkflowModelStep({ step: step("moldesk/boltz@1"), requirement, runDir: l.runDir, attemptDir: l.attemptDir, bindings: {} }, { paths }, () => undefined))).code).toBe("WORKFLOW_MISSING_OUTPUT");
    const many = await codeOf(
      executeWorkflowModelStep({ step: step("moldesk/boltz@1"), requirement, runDir: l.runDir, attemptDir: l.attemptDir, bindings: l.bindings }, { paths, runtimeProvider: provider((request) => writeOutputs(request, [0, 1])) }, () => undefined),
    );
    expect(many.code).toBe("WORKFLOW_MODEL_OUTPUT_INVALID");
    expect(many.message).toContain("exactly one");
    expect(fs.existsSync(path.join(l.attemptDir, "structure.cif"))).toBe(false);
  });

  it("does not publish a new operation when an unselected sidecar is corrupted", async () => {
    const l = layout();
    const error = await codeOf(
      executeWorkflowModelStep({ step: step("moldesk/boltz@1"), requirement, runDir: l.runDir, attemptDir: l.attemptDir, bindings: l.bindings }, {
        paths,
        runtimeProvider: provider((request) => {
          writeOutputs(request);
        }),
      }, () => undefined, {
        // Corrupt a sidecar after the child recorded its hash and before the runner verifies it.
        runModel: async (...args) => {
          const { runModel } = await import("../run.js");
          const result = await runModel(...args);
          const sidecar = result.record.outputs.find((o) => o.id === "confidence")!;
          fs.writeFileSync(sidecar.path, "corrupted");
          return result;
        },
      }),
    );
    expect(error.code).toBe("WORKFLOW_MODEL_OUTPUT_INVALID");
    expect(fs.existsSync(path.join(l.attemptDir, "structure.cif"))).toBe(false);
  });

  it("surfaces an owner-loss callback failure unchanged and never launches inference", async () => {
    const l = layout();
    const lost = new MoldeskError({ code: "WORKFLOW_OWNER_LOST", message: "lost", remediation: "none" });
    let launched = false;
    const error = await codeOf(
      executeWorkflowModelStep({ step: step("moldesk/boltz@1"), requirement, runDir: l.runDir, attemptDir: l.attemptDir, bindings: l.bindings }, {
        paths,
        runtimeProvider: provider(() => {
          launched = true;
        }),
      }, () => {
        throw lost;
      }),
    );
    expect(error).toBe(lost);
    expect(launched).toBe(false);
  });

  it("is cancelled before writing anything when the signal is already aborted", async () => {
    const l = layout();
    const controller = new AbortController();
    controller.abort();
    const error = await codeOf(executeWorkflowModelStep({ step: step("moldesk/boltz@1"), requirement, runDir: l.runDir, attemptDir: l.attemptDir, bindings: l.bindings }, { paths, signal: controller.signal }, () => undefined));
    expect(error.code).toBe("WORKFLOW_RUN_CANCELLED");
    expect(fs.existsSync(path.join(l.attemptDir, "job"))).toBe(false);
  });

  it("writes nothing to the workflow database", async () => {
    const l = layout();
    await executeWorkflowModelStep({ step: step("moldesk/boltz@1"), requirement, runDir: l.runDir, attemptDir: l.attemptDir, bindings: l.bindings }, { paths, runtimeProvider: provider() }, () => undefined);
    const stateFiles = fs.existsSync(paths.state) ? fs.readdirSync(paths.state) : [];
    expect(stateFiles.filter((name) => /workflow|sqlite|\.db/i.test(name))).toEqual([]);
  });
});

describe("executeWorkflowModelStep with a synthetic adapter-owned preset", () => {
  const manifest = syntheticManifest("synthetic");
  const uses = "moldesk/synthetic@1";
  const declaration: WorkflowOperation = {
    uses,
    summary: "Synthetic.",
    backend: "local",
    inputs: [{ name: "sequence", type: "protein_sequence", required: true }],
    outputs: [{ name: "structure", type: "protein_structure" }],
    requirements: { model: "synthetic" },
  };
  const requirement: WorkflowModelRequirement = {
    name: "synthetic",
    modelVersion: manifest.modelVersion,
    adapterVersion: manifest.adapterVersion,
    manifestSha256: "a".repeat(64),
    installationId: "installation-synthetic",
    runtime: { kind: "python", fingerprint: "python-fp" },
    environmentFingerprint: "environment-synthetic",
    assets: [],
  };
  let paths: ReturnType<typeof tempPaths>;
  let preset: ModelOperationPreset;
  let adapter: ModelAdapterDefinition;
  let prepared: { fileName: unknown; contents: unknown };

  const makeAdapter = (presets: ModelOperationPreset[]) =>
    throwingAdapter("synthetic", syntheticMetadata("synthetic"), { operationRuntime: { presets } });
  const deps = (overrides: Partial<ScriptedChildOptions> = {}, extra: Partial<WorkflowModelStepDeps> = {}): WorkflowModelStepDeps => ({
    getWorkflowOperation: () => declaration,
    // The registry is built from a valid adapter; individual tests may hand the bridge a broken lookup.
    registry: createOperationRegistry({ manifests: [manifest], adapters: { synthetic: throwingAdapter("synthetic", syntheticMetadata("synthetic")) }, tools: [] }),
    getAdapter: () => adapter,
    runModel: scriptedRunModel({
      paths,
      model: "synthetic",
      modelVersion: manifest.modelVersion,
      adapterVersion: manifest.adapterVersion,
      installationFingerprint: "python-fp",
      manifestSha256: "a".repeat(64),
      outputs: [
        { id: "report", relativePath: "report.json", contents: "{}\n" },
        { id: "models", relativePath: "m/only.cif", contents: "data_only\n" },
      ],
      ...overrides,
    }),
    ...extra,
  });
  const execute = (l: Layout, options: Parameters<typeof executeWorkflowModelStep>[1] = {}, d: WorkflowModelStepDeps = deps(), req = requirement, callback: (id: string) => void = () => undefined) =>
    executeWorkflowModelStep({ step: step(uses), requirement: req, runDir: l.runDir, attemptDir: l.attemptDir, bindings: l.bindings }, { paths, ...options }, callback, d);

  beforeEach(() => {
    paths = tempPaths();
    prepared = { fileName: "job.pdb", contents: "ATOM\n" };
    preset = {
      id: uses,
      inputs: [{ name: "sequence", value: { kind: "value", semantic: "protein_sequence" }, required: true }],
      parameters: { level: "4" },
      projections: [{ name: "structure", collection: "models", format: ".cif" }],
      prepareInput: () => prepared as never,
    };
    adapter = makeAdapter([preset]);
  });

  it("runs through the same bridge with no Boltz literal", async () => {
    const l = layout("MKV");
    const out = await execute(l);
    expect(out.outputs["structure"]).toMatchObject({ type: "protein_structure", format: "mmcif", sha256: sha256Of("data_only\n") });
    expect(fs.readFileSync(path.join(l.attemptDir, "job", "job.pdb"), "utf8")).toBe("ATOM\n");
    expect(out.fingerprints?.["operationContractSha256"]).toMatch(/^[0-9a-f]{64}$/);
  });

  it("passes the preset's fixed parameters and the plan's installation identity to the runner", async () => {
    const l = layout("MKV");
    const calls: Array<[string, string, Record<string, unknown>]> = [];
    const inner = deps().runModel!;
    await execute(l, {}, deps({}, {
      runModel: async (model, file, options) => {
        calls.push([model, file, options as Record<string, unknown>]);
        return inner(model, file, options);
      },
    }));
    expect(calls).toHaveLength(1);
    expect(calls[0]![2]).toMatchObject({
      params: { level: "4" },
      expectedInstallation: { installationId: "installation-synthetic", manifestSha256: "a".repeat(64), runtimeFingerprint: "python-fp", environmentFingerprint: "environment-synthetic" },
    });
  });

  it("parses a declared inline JSON input into plain data before preparation", async () => {
    const l = layout('{"a":[1,2,{"b":null}]}');
    l.bindings["sequence"] = { ...l.bindings["sequence"]!, type: "json" };
    const seen: unknown[] = [];
    preset = { ...preset, inputs: [{ name: "sequence", value: { kind: "value", semantic: "json" }, required: true }], prepareInput: (values) => (seen.push(values["sequence"]), prepared as never) };
    adapter = makeAdapter([preset]);
    const asJson = { ...declaration, inputs: [{ name: "sequence", type: "json" as const, required: true }] };
    await execute(l, {}, deps({}, { getWorkflowOperation: () => asJson }));
    expect(seen).toEqual([{ a: [1, 2, { b: null }] }]);
    // Invalid JSON is rejected rather than passed through as text.
    const bad = layout("not json");
    bad.bindings["sequence"] = { ...bad.bindings["sequence"]!, type: "json" };
    expect((await codeOf(execute(bad, {}, deps({}, { getWorkflowOperation: () => asJson })))).code).toBe("WORKFLOW_MODEL_BINDING_INVALID");
  });

  describe("binding failures happen before any child execution", () => {
    const runner = vi.fn();
    const expectBinding = async (d: WorkflowModelStepDeps, req = requirement) => {
      runner.mockClear();
      const l = layout("MKV");
      const error = await codeOf(execute(l, {}, { ...d, runModel: runner as never }, req));
      expect(error.code).toBe("WORKFLOW_MODEL_BINDING_INVALID");
      expect(runner).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(l.attemptDir, "job"))).toBe(false);
    };

    it("missing preset", async () => {
      adapter = makeAdapter([]);
      await expectBinding(deps());
    });
    it("ambiguous preset", async () => {
      adapter = makeAdapter([preset, { ...preset }]);
      await expectBinding(deps());
    });
    it("plan requirement naming another model", async () => {
      await expectBinding(deps(), { ...requirement, name: "other" });
    });
    it("operation without a declared model", async () => {
      await expectBinding(deps({}, { getWorkflowOperation: () => ({ ...declaration, requirements: {} }) }));
    });
    it("preset ports that disagree with the operation", async () => {
      adapter = makeAdapter([{ ...preset, inputs: [{ ...preset.inputs[0]!, name: "other" }] }]);
      await expectBinding(deps());
      adapter = makeAdapter([{ ...preset, projections: [{ ...preset.projections[0]!, name: "other" }] }]);
      await expectBinding(deps());
    });
    it("unsupported projection: unknown collection, undeclared format, or an unsupported output type", async () => {
      adapter = makeAdapter([{ ...preset, projections: [{ name: "structure", collection: "nope", format: ".cif" }] }]);
      await expectBinding(deps());
      adapter = makeAdapter([{ ...preset, projections: [{ name: "structure", collection: "models", format: ".pdb" }] }]);
      await expectBinding(deps());
      adapter = makeAdapter([preset]);
      await expectBinding(deps({}, { getWorkflowOperation: () => ({ ...declaration, outputs: [{ name: "structure", type: "protein_sequence" }] }) }));
    });
    it("a file input in the preset", async () => {
      adapter = makeAdapter([{ ...preset, inputs: [{ name: "sequence", value: { kind: "file", semantic: "structure", formats: [".pdb"] }, required: true }] }]);
      await expectBinding(deps());
    });
    it.each([
      ["a path traversal", "../x.pdb"],
      ["a slash", "a/b.pdb"],
      ["a backslash", "a\\b.pdb"],
      ["a NUL", "a\0.pdb"],
      ["a drive prefix", "C:\\x.pdb"],
      ["an empty name", ""],
      ["a leading dot", ".pdb"],
      ["an unsupported extension", "job.txt"],
      ["dot traversal inside", "a..b.pdb"],
    ])("an adapter-prepared name with %s", async (_name, fileName) => {
      prepared = { fileName, contents: "ATOM\n" };
      await expectBinding(deps());
    });
    it("non-string or empty prepared contents", async () => {
      prepared = { fileName: "job.pdb", contents: "" };
      await expectBinding(deps());
      prepared = { fileName: "job.pdb", contents: 5 };
      await expectBinding(deps());
    });
  });

  describe("projection and copy failures publish nothing", () => {
    const noStructure = { outputs: [{ id: "report", relativePath: "report.json", contents: "{}\n" }] };
    it("zero candidates", async () => {
      const l = layout("MKV");
      const error = await codeOf(execute(l, {}, deps(noStructure)));
      expect(error.code).toBe("WORKFLOW_MODEL_OUTPUT_INVALID");
      expect(fs.existsSync(path.join(l.attemptDir, "structure.cif"))).toBe(false);
    });
    it("multiple candidates", async () => {
      const l = layout("MKV");
      const error = await codeOf(
        execute(l, {}, deps({ outputs: [{ id: "report", relativePath: "r.json", contents: "{}\n" }, { id: "models", relativePath: "a.cif", contents: "a\n" }, { id: "models", relativePath: "b.cif", contents: "b\n" }] })),
      );
      expect(error.code).toBe("WORKFLOW_MODEL_OUTPUT_INVALID");
      expect(error.message).toContain("exactly one");
    });
    it("source tampering during the copy", async () => {
      const l = layout("MKV");
      const copy = fs.copyFileSync;
      (fs as { copyFileSync: typeof fs.copyFileSync }).copyFileSync = ((from: fs.PathLike, to: fs.PathLike, mode?: number) => {
        copy(from, to, mode);
        if (String(from).endsWith("only.cif")) fs.writeFileSync(from, "tampered\n");
      }) as typeof fs.copyFileSync;
      try {
        const error = await codeOf(execute(l));
        expect(error.code).toBe("WORKFLOW_MODEL_OUTPUT_INVALID");
      } finally {
        (fs as { copyFileSync: typeof fs.copyFileSync }).copyFileSync = copy;
      }
      expect(fs.readdirSync(l.attemptDir).filter((name) => name.endsWith(".cif"))).toEqual([]);
    });
    it("destination collision", async () => {
      const l = layout("MKV");
      fs.writeFileSync(path.join(l.attemptDir, "structure.cif"), "precious");
      const error = await codeOf(execute(l));
      expect(error.code).toBe("WORKFLOW_MODEL_OUTPUT_INVALID");
      expect(fs.readFileSync(path.join(l.attemptDir, "structure.cif"), "utf8")).toBe("precious");
    });
    it("an existing job input is never overwritten", async () => {
      const l = layout("MKV");
      fs.mkdirSync(path.join(l.attemptDir, "job"));
      fs.writeFileSync(path.join(l.attemptDir, "job", "job.pdb"), "other attempt");
      expect((await codeOf(execute(l))).code).toBe("WORKFLOW_INPUT_CHANGED");
      expect(fs.readFileSync(path.join(l.attemptDir, "job", "job.pdb"), "utf8")).toBe("other attempt");
    });
  });

  describe("job directory confinement is validated before anything is written", () => {
    const runner = vi.fn();
    const snapshot = (dir: string) => fs.readdirSync(dir, { recursive: true }).map(String).sort();

    const expectRejected = async (l: Layout, external: string) => {
      runner.mockClear();
      const before = snapshot(external);
      const error = await codeOf(execute(l, {}, { ...deps(), runModel: runner as never }));
      expect(error.code).toBe("WORKFLOW_INPUT_CHANGED");
      expect(runner).not.toHaveBeenCalled();
      expect(snapshot(external)).toEqual(before);
      expect(fs.existsSync(path.join(external, "job"))).toBe(false);
    };
    const external = () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "moldesk external "));
      scratch.push(dir);
      fs.writeFileSync(path.join(dir, "keep.txt"), "untouched");
      return dir;
    };

    it("attemptDir is a symlink to an external directory", async () => {
      const l = layout("MKV");
      const outside = external();
      fs.rmSync(l.attemptDir, { recursive: true });
      fs.symlinkSync(outside, l.attemptDir);
      await expectRejected(l, outside);
      expect(fs.readFileSync(path.join(outside, "keep.txt"), "utf8")).toBe("untouched");
    });

    it("an ancestor of attemptDir is a symlink", async () => {
      const l = layout("MKV");
      const outside = external();
      fs.mkdirSync(path.join(outside, "attempt-1"));
      fs.rmSync(path.join(l.runDir, "steps"), { recursive: true });
      fs.symlinkSync(outside, path.join(l.runDir, "steps"));
      // attemptDir resolves through the symlinked "steps" ancestor to outside/predict/attempt-1.
      fs.mkdirSync(path.join(outside, "predict", "attempt-1"), { recursive: true });
      await expectRejected(l, outside);
      expect(fs.existsSync(path.join(outside, "predict", "attempt-1", "job"))).toBe(false);
    });

    it("jobDir already exists as a symlink", async () => {
      const l = layout("MKV");
      const outside = external();
      fs.symlinkSync(outside, path.join(l.attemptDir, "job"));
      await expectRejected(l, outside);
      expect(fs.readdirSync(outside)).toEqual(["keep.txt"]);
    });

    it("attemptDir is an ordinary directory outside runDir", async () => {
      const l = layout("MKV");
      const outside = external();
      const elsewhere = path.join(outside, "attempt");
      fs.mkdirSync(elsewhere);
      runner.mockClear();
      const error = await codeOf(
        executeWorkflowModelStep(
          { step: step(uses), requirement, runDir: l.runDir, attemptDir: elsewhere, bindings: l.bindings },
          { paths },
          () => undefined,
          { ...deps(), runModel: runner as never },
        ),
      );
      expect(error.code).toBe("WORKFLOW_INPUT_CHANGED");
      expect(runner).not.toHaveBeenCalled();
      expect(fs.readdirSync(elsewhere)).toEqual([]);
      expect(fs.readdirSync(outside).sort()).toEqual(["attempt", "keep.txt"]);
    });

    it("an ordinary valid attempt and a pre-existing empty job directory still work", async () => {
      const l = layout("MKV");
      fs.mkdirSync(path.join(l.attemptDir, "job"));
      const out = await execute(l);
      expect(out.outputs["structure"]).toBeDefined();
      expect(fs.readFileSync(path.join(l.attemptDir, "job", "job.pdb"), "utf8")).toBe("ATOM\n");
      expect(fs.statSync(path.join(l.attemptDir, "job", "job.pdb")).mode & 0o777).toBe(0o600);
    });

    it("a run directory reached through the OS tmp alias spelling still works", async () => {
      const l = layout("MKV");
      const real = fs.realpathSync(l.runDir);
      const aliased = {
        ...l,
        runDir: real,
        attemptDir: path.join(real, "steps", "predict", "attempt-1"),
      };
      const out = await execute(aliased);
      expect(out.outputs["structure"]).toBeDefined();
    });
  });

  describe("error translation", () => {
    it("maps a returned model failure, preserving the child ID", async () => {
      const error = await codeOf(execute(layout("MKV"), {}, deps({ status: "failed" })));
      expect(error.code).toBe("WORKFLOW_MODEL_FAILED");
      expect(error.details?.["childRunId"]).toEqual(expect.any(String));
      expect(error.message).toContain(error.details!["childRunId"] as string);
    });
    it("maps a returned cancellation", async () => {
      expect((await codeOf(execute(layout("MKV"), {}, deps({ status: "cancelled" })))).code).toBe("WORKFLOW_RUN_CANCELLED");
    });
    it("maps invalid child/output data", async () => {
      const tampered = await codeOf(execute(layout("MKV"), {}, deps({ tamper: ({ record }) => void (record.outputs[0]!.sha256 = "f".repeat(64)) })));
      expect(tampered.code).toBe("WORKFLOW_MODEL_OUTPUT_INVALID");
      const wrongModel = await codeOf(execute(layout("MKV"), {}, deps({ tamper: ({ record }) => void (record.model = "other") })));
      expect(wrongModel.code).toBe("WORKFLOW_MODEL_OUTPUT_INVALID");
    });
    it("maps installation and input-change rejections and preserves other preflight errors", async () => {
      const reject = (code: string) => deps({}, { runModel: async () => { throw new MoldeskError({ code, message: `${code} message`, remediation: `${code} fix` }); } });
      expect((await codeOf(execute(layout("MKV"), {}, reject("RUN_INSTALLATION_CHANGED")))).code).toBe("WORKFLOW_MODEL_INSTALLATION_MISMATCH");
      const other = await codeOf(execute(layout("MKV"), {}, reject("INVALID_RUN_PARAMS")));
      expect(other).toMatchObject({ code: "INVALID_RUN_PARAMS", remediation: "INVALID_RUN_PARAMS fix" });
    });
    it("preserves a callback exception unchanged", async () => {
      const lost = new MoldeskError({ code: "WORKFLOW_OWNER_LOST", message: "lost", remediation: "none" });
      const error = await codeOf(execute(layout("MKV"), {}, deps(), requirement, () => { throw lost; }));
      expect(error).toBe(lost);
    });
  });
});

describe("getWorkflowExecutionPolicies", () => {
  it("reads a model's shared native contract and a CPU tool's shared descriptor", () => {
    expect(getWorkflowExecutionPolicies("moldesk/boltz@1")).toMatchObject({
      cache: { mode: "disabled" },
      recovery: { interruptedAttempt: "block" },
    });
    for (const uses of ["moldesk/import-structure@1", "moldesk/structure-analysis@1"]) {
      expect(getWorkflowExecutionPolicies(uses)).toMatchObject({
        cache: { mode: "content-addressed" },
        recovery: { interruptedAttempt: "restart" },
      });
    }
  });

  it("fails explicitly for unknown operations and missing descriptors without a name-based fallback", () => {
    expect(() => getWorkflowExecutionPolicies("moldesk/nope@1")).toThrow(/Unknown workflow operation/);
    const catalog = createWorkflowOperationCatalog({
      registry: createOperationRegistry({ manifests: [], adapters: {}, tools: [] }),
      adapters: {},
    });
    expect(() => getWorkflowExecutionPolicies("moldesk/boltz@1", { catalog })).toThrow(/Unknown workflow operation/);
    expect(() => getWorkflowExecutionPolicies("moldesk/import-structure@1", { catalog })).toThrow(/Unknown workflow operation/);
  });
});
