import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelAdapterDefinition, ModelOutputGroup } from "@moldesk/adapters";
import type { ExecuteRequest } from "@moldesk/runtime";
import { MoldeskError } from "../errors.js";
import { runModel, type RunModelResult } from "../run.js";
import { fakeProvider, homes, installFixture, tempPaths, writeInputFixture } from "../testSupport/run-fixture.js";
import { installFakeBoltz, scriptedRunModel, sha256Of, type ScriptedChildOptions } from "../testSupport/operation-fixture.js";
import { operationContractFingerprint } from "./fingerprint.js";
import { createOperationRegistry } from "./registry.js";
import { runModelOperation, type ModelOperationInput } from "./run-model.js";
import { adapterFor, syntheticManifest, syntheticMetadata, throwingAdapter } from "./testSupport.js";

const scratch: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

function scratchDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "moldesk run-model "));
  scratch.push(dir);
  return dir;
}

function inputFile(name: string, text: string): ModelOperationInput {
  const root = scratchDir();
  const file = path.join(root, name);
  fs.writeFileSync(file, text);
  return { root, path: file, sha256: sha256Of(text), sizeBytes: Buffer.byteLength(text) };
}

const code = async (promise: Promise<unknown>): Promise<string | undefined> => {
  try {
    await promise;
  } catch (error) {
    return error instanceof MoldeskError ? error.code : `non-moldesk:${String(error)}`;
  }
  return undefined;
};

const rejected = (): never => {
  throw new Error("expected the operation to reject");
};

const BOLTZ_JOB = "version: 1\nsequences:\n  - protein:\n      id: A\n      sequence: ACD\n      msa: empty\n";
const CIF = "data_x\n";

function writeBoltz(request: ExecuteRequest, records: Record<string, number[]> = { rec: [0] }, extras: { affinity?: boolean } = {}): void {
  for (const [record, indices] of Object.entries(records)) {
    const dir = path.join(request.cwd, "output", "boltz_results_job", "predictions", record);
    fs.mkdirSync(dir, { recursive: true });
    for (const i of indices) {
      const stem = `${record}_model_${i}`;
      fs.writeFileSync(path.join(dir, `${stem}.cif`), `${CIF}${stem}\n`);
      fs.writeFileSync(path.join(dir, `confidence_${stem}.json`), JSON.stringify({ confidence_score: 0.9, i }));
      fs.writeFileSync(path.join(dir, `pae_${stem}.npz`), `pae ${stem}`);
      fs.writeFileSync(path.join(dir, `plddt_${stem}.npz`), `plddt ${stem}`);
    }
    if (extras.affinity) fs.writeFileSync(path.join(dir, `affinity_${record}.json`), "{}");
  }
}

const okProvider = (behavior: (request: ExecuteRequest) => void | Promise<void>) =>
  fakeProvider(async (request) => {
    await behavior(request);
    return { exitCode: 0, stdoutPath: path.join(request.cwd, "stdout.log"), stderrPath: path.join(request.cwd, "stderr.log") };
  });

describe("runModelOperation with real runModel", () => {
  it("runs native Boltz and returns every collection, grouping and the durable child record", async () => {
    const paths = tempPaths();
    installFakeBoltz(paths);
    const input = inputFile("job.yaml", BOLTZ_JOB);
    let spawned = 0;
    const result = await runModelOperation("moldesk/model/boltz@1", input, {
      paths,
      runtimeProvider: okProvider((request) => {
        spawned += 1;
        // Written in scrambled order, two records, indices 10/2/0, record-level affinity for one.
        writeBoltz(request, { rec_a: [10, 0, 2], rec_b: [0] }, {});
        fs.writeFileSync(path.join(request.cwd, "output", "boltz_results_job", "predictions", "rec_a", "affinity_rec_a.json"), "{}");
      }),
    });
    expect(spawned).toBe(1);
    expect(Object.keys(result.outputs)).toEqual(["structures", "confidence", "affinity", "pae", "plddt"]);
    expect(result.outputs["structures"]!.map((a) => path.basename(a.path))).toEqual([
      "rec_a_model_0.cif",
      "rec_a_model_10.cif",
      "rec_a_model_2.cif",
      "rec_b_model_0.cif",
    ]);
    expect(result.outputs["confidence"]).toHaveLength(4);
    expect(result.outputs["affinity"]).toHaveLength(1);
    expect(result.outputs["pae"]).toHaveLength(4);
    for (const artifact of Object.values(result.outputs).flat()) {
      expect(artifact.sha256).toBe(sha256Of(fs.readFileSync(artifact.path)));
      expect(artifact.sizeBytes).toBe(fs.statSync(artifact.path).size);
      expect(artifact.format).toBe(path.extname(artifact.path));
    }
    // Groups: one per prediction, affinity shared by every prediction of rec_a only.
    expect(result.groups.map((g) => g.id)).toEqual([
      // Adapter groups order by numeric model index (0, 2, 10), unlike the path-sorted collections above.
      "boltz_results_job/predictions/rec_a/rec_a_model_0.cif",
      "boltz_results_job/predictions/rec_a/rec_a_model_2.cif",
      "boltz_results_job/predictions/rec_a/rec_a_model_10.cif",
      "boltz_results_job/predictions/rec_b/rec_b_model_0.cif",
    ]);
    const roles = result.groups.map((g) => g.members.map((m) => m.role));
    expect(roles[0]).toEqual(["structure", "confidence", "pae", "plddt", "affinity"]);
    expect(roles[3]).toEqual(["structure", "confidence", "pae", "plddt"]);
    expect(result.groups[0]!.members.at(-1)!.artifact).toBe(result.outputs["affinity"]![0]);
    expect(result.groups[1]!.members.at(-1)!.artifact).toBe(result.outputs["affinity"]![0]);
    // Durable child record.
    const stored = JSON.parse(fs.readFileSync(path.join(paths.runs, result.childRunId, "run.json"), "utf8"));
    expect(stored.status).toBe("succeeded");
    expect(stored.outputs).toHaveLength(Object.values(result.outputs).flat().length);
    expect(result.record).toEqual(stored);
    expect(result.contractId).toBe("moldesk/model/boltz@1");
  });

  it("runs native ProteinMPNN through the same runner without a model-specific branch", async () => {
    const paths = tempPaths();
    await installFixture(paths);
    const input = writeInputFixture(scratchDir());
    const identity = { root: path.dirname(input), path: input, sha256: sha256Of(fs.readFileSync(input)), sizeBytes: fs.statSync(input).size };
    const result = await runModelOperation("moldesk/model/proteinmpnn@1", identity, {
      paths,
      runtimeProvider: okProvider((request) => {
        const dir = path.join(request.cwd, "output", "seqs");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "b.fa"), ">b\nMKV\n>b2\nMKL\n");
        fs.writeFileSync(path.join(dir, "a.fa"), ">a\nMKV\n");
      }),
    });
    expect(Object.keys(result.outputs)).toEqual(["sequences"]);
    expect(result.outputs["sequences"]!.map((a) => path.basename(a.path))).toEqual(["a.fa", "b.fa"]);
    expect(result.groups).toEqual([]);
    expect(fs.readFileSync(result.outputs["sequences"]![1]!.path, "utf8")).toBe(">b\nMKV\n>b2\nMKL\n");
  });

  it("matches a direct runModel call (effective parameters, output identities) for Boltz and ProteinMPNN", async () => {
    const normalize = (record: { id: string; outputs: Array<{ id: string; path: string; sha256: string; sizeBytes: number }> }, root: string) =>
      record.outputs.map((o) => ({ id: o.id, rel: path.relative(path.join(root, record.id, "output"), o.path), sha256: o.sha256, sizeBytes: o.sizeBytes })).sort((a, b) => (a.rel < b.rel ? -1 : 1));

    for (const model of ["boltz", "proteinmpnn"] as const) {
      const paths = tempPaths();
      if (model === "boltz") installFakeBoltz(paths);
      else await installFixture(paths);
      const provider = okProvider((request) => {
        if (model === "boltz") writeBoltz(request, { rec: [0, 1] });
        else {
          fs.mkdirSync(path.join(request.cwd, "output", "seqs"), { recursive: true });
          fs.writeFileSync(path.join(request.cwd, "output", "seqs", "input.fa"), ">input\nMKV\n");
        }
      });
      const input = model === "boltz" ? inputFile("job.yaml", BOLTZ_JOB) : (() => {
        const file = writeInputFixture(scratchDir());
        return { root: path.dirname(file), path: file, sha256: sha256Of(fs.readFileSync(file)), sizeBytes: fs.statSync(file).size };
      })();
      const direct = await runModel(model, input.path, { paths, runtime: "python", compute: "local", runtimeProvider: provider, visualize: false });
      const viaOperation = await runModelOperation(`moldesk/model/${model}@1`, input, { paths, runtimeProvider: provider });
      expect(direct.status).toBe("succeeded");
      expect(viaOperation.record.parameters.effective).toEqual(direct.record.parameters.effective);
      expect(viaOperation.record.parameters.supplied).toEqual(direct.record.parameters.supplied);
      expect(normalize(viaOperation.record, paths.runs)).toEqual(normalize(direct.record, paths.runs));
    }
  });

  it("applies real parameter validation and resolves dynamic defaults exactly once", async () => {
    const paths = tempPaths();
    installFakeBoltz(paths);
    const input = inputFile("job.yaml", BOLTZ_JOB);
    const provider = okProvider((request) => writeBoltz(request));
    expect(await code(runModelOperation("moldesk/model/boltz@1", input, { paths, params: { bogus: "1" }, runtimeProvider: provider }))).toBe("INVALID_RUN_PARAMS");
    expect(await code(runModelOperation("moldesk/model/boltz@1", input, { paths, params: { diffusion_samples: "0" }, runtimeProvider: provider }))).toBe("INVALID_RUN_PARAMS");
    const resolver = vi.spyOn(adapterFor("boltz"), "resolveParamDefaults");
    const result = await runModelOperation("moldesk/model/boltz@1", input, { paths, params: { diffusion_samples: "2" }, runtimeProvider: provider });
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(result.record.parameters.supplied).toEqual({ diffusion_samples: "2" });
    expect(result.record.parameters.effective).toMatchObject({ diffusion_samples: 2, accelerator: "mps" });
  });

  it("links the child before the provider starts, exactly once, and propagates a callback failure without launching", async () => {
    const paths = tempPaths();
    installFakeBoltz(paths);
    const input = inputFile("job.yaml", BOLTZ_JOB);
    const events: string[] = [];
    const seen: string[] = [];
    const provider = okProvider((request) => {
      events.push("provider");
      writeBoltz(request);
    });
    const ok = await runModelOperation("moldesk/model/boltz@1", input, {
      paths,
      runtimeProvider: provider,
      onRunCreated: (id) => {
        events.push("callback");
        seen.push(id);
        // The child record is already durable when the caller hears about it.
        expect(JSON.parse(fs.readFileSync(path.join(paths.runs, id, "run.json"), "utf8")).status).toBe("preparing");
      },
    });
    expect(events).toEqual(["callback", "provider"]);
    expect(seen).toEqual([ok.childRunId]);

    // A failing callback (owner loss) reaches the caller unchanged; nothing launches; the child is finalized.
    const lost = new MoldeskError({ code: "WORKFLOW_OWNER_LOST", message: "lost", remediation: "none" });
    let launched = false;
    const before = new Set(fs.readdirSync(paths.runs));
    let thrown: unknown;
    await runModelOperation("moldesk/model/boltz@1", input, {
      paths,
      runtimeProvider: okProvider(() => {
        launched = true;
      }),
      onRunCreated: () => {
        throw lost;
      },
    }).catch((error) => {
      thrown = error;
    });
    expect(thrown).toBe(lost);
    expect(launched).toBe(false);
    const created = fs.readdirSync(paths.runs).filter((name) => !before.has(name));
    expect(created).toHaveLength(1);
    const record = JSON.parse(fs.readFileSync(path.join(paths.runs, created[0]!, "run.json"), "utf8"));
    expect(record.status).toBe("failed");
  });

  it("preserves even `throw undefined` from the callback", async () => {
    const paths = tempPaths();
    installFakeBoltz(paths);
    const input = inputFile("job.yaml", BOLTZ_JOB);
    let rejected = false;
    let value: unknown = "unset";
    await runModelOperation("moldesk/model/boltz@1", input, {
      paths,
      runtimeProvider: okProvider(() => undefined),
      onRunCreated: () => {
        throw undefined;
      },
    }).catch((error) => {
      rejected = true;
      value = error;
    });
    expect(rejected).toBe(true);
    expect(value).toBeUndefined();
  });

  it("rejects before allocation without inventing a child (not installed), and never calls the callback", async () => {
    const paths = tempPaths();
    const input = inputFile("job.yaml", BOLTZ_JOB);
    const onRunCreated = vi.fn();
    expect(await code(runModelOperation("moldesk/model/boltz@1", input, { paths, onRunCreated }))).toBe("MODEL_NOT_INSTALLED");
    expect(onRunCreated).not.toHaveBeenCalled();
    expect(fs.existsSync(paths.runs) ? fs.readdirSync(paths.runs) : []).toEqual([]);
  });

  it("maps a returned failure to OPERATION_MODEL_FAILED with the child ID and a cancelled child to OPERATION_CANCELLED", async () => {
    const paths = tempPaths();
    installFakeBoltz(paths);
    const input = inputFile("job.yaml", BOLTZ_JOB);
    const failure = await runModelOperation("moldesk/model/boltz@1", input, {
      paths,
      runtimeProvider: fakeProvider(async (request) => ({ exitCode: 3, stdoutPath: path.join(request.cwd, "o"), stderrPath: path.join(request.cwd, "e") })),
    }).then(rejected, (e) => e as MoldeskError);
    expect(failure.code).toBe("OPERATION_MODEL_FAILED");
    expect(failure.details?.["childRunId"]).toEqual(expect.any(String));
    expect(failure.message).toContain(failure.details!["childRunId"] as string);

    const controller = new AbortController();
    const cancelled = await runModelOperation("moldesk/model/boltz@1", input, {
      paths,
      signal: controller.signal,
      runtimeProvider: fakeProvider(async (request) => {
        controller.abort();
        return { exitCode: 1, stdoutPath: path.join(request.cwd, "o"), stderrPath: path.join(request.cwd, "e"), cancelled: true };
      }),
    }).then(rejected, (e) => e as MoldeskError);
    expect(cancelled.code).toBe("OPERATION_CANCELLED");
    expect(cancelled.details?.["childRunId"]).toEqual(expect.any(String));
  });

  it("cancels without starting inference when aborted during the callback", async () => {
    const paths = tempPaths();
    installFakeBoltz(paths);
    const input = inputFile("job.yaml", BOLTZ_JOB);
    const controller = new AbortController();
    let launched = false;
    const error = await runModelOperation("moldesk/model/boltz@1", input, {
      paths,
      signal: controller.signal,
      onRunCreated: () => controller.abort(),
      runtimeProvider: okProvider(() => {
        launched = true;
      }),
    }).then(rejected, (e) => e as MoldeskError);
    expect(error.code).toBe("OPERATION_CANCELLED");
    expect(launched).toBe(false);
    const run = fs.readdirSync(paths.runs)[0]!;
    expect(JSON.parse(fs.readFileSync(path.join(paths.runs, run, "run.json"), "utf8"))).toMatchObject({ status: "cancelled", error: { code: "RUN_CANCELLED" } });
  });

  it("detects an installation that changed after approval", async () => {
    const paths = tempPaths();
    const installed = installFakeBoltz(paths);
    const input = inputFile("job.yaml", BOLTZ_JOB);
    const expected = {
      installationId: installed.installationId,
      manifestSha256: installed.manifestSha256,
      runtimeFingerprint: installed.runtime.fingerprint,
      environmentFingerprint: installed.environmentFingerprint,
    };
    const provider = okProvider((request) => writeBoltz(request));
    await expect(runModelOperation("moldesk/model/boltz@1", input, { paths, expectedInstallation: expected, runtimeProvider: provider })).resolves.toBeDefined();
    let launched = false;
    expect(
      await code(
        runModelOperation("moldesk/model/boltz@1", input, {
          paths,
          expectedInstallation: { ...expected, environmentFingerprint: "other" },
          runtimeProvider: okProvider(() => {
            launched = true;
          }),
        }),
      ),
    ).toBe("RUN_INSTALLATION_CHANGED");
    expect(launched).toBe(false);
  });

  it("fails a returned child when the input changes between verification and snapshot", async () => {
    const paths = tempPaths();
    installFakeBoltz(paths);
    const input = inputFile("job.yaml", BOLTZ_JOB);
    // validateInput runs after the runner's own verification and before the snapshot copy.
    const validate = vi.spyOn(adapterFor("boltz"), "validateInput").mockImplementation(async () => {
      fs.writeFileSync(input.path, BOLTZ_JOB.replace("ACD", "ACE"));
    });
    let launched = false;
    const error = await runModelOperation("moldesk/model/boltz@1", input, {
      paths,
      runtimeProvider: okProvider(() => {
        launched = true;
      }),
    }).then(rejected, (e) => e as MoldeskError);
    validate.mockRestore();
    expect(launched).toBe(false);
    expect(error.code).toBe("OPERATION_MODEL_FAILED");
    expect(error.details?.["childError"]).toMatchObject({ code: "RUN_INPUT_CHANGED" });
  });
});

// ---------------------------------------------------------------------------------------------
// Scripted child records: integrity checks without installing a model.
// ---------------------------------------------------------------------------------------------

describe("runModelOperation with injected registry and scripted children", () => {
  let paths: ReturnType<typeof tempPaths>;
  const manifest = syntheticManifest("synthetic");
  let groupsHook: ((context: { outputDir: string }, outputs: readonly { id: string; path: string }[]) => readonly ModelOutputGroup[] | Promise<readonly ModelOutputGroup[]>) | undefined;
  let adapter: ModelAdapterDefinition;
  const registryFor = (a: ModelAdapterDefinition) => createOperationRegistry({ manifests: [manifest], adapters: { synthetic: a }, tools: [] });
  const id = "moldesk/model/synthetic@1";

  const defaultOutputs = [
    { id: "report", relativePath: "report.json", contents: "{\"ok\":true}\n" },
    { id: "models", relativePath: "m/b.cif", contents: "data_b\n" },
    { id: "models", relativePath: "m/a.cif", contents: "data_a\n" },
  ];
  const child = (overrides: Partial<ScriptedChildOptions> = {}) =>
    scriptedRunModel({
      paths,
      model: "synthetic",
      modelVersion: manifest.modelVersion,
      adapterVersion: manifest.adapterVersion,
      outputs: defaultOutputs,
      ...overrides,
    });
  const run = (overrides: Partial<ScriptedChildOptions> = {}, options: Parameters<typeof runModelOperation>[2] = {}, input = inputFile("in.pdb", "ATOM\n")) =>
    runModelOperation(id, input, { paths, ...options }, { registry: registryFor(adapter), getAdapter: () => adapter, runModel: child(overrides) });

  beforeEach(() => {
    paths = tempPaths();
    groupsHook = undefined;
    adapter = throwingAdapter("synthetic", syntheticMetadata("synthetic"), {
      operationRuntime: { describeOutputGroups: (context, outputs) => (groupsHook ? groupsHook(context, outputs) : []) },
    });
  });

  it("runs an arbitrary valid native model with no hard-coded model list", async () => {
    const result = await run();
    expect(result.contractId).toBe(id);
    expect(Object.keys(result.outputs)).toEqual(["report", "models"]);
    expect(result.outputs["models"]!.map((a) => path.basename(a.path))).toEqual(["a.cif", "b.cif"]);
    expect(result.outputs["report"]).toHaveLength(1);
    expect(result.groups).toEqual([]);
    expect(result.contractSha256).toBe(operationContractFingerprint(registryFor(adapter).get(id)!));
  });

  it("treats an injected registry as authoritative and never falls back to the global one", async () => {
    const input = inputFile("in.pdb", "ATOM\n");
    const runner = vi.fn();
    expect(await code(runModelOperation("moldesk/model/boltz@1", input, { paths }, { registry: registryFor(adapter), runModel: runner }))).toBe("UNKNOWN_OPERATION");
    expect(runner).not.toHaveBeenCalled();
  });

  it("rejects unknown and tool operations, and inconsistent adapter lookups, before executing anything", async () => {
    const runner = vi.fn();
    const input = inputFile("in.pdb", "ATOM\n");
    expect(await code(runModelOperation("moldesk/model/nope@1", input, { paths }, { runModel: runner }))).toBe("UNKNOWN_OPERATION");
    expect(await code(runModelOperation("moldesk/import-structure@1", input, { paths }, { runModel: runner }))).toBe("OPERATION_NOT_MODEL");
    const registry = registryFor(adapter);
    const other = throwingAdapter("synthetic", { ...syntheticMetadata("synthetic"), id: "moldesk/model/synthetic@2" });
    const mismatches: Array<(name: string) => ModelAdapterDefinition | undefined> = [
      () => undefined,
      () => other,
      () => ({ ...adapter, modelName: "different" }),
      () => ({ ...adapter, operation: { ...syntheticMetadata("synthetic"), outputs: [syntheticMetadata("synthetic").outputs[0]!] } }),
    ];
    for (const lookup of mismatches) {
      expect(await code(runModelOperation(id, input, { paths }, { registry, getAdapter: lookup, runModel: runner }))).toBe("INVALID_OPERATION_CONTRACT");
    }
    expect(runner).not.toHaveBeenCalled();
  });

  it("validates the submitted identity and re-verifies the file before running", async () => {
    const runner = vi.fn();
    const good = inputFile("in.pdb", "ATOM\n");
    const deps = { registry: registryFor(adapter), getAdapter: () => adapter, runModel: runner };
    const cases: Array<[string, ModelOperationInput, string]> = [
      ["bad sha", { ...good, sha256: "XYZ" }, "INVALID_OPERATION_INPUT"],
      ["bad size", { ...good, sizeBytes: 0 }, "INVALID_OPERATION_INPUT"],
      ["relative path", { ...good, path: "in.pdb" }, "INVALID_OPERATION_INPUT"],
      ["relative root", { ...good, root: "." }, "INVALID_OPERATION_INPUT"],
      ["wrong extension", { ...inputFile("in.txt", "ATOM\n") }, "INVALID_OPERATION_INPUT"],
      ["changed bytes", { ...good, sha256: sha256Of("other\n") }, "OPERATION_INPUT_CHANGED"],
      ["wrong size", { ...good, sizeBytes: good.sizeBytes + 1 }, "OPERATION_INPUT_CHANGED"],
      ["outside root", { ...good, root: scratchDir() }, "OPERATION_INPUT_CHANGED"],
      ["missing", { ...good, path: path.join(good.root, "gone.pdb") }, "OPERATION_INPUT_CHANGED"],
    ];
    for (const [name, input, expected] of cases) {
      expect(await code(runModelOperation(id, input, { paths }, deps)), name).toBe(expected);
    }
    const controller = new AbortController();
    controller.abort();
    expect(await code(runModelOperation(id, good, { paths, signal: controller.signal }, deps))).toBe("OPERATION_CANCELLED");
    expect(runner).not.toHaveBeenCalled();
  });

  it("calls runModel once with the contract's model, verified input, local python and unchanged string params", async () => {
    const calls: unknown[][] = [];
    const inner = child();
    const spy = vi.fn(async (...args: Parameters<typeof inner>) => {
      calls.push(args);
      return inner(...args);
    });
    const input = inputFile("in.pdb", "ATOM\n");
    const params = { level: "5", extra: "x" };
    await runModelOperation(id, input, { paths, params }, { registry: registryFor(adapter), getAdapter: () => adapter, runModel: spy });
    expect(spy).toHaveBeenCalledTimes(1);
    const [model, file, options] = calls[0] as [string, string, Record<string, unknown>];
    expect(model).toBe("synthetic");
    expect(file).toBe(input.path);
    expect(options).toMatchObject({
      runtime: "python",
      compute: "local",
      visualize: false,
      params: { level: "5", extra: "x" },
      expectedInput: { sha256: input.sha256, sizeBytes: input.sizeBytes },
    });
    expect(options["outputDir"]).toBeUndefined();
    expect(options["cloud"]).toBeUndefined();
    params.level = "9";
    expect((options["params"] as Record<string, string>)["level"]).toBe("5");
    expect(await code(runModelOperation(id, input, { paths, params: { level: 5 as never } }, { registry: registryFor(adapter), getAdapter: () => adapter, runModel: spy }))).toBe("INVALID_OPERATION_INPUT");
  });

  it("does not resolve defaults itself", async () => {
    const withDefaults = throwingAdapter("synthetic", syntheticMetadata("synthetic"));
    const resolver = vi.fn(() => ({}));
    (withDefaults as { resolveParamDefaults?: unknown }).resolveParamDefaults = resolver;
    await runModelOperation(id, inputFile("in.pdb", "ATOM\n"), { paths }, { registry: registryFor(adapter), getAdapter: () => withDefaults, runModel: child() });
    expect(resolver).not.toHaveBeenCalled();
  });

  describe("child callback", () => {
    it("notifies once before the provider, and falls back to the returned ID after a snapshot failure", async () => {
      const events: string[] = [];
      const ids: string[] = [];
      const result = await run({ events }, { onRunCreated: (runId) => ids.push(runId) });
      expect(events).toEqual(["callback", "provider"]);
      expect(ids).toEqual([result.childRunId]);

      const fallbackIds: string[] = [];
      const failed = await run({ callCallback: false, status: "failed" }, { onRunCreated: (runId) => fallbackIds.push(runId) }).then(rejected, (e) => e as MoldeskError);
      expect(failed.code).toBe("OPERATION_MODEL_FAILED");
      expect(fallbackIds).toEqual([failed.details!["childRunId"]]);
    });

    it("never fabricates an ID and rejects mismatched or unsafe IDs", async () => {
      const calls: string[] = [];
      const inner = child();
      const twoIds = async (...args: Parameters<typeof inner>) => {
        const result = await inner(...args);
        args[2]?.onRunCreated?.("2026-01-01T00-00-00-000Z-00000000-0000-0000-0000-000000000000");
        return result;
      };
      const deps = { registry: registryFor(adapter), getAdapter: () => adapter };
      const input = inputFile("in.pdb", "ATOM\n");
      expect(await code(runModelOperation(id, input, { paths, onRunCreated: (r) => calls.push(r) }, { ...deps, runModel: twoIds as never }))).toBe("OPERATION_CHILD_RUN_INVALID");
      expect(await code(run({ tamper: ({ record }) => void (record.id = "../escape") }))).toBe("OPERATION_CHILD_RUN_INVALID");
    });
  });

  describe("returned child validation", () => {
    it("rejects malformed identity, versions, runtime, status and remote records with the child ID", async () => {
      const bad: Array<[string, (record: import("../run.js").RunRecord) => void]> = [
        ["model", (r) => void (r.model = "other")],
        ["modelVersion", (r) => void (r.modelVersion = "0.0.0")],
        ["adapterVersion", (r) => void (r.adapterVersion = "0.0.0")],
        ["runtime", (r) => void ((r as { runtime: string }).runtime = "docker")],
        ["remote", (r) => void ((r as { compute?: unknown }).compute = { provider: "runpod" })],
        ["status", (r) => void ((r as { status: string }).status = "running")],
      ];
      for (const [name, tamper] of bad) {
        const error = await run({ tamper: ({ record }) => tamper(record) }).then(rejected, (e) => e as MoldeskError);
        expect(error.code, name).toBe("OPERATION_CHILD_RUN_INVALID");
        expect(error.details?.["childRunId"], name).toEqual(expect.any(String));
      }
      // Top-level status must agree with the child record.
      const inner = child();
      const disagree = async (...args: Parameters<typeof inner>) => ({ ...(await inner(...args)), status: "failed" as const });
      const error = await runModelOperation(id, inputFile("in.pdb", "ATOM\n"), { paths }, { registry: registryFor(adapter), getAdapter: () => adapter, runModel: disagree }).then(rejected, (e) => e as MoldeskError);
      expect(error.code).toBe("OPERATION_CHILD_RUN_INVALID");
    });

    it("verifies the stored primary input: count, hash, confinement and content", async () => {
      const cases: Array<[string, (c: { record: import("../run.js").RunRecord; inputDir: string }) => void]> = [
        ["two primaries", ({ record }) => void record.input.push({ ...record.input[0]!, role: undefined })],
        ["hash", ({ record }) => void (record.input[0]!.sha256 = "0".repeat(64))],
        ["outside input dir", ({ record }) => void (record.input[0]!.storedPath = path.join(os.tmpdir(), "elsewhere.pdb"))],
        ["stored bytes replaced", ({ record }) => void fs.writeFileSync(record.input[0]!.storedPath, "REPLACED\n")],
        ["none", ({ record }) => void (record.input = [])],
      ];
      for (const [name, tamper] of cases) {
        const error = await run({ tamper }).then(rejected, (e) => e as MoldeskError);
        expect(error.code, name).toBe("OPERATION_CHILD_RUN_INVALID");
      }
      // Old records without a role are accepted as the primary.
      await expect(run({ tamper: ({ record }) => void delete record.input[0]!.role })).resolves.toBeDefined();
    });

    it("verifies the installation expectation against the recorded identity", async () => {
      const expectedInstallation = { installationId: "i", manifestSha256: "a".repeat(64), runtimeFingerprint: "python-fp", environmentFingerprint: "e" };
      await expect(run({ manifestSha256: "a".repeat(64) }, { expectedInstallation })).resolves.toBeDefined();
      expect(await code(run({ manifestSha256: "b".repeat(64) }, { expectedInstallation }))).toBe("OPERATION_CHILD_RUN_INVALID");
      expect(await code(run({ installationFingerprint: "other", manifestSha256: "a".repeat(64) }, { expectedInstallation }))).toBe("OPERATION_CHILD_RUN_INVALID");
    });

    it("ignores record.command.cwd: the trusted output root derives from the child ID", async () => {
      const decoy = scratchDir();
      fs.mkdirSync(path.join(decoy, "output"));
      const error = await run({
        tamper: ({ record }) => {
          const file = path.join(decoy, "output", "report.json");
          fs.writeFileSync(file, "{}\n");
          record.command.cwd = decoy;
          record.outputs = [{ id: "report", path: file, sha256: sha256Of("{}\n"), sizeBytes: 3 }];
        },
      }).then(rejected, (e) => e as MoldeskError);
      expect(error.code).toBe("OPERATION_OUTPUT_INVALID");
    });
  });

  describe("output verification", () => {
    const cases: Array<[string, (c: { record: import("../run.js").RunRecord; outputDir: string }) => void]> = [
      ["missing required collection", ({ record }) => void (record.outputs = record.outputs.filter((o) => o.id !== "report"))],
      ["too many items for a single-item collection", ({ record, outputDir }) => {
        fs.writeFileSync(path.join(outputDir, "r2.json"), "{}\n");
        record.outputs.push({ id: "report", path: path.join(outputDir, "r2.json"), sha256: sha256Of("{}\n"), sizeBytes: 3 });
      }],
      ["unknown collection", ({ record }) => void (record.outputs[0]!.id = "mystery")],
      ["wrong extension", ({ record, outputDir }) => {
        fs.writeFileSync(path.join(outputDir, "m.txt"), "x\n");
        record.outputs.push({ id: "models", path: path.join(outputDir, "m.txt"), sha256: sha256Of("x\n"), sizeBytes: 2 });
      }],
      ["duplicate entry", ({ record }) => void record.outputs.push({ ...record.outputs[1]! })],
      ["bad hash", ({ record }) => void (record.outputs[1]!.sha256 = "f".repeat(64))],
      ["malformed hash", ({ record }) => void (record.outputs[1]!.sha256 = "nope")],
      ["bad size", ({ record }) => void (record.outputs[1]!.sizeBytes += 1)],
      ["corrupted optional sidecar", ({ record }) => void fs.writeFileSync(record.outputs[1]!.path, "corrupted\n")],
      ["escape", ({ record, outputDir }) => {
        const outside = path.join(path.dirname(outputDir), "outside.cif");
        fs.writeFileSync(outside, "x\n");
        record.outputs.push({ id: "models", path: outside, sha256: sha256Of("x\n"), sizeBytes: 2 });
      }],
      ["symlink", ({ record, outputDir }) => {
        const link = path.join(outputDir, "link.cif");
        fs.symlinkSync(record.outputs[1]!.path, link);
        record.outputs.push({ id: "models", path: link, sha256: record.outputs[1]!.sha256, sizeBytes: record.outputs[1]!.sizeBytes });
      }],
      ["relative path", ({ record }) => void (record.outputs[1]!.path = "m/b.cif")],
    ];
    it.each(cases)("rejects %s without returning a partial result", async (_name, tamper) => {
      const error = await run({ tamper }).then(rejected, (e) => e as MoldeskError);
      expect(error).toBeInstanceOf(MoldeskError);
      expect(error.code).toBe("OPERATION_OUTPUT_INVALID");
      expect(error.details?.["childRunId"]).toEqual(expect.any(String));
    });

    it("represents an absent optional collection as an empty array", async () => {
      const result = await run({ outputs: [defaultOutputs[0]!] });
      expect(result.outputs["models"]).toEqual([]);
    });
  });

  describe("output groups", () => {
    it("resolves exact verified references, allows a shared member, and freezes the result", async () => {
      groupsHook = (context, outputs) => {
        expect(path.basename(context.outputDir)).toBe("output");
        expect(Object.isFrozen(context)).toBe(true);
        expect(Object.isFrozen(outputs)).toBe(true);
        const report = outputs.find((o) => o.id === "report")!;
        return outputs.filter((o) => o.id === "models").map((m, index) => ({
          id: `g${index}`,
          key: { index, name: path.basename(m.path) },
          members: [{ role: "model", output: m }, { role: "report", output: report }],
        }));
      };
      const result = await run();
      expect(result.groups.map((g) => g.id)).toEqual(["g0", "g1"]);
      expect(result.groups[0]!.members[1]!.artifact).toBe(result.outputs["report"]![0]);
      expect(result.groups[1]!.members[1]!.artifact).toBe(result.outputs["report"]![0]);
      expect(Object.isFrozen(result.outputs)).toBe(true);
      expect(Object.isFrozen(result.outputs["models"])).toBe(true);
      expect(Object.isFrozen(result.groups[0]!.members[0]!.artifact)).toBe(true);
      expect(Object.isFrozen(adapter)).toBe(false);
    });

    const base = (outputs: readonly { id: string; path: string }[]) => outputs.find((o) => o.id === "models")!;
    it.each([
      ["an uncollected file", () => [{ id: "g", key: {}, members: [{ role: "model", output: { id: "models", path: "/etc/passwd" } }] }]],
      ["a file under the wrong collection", (o: readonly { id: string; path: string }[]) => [{ id: "g", key: {}, members: [{ role: "model", output: { id: "report", path: base(o).path } }] }]],
      ["duplicate group IDs", (o: readonly { id: string; path: string }[]) => [{ id: "g", key: {}, members: [{ role: "m", output: base(o) }] }, { id: "g", key: {}, members: [{ role: "m", output: base(o) }] }]],
      ["duplicate roles", (o: readonly { id: string; path: string }[]) => [{ id: "g", key: {}, members: [{ role: "m", output: base(o) }, { role: "m", output: base(o) }] }]],
      ["an unsafe role", (o: readonly { id: string; path: string }[]) => [{ id: "g", key: {}, members: [{ role: "Not Safe", output: base(o) }] }]],
      ["an empty ID", (o: readonly { id: string; path: string }[]) => [{ id: "", key: {}, members: [{ role: "m", output: base(o) }] }]],
      ["a non-finite key value", (o: readonly { id: string; path: string }[]) => [{ id: "g", key: { x: Number.NaN }, members: [{ role: "m", output: base(o) }] }]],
      ["an empty string key value", (o: readonly { id: string; path: string }[]) => [{ id: "g", key: { x: "" }, members: [{ role: "m", output: base(o) }] }]],
      ["an object key value", (o: readonly { id: string; path: string }[]) => [{ id: "g", key: { x: {} }, members: [{ role: "m", output: base(o) }] }]],
      ["extra fields", (o: readonly { id: string; path: string }[]) => [{ id: "g", key: {}, hash: "x", members: [{ role: "m", output: base(o) }] }]],
      ["no members", () => [{ id: "g", key: {}, members: [] }]],
      ["a non-array result", () => ({ id: "g" })],
    ])("rejects a hook returning %s", async (_name, produce) => {
      groupsHook = (_context, outputs) => (produce as (o: typeof outputs) => never)(outputs);
      const error = await run().then(rejected, (e) => e as MoldeskError);
      expect(error.code).toBe("OPERATION_OUTPUT_INVALID");
      expect(error.details?.["childRunId"]).toEqual(expect.any(String));
    });

    it("wraps a throwing hook and returns no partial result", async () => {
      groupsHook = () => {
        throw new Error("boom");
      };
      const error = await run().then(rejected, (e) => e as MoldeskError);
      expect(error.code).toBe("OPERATION_OUTPUT_INVALID");
      expect(error.message).toContain("boom");
    });

    it("is cancelled when the signal aborts during the hook", async () => {
      const controller = new AbortController();
      groupsHook = () => {
        controller.abort();
        return [];
      };
      const error = await run({}, { signal: controller.signal }).then(rejected, (e) => e as MoldeskError);
      expect(error.code).toBe("OPERATION_CANCELLED");
      expect(error.details?.["childRunId"]).toEqual(expect.any(String));
    });

    it("is cancelled when the hook aborts the signal and then throws", async () => {
      const controller = new AbortController();
      groupsHook = () => {
        controller.abort();
        throw new Error("boom after abort");
      };
      const error = await run({}, { signal: controller.signal }).then(rejected, (e) => e as MoldeskError);
      expect(error.code).toBe("OPERATION_CANCELLED");
      expect(error.details?.["childRunId"]).toEqual(expect.any(String));
      expect(error.message).toContain(String(error.details?.["childRunId"]));
    });

    it("is cancelled when an asynchronous hook rejects after the signal was aborted", async () => {
      const controller = new AbortController();
      groupsHook = async () => {
        controller.abort();
        await Promise.resolve();
        throw new Error("late failure");
      };
      const error = await run({}, { signal: controller.signal }).then(rejected, (e) => e as MoldeskError);
      expect(error.code).toBe("OPERATION_CANCELLED");
      expect(error.details?.["childRunId"]).toEqual(expect.any(String));
    });

    it("keeps OPERATION_OUTPUT_INVALID with hook-error details when the hook throws without cancellation", async () => {
      const controller = new AbortController();
      groupsHook = () => {
        throw new MoldeskError({ code: "HOOK_BROKE", message: "hook detail", remediation: "none" });
      };
      const error = await run({}, { signal: controller.signal }).then(rejected, (e) => e as MoldeskError);
      expect(error.code).toBe("OPERATION_OUTPUT_INVALID");
      expect(error.message).toContain("hook detail");
      expect(error.details?.["hookError"]).toEqual({ code: "HOOK_BROKE", message: "hook detail" });
    });

    it("is cancelled when the hook aborts and returns normally", async () => {
      const controller = new AbortController();
      groupsHook = () => {
        controller.abort();
        return [];
      };
      const error = await run({}, { signal: controller.signal }).then(rejected, (e) => e as MoldeskError);
      expect(error.code).toBe("OPERATION_CANCELLED");
      expect(error.details?.["childRunId"]).toEqual(expect.any(String));
    });

    it("returns groups: [] when the adapter has no hook", async () => {
      adapter = throwingAdapter("synthetic", syntheticMetadata("synthetic"));
      expect((await run()).groups).toEqual([]);
    });

    it("never mutates or freezes the caller's input, adapter, contract source or the child record object", async () => {
      const input = inputFile("in.pdb", "ATOM\n");
      const snapshot = JSON.stringify(input);
      let returned: RunModelResult | undefined;
      const inner = child();
      const capture = async (...args: Parameters<typeof inner>) => (returned = await inner(...args));
      const result = await runModelOperation(id, input, { paths }, { registry: registryFor(adapter), getAdapter: () => adapter, runModel: capture });
      expect(JSON.stringify(input)).toBe(snapshot);
      expect(Object.isFrozen(input)).toBe(false);
      expect(Object.isFrozen(returned!.record)).toBe(false);
      expect(result.record).not.toBe(returned!.record);
      expect(result.record).toEqual(returned!.record);
    });
  });
});
