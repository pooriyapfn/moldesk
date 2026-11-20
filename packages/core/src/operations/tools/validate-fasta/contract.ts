import type { ToolOperationContract } from "@moldesk/adapters";
import { REPORT_OUTPUT, toolContract, uncachedPolicies } from "../shared.js";

export const VALIDATE_FASTA_CONTRACT: ToolOperationContract = toolContract({
  id: "moldesk/validate-fasta@1",
  summary: "Validate a FASTA file (alphabet, duplicate headers, empty records) without repairing it.",
  handler: "validate-fasta",
  inputs: [{ name: "sequences", value: { kind: "file", semantic: "sequence", formats: [".fa", ".fasta", ".faa"] }, required: true }],
  outputs: [REPORT_OUTPUT],
  policies: uncachedPolicies("Validation is cheap and not cached by default."),
});
