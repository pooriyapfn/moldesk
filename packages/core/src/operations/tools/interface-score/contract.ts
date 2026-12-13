import type { ToolOperationContract } from "@moldesk/adapters";
import { REPORT_OUTPUT, toolContract, uncachedPolicies } from "../shared.js";

export const INTERFACE_SCORE_CONTRACT: ToolOperationContract = toolContract({
  id: "moldesk/interface-score@1",
  summary: "Score a modeled two-protein interface with ipSAE from explicitly declared structure, PAE and confidence files.",
  handler: "interface-score",
  inputs: [
    { name: "structure", value: { kind: "file", semantic: "structure", formats: [".cif", ".mmcif"] }, required: true },
    { name: "pae", value: { kind: "file", semantic: "array", formats: [".npz"] }, required: true },
    { name: "confidence", value: { kind: "file", semantic: "json", formats: [".json"] }, required: true },
    { name: "plddt", value: { kind: "file", semantic: "array", formats: [".npz"] }, required: false },
  ],
  outputs: [
    REPORT_OUTPUT,
    { name: "artifacts", value: { kind: "file", semantic: "artifact", formats: [".json", ".txt", ".cif", ".npz"] }, minItems: 0, source: { kind: "tool-result" } },
  ],
  parameters: [
    { name: "target_chain", type: "string", required: true, description: "Author chain id of the target." },
    { name: "binder_chain", type: "string", required: true, description: "Author chain id of the binder." },
    { name: "pae_cutoff", type: "number", integer: true, default: 15, min: 1, max: 100, description: "PAE cutoff in angstrom." },
    { name: "distance_cutoff", type: "number", integer: true, default: 15, min: 1, max: 100, description: "Distance cutoff in angstrom." },
  ],
  parameterRules: [
    { kind: "nonempty", parameter: "target_chain" },
    { kind: "nonempty", parameter: "binder_chain" },
    { kind: "distinct", parameters: ["target_chain", "binder_chain"] },
  ],
  requirements: { installation: "tool-dependencies", dependencies: [{ id: "ipsae" }] },
  effects: { network: "none" },
  policies: uncachedPolicies("Scoring runs an external managed environment; results are not reused across runs."),
});
