import type { CompareOptions } from "../../../analysis/compare.js";
import { defineTool } from "../../tool-definition.js";
import { COMPARE_DATA_SCHEMA } from "../compare-shared.js";
import { NEW_TOOL_IMPLEMENTATION_VERSION } from "../shared.js";
import { STRUCTURE_COMPARE_CONTRACT } from "./contract.js";
import { structureCompareExecutor } from "./handler.js";

export { STRUCTURE_COMPARE_CONTRACT };

export function createStructureCompareTool(seam: Pick<CompareOptions, "runner"> = {}) {
  return defineTool({
    contract: STRUCTURE_COMPARE_CONTRACT,
    implementationVersion: NEW_TOOL_IMPLEMENTATION_VERSION,
    reportDataSchema: COMPARE_DATA_SCHEMA,
    execute: structureCompareExecutor(seam),
  });
}

export const structureCompareTool = createStructureCompareTool();
