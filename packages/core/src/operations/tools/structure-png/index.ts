import type { ExportPngOptions } from "../../../analysis/export-png.js";
import { defineTool } from "../../tool-definition.js";
import { NEW_TOOL_IMPLEMENTATION_VERSION } from "../shared.js";
import { STRUCTURE_PNG_CONTRACT } from "./contract.js";
import { structurePngExecutor, STRUCTURE_PNG_DATA_SCHEMA } from "./handler.js";

export { STRUCTURE_PNG_CONTRACT };

export function createStructurePngTool(seam: Pick<ExportPngOptions, "render"> = {}) {
  return defineTool({
    contract: STRUCTURE_PNG_CONTRACT,
    implementationVersion: NEW_TOOL_IMPLEMENTATION_VERSION,
    reportDataSchema: STRUCTURE_PNG_DATA_SCHEMA,
    execute: structurePngExecutor(seam),
  });
}

export const structurePngTool = createStructurePngTool();
