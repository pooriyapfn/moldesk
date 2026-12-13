import { compareStructureFiles } from "../../../analysis/compare.js";
import type { CompareOptions } from "../../../analysis/compare.js";
import type { ToolExecutionContext, ToolProducedResult } from "../../tool-definition.js";
import { boundFile, warningsOf, writeToolReport } from "../shared.js";
import { COMPARE_DATA_SCHEMA, compareOptionsFrom, normalizeCompareResult } from "../compare-shared.js";

/** `seam` is a trusted test seam (stub runner); it is never reachable from workflow YAML. */
export function structureCompareExecutor(seam: Pick<CompareOptions, "runner"> = {}) {
  return async (context: ToolExecutionContext): Promise<ToolProducedResult> => {
    const a = boundFile(context, "a");
    const b = boundFile(context, "b");
    const envelope = await compareStructureFiles(a.path, b.path, { ...compareOptionsFrom(context), ...seam });
    await writeToolReport(context, COMPARE_DATA_SCHEMA, normalizeCompareResult(envelope.result), warningsOf(envelope));
    return { outputs: { report: [{ path: "report.json" }] } };
  };
}
