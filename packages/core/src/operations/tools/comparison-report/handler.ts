import type { ViewerBundle } from "@moldesk/visualizer";
import { compareStructureFiles, type CompareOptions } from "../../../analysis/compare.js";
import type { ToolExecutionContext, ToolProducedResult } from "../../tool-definition.js";
import { boundFile, warningsOf, writeToolReport } from "../shared.js";
import { COMPARE_DATA_SCHEMA, compareOptionsFrom, normalizeCompareResult } from "../compare-shared.js";

export const COMPARISON_REPORT_DATA_SCHEMA: Record<string, unknown> = {
  ...COMPARE_DATA_SCHEMA,
  required: [...(COMPARE_DATA_SCHEMA["required"] as string[]), "deviationThreshold", "residuesAboveThreshold"],
};

export function comparisonReportExecutor(seam: Pick<CompareOptions, "runner"> = {}) {
  return async (context: ToolExecutionContext): Promise<ToolProducedResult> => {
    const a = boundFile(context, "a");
    const b = boundFile(context, "b");
    const bundle = context.dependencies["viewer-bundle"]?.handle as ViewerBundle | undefined;
    if (!bundle) throw new Error("The viewer-bundle dependency was not resolved.");
    const threshold = Number(context.parameters["deviation_threshold"]);
    // The comparison is computed independently here; no JSON report is trusted or re-opened.
    const envelope = await compareStructureFiles(a.path, b.path, {
      ...compareOptionsFrom(context),
      ...seam,
      report: { outputPath: context.workspace.resolve("report.html"), deviationThreshold: threshold, maxDeviationThreshold: Number.POSITIVE_INFINITY, allowZeroDeviationThreshold: true, bundle },
    });
    const published = envelope.result.report!;
    await writeToolReport(
      context,
      COMPARISON_REPORT_DATA_SCHEMA,
      {
        ...normalizeCompareResult(envelope.result),
        deviationThreshold: published.deviationThreshold,
        residuesAboveThreshold: published.residuesAboveThreshold,
      },
      warningsOf(envelope),
    );
    return { outputs: { html: [{ path: "report.html" }], report: [{ path: "report.json" }] } };
  };
}
