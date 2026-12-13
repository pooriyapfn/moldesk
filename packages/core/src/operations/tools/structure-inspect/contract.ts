import type { ToolOperationContract } from "@moldesk/adapters";
import { DEFAULT_INSPECT_RADIUS, MAX_INSPECT_RADIUS } from "../../../analysis/inspect.js";
import { BFACTOR_PARAMETER, REPORT_OUTPUT, STRUCTURE_INPUT, toolContract, uncachedPolicies } from "../shared.js";

export const STRUCTURE_INSPECT_CONTRACT: ToolOperationContract = toolContract({
  id: "moldesk/structure-inspect@1",
  summary: "Inspect the residues matching a selector and their neighbours within a radius (angstrom).",
  handler: "structure-inspect",
  inputs: [STRUCTURE_INPUT()],
  outputs: [REPORT_OUTPUT],
  parameters: [
    { name: "selector", type: "string", required: true, description: "Residue selector, e.g. A:10-20 (auth ids unless label=true)." },
    { name: "radius", type: "number", default: DEFAULT_INSPECT_RADIUS, min: 0, max: MAX_INSPECT_RADIUS, description: "Neighbour radius in angstrom (greater than 0)." },
    { name: "label", type: "boolean", default: false, description: "Interpret chain and residue numbers as label ids." },
    BFACTOR_PARAMETER,
  ],
  parameterRules: [
    { kind: "nonempty", parameter: "selector" },
    { kind: "exclusive-minimum", parameter: "radius", value: 0 },
  ],
  policies: uncachedPolicies("Inspection reports are not cached by default."),
});
