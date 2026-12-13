import { adapterCatalog } from "@moldesk/adapters";
import { describe, expect, it, vi } from "vitest";
import { MoldeskError } from "../errors.js";
import { operationContractFingerprint } from "./fingerprint.js";
import { createModelOperationContract } from "./model-contracts.js";
import { adapterFor, manifestFor, syntheticManifest, syntheticMetadata, throwingAdapter } from "./testSupport.js";

type Row = [string, string, string, "one" | "many", number];
const MATRIX: Record<string, Row[]> = {
  bindcraft2: [
    ["campaign", "json", ".json", "one", 1], ["metadata", "json", ".json", "one", 1],
    ["trajectories", "table", ".csv", "one", 1], ["trajectory_structures", "structure", ".cif", "many", 0],
    ["refolded", "table", ".csv", "one", 0], ["refolded_structures", "structure", ".cif", "many", 0],
    ["ranked", "table", ".csv", "one", 0], ["accepted_structures", "structure", ".cif", "many", 0],
    ["upstream_summary", "table", ".csv", "one", 1], ["summary", "json", ".json", "one", 0],
  ],
  boltz: [
    ["structures", "structure", ".cif", "many", 1], ["confidence", "json", ".json", "many", 1],
    ["affinity", "json", ".json", "many", 0], ["pae", "array", ".npz", "many", 0], ["plddt", "array", ".npz", "many", 0],
  ],
  diffdock: [
    ["top_pose", "ligand_structure", ".sdf", "many", 1], ["ranked_poses", "ligand_structure", ".sdf", "many", 1],
    ["poses_summary", "json", ".json", "one", 1],
  ],
  ligandmpnn: [["sequences", "sequence", ".fa", "many", 1]],
  opendde: [
    ["structures", "structure", ".cif", "many", 1], ["confidence", "json", ".json", "many", 1],
    ["atom_confidence", "json", ".json", "many", 0], ["structures_pdb", "structure", ".pdb", "many", 0],
    ["pdb_export_errors", "json", ".json", "one", 0], ["resolved_job", "json", ".json", "one", 0],
  ],
  proteinmpnn: [["sequences", "sequence", ".fa", "many", 1]],
  "rfd4-proteina": [
    ["resolved_spec", "json", ".json", "one", 1], ["generated_structures", "structure", ".cif", "many", 1],
    ["input_structures", "structure", ".cif", "many", 0], ["summary", "json", ".json", "one", 0],
  ],
};

function failure(fn: () => unknown): MoldeskError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(MoldeskError);
    expect((error as MoldeskError).code).toBe("INVALID_OPERATION_CONTRACT");
    return error as MoldeskError;
  }
  throw new Error("expected createModelOperationContract to fail");
}

describe("createModelOperationContract for the real adapters", () => {
  for (const name of Object.keys(adapterCatalog)) {
    it(`assembles ${name} from its manifest and adapter`, () => {
      const manifest = manifestFor(name);
      const adapter = adapterFor(name);
      const contract = createModelOperationContract(manifest, adapter);
      expect(contract.id).toBe(`moldesk/model/${name}@1`);
      expect(contract.model).toEqual({ name, modelVersion: manifest.modelVersion, adapterVersion: manifest.adapterVersion });
      expect(contract.inputs).toEqual([
        {
          name: "input",
          value: { kind: "file", semantic: adapter.operation!.input.semantic, formats: manifest.input.formats },
          required: manifest.input.required,
        },
      ]);
      expect(contract.parameters).toEqual(adapter.params ?? []);
      expect(contract.outputs.map((o) => [o.name, o.source])).toEqual(
        manifest.outputs.map((o) => [o.id, { kind: "model-output", id: o.id, glob: o.glob }]),
      );
      expect(contract.outputs.map((o) => o.minItems)).toEqual(manifest.outputs.map((o) => (o.required ? 1 : 0)));
      expect(contract.parameterDefaults.dynamic).toEqual(adapter.operation!.dynamicDefaultParameters);
      expect(contract.parameterDefaults.random).toEqual(
        (adapter.params ?? []).filter((p) => p.randomDefault).map((p) => p.name),
      );
      expect(contract.companions.discovery).toBe(adapter.resolveCompanionInputs ? "adapter-hook" : "none");
      expect(contract.execution).toEqual({ backend: "local", runner: "runModel", runtime: "python" });
      expect(contract.requirements).toEqual({ installation: "ready" });
      expect(JSON.parse(JSON.stringify(contract))).toEqual(contract);
      expect(operationContractFingerprint(contract)).toMatch(/^[0-9a-f]{64}$/);
    });

    it(`${name} output matrix matches the specification`, () => {
      const contract = createModelOperationContract(manifestFor(name), adapterFor(name));
      expect(
        contract.outputs.map((o) => [
          o.name,
          o.value.semantic,
          (o.value as unknown as { formats: string[] }).formats[0],
          o.maxItems === 1 ? "one" : "many",
          o.minItems,
        ]),
      ).toEqual(MATRIX[name]);
      for (const output of contract.outputs) expect(output.maxItems === undefined || output.maxItems === 1).toBe(true);
    });
  }

  it("keeps FASTA files as sequence files and structures generic", () => {
    const mpnn = createModelOperationContract(manifestFor("proteinmpnn"), adapterFor("proteinmpnn"));
    expect(mpnn.inputs[0]!.value).toEqual({ kind: "file", semantic: "structure", formats: [".pdb"] });
    expect(mpnn.outputs[0]!.value).toEqual({ kind: "file", semantic: "sequence", formats: [".fa"] });
    for (const name of Object.keys(adapterCatalog)) {
      for (const output of createModelOperationContract(manifestFor(name), adapterFor(name)).outputs) {
        expect(JSON.stringify(output.value)).not.toContain("containsProtein");
      }
    }
  });

  it("leaves dynamic defaults unresolved and preserves integer/randomDefault", () => {
    const boltz = createModelOperationContract(manifestFor("boltz"), adapterFor("boltz"));
    expect(boltz.parameterDefaults.dynamic).toEqual(["accelerator", "write_full_pae"]);
    for (const name of ["accelerator", "write_full_pae"]) {
      expect(boltz.parameters.find((p) => p.name === name)).not.toHaveProperty("default");
    }
    const opendde = createModelOperationContract(manifestFor("opendde"), adapterFor("opendde"));
    expect(opendde.parameters.find((p) => p.name === "device")).not.toHaveProperty("default");
    const rfd4 = createModelOperationContract(manifestFor("rfd4-proteina"), adapterFor("rfd4-proteina"));
    const seed = rfd4.parameters.find((p) => p.name === "seed")!;
    expect(seed).toMatchObject({ integer: true, randomDefault: true });
    expect(seed).not.toHaveProperty("default");
    expect(rfd4.parameterDefaults).toEqual({ dynamic: ["seed"], random: ["seed"], resolution: "execution-preflight" });
  });

  it("derives companion discovery from the hook's presence without calling it", () => {
    const discovery = (n: string) => createModelOperationContract(manifestFor(n), adapterFor(n)).companions.discovery;
    for (const n of ["bindcraft2", "diffdock", "opendde", "rfd4-proteina"]) expect(discovery(n)).toBe("adapter-hook");
    for (const n of ["boltz", "ligandmpnn", "proteinmpnn"]) expect(discovery(n)).toBe("none");
    expect(createModelOperationContract(manifestFor("boltz"), adapterFor("boltz")).companions.scope).toBe("declared-only");
  });
});

describe("declarative platform defaults", () => {
  const byPlatform = (name: string) => createModelOperationContract(manifestFor(name), adapterFor(name)).parameterDefaults.byPlatform;

  it("assembles the declared Boltz and OpenDDE tables, frozen and detached from the metadata", () => {
    expect(byPlatform("boltz")).toEqual({
      "darwin-arm64": { accelerator: "mps", write_full_pae: true },
      "linux-x64": { accelerator: "gpu", write_full_pae: false },
    });
    expect(byPlatform("opendde")).toEqual({ "darwin-arm64": { device: "mps" }, "linux-x64": { device: "cuda" } });
    expect(Object.isFrozen(byPlatform("boltz"))).toBe(true);
    expect(Object.isFrozen(byPlatform("boltz")!["darwin-arm64"])).toBe(true);
  });

  it("adds no empty data (and keeps the fingerprint) for models without a table", () => {
    for (const name of ["proteinmpnn", "ligandmpnn", "diffdock", "rfd4-proteina", "bindcraft2"]) {
      expect(createModelOperationContract(manifestFor(name), adapterFor(name)).parameterDefaults).not.toHaveProperty("byPlatform");
    }
  });

  it("rejects unknown platforms, unknown or non-dynamic parameters, bad values and unsafe tables, and accepts a valid one", () => {
    const build = (table: unknown) => () =>
      createModelOperationContract(
        syntheticManifest("synthetic"),
        throwingAdapter(
          "synthetic",
          { ...syntheticMetadata("synthetic"), dynamicDefaultParameters: ["mode"], parameterDefaultsByPlatform: table } as never,
          { params: [{ name: "mode", type: "string", enum: ["a", "b"] }, { name: "level", type: "number", integer: true, min: 1, max: 9, default: 3 }], resolveParamDefaults: () => ({}) },
        ),
      );
    expect(build({ "linux-x64": { mode: "a" }, "darwin-arm64": { mode: "b" } })).not.toThrow();
    for (const table of [
      { "windows-x64": { mode: "a" } },
      { "linux-x64": { nope: "a" } },
      { "linux-x64": { level: 4 } }, // declared but not dynamic
      { "linux-x64": { mode: "c" } }, // outside the enum
      { "linux-x64": { mode: 3 } },
      { "linux-x64": [] },
      [],
      JSON.parse('{"linux-x64":{"__proto__":"x"}}'),
    ]) {
      expect(build(table), JSON.stringify(table)).toThrow();
    }
  });

  it("assembling a contract runs no executable default hook", () => {
    const adapter = adapterFor("opendde");
    const hook = vi.spyOn(adapter, "resolveParamDefaults");
    createModelOperationContract(manifestFor("opendde"), adapter);
    expect(hook).not.toHaveBeenCalled();
  });
});

describe("assembly isolation", () => {
  it("does not freeze or mutate sources, and returned data is frozen", () => {
    const manifest = manifestFor("boltz");
    const adapter = adapterFor("boltz");
    const before = JSON.stringify([manifest, adapter.params, adapter.operation]);
    const contract = createModelOperationContract(manifest, adapter);
    expect(JSON.stringify([manifest, adapter.params, adapter.operation])).toBe(before);
    expect(Object.isFrozen(adapter.params)).toBe(false);
    expect(Object.isFrozen(adapter.params![0])).toBe(false);
    expect(Object.isFrozen(manifest.outputs)).toBe(false);
    expect(Object.isFrozen(contract)).toBe(true);
    expect(Object.isFrozen(contract.outputs[0]!.value)).toBe(true);
    const accel = contract.parameters.find((p) => p.name === "accelerator")!;
    expect(Object.isFrozen(accel.enum)).toBe(true);
    expect(() => (accel.enum as unknown[]).push("x")).toThrow();
    expect(adapter.params!.find((p) => p.name === "accelerator")!.enum).toEqual(["gpu", "mps", "cpu"]);
  });
});

describe("invalid assembly", () => {
  const meta = () => syntheticMetadata("synthetic");
  const ok = () => throwingAdapter("synthetic", meta());
  const diagnostics = (m: unknown, manifest = syntheticManifest("synthetic")) =>
    failure(() => createModelOperationContract(manifest, throwingAdapter("synthetic", m as never))).details!
      .diagnostics as string[];

  it("accepts a valid synthetic model whose hooks all throw", () => {
    const contract = createModelOperationContract(syntheticManifest("synthetic"), ok());
    expect(contract.outputs.map((o) => [o.name, o.minItems, o.maxItems])).toEqual([
      ["report", 1, 1],
      ["models", 0, undefined],
    ]);
    expect(operationContractFingerprint(contract)).toHaveLength(64);
  });

  it("rejects mismatched names, missing metadata and bad metadata", () => {
    expect(failure(() => createModelOperationContract(syntheticManifest("other"), ok())).message).toContain("does not match");
    expect(
      failure(() => createModelOperationContract(syntheticManifest("synthetic"), throwingAdapter("synthetic", undefined as never))).message,
    ).toContain("no operation metadata");
    expect(diagnostics({ ...meta(), id: "moldesk/model/wrong@1" }).join()).toContain("operation.id");
  });

  it("rejects missing, extra and duplicate outputs and suffix mismatches", () => {
    const manifest = syntheticManifest("synthetic");
    expect(diagnostics({ ...meta(), outputs: [meta().outputs[0]] }).join()).toContain('manifest output "models" has no semantic declaration');
    expect(
      diagnostics({ ...meta(), outputs: [...meta().outputs, { id: "extra", semantic: "json", formats: [".json"], cardinality: "one" }] }).join(),
    ).toContain('declares output "extra"');
    expect(diagnostics({ ...meta(), outputs: [...meta().outputs, meta().outputs[0]] }).join()).toContain("duplicated");
    expect(diagnostics(meta(), { ...manifest, outputs: [...manifest.outputs, manifest.outputs[0]!] }).join()).toContain(
      "duplicate manifest output id",
    );
    const mismatch = { ...meta(), outputs: [{ id: "report", semantic: "json", formats: [".csv"], cardinality: "one" }, meta().outputs[1]] };
    expect(diagnostics(mismatch).join()).toContain("not in declared formats");
  });

  it("requires a python runtime", () => {
    const manifest = syntheticManifest("synthetic");
    manifest.runtimes = manifest.runtimes.filter((r) => r.kind !== "python");
    expect(failure(() => createModelOperationContract(manifest, ok())).message).toContain("python runtime");
  });
});
