import type { ToolOperationContract } from "@moldesk/adapters";
import { structureFormats, toolContract } from "../shared.js";

export const STRUCTURE_ANALYSIS_V1_CONTRACT: ToolOperationContract = toolContract({
  id: "moldesk/structure-analysis@1",
  summary: "Summarize a protein structure as a moldesk.analysis envelope.",
  handler: "structure-analysis",
  inputs: [
    {
      name: "structure",
      value: { kind: "file", semantic: "structure", formats: structureFormats(), containsProtein: true },
      required: true,
    },
  ],
  outputs: [
    {
      name: "report",
      value: { kind: "file", semantic: "json", formats: [".json"] },
      minItems: 1,
      maxItems: 1,
      source: { kind: "tool-result" },
    },
  ],
});
