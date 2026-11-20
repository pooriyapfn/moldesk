import { inspectStructureFile } from "../../../analysis/inspect.js";
import type { ToolExecutionContext, ToolProducedResult } from "../../tool-definition.js";
import { boundFile, warningsOf, writeToolReport } from "../shared.js";

export const STRUCTURE_INSPECT_DATA_SCHEMA: Record<string, unknown> = {
  type: "object",
  required: ["radius", "residues"],
  properties: { radius: { type: "number" }, residues: { type: "array" } },
};

export async function executeStructureInspect(context: ToolExecutionContext): Promise<ToolProducedResult> {
  const structure = boundFile(context, "structure");
  const envelope = await inspectStructureFile(structure.path, String(context.parameters["selector"]), {
    radius: Number(context.parameters["radius"]),
    label: context.parameters["label"] === true,
    bfactorIsPlddt: context.parameters["bfactor_is_plddt"] === true,
    confidenceDiscovery: "declared-only",
  });
  await writeToolReport(context, STRUCTURE_INSPECT_DATA_SCHEMA, envelope.result, warningsOf(envelope));
  return { outputs: { report: [{ path: "report.json" }] } };
}
