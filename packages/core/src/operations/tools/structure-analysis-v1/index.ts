import { defineTool } from "../../tool-definition.js";
import { STRUCTURE_ANALYSIS_V1_CONTRACT } from "./contract.js";
import { executeStructureAnalysisV1, materializeStructureAnalysisV1 } from "./handler.js";

export { STRUCTURE_ANALYSIS_V1_CONTRACT };

/** Legacy report format: no `reportDataSchema` so the historical envelope is retained. */
export const structureAnalysisV1Tool = defineTool({
  contract: STRUCTURE_ANALYSIS_V1_CONTRACT,
  implementationVersion: "1.0.0",
  execute: executeStructureAnalysisV1,
  materializeCacheHit: materializeStructureAnalysisV1,
});
