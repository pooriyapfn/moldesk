import path from "node:path";
import { groupBoltzPredictionOutputs, parseBoltzPredictionPath } from "@moldesk/adapters";
import { MoldeskError } from "../errors.js";
import { readOperationArtifact } from "../operations/artifacts.js";
import type { RunRecord } from "../run.js";

export interface HashedFile { path: string; sha256: string; sizeBytes: number }
export interface BoltzPredictionArtifacts {
  recordId: string;
  /**
   * Legacy public name for Boltz's `_model_<index>` identifier. It is an index, not a confidence
   * rank; the adapter-owned association code calls it `predictionIndex`.
   */
  predictionRank: number;
  structure: HashedFile;
  confidence: HashedFile;
  pae?: HashedFile;
  plddt?: HashedFile;
}
export function artifactMismatch(message: string): never {
  throw new MoldeskError({ code: "BOLTZ_ARTIFACT_MISMATCH", message, remediation: "Select one complete, unchanged prediction from its original run record." });
}

/** Reject symlinks in any path component, including prediction directories. */
export async function hashArtifact(file: string, maxBytes = Infinity): Promise<HashedFile> {
  const absolute = path.resolve(file);
  try {
    return await readOperationArtifact(absolute, Number.isFinite(maxBytes) ? { maxBytes } : {});
  } catch (error) {
    if (error instanceof MoldeskError && error.code === "OPERATION_ARTIFACT_INVALID") return artifactMismatch(error.message);
    return artifactMismatch(`Cannot read artifact: ${absolute}`);
  }
}
export async function verifyArtifact(file: HashedFile): Promise<void> {
  const actual = await hashArtifact(file.path);
  if (actual.sha256 !== file.sha256 || actual.sizeBytes !== file.sizeBytes) artifactMismatch(`Artifact changed: ${file.path}`);
}

export async function resolveBoltzPredictionArtifacts(
  record: RunRecord,
  selector: { recordId?: string; predictionRank?: number } = {},
): Promise<BoltzPredictionArtifacts> {
  if (record.model !== "boltz" || record.status !== "succeeded") artifactMismatch("Expected a successful Boltz run.");
  const candidates = record.outputs.filter((o) => o.id === "structures").filter((structure) => {
    const identity = parseBoltzPredictionPath(structure.path);
    return identity !== undefined &&
      path.basename(identity.directory) === identity.recordId &&
      (selector.recordId === undefined || selector.recordId === identity.recordId) &&
      (selector.predictionRank === undefined || selector.predictionRank === identity.predictionIndex);
  });
  if (candidates.length !== 1) artifactMismatch(`Expected one prediction; found ${candidates.length}. Specify recordId and predictionRank.`);
  const structure = candidates[0]!;

  // Associations come from the adapter; only the one selected structure is grouped, so a problem
  // with some other prediction's sidecars cannot affect this selection.
  const recorded = new Map(record.outputs.map((o) => [`${o.id}\0${path.normalize(o.path)}`, o]));
  const [group] = groupBoltzPredictionOutputs([structure, ...record.outputs.filter((o) => o.id !== "structures")]);
  if (!group?.confidence) artifactMismatch(`Missing/duplicate confidence for ${structure.path}`);
  const hashed = (ref: { id: string; path: string } | undefined): HashedFile | undefined =>
    ref ? recorded.get(`${ref.id}\0${path.normalize(ref.path)}`) : undefined;
  const result: BoltzPredictionArtifacts = {
    recordId: group.recordId,
    predictionRank: group.predictionIndex,
    structure,
    confidence: hashed(group.confidence)!,
    pae: hashed(group.pae),
    plddt: hashed(group.plddt),
  };
  for (const file of [result.structure, result.confidence, result.pae, result.plddt]) if (file) await verifyArtifact(file);
  return result;
}
