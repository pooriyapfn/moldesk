import { defineTool } from "../../tool-definition.js";
import { NEW_TOOL_IMPLEMENTATION_VERSION } from "../shared.js";
import { STRUCTURE_INSPECT_CONTRACT } from "./contract.js";
import { executeStructureInspect, STRUCTURE_INSPECT_DATA_SCHEMA } from "./handler.js";

export { STRUCTURE_INSPECT_CONTRACT };

export const structureInspectTool = defineTool({
  contract: STRUCTURE_INSPECT_CONTRACT,
  implementationVersion: NEW_TOOL_IMPLEMENTATION_VERSION,
  reportDataSchema: STRUCTURE_INSPECT_DATA_SCHEMA,
  execute: executeStructureInspect,
});
