import type { OperationValueDescriptor } from "@moldesk/adapters";
import { describe, expect, it } from "vitest";
import { checkAssignable, descriptorAcceptsExtension, isSingleton, legacyTokenDescriptor } from "./typing.js";

const file = (semantic: string, formats: string[], containsProtein = false): OperationValueDescriptor =>
  ({ kind: "file", semantic, formats, ...(containsProtein ? { containsProtein: true } : {}) }) as OperationValueDescriptor;
const one = { minItems: 1, maxItems: 1 };

describe("checkAssignable", () => {
  it("accepts equal semantics with format-set inclusion", () => {
    expect(checkAssignable(file("structure", [".pdb"]), file("structure", [".pdb", ".cif"]), one)).toEqual([]);
  });
  it("requires the whole producer format set to be accepted, not just an intersection", () => {
    const mismatch = checkAssignable(file("structure", [".pdb", ".cif"]), file("structure", [".pdb"]), one);
    expect(mismatch.map((m) => m.code)).toEqual(["formats"]);
  });
  it("distinguishes files from inline values and FASTA from protein_sequence", () => {
    const seqValue: OperationValueDescriptor = { kind: "value", semantic: "protein_sequence" };
    expect(checkAssignable(file("sequence", [".fasta"]), seqValue, one)[0]?.code).toBe("kind");
    expect(checkAssignable(file("json", [".json"]), { kind: "value", semantic: "json" }, one)[0]?.code).toBe("kind");
    expect(checkAssignable(seqValue, seqValue, one)).toEqual([]);
  });
  it("requires equal semantics and a protein guarantee", () => {
    expect(checkAssignable(file("table", [".csv"]), file("json", [".csv"]), one)[0]?.code).toBe("semantic");
    expect(checkAssignable(file("structure", [".pdb"]), file("structure", [".pdb"], true), one)[0]?.code).toBe("protein");
    expect(checkAssignable(file("structure", [".pdb"], true), file("structure", [".pdb"], true), one)).toEqual([]);
  });
  it("binds a collection to a scalar only when proven singular", () => {
    const d = file("structure", [".cif"]);
    expect(checkAssignable(d, d, one)).toEqual([]);
    expect(checkAssignable(d, d, { minItems: 0, maxItems: 1 })[0]?.code).toBe("cardinality");
    expect(checkAssignable(d, d, { minItems: 1 })[0]?.code).toBe("cardinality");
    expect(checkAssignable(d, d, { minItems: 1, maxItems: 4 })[0]?.code).toBe("cardinality");
    expect(isSingleton(one)).toBe(true);
    expect(isSingleton(undefined)).toBe(false);
  });
  it("keeps dotted extensions apart from legacy storage tokens", () => {
    const d = legacyTokenDescriptor("structure_file");
    expect(descriptorAcceptsExtension(d, ".CIF")).toBe(true);
    expect(descriptorAcceptsExtension(d, "mmcif")).toBe(false);
    expect(descriptorAcceptsExtension({ kind: "value", semantic: "json" }, ".json")).toBe(false);
  });
});
