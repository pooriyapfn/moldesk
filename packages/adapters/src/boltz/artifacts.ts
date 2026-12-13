/**
 * Pure Boltz prediction/sidecar associations. This module reads no files, computes no hashes,
 * imports nothing from core and executes no process: it only matches exact collected
 * `(id, path)` references by Boltz's own naming convention.
 *
 * `<recordId>_model_<index>.cif`: the index is a model identifier. It is NOT a confidence rank.
 */
import path from "node:path";
import { MoldeskError } from "@moldesk/registry";
import type { CollectedOutput } from "../index.js";

export interface BoltzPredictionIdentity {
  readonly recordId: string;
  /** Model index from the filename. Legacy core consumers call this `predictionRank`. */
  readonly predictionIndex: number;
  /** Original basename without `.cif`, including any leading zeroes of the numeric suffix. */
  readonly stem: string;
  readonly directory: string;
}

export interface BoltzPredictionOutputGroup extends BoltzPredictionIdentity {
  readonly structure: CollectedOutput;
  readonly confidence?: CollectedOutput;
  readonly pae?: CollectedOutput;
  readonly plddt?: CollectedOutput;
  readonly affinity?: CollectedOutput;
}

type SidecarRole = "confidence" | "pae" | "plddt" | "affinity";

const STRUCTURE_NAME = /^(.+)_model_(\d+)\.cif$/;

function mismatch(message: string): never {
  throw new MoldeskError({
    code: "BOLTZ_ARTIFACT_MISMATCH",
    message,
    remediation: "Select one complete, unchanged prediction from its original run record.",
  });
}

export function parseBoltzPredictionPath(structurePath: string): BoltzPredictionIdentity | undefined {
  const base = path.basename(structurePath);
  const match = STRUCTURE_NAME.exec(base);
  if (!match) return undefined;
  const predictionIndex = Number(match[2]);
  if (!Number.isSafeInteger(predictionIndex) || predictionIndex < 0) return undefined;
  return {
    recordId: match[1]!,
    predictionIndex,
    stem: base.slice(0, -".cif".length),
    directory: path.dirname(structurePath),
  };
}

export function boltzPredictionSidecarPath(identity: BoltzPredictionIdentity, role: SidecarRole): string {
  switch (role) {
    case "confidence":
      return path.join(identity.directory, `confidence_${identity.stem}.json`);
    case "pae":
      return path.join(identity.directory, `pae_${identity.stem}.npz`);
    case "plddt":
      return path.join(identity.directory, `plddt_${identity.stem}.npz`);
    case "affinity":
      return path.join(identity.directory, `affinity_${identity.recordId}.json`);
  }
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Associate each recognized prediction with the exact sidecars next to it. Unrecognized structure
 * filenames are ignored for grouping (they remain in the caller's complete collection). Groups are
 * ordered by directory, numeric index, then full path; no confidence ranking is implied.
 */
export function groupBoltzPredictionOutputs(outputs: readonly CollectedOutput[]): readonly BoltzPredictionOutputGroup[] {
  const index = new Map<string, CollectedOutput[]>();
  for (const output of outputs) {
    if (output.id === "structures") continue;
    const key = `${output.id}\0${path.normalize(output.path)}`;
    const list = index.get(key);
    if (list) list.push(output);
    else index.set(key, [output]);
  }

  const groups: BoltzPredictionOutputGroup[] = [];
  const seenStructures = new Set<string>();
  for (const output of outputs) {
    if (output.id !== "structures") continue;
    const identity = parseBoltzPredictionPath(output.path);
    if (!identity) continue;
    const normalized = path.normalize(output.path);
    if (seenStructures.has(normalized)) mismatch(`Duplicate structure output: ${output.path}.`);
    seenStructures.add(normalized);
    const find = (role: SidecarRole): CollectedOutput | undefined => {
      const expected = boltzPredictionSidecarPath(identity, role);
      const found = index.get(`${role}\0${path.normalize(expected)}`);
      if (found && found.length > 1) mismatch(`Duplicate ${role} output for ${output.path}: ${expected}.`);
      return found?.[0];
    };
    const confidence = find("confidence");
    const pae = find("pae");
    const plddt = find("plddt");
    const affinity = find("affinity");
    groups.push({
      ...identity,
      structure: output,
      ...(confidence ? { confidence } : {}),
      ...(pae ? { pae } : {}),
      ...(plddt ? { plddt } : {}),
      ...(affinity ? { affinity } : {}),
    });
  }
  return groups.sort(
    (a, b) =>
      compare(path.normalize(a.directory), path.normalize(b.directory)) ||
      a.predictionIndex - b.predictionIndex ||
      compare(a.structure.path, b.structure.path),
  );
}
