import type { CompareOptions } from "../../../analysis/compare.js";
import { defineTool } from "../../tool-definition.js";
import { NEW_TOOL_IMPLEMENTATION_VERSION } from "../shared.js";
import { COMPARISON_REPORT_CONTRACT } from "./contract.js";
import { comparisonReportExecutor, COMPARISON_REPORT_DATA_SCHEMA } from "./handler.js";

export { COMPARISON_REPORT_CONTRACT };

export function createComparisonReportTool(seam: Pick<CompareOptions, "runner"> = {}) {
  return defineTool({
    contract: COMPARISON_REPORT_CONTRACT,
    implementationVersion: NEW_TOOL_IMPLEMENTATION_VERSION,
    reportDataSchema: COMPARISON_REPORT_DATA_SCHEMA,
    execute: comparisonReportExecutor(seam),
  });
}

export const comparisonReportTool = createComparisonReportTool();
