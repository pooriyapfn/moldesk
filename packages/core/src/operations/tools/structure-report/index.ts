import { defineTool } from "../../tool-definition.js";
import { NEW_TOOL_IMPLEMENTATION_VERSION } from "../shared.js";
import { STRUCTURE_REPORT_CONTRACT } from "./contract.js";
import { executeStructureReport, STRUCTURE_REPORT_DATA_SCHEMA } from "./handler.js";

export { STRUCTURE_REPORT_CONTRACT };

export const structureReportTool = defineTool({
  contract: STRUCTURE_REPORT_CONTRACT,
  implementationVersion: NEW_TOOL_IMPLEMENTATION_VERSION,
  reportDataSchema: STRUCTURE_REPORT_DATA_SCHEMA,
  execute: executeStructureReport,
});
