import fs from "node:fs";
import { parseAssayTable, rankAssay, type RankDirection } from "../../../analysis/assay-ranking.js";
import type { ToolExecutionContext, ToolProducedResult } from "../../tool-definition.js";
import { boundFile, writeToolReport } from "../shared.js";

export const ASSAY_RANKING_DATA_SCHEMA: Record<string, unknown> = {
  type: "object",
  required: ["direction", "rankedCount", "missingCount", "candidates"],
  properties: {
    direction: { type: "string", enum: ["higher-better", "lower-better"] },
    rankedCount: { type: "number" },
    missingCount: { type: "number" },
    candidates: { type: "array", items: { type: "object", required: ["candidate", "rank", "status"] } },
  },
};

export async function executeAssayRanking(context: ToolExecutionContext): Promise<ToolProducedResult> {
  const table = boundFile(context, "measurements");
  const direction = String(context.parameters["direction"]) as RankDirection;
  const ranking = rankAssay(parseAssayTable(fs.readFileSync(table.path, "utf8")), direction);
  const warnings = ranking.missingCount > 0
    ? [{ code: "MISSING_MEASUREMENTS", message: `${ranking.missingCount} candidate(s) have no measurement and are not ranked.` }]
    : [];
  await writeToolReport(context, ASSAY_RANKING_DATA_SCHEMA, ranking, warnings);
  return { outputs: { report: [{ path: "report.json" }] } };
}
