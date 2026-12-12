import fs from "node:fs";
import { adapterCatalog } from "@moldesk/adapters";
import { describe, expect, it, vi } from "vitest";
import { STRUCTURE_EXTENSIONS } from "../analysis/structure-input.js";
import { WORKFLOW_OPERATION_IDS, WORKFLOW_OPERATIONS, getWorkflowOperation, workflowOperationCatalog } from "../workflows/operations.js";
import { parseWorkflowDocument } from "../workflows/schema.js";
import { BUILTIN_TOOL_OPERATION_CONTRACTS } from "./builtins.js";
import { getModelOperationContract, getOperationContract, operationContractCatalog, createOperationRegistry } from "./registry.js";
import { adapterFor, manifestFor, manifests, syntheticManifest, syntheticMetadata, throwingAdapter } from "./testSupport.js";

const real = () => ({ manifests: manifests(), adapters: adapterCatalog });
const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    return `${(error as { code?: string }).code}: ${(error as Error).message}`;
  }
  throw new Error("expected failure");
};

describe("default operation catalog", () => {
  it("has 29 sorted contracts (7 models, 22 tools) with correct discriminants", () => {
    const catalog = operationContractCatalog();
    const ids = catalog.map((c) => c.id);
    expect(ids).toEqual([...ids].sort());
    expect(ids.filter((id) => id.startsWith("moldesk/model/"))).toEqual([
      "moldesk/model/bindcraft2@1",
      "moldesk/model/boltz@1",
      "moldesk/model/diffdock@1",
      "moldesk/model/ligandmpnn@1",
      "moldesk/model/opendde@1",
      "moldesk/model/proteinmpnn@1",
      "moldesk/model/rfd4-proteina@1",
    ]);
    expect(ids.filter((id) => !id.startsWith("moldesk/model/"))).toHaveLength(22);
    expect(ids).toContain("moldesk/import-structure@1");
    expect(ids).toContain("moldesk/structure-analysis@1");
    expect(catalog.filter((c) => c.kind === "model")).toHaveLength(7);
    expect(catalog.filter((c) => c.kind === "tool")).toHaveLength(22);
    expect(operationContractCatalog()).toBe(catalog);
    expect(Object.isFrozen(catalog)).toBe(true);
  });

  it("looks up by id and model, with no legacy alias and no inherited properties", () => {
    expect(getOperationContract("moldesk/model/boltz@1")?.kind).toBe("model");
    expect(getOperationContract("moldesk/boltz@1")).toBeUndefined();
    expect(getModelOperationContract("boltz")?.id).toBe("moldesk/model/boltz@1");
    expect(getModelOperationContract("nope")).toBeUndefined();
    for (const key of ["constructor", "prototype", "__proto__", "toString"]) {
      expect(getOperationContract(key)).toBeUndefined();
      expect(getModelOperationContract(key)).toBeUndefined();
    }
  });
});

describe("createOperationRegistry", () => {
  it("discovers a synthetic eighth model without core changes", () => {
    const adapters = { ...adapterCatalog, synthetic: throwingAdapter("synthetic", syntheticMetadata("synthetic")) };
    const registry = createOperationRegistry({ manifests: [...manifests(), syntheticManifest("synthetic")], adapters, tools: [] });
    expect(registry.list()).toHaveLength(8);
    expect(registry.forModel("synthetic")?.id).toBe("moldesk/model/synthetic@1");
    expect(registry.get("moldesk/import-structure@1")).toBeUndefined();
    expect(getModelOperationContract("synthetic")).toBeUndefined();
  });

  it("distinguishes omitted tools from an explicit empty list and isolates registries", () => {
    expect(createOperationRegistry(real()).list()).toHaveLength(29);
    expect(createOperationRegistry({ ...real(), tools: [] }).list()).toHaveLength(7);
    const a = createOperationRegistry(real());
    const b = createOperationRegistry(real());
    expect(a.get("moldesk/model/boltz@1")).not.toBe(b.get("moldesk/model/boltz@1"));
    expect(a.get("moldesk/model/boltz@1")).toEqual(b.get("moldesk/model/boltz@1"));
  });

  it("rejects duplicates, missing coverage, missing manifests and collisions", () => {
    const dupManifest = [...manifests(), manifestFor("boltz")];
    expect(codeOf(() => createOperationRegistry({ ...real(), manifests: dupManifest }))).toContain("INVALID_OPERATION_CONTRACT: Invalid operation registry: Duplicate manifest name");
    expect(codeOf(() => createOperationRegistry({ ...real(), manifests: manifests().filter((m) => m.name !== "boltz") }))).toContain("no registry manifest");
    const { boltz: _omit, ...rest } = adapterCatalog;
    expect(codeOf(() => createOperationRegistry({ manifests: manifests(), adapters: rest }))).toContain("no compiled adapter");
    expect(codeOf(() => createOperationRegistry({ manifests: [syntheticManifest("constructor")], adapters: {}, tools: [] }))).toContain("no compiled adapter");
    const noMeta = { ...adapterCatalog, boltz: { ...adapterFor("boltz"), operation: undefined } };
    expect(codeOf(() => createOperationRegistry({ manifests: manifests(), adapters: noMeta }))).toContain("no operation metadata");
    const mismatch = { ...adapterCatalog, extra: adapterFor("proteinmpnn") };
    expect(codeOf(() => createOperationRegistry({ manifests: [...manifests(), syntheticManifest("extra")], adapters: mismatch }))).toContain("does not match");
    const collision = { ...BUILTIN_TOOL_OPERATION_CONTRACTS[0]!, id: "moldesk/model/boltz@1" };
    expect(codeOf(() => createOperationRegistry({ ...real(), tools: [collision as never] }))).toContain("INVALID_OPERATION_CONTRACT");
    const twice = [BUILTIN_TOOL_OPERATION_CONTRACTS[0]!, BUILTIN_TOOL_OPERATION_CONTRACTS[0]!];
    expect(codeOf(() => createOperationRegistry({ ...real(), tools: twice }))).toContain('Duplicate operation id "moldesk/import-structure@1"');
  });

  it("does not run adapter hooks when building or listing", () => {
    const adapters = { synthetic: throwingAdapter("synthetic", syntheticMetadata("synthetic")) };
    const registry = createOperationRegistry({ manifests: [syntheticManifest("synthetic")], adapters, tools: [] });
    expect(registry.list()).toHaveLength(1);
  });

  it("isolates returned data from callers and sources", () => {
    const registry = createOperationRegistry(real());
    const boltz = registry.forModel("boltz")!;
    expect(() => ((boltz.outputs as unknown) as unknown[]).push(1)).toThrow();
    expect(() => ((registry.list() as unknown) as unknown[]).pop()).toThrow();
    expect(registry.forModel("boltz")!.outputs).toHaveLength(5);
  });
});

describe("module import and default discovery", () => {
  it("loads manifests lazily and only once", async () => {
    vi.resetModules();
    const registryPkg = await import("@moldesk/registry");
    const spy = vi.spyOn(registryPkg, "listAvailableModels");
    const mod = await import("./registry.js");
    expect(spy).not.toHaveBeenCalled();
    mod.operationContractCatalog();
    mod.getOperationContract("x");
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
});

describe("compatibility with the legacy workflow catalog", () => {
  it("projects built-in descriptors to the legacy ports", () => {
    const type = (v: { kind: string; semantic: string; containsProtein?: boolean }, role: "input" | "output") => {
      if (v.kind === "file" && v.semantic === "json") return "json";
      if (v.containsProtein) return "protein_structure";
      return role === "input" ? "structure_file" : "unreachable";
    };
    for (const tool of BUILTIN_TOOL_OPERATION_CONTRACTS) {
      const legacy = getWorkflowOperation(tool.id)!;
      expect(tool.summary).toBe(legacy.summary);
      expect(tool.inputs.map((i) => ({ name: i.name, required: i.required }))).toEqual(
        legacy.inputs.map((i) => ({ name: i.name, required: i.required })),
      );
      expect(tool.outputs.map((o) => o.name)).toEqual(legacy.outputs.map((o) => o.name));
      expect(tool.inputs.map((i) => type(i.value as never, "input"))).toEqual(legacy.inputs.map((i) => i.type));
      expect(tool.outputs.map((o) => type(o.value as never, "output"))).toEqual(legacy.outputs.map((o) => o.type));
      const first = tool.inputs[0]!.value as unknown as { formats: string[] };
      expect(first.formats).toEqual([...STRUCTURE_EXTENSIONS]);
    }
  });

  it("leaves the three workflow operations untouched and rejects native model ids", () => {
    expect(WORKFLOW_OPERATION_IDS).toEqual(["moldesk/import-structure@1", "moldesk/structure-analysis@1", "moldesk/boltz@1"]);
    // three legacy entries, the 20 non-legacy registered tools, and the seven native model contracts
    expect(workflowOperationCatalog()).toHaveLength(3 + 20 + 7);
    expect(WORKFLOW_OPERATIONS["moldesk/boltz@1"].inputs[0]).toMatchObject({ name: "sequence", type: "protein_sequence" });
    const doc = fs.readFileSync(new URL("../../../../examples/workflows/boltz-analysis.yaml", import.meta.url), "utf8");
    expect(parseWorkflowDocument(doc).valid).toBe(true);
    const rejected = parseWorkflowDocument(doc.replace("moldesk/boltz@1", "moldesk/model/boltz@1"));
    expect(rejected.valid).toBe(false);
    expect(rejected.diagnostics.some((diagnostic) => diagnostic.path === "spec.steps[0].uses")).toBe(true);
  });
});
