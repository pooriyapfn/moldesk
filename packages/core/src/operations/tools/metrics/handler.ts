import { computeStructureMetric, type MetricName } from "../../../analysis/metrics.js";
import type { ToolExecutionContext, ToolProducedResult } from "../../tool-definition.js";
import { boundFile, writeToolReport } from "../shared.js";

export const METRIC_DATA_SCHEMA: Record<string, unknown> = {
  type: "object",
  required: ["metric", "analyzedModel"],
  properties: { metric: { type: "string" }, analyzedModel: { type: "integer", enum: [0] } },
};

export function metricExecutor(metric: MetricName): (context: ToolExecutionContext) => Promise<ToolProducedResult> {
  return async (context) => {
    const structure = boundFile(context, "structure");
    const projection = await computeStructureMetric(metric, structure.path, {
      bfactorIsPlddt: context.parameters["bfactor_is_plddt"] === true,
    });
    await writeToolReport(context, METRIC_DATA_SCHEMA, projection.data, projection.warnings);
    return { outputs: { report: [{ path: "report.json" }] } };
  };
}
