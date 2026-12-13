import type { ToolOperationContract } from "@moldesk/adapters";

type ParamDescriptor = ToolOperationContract["parameters"][number];
import { BFACTOR_PARAMETER, REPORT_OUTPUT, toolContract, uncachedPolicies } from "../shared.js";

/** Declared inputs and parameters shared with structure-png. */
export const VIEW_STRUCTURE_INPUT = { name: "structure", value: { kind: "file", semantic: "structure", formats: [".pdb", ".cif", ".mmcif"] }, required: true } as const;
export const VIEW_SCENE_INPUT = { name: "scene", value: { kind: "file", semantic: "json", formats: [".json"] }, required: false } as const;
export const COLOR_BY_PARAMETER = { name: "color_by", type: "string", default: "chain", enum: ["chain", "plddt"], description: "Color by chain or by declared pLDDT." } satisfies ParamDescriptor;

export const STRUCTURE_REPORT_CONTRACT: ToolOperationContract = toolContract({
  id: "moldesk/structure-report@1",
  summary: "Write a self-contained offline Mol* HTML report of one structure.",
  handler: "structure-report",
  inputs: [VIEW_STRUCTURE_INPUT, VIEW_SCENE_INPUT],
  outputs: [
    { name: "html", value: { kind: "file", semantic: "artifact", formats: [".html"] }, minItems: 1, maxItems: 1, source: { kind: "tool-result" } },
    REPORT_OUTPUT,
  ],
  parameters: [
    COLOR_BY_PARAMETER,
    { name: "label", type: "boolean", default: false, description: "Interpret scene selectors as label ids." },
    BFACTOR_PARAMETER,
  ],
  requirements: { installation: "tool-dependencies", dependencies: [{ id: "viewer-bundle" }] },
  effects: { network: "none" },
  policies: uncachedPolicies("Reports embed generated identifiers and are not reused across runs."),
});
