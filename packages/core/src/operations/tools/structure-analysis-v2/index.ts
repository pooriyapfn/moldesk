import { defineTool } from "../../tool-definition.js";
import { NEW_TOOL_IMPLEMENTATION_VERSION } from "../shared.js";
import { STRUCTURE_ANALYSIS_V2_CONTRACT } from "./contract.js";
import { executeStructureAnalysisV2, STRUCTURE_ANALYSIS_V2_DATA_SCHEMA } from "./handler.js";

export { STRUCTURE_ANALYSIS_V2_CONTRACT };

export const structureAnalysisV2Tool = defineTool({
  contract: STRUCTURE_ANALYSIS_V2_CONTRACT,
  implementationVersion: NEW_TOOL_IMPLEMENTATION_VERSION,
  reportDataSchema: STRUCTURE_ANALYSIS_V2_DATA_SCHEMA,
  execute: executeStructureAnalysisV2,
});
