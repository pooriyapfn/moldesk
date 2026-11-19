import type { ModelOperationRuntime, ModelOutputGroup } from "../operation-runtime.js";
import { normalizeProteinSequence } from "../protein-sequence.js";
import { groupBoltzPredictionOutputs } from "./artifacts.js";
import type { CollectedOutput } from "../index.js";
import path from "node:path";

/** Boltz job for one protein chain with an empty MSA, matching examples/boltz/protein.yaml. */
export interface BoltzMonomerInput {
  version: 1;
  sequences: [{ protein: { id: "A"; sequence: string; msa: "empty" } }];
}

export function buildBoltzMonomerInput(value: unknown): BoltzMonomerInput {
  return {
    version: 1,
    sequences: [{ protein: { id: "A", sequence: normalizeProteinSequence(value), msa: "empty" } }],
  };
}

const MEMBER_ROLES = ["structure", "confidence", "pae", "plddt", "affinity"] as const;

function describeBoltzOutputGroups(
  context: { readonly outputDir: string },
  outputs: readonly CollectedOutput[],
): readonly ModelOutputGroup[] {
  return groupBoltzPredictionOutputs(outputs).map((group) => ({
    id: path.relative(context.outputDir, group.structure.path).split(path.sep).join("/"),
    key: { recordId: group.recordId, predictionIndex: group.predictionIndex },
    members: MEMBER_ROLES.flatMap((role) => {
      const output = group[role];
      return output ? [{ role, output }] : [];
    }),
  }));
}

/** Adapter-owned executable integration for Boltz: the legacy workflow preset and output groups. */
export const boltzOperationRuntime: ModelOperationRuntime = {
  presets: [
    {
      id: "moldesk/boltz@1",
      inputs: [{ name: "sequence", value: { kind: "value", semantic: "protein_sequence" }, required: true }],
      parameters: { diffusion_samples: "1" },
      projections: [{ name: "structure", collection: "structures", format: ".cif" }],
      prepareInput(values) {
        return {
          fileName: "protein.yaml",
          contents: `${JSON.stringify(buildBoltzMonomerInput(values["sequence"]), null, 2)}\n`,
        };
      },
    },
  ],
  describeOutputGroups: describeBoltzOutputGroups,
};
