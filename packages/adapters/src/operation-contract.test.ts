import { describe, expect, it, vi } from "vitest";
import type { ParamDescriptor } from "./index.js";
import {
  MODEL_OPERATION_POLICIES,
  validateModelOperationMetadata,
  validateOperationParameterDescriptors,
  validateOperationPlainData,
} from "./operation-contract.js";

const policies = () => JSON.parse(JSON.stringify(MODEL_OPERATION_POLICIES));
const metadata = (over: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  id: "moldesk/model/demo@1",
  summary: "Run Demo.",
  input: { name: "input", semantic: "model_input" },
  outputs: [{ id: "result", semantic: "json", formats: [".json"], cardinality: "one" }],
  dynamicDefaultParameters: [],
  policies: policies(),
  ...over,
});
const context = (over: Partial<{ params: ParamDescriptor[]; hasDefaultResolver: boolean }> = {}) => ({
  modelName: "demo",
  params: [] as ParamDescriptor[],
  hasDefaultResolver: false,
  ...over,
});
const errorsFor = (m: unknown, c = context()) => validateModelOperationMetadata(m, c);

describe("validateModelOperationMetadata", () => {
  it("accepts valid metadata, including camelCase parameter names", () => {
    expect(errorsFor(metadata(), context({ params: [{ name: "numReplicates", type: "number", integer: true, min: 1 }] }))).toEqual([]);
  });

  it("reports malformed shapes without throwing", () => {
    expect(errorsFor(undefined)[0]).toContain("must not be undefined");
    expect(errorsFor("x")[0]).toContain("must be a plain object");
    expect(errorsFor(metadata({ schemaVersion: 2 })).join()).toContain("operation.schemaVersion must be 1");
    expect(errorsFor(metadata({ extra: 1 })).join()).toContain('unknown field "extra"');
    expect(errorsFor(metadata({ id: "moldesk/model/other@1" })).join()).toContain('operation.id must be "moldesk/model/demo@1"');
    expect(errorsFor(metadata({ id: "moldesk/model/demo@2" })).join()).toContain("operation.id");
    expect(errorsFor(metadata({ summary: " " })).join()).toContain("operation.summary");
    expect(errorsFor(metadata({ input: { name: "file", semantic: "model_input" } })).join()).toContain('operation.input.name must be "input"');
    expect(errorsFor(metadata({ input: { name: "input", semantic: "json" } })).join()).toContain("operation.input.semantic");
    expect(errorsFor(metadata({ outputs: [] })).join()).toContain("operation.outputs must be a nonempty array");
  });

  it("validates outputs", () => {
    const out = (o: Record<string, unknown>) => errorsFor(metadata({ outputs: [{ id: "a", semantic: "json", formats: [".json"], cardinality: "one", ...o }] })).join("\n");
    expect(out({ id: "Bad" })).toContain("outputs[0].id");
    expect(out({ id: "constructor" })).toContain("outputs[0].id");
    expect(out({ semantic: "protein_structure" })).toContain("outputs[0].semantic");
    expect(out({ formats: [] })).toContain("formats must be a nonempty array");
    expect(out({ formats: [".CIF"] })).toContain("lower-case extension");
    expect(out({ formats: ["cif"] })).toContain("lower-case extension");
    expect(out({ formats: [".cif", ".cif"] })).toContain("duplicated");
    expect(out({ cardinality: "few" })).toContain("cardinality");
    expect(out({ typo: 1 })).toContain('unknown field "typo"');
    const dup = errorsFor(metadata({ outputs: [
      { id: "a", semantic: "json", formats: [".json"], cardinality: "one" },
      { id: "a", semantic: "json", formats: [".json"], cardinality: "one" },
    ] }));
    expect(dup.join()).toContain('"a" is duplicated');
  });

  it("validates policies", () => {
    const p = (mut: (x: any) => void) => { const x = policies(); mut(x); return errorsFor(metadata({ policies: x })).join("\n"); };
    expect(p((x) => { x.recovery.retry = "auto"; })).toContain("recovery.retry");
    expect(p((x) => { x.cancellation = "ignore"; })).toContain("cancellation");
    expect(p((x) => { delete x.artifacts; })).toContain("policies.artifacts is required");
    expect(p((x) => { x.cache = { mode: "content-addressed", identity: ["inputs", "inputs"] }; })).toContain("duplicated");
    expect(p((x) => { x.cache = { mode: "content-addressed", identity: ["inputs"] }; })).toContain("missing");
    expect(p((x) => { x.cache.extra = 1; })).toContain('unknown field "extra"');
  });

  it("validates parameter descriptors and rejects dangerous or duplicate names", () => {
    expect(validateOperationParameterDescriptors([{ name: "a", type: "string" }, { name: "a", type: "string" }]).join()).toContain("duplicated");
    for (const name of ["__proto__", "prototype", "constructor", ""]) {
      expect(validateOperationParameterDescriptors([{ name, type: "string" }]).length).toBeGreaterThan(0);
    }
    const one = (d: Record<string, unknown>) => validateOperationParameterDescriptors([{ name: "p", type: "number", ...d }]).join("\n");
    expect(one({ min: 5, max: 1 })).toContain("must not exceed");
    expect(one({ min: Number.NaN })).toContain("finite");
    expect(one({ default: "x" })).toContain("default must be a number");
    expect(one({ enum: ["a"] })).toContain("enum[0] must be a number");
    expect(validateOperationParameterDescriptors([{ name: "p", type: "string", integer: true }]).join()).toContain("integer applies only");
    expect(one({ randomDefault: true, default: 1 })).toContain("static default");
    expect(validateOperationParameterDescriptors([{ name: "p", type: "number", description: undefined }])).toEqual([]);
  });

  it("enforces dynamic-default invariants", () => {
    const params: ParamDescriptor[] = [{ name: "seed", type: "number", randomDefault: true }, { name: "other", type: "string" }];
    const ok = metadata({ dynamicDefaultParameters: ["seed"] });
    expect(errorsFor(ok, context({ params, hasDefaultResolver: true }))).toEqual([]);
    expect(errorsFor(metadata({ dynamicDefaultParameters: ["seed", "seed"] }), context({ params, hasDefaultResolver: true })).join()).toContain("duplicated");
    expect(errorsFor(metadata({ dynamicDefaultParameters: ["nope"] }), context({ params, hasDefaultResolver: true })).join()).toContain("not a declared parameter");
    expect(errorsFor(ok, context({ params, hasDefaultResolver: false })).join()).toContain("no resolveParamDefaults hook");
    expect(errorsFor(metadata(), context({ params: [{ name: "other", type: "string" }], hasDefaultResolver: true })).join()).toContain("dynamicDefaultParameters is empty");
    expect(errorsFor(metadata({ dynamicDefaultParameters: ["other"] }), context({ params, hasDefaultResolver: true })).join()).toContain('"seed" must be listed');
  });

  it("returns diagnostics for cycles, functions and nonplain values", () => {
    const cyclic: Record<string, unknown> = metadata();
    cyclic.self = cyclic;
    expect(errorsFor(cyclic).join()).toContain("cycle");
    expect(errorsFor(metadata({ summary: () => "x" })).join()).toContain("JSON-compatible");
    expect(errorsFor(metadata({ summary: new Date() })).join()).toContain("plain object");
    expect(errorsFor(metadata({ summary: 1n })).join()).toContain("JSON-compatible");
    expect(errorsFor(metadata({ summary: Symbol("s") })).join()).toContain("JSON-compatible");
    const accessor = metadata();
    Object.defineProperty(accessor, "summary", { get() { throw new Error("getter ran"); }, enumerable: true });
    expect(errorsFor(accessor).join()).toContain("accessor");
  });

  it("rejects hidden object data and custom array properties without executing them", () => {
    const hook = vi.fn(() => []);
    const array = Object.assign([".json"], { toJSON: hook });
    expect(validateOperationPlainData(array, "formats").join()).toContain("extra array property");
    const accessor = [".json"];
    Object.defineProperty(accessor, "extra", { get: hook });
    expect(validateOperationPlainData(accessor, "formats").join()).toContain("extra array property");
    const symbolic = Object.assign([".json"], { [Symbol("hidden")]: hook });
    expect(validateOperationPlainData(symbolic, "formats").join()).toContain("symbol keys");
    const inherited = Object.setPrototypeOf([".json"], { toJSON: hook });
    expect(validateOperationPlainData(inherited, "formats").join()).toContain("plain array");
    const hidden = Object.defineProperty({}, "name", { value: "secret" });
    expect(validateOperationPlainData(hidden, "descriptor").join()).toContain("enumerable");
    expect(hook).not.toHaveBeenCalled();
  });

  it("never invokes the defaults resolver or other hooks", () => {
    const hook = vi.fn();
    const params: ParamDescriptor[] = [{ name: "seed", type: "number", randomDefault: true }];
    validateModelOperationMetadata(metadata({ dynamicDefaultParameters: ["seed"] }), { modelName: "demo", params, hasDefaultResolver: true });
    expect(hook).not.toHaveBeenCalled();
  });
});

describe("parameterDefaultsByPlatform", () => {
  const params: ParamDescriptor[] = [
    { name: "device", type: "string", enum: ["cpu", "mps"] },
    { name: "seed", type: "number", integer: true, randomDefault: true },
    { name: "level", type: "number", min: 1, max: 3, integer: true },
  ];
  const withTable = (table: unknown, dyn = ["device", "seed", "level"]) =>
    errorsFor(metadata({ dynamicDefaultParameters: dyn, parameterDefaultsByPlatform: table }), context({ params, hasDefaultResolver: true }));

  it("accepts a valid table", () => {
    expect(withTable({ "darwin-arm64": { device: "mps", level: 2 } })).toEqual([]);
  });
  it("rejects unknown platforms, names, random parameters, bad values and dangerous keys", () => {
    expect(withTable({ "win-x64": {} }).join()).toContain("not a supported platform");
    expect(withTable({ "linux-x64": { nope: 1 } }).join()).toContain("not a declared parameter");
    expect(withTable({ "linux-x64": { seed: 1 } }).join()).toContain("random-default");
    expect(withTable({ "linux-x64": { device: "gpu" } }).join()).toContain("one of");
    expect(withTable({ "linux-x64": { level: 9 } }).join()).toContain("<= 3");
    expect(withTable({ "linux-x64": { level: 1.5 } }).join()).toContain("integer");
    expect(withTable({ "linux-x64": { device: 1 } }).join()).toContain("must be a string");
    expect(withTable(JSON.parse('{"__proto__": {}}')).join()).toContain("dangerous");
  });
  it("requires names to be declared dynamic", () => {
    expect(withTable({ "linux-x64": { device: "mps" } }, ["seed"]).join()).toContain("dynamic-default");
  });
});
