import type { ToolOperationContract } from "@moldesk/adapters";
import { COMPARE_INPUTS, COMPARE_PARAMETER_RULES, COMPARE_PARAMETERS } from "../compare-shared.js";
import { REPORT_OUTPUT, toolContract, uncachedPolicies } from "../shared.js";

export const STRUCTURE_COMPARE_CONTRACT: ToolOperationContract = toolContract({
  id: "moldesk/structure-compare@1",
  summary: "Superpose and score two structures with the verified US-align (A onto B).",
  handler: "structure-compare",
  inputs: [...COMPARE_INPUTS],
  outputs: [REPORT_OUTPUT],
  parameters: [...COMPARE_PARAMETERS],
  parameterRules: COMPARE_PARAMETER_RULES,
  requirements: { installation: "tool-dependencies", dependencies: [{ id: "usalign" }] },
  effects: { network: "none" },
  policies: uncachedPolicies("Alignment depends on an external executable; results are not reused across runs."),
});
