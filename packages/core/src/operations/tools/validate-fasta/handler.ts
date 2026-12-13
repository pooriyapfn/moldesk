import { validateFasta } from "../../../analysis/fasta.js";
import type { ToolExecutionContext, ToolProducedResult } from "../../tool-definition.js";
import { boundFile, writeToolReport } from "../shared.js";

export const VALIDATE_FASTA_DATA_SCHEMA: Record<string, unknown> = {
  type: "object",
  required: ["valid", "records"],
  properties: {
    valid: { type: "boolean", enum: [true] },
    records: { type: "array", items: { type: "object", required: ["header", "length"] } },
  },
};

export async function executeValidateFasta(context: ToolExecutionContext): Promise<ToolProducedResult> {
  const sequences = boundFile(context, "sequences");
  const checked = validateFasta(sequences.path); // throws INVALID_FASTA; never repairs
  await writeToolReport(context, VALIDATE_FASTA_DATA_SCHEMA, { valid: true, records: checked.records });
  return { outputs: { report: [{ path: "report.json" }] } };
}
