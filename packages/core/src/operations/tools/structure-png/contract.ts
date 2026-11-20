import type { ToolOperationContract } from "@moldesk/adapters";
import { PNG_DEFAULTS, PNG_MAX_DIMENSION, PNG_MIN_DIMENSION } from "../../../analysis/export-png.js";
import { BFACTOR_PARAMETER, REPORT_OUTPUT, toolContract, uncachedPolicies } from "../shared.js";
import { COLOR_BY_PARAMETER, VIEW_SCENE_INPUT, VIEW_STRUCTURE_INPUT } from "../structure-report/contract.js";

export const STRUCTURE_PNG_CONTRACT: ToolOperationContract = toolContract({
  id: "moldesk/structure-png@1",
  summary: "Render a structure to a PNG of the molecular viewport with the real Mol* renderer in a local Chrome/Chromium.",
  handler: "structure-png",
  inputs: [VIEW_STRUCTURE_INPUT, VIEW_SCENE_INPUT],
  outputs: [
    { name: "image", value: { kind: "file", semantic: "artifact", formats: [".png"] }, minItems: 1, maxItems: 1, source: { kind: "tool-result" } },
    REPORT_OUTPUT,
  ],
  parameters: [
    { name: "width", type: "number", integer: true, default: PNG_DEFAULTS.width, min: PNG_MIN_DIMENSION, max: PNG_MAX_DIMENSION, description: "Output width in pixels." },
    { name: "height", type: "number", integer: true, default: PNG_DEFAULTS.height, min: PNG_MIN_DIMENSION, max: PNG_MAX_DIMENSION, description: "Output height in pixels." },
    { name: "representation", type: "string", default: PNG_DEFAULTS.representation, enum: ["cartoon", "sticks", "surface"], description: "Polymer representation." },
    COLOR_BY_PARAMETER,
    { name: "background", type: "string", default: PNG_DEFAULTS.background, enum: ["white", "black", "transparent"], description: "Image background." },
    { name: "show_ligands", type: "boolean", default: PNG_DEFAULTS.showLigands, description: "Draw ligands and ions." },
    { name: "show_water", type: "boolean", default: PNG_DEFAULTS.showWater, description: "Draw water molecules." },
    BFACTOR_PARAMETER,
  ],
  requirements: { installation: "tool-dependencies", dependencies: [{ id: "chromium" }, { id: "viewer-bundle" }] },
  effects: { network: "none" },
  policies: uncachedPolicies("Rendered pixels are not promised identical across browser, platform and GPU versions."),
});
