import { describe, expect, it } from "vitest";
import { validateProvidedOperationParameters } from "./parameters.js";
import { getModelOperationContract, getOperationContract } from "./registry.js";

const mpnn = () => getModelOperationContract("proteinmpnn")!;

describe("validateProvidedOperationParameters", () => {
  it("accepts string values with CLI coercion and reports static values", () => {
    const result = validateProvidedOperationParameters(mpnn(), { num_seq_per_target: "2" });
    expect(result.errors).toEqual([]);
    expect(result.supplied).toEqual({ num_seq_per_target: "2" });
    expect(result.staticValues.num_seq_per_target).toBe(2);
  });
  it("rejects unknown, nonstring, unsafe and out-of-range values", () => {
    const c = mpnn();
    expect(validateProvidedOperationParameters(c, { nope: "1" }).errors[0]?.message).toContain("Unknown parameter");
    expect(validateProvidedOperationParameters(c, { num_seq_per_target: 2 }).errors[0]?.message).toContain("must be a string");
    expect(validateProvidedOperationParameters(c, JSON.parse('{"__proto__": "x"}')).errors[0]?.message).toContain("not allowed");
    expect(validateProvidedOperationParameters(c, { num_seq_per_target: "abc" }).errors.length).toBeGreaterThan(0);
    expect(validateProvidedOperationParameters(c, []).errors.length).toBe(1);
  });
  it("defers declared dynamic and random defaults by name only", () => {
    const boltz = getModelOperationContract("boltz")!;
    const result = validateProvidedOperationParameters(boltz, {});
    expect(result.errors).toEqual([]);
    expect(result.unresolved).toEqual(["accelerator", "write_full_pae"]);
    expect(result.staticValues).not.toHaveProperty("accelerator");
    const supplied = validateProvidedOperationParameters(boltz, { accelerator: "cpu" });
    expect(supplied.unresolved).toEqual(["write_full_pae"]);
    expect(supplied.staticValues.accelerator).toBe("cpu");
    const rfd4 = getModelOperationContract("rfd4-proteina")!;
    expect(validateProvidedOperationParameters(rfd4, {}).unresolved).toContain("seed");
  });
  it("rejects every parameter for tools with none", () => {
    const tool = getOperationContract("moldesk/import-structure@1")!;
    expect(validateProvidedOperationParameters(tool, { a: "1" }).errors.length).toBe(1);
    expect(validateProvidedOperationParameters(tool, {}).errors).toEqual([]);
  });
});
