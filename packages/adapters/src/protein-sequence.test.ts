import { describe, expect, it } from "vitest";
import { MAX_PROTEIN_SEQUENCE_LENGTH, normalizeProteinSequence } from "./protein-sequence.js";

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

describe("normalizeProteinSequence", () => {
  it("trims, upper-cases and accepts the standard alphabet", () => {
    expect(normalizeProteinSequence("  acdefghiklmnpqrstvwy \n")).toBe("ACDEFGHIKLMNPQRSTVWY");
  });

  it("rejects non-strings, empty and non-standard input with INVALID_PROTEIN_SEQUENCE", () => {
    for (const value of [undefined, 12, { sequence: "A" }, "", "   ", "ACDX", "AC DE", "ACD-E", "BJOUZ"]) {
      expect(codeOf(() => normalizeProteinSequence(value)), String(value)).toBe("INVALID_PROTEIN_SEQUENCE");
    }
  });

  it("enforces the 4096-residue boundary", () => {
    expect(MAX_PROTEIN_SEQUENCE_LENGTH).toBe(4096);
    expect(normalizeProteinSequence("A".repeat(4096))).toHaveLength(4096);
    expect(() => normalizeProteinSequence("A".repeat(4097))).toThrow(/4097 residues; the single-chain limit is 4096/);
  });

  it("keeps the original remediation text", () => {
    try {
      normalizeProteinSequence("ZZ");
    } catch (error) {
      expect((error as { remediation?: string }).remediation).toBe("Use only ACDEFGHIKLMNPQRSTVWY.");
    }
  });
});
