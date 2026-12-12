import type { ToolOperationContract } from "@moldesk/adapters";
import { REPORT_OUTPUT, toolContract, uncachedPolicies } from "../shared.js";

export const ASSAY_RANKING_CONTRACT: ToolOperationContract = toolContract({
  id: "moldesk/assay-ranking@1",
  summary: "Rank candidates by measured assay values (mean of replicates). Ties share a rank; candidates without a measurement are reported unranked.",
  handler: "assay-ranking",
  inputs: [{ name: "measurements", value: { kind: "file", semantic: "table", formats: [".csv"] }, required: true }],
  outputs: [REPORT_OUTPUT],
  parameters: [
    {
      name: "direction",
      type: "string",
      default: "higher-better",
      enum: ["higher-better", "lower-better"],
      description: "Whether larger or smaller measured values rank first.",
    },
  ],
  policies: uncachedPolicies("Ranking is cheap and not cached by default."),
});
