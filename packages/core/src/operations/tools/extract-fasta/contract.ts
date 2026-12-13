import type { ToolOperationContract } from "@moldesk/adapters";
import { REPORT_OUTPUT, STRUCTURE_INPUT, toolContract, uncachedPolicies } from "../shared.js";

export const EXTRACT_FASTA_CONTRACT: ToolOperationContract = toolContract({
  id: "moldesk/extract-fasta@1",
  summary: "Write one FASTA record per polymer chain of a structure.",
  handler: "extract-fasta",
  inputs: [STRUCTURE_INPUT()],
  outputs: [
    { name: "sequences", value: { kind: "file", semantic: "sequence", formats: [".fa"] }, minItems: 1, maxItems: 1, source: { kind: "tool-result" } },
    REPORT_OUTPUT,
  ],
  policies: uncachedPolicies("Extraction is cheap and not cached by default."),
});
