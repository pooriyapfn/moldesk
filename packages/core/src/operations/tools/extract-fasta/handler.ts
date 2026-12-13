import { analyzeStructureFile } from "../../../analysis/analyze.js";
import { chainsToFasta } from "../../../analysis/fasta.js";
import { MoldeskError } from "../../../errors.js";
import type { ToolExecutionContext, ToolProducedResult } from "../../tool-definition.js";
import { boundFile, warningsOf, writeToolReport } from "../shared.js";

export const EXTRACT_FASTA_DATA_SCHEMA: Record<string, unknown> = {
  type: "object",
  required: ["records"],
  properties: {
    records: {
      type: "array",
      items: {
        type: "object",
        required: ["header", "authId", "labelId", "length", "sequenceSource"],
        properties: { sequenceSource: { type: "string", enum: ["full-entity-sequence", "modeled-residues"] } },
      },
    },
  },
};

export async function executeExtractFasta(context: ToolExecutionContext): Promise<ToolProducedResult> {
  const structure = boundFile(context, "structure");
  const envelope = await analyzeStructureFile(structure.path, { confidenceDiscovery: "declared-only" });
  const fasta = chainsToFasta(envelope);
  if (fasta === "") {
    throw new MoldeskError({
      code: "NO_POLYMER_CHAINS",
      message: "The structure has no polymer chains to write as FASTA.",
      remediation: "Use a structure that contains protein or nucleic-acid chains.",
    });
  }
  const records = envelope.result.chains
    .filter((chain) => chain.fullSequence ?? chain.sequence)
    .map((chain) => ({
      header: `${chain.authId}|${chain.labelId}|${chain.type}`,
      authId: chain.authId,
      labelId: chain.labelId,
      length: (chain.fullSequence ?? chain.sequence ?? "").length,
      sequenceSource: chain.fullSequence ? "full-entity-sequence" : "modeled-residues",
    }));
  await context.workspace.writeFile("sequences.fa", fasta);
  await writeToolReport(context, EXTRACT_FASTA_DATA_SCHEMA, { records }, warningsOf(envelope));
  return { outputs: { sequences: [{ path: "sequences.fa" }], report: [{ path: "report.json" }] } };
}
