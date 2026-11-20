import { analyzeStructureFile } from "../../../analysis/analyze.js";
import type { ToolExecutionContext, ToolProducedResult } from "../../tool-definition.js";
import { boundFile, warningsOf, writeToolReport } from "../shared.js";

export const STRUCTURE_ANALYSIS_V2_DATA_SCHEMA: Record<string, unknown> = {
  type: "object",
  required: ["modelCount", "analyzedModel", "chains", "secondaryStructure", "geometry", "confidence"],
  properties: {
    modelCount: { type: "integer", minimum: 0 },
    analyzedModel: { type: "integer", enum: [0] },
    chains: { type: "array" },
    secondaryStructure: { type: "object" },
  },
};

export async function executeStructureAnalysisV2(context: ToolExecutionContext): Promise<ToolProducedResult> {
  const structure = boundFile(context, "structure");
  const envelope = await analyzeStructureFile(structure.path, {
    bfactorIsPlddt: context.parameters["bfactor_is_plddt"] === true,
    confidenceDiscovery: "declared-only",
  });
  await writeToolReport(context, STRUCTURE_ANALYSIS_V2_DATA_SCHEMA, envelope.result, warningsOf(envelope));
  return { outputs: { report: [{ path: "report.json" }] } };
}
