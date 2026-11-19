import { MoldeskError } from "@moldesk/registry";

/** Single-chain residue limit for the legacy monomer workflow path. Not applied to native model jobs. */
export const MAX_PROTEIN_SEQUENCE_LENGTH = 4096;

const STANDARD_AMINO_ACIDS = /^[ACDEFGHIKLMNPQRSTVWY]+$/;

/** Trim, upper-case and validate one standard-amino-acid chain. Pure: no I/O. */
export function normalizeProteinSequence(value: unknown): string {
  if (typeof value !== "string") {
    throw new MoldeskError({
      code: "INVALID_PROTEIN_SEQUENCE",
      message: "Protein sequence input must be a plain sequence string, not a structured model job.",
      remediation: "Pass one chain of standard amino-acid letters, for example ACDEFGHIKLMNPQRSTVWY.",
    });
  }
  const sequence = value.trim().toUpperCase();
  if (sequence.length === 0) {
    throw new MoldeskError({
      code: "INVALID_PROTEIN_SEQUENCE",
      message: "Protein sequence input is empty.",
      remediation: "Provide at least one standard amino-acid letter.",
    });
  }
  if (sequence.length > MAX_PROTEIN_SEQUENCE_LENGTH) {
    throw new MoldeskError({
      code: "INVALID_PROTEIN_SEQUENCE",
      message: `Protein sequence has ${sequence.length} residues; the single-chain limit is ${MAX_PROTEIN_SEQUENCE_LENGTH}.`,
      remediation: "Shorten the sequence to one supported chain.",
    });
  }
  if (!STANDARD_AMINO_ACIDS.test(sequence)) {
    throw new MoldeskError({
      code: "INVALID_PROTEIN_SEQUENCE",
      message: "Protein sequence contains characters outside the standard amino-acid alphabet.",
      remediation: "Use only ACDEFGHIKLMNPQRSTVWY.",
    });
  }
  return sequence;
}
