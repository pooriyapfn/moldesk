import { describe, expect, it, vi } from "vitest";
import { validateAdapterCatalog } from "./catalog.js";
import type { ModelAdapterDefinition } from "./index.js";
import { boltzAdapter } from "./boltz/index.js";
import { MODEL_OPERATION_POLICIES, type ModelOperationMetadata } from "./operation-contract.js";
import { validateModelOperationRuntime, type ModelOperationRuntime } from "./operation-runtime.js";

const operation: ModelOperationMetadata = {
  schemaVersion: 1,
  id: "moldesk/model/synthetic@1",
  summary: "Synthetic.",
  input: { name: "input", semantic: "model_input" },
  outputs: [{ id: "models", semantic: "structure", formats: [".cif"], cardinality: "many" }],
  dynamicDefaultParameters: [],
  policies: MODEL_OPERATION_POLICIES,
};

const preset = () => ({
  id: "moldesk/synthetic@1",
  inputs: [{ name: "sequence", value: { kind: "value", semantic: "protein_sequence" }, required: true }],
  parameters: { level: "3" },
  projections: [{ name: "structure", collection: "models", format: ".cif" }],
  prepareInput: () => ({ fileName: "job.json", contents: "{}\n" }),
});

function adapter(runtime: unknown, extras: Partial<ModelAdapterDefinition> = {}): ModelAdapterDefinition {
  return {
    modelName: "synthetic",
    params: [{ name: "level", type: "number", integer: true, min: 1, max: 9, default: 3 }],
    operation,
    operationRuntime: runtime as ModelOperationRuntime,
    ...extras,
  } as ModelAdapterDefinition;
}

describe("validateModelOperationRuntime", () => {
  it("treats an adapter without runtime hooks as valid", () => {
    expect(validateModelOperationRuntime(adapter(undefined))).toEqual([]);
    expect(validateModelOperationRuntime(adapter({}))).toEqual([]);
  });

  it("accepts valid preset and group-hook declarations without invoking them", () => {
    const prepare = vi.fn();
    const groups = vi.fn();
    const runtime = { presets: [{ ...preset(), prepareInput: prepare }], describeOutputGroups: groups };
    expect(validateModelOperationRuntime(adapter(runtime))).toEqual([]);
    expect(prepare).not.toHaveBeenCalled();
    expect(groups).not.toHaveBeenCalled();
  });

  it.each([
    ["duplicate preset IDs", { presets: [preset(), preset()] }, /duplicated/],
    ["malformed preset ID", { presets: [{ ...preset(), id: "Bad ID@1" }] }, /must match/],
    ["unsafe version", { presets: [{ ...preset(), id: "moldesk/x@9007199254740993" }] }, /safe positive-integer/],
    ["missing prepareInput", { presets: [{ ...preset(), prepareInput: undefined }] }, /prepareInput must be a function/],
    ["unknown runtime field", { extra: 1 }, /unknown field "extra"/],
    ["unknown preset field", { presets: [{ ...preset(), extra: 1 }] }, /unknown field "extra"/],
    ["non-function group hook", { describeOutputGroups: "no" }, /describeOutputGroups must be a function/],
    ["duplicate input names", { presets: [{ ...preset(), inputs: [preset().inputs[0], preset().inputs[0]] }] }, /"sequence" is duplicated/],
    ["file input", { presets: [{ ...preset(), inputs: [{ name: "f", value: { kind: "file", semantic: "structure", formats: [".pdb"] }, required: true }] }] }, /preset inputs are inline values/],
    ["duplicate projection names", { presets: [{ ...preset(), projections: [preset().projections[0], preset().projections[0]] }] }, /"structure" is duplicated/],
    ["empty projections", { presets: [{ ...preset(), projections: [] }] }, /nonempty array/],
    ["unknown collection", { presets: [{ ...preset(), projections: [{ name: "s", collection: "nope", format: ".cif" }] }] }, /not an output declared/],
    ["format not declared by the collection", { presets: [{ ...preset(), projections: [{ name: "s", collection: "models", format: ".pdb" }] }] }, /not a declared format/],
    ["malformed format", { presets: [{ ...preset(), projections: [{ name: "s", collection: "models", format: "cif" }] }] }, /leading dot/],
    ["non-string parameter", { presets: [{ ...preset(), parameters: { level: 3 } }] }, /parameters.level must be a string/],
    ["undeclared parameter", { presets: [{ ...preset(), parameters: { other: "1" } }] }, /not a parameter declared/],
    ["dangerous projection name", { presets: [{ ...preset(), projections: [{ name: "constructor", collection: "models", format: ".cif" }] }] }, /dangerous/],
  ])("rejects %s", (_name, runtime, pattern) => {
    const errors = validateModelOperationRuntime(adapter(runtime));
    expect(errors.join("\n")).toMatch(pattern);
    expect(errors.every((message) => message.startsWith('Adapter "synthetic" operation runtime:'))).toBe(true);
  });

  it("rejects non-plain runtime objects and accessors without invoking getters", () => {
    expect(validateModelOperationRuntime(adapter([]))[0]).toMatch(/plain object/);
    const getter = vi.fn(() => []);
    const runtime = Object.defineProperty({}, "presets", { get: getter, enumerable: true });
    expect(validateModelOperationRuntime(adapter(runtime)).join()).toMatch(/accessor/);
    expect(getter).not.toHaveBeenCalled();
  });
});

describe("validateAdapterCatalog with executable integrations", () => {
  const manifests = [{ name: "boltz", status: "available" as const }];

  it("accepts the Boltz runtime and reports invalid declarations deterministically", () => {
    expect(validateAdapterCatalog(manifests, { boltz: boltzAdapter })).toEqual([]);
    const broken = { ...boltzAdapter, operationRuntime: { presets: [{ ...boltzAdapter.operationRuntime!.presets![0]!, parameters: { nope: "1" } }] } };
    const errors = validateAdapterCatalog(manifests, { boltz: broken });
    expect(errors).toEqual([expect.stringContaining("not a parameter declared by the adapter")]);
    expect(validateAdapterCatalog(manifests, { boltz: broken })).toEqual(errors);
  });
});
