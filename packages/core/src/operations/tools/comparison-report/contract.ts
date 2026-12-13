import type { ToolOperationContract } from "@moldesk/adapters";
import { COMPARE_INPUTS, COMPARE_PARAMETER_RULES, COMPARE_PARAMETERS } from "../compare-shared.js";
import { REPORT_OUTPUT, toolContract, uncachedPolicies } from "../shared.js";

export const COMPARISON_REPORT_CONTRACT: ToolOperationContract = toolContract({
  id: "moldesk/comparison-report@1",
  summary: "Superpose two structures and write an offline overlay report with a deviation chart.",
  handler: "comparison-report",
  inputs: [...COMPARE_INPUTS],
  outputs: [
    { name: "html", value: { kind: "file", semantic: "artifact", formats: [".html"] }, minItems: 1, maxItems: 1, source: { kind: "tool-result" } },
    REPORT_OUTPUT,
  ],
  parameters: [
    ...COMPARE_PARAMETERS,
    { name: "deviation_threshold", type: "number", default: 2, min: 0, description: "Highlight residues deviating more than this many angstrom (0 or more)." },
  ],
  parameterRules: [...COMPARE_PARAMETER_RULES],
  requirements: { installation: "tool-dependencies", dependencies: [{ id: "usalign" }, { id: "viewer-bundle" }] },
  effects: { network: "none" },
  policies: uncachedPolicies("Reports embed generated identifiers and depend on an external executable."),
});
