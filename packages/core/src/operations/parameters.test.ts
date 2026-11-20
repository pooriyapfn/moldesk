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
  describe("tool parameter rules", () => {
    const contract = {
      parameters: [
        { name: "selector", type: "string" as const, required: true },
        { name: "chain_a", type: "string" as const },
        { name: "chain_b", type: "string" as const },
        { name: "radius", type: "number" as const, default: 5, min: 0, max: 30 },
        { name: "multimer", type: "boolean" as const, default: false },
      ],
      parameterDefaults: { dynamic: [], random: [], resolution: "execution-preflight" as const },
      parameterRules: [
        { kind: "nonempty" as const, parameter: "selector" },
        { kind: "distinct" as const, parameters: ["chain_a", "chain_b"] as [string, string] },
        { kind: "exclusive-minimum" as const, parameter: "radius", value: 0 },
        { kind: "forbids-when" as const, parameter: "multimer", equals: true, forbidden: ["chain_a", "chain_b"] },
      ],
    };
    it("accepts valid values", () => {
      expect(validateProvidedOperationParameters(contract, { selector: "A:1", chain_a: "A", chain_b: "B" }).errors).toEqual([]);
    });
    it("rejects whitespace-only, equal, zero and forbidden values", () => {
      const names = (supplied: Record<string, string>) => validateProvidedOperationParameters(contract, supplied).errors.map((e) => e.name);
      expect(names({ selector: "   " })).toEqual(["selector"]);
      expect(names({ selector: "A", chain_a: "A", chain_b: "A" })).toEqual(["chain_b"]);
      expect(names({ selector: "A", radius: "0" })).toEqual(["radius"]);
      expect(names({ selector: "A", multimer: "true", chain_a: "A" })).toEqual(["chain_a"]);
      expect(names({ selector: "A", multimer: "false", chain_a: "A" })).toEqual([]);
    });
  });
});
