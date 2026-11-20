import type { MetricName } from "../../../analysis/metrics.js";
import { defineTool, type ToolDefinition } from "../../tool-definition.js";
import { NEW_TOOL_IMPLEMENTATION_VERSION } from "../shared.js";
import { metricContract } from "./contracts.js";
import { METRIC_DATA_SCHEMA, metricExecutor } from "./handler.js";

export { METRIC_CONTRACTS, metricContract, metricOperationId } from "./contracts.js";

function metricTool(metric: MetricName): ToolDefinition {
  return defineTool({
    contract: metricContract(metric),
    implementationVersion: NEW_TOOL_IMPLEMENTATION_VERSION,
    reportDataSchema: METRIC_DATA_SCHEMA,
    execute: metricExecutor(metric),
  });
}

export const metricRadiusOfGyrationTool = metricTool("radius-of-gyration");
export const metricCenterOfMassTool = metricTool("center-of-mass");
export const metricBoundingBoxTool = metricTool("bounding-box");
export const metricConfidenceTool = metricTool("confidence");
export const metricSecondaryStructureTool = metricTool("secondary-structure");
export const metricChainSummaryTool = metricTool("chain-summary");
export const metricSequenceGapsTool = metricTool("sequence-gaps");

export const METRIC_TOOLS: readonly ToolDefinition[] = Object.freeze([
  metricRadiusOfGyrationTool,
  metricCenterOfMassTool,
  metricBoundingBoxTool,
  metricConfidenceTool,
  metricSecondaryStructureTool,
  metricChainSummaryTool,
  metricSequenceGapsTool,
]);
