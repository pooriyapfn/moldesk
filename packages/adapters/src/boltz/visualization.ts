import path from "node:path";
import type { ReportDescription } from "@moldesk/visualizer/contract";
import type { CollectedOutput } from "../index.js";
import { ReportBuilder } from "../visualization.js";
import { groupBoltzPredictionOutputs } from "./artifacts.js";

/**
 * One scene per predicted structure. Boltz's `_model_<n>` is an identifier (it is not
 * ranked by confidence), so it only orders scenes deterministically; titles are
 * "Prediction 1…", and no `rank` is set. Confidence/affinity files are attached only by
 * exact name next to the structure — never by position in a sorted list.
 */
export function describeBoltzVisualization(
  inputPath: string,
  outputs: readonly CollectedOutput[],
): ReportDescription | undefined {
  const predictions = groupBoltzPredictionOutputs(outputs);
  if (predictions.length === 0) return undefined;

  const records = new Set(predictions.map((p) => p.directory));
  const builder = new ReportBuilder();
  const positionInRecord = new Map<string, number>();
  const affinityDone = new Set<string>();

  for (const p of predictions) {
    const k = (positionInRecord.get(p.directory) ?? 0) + 1;
    positionInRecord.set(p.directory, k);
    const title = records.size > 1 ? `${p.recordId} — Prediction ${k}` : `Prediction ${k}`;
    const sceneId = `scene-${builder.sceneCount + 1}`;
    builder.scene({
      id: sceneId,
      title,
      structures: [
        { id: "structure-1", resourceId: builder.resource({ kind: "output", path: p.structure.path }, "mmcif", path.basename(p.structure.path)) },
      ],
    });

    if (p.confidence) {
      builder.table(`Confidence — ${title}`, builder.resource({ kind: "output", path: p.confidence.path }, "json", path.basename(p.confidence.path)));
    }

    if (p.affinity && !affinityDone.has(p.affinity.path)) {
      affinityDone.add(p.affinity.path);
      builder.table(`Affinity — ${p.recordId}`, builder.resource({ kind: "output", path: p.affinity.path }, "json", path.basename(p.affinity.path)));
    }
  }
  return builder.build(`Boltz — ${path.basename(inputPath)}`);
}
