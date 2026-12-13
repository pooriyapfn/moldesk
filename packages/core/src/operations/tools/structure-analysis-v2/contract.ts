import type { ToolOperationContract } from "@moldesk/adapters";
import { BFACTOR_PARAMETER, REPORT_OUTPUT, STRUCTURE_INPUT, toolContract, uncachedPolicies } from "../shared.js";

export const STRUCTURE_ANALYSIS_V2_CONTRACT: ToolOperationContract = toolContract({
  id: "moldesk/structure-analysis@2",
  summary: "Analyze any structure (protein, nucleic acid, ligands) into a moldesk.tool-report; confidence is declared-only.",
  handler: "structure-analysis-v2",
  inputs: [STRUCTURE_INPUT()],
  outputs: [REPORT_OUTPUT],
  parameters: [BFACTOR_PARAMETER],
  policies: uncachedPolicies("Analysis reports are not cached by default; the tool is cheap to rerun."),
});
