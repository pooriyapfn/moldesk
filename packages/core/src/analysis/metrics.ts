/**
 * Metric projections over the existing structure analysis. Nothing here recomputes geometry or
 * secondary structure: each metric reads the analyzer result and reports null (with a warning)
 * when the analyzer has no value. Confidence uses declared-only discovery.
 */
import { analyzeStructureFile, type AnalysisResult } from "./analyze.js";
import type { AnalysisEnvelope } from "../schemas/envelope.js";

export type MetricName =
  | "radius-of-gyration"
  | "center-of-mass"
  | "bounding-box"
  | "confidence"
  | "secondary-structure"
  | "chain-summary"
  | "sequence-gaps";

export const METRIC_NAMES: readonly MetricName[] = Object.freeze([
  "radius-of-gyration",
  "center-of-mass",
  "bounding-box",
  "confidence",
  "secondary-structure",
  "chain-summary",
  "sequence-gaps",
]);

export interface MetricWarning {
  code: string;
  message: string;
}

export interface MetricProjection {
  data: Record<string, unknown>;
  warnings: MetricWarning[];
}

type Triple = [number, number, number];

const ATOM_SELECTION = "heavy-non-water";
const NO_GEOMETRY: MetricWarning = {
  code: "NO_GEOMETRY",
  message: "The structure has no heavy non-water atoms with a known element mass, so this value is null.",
};

function carry(envelope: AnalysisEnvelope<AnalysisResult>, only: readonly string[]): MetricWarning[] {
  return envelope.warnings.filter((w) => only.includes(w.code)).map((w) => ({ code: w.code, message: w.message }));
}

/** Pure projection from an analyzer result. */
export function projectMetric(metric: MetricName, envelope: AnalysisEnvelope<AnalysisResult>, bfactorIsPlddt: boolean): MetricProjection {
  const result = envelope.result;
  const base = { metric, analyzedModel: 0 as const };
  const warnings: MetricWarning[] = carry(envelope, ["MULTIPLE_MODELS"]);
  switch (metric) {
    case "radius-of-gyration":
    case "center-of-mass":
    case "bounding-box": {
      warnings.push(...carry(envelope, ["UNKNOWN_ELEMENT"]));
      const geometry = result.geometry;
      if (geometry === null) warnings.push(NO_GEOMETRY);
      if (metric === "radius-of-gyration") {
        return {
          data: { ...base, value: geometry?.radiusOfGyration ?? null, unit: "angstrom", atomSelection: ATOM_SELECTION, weighting: "atomic-mass" },
          warnings,
        };
      }
      if (metric === "center-of-mass") {
        return {
          data: { ...base, value: (geometry?.centerOfMass as Triple | undefined) ?? null, unit: "angstrom", atomSelection: ATOM_SELECTION, weighting: "atomic-mass" },
          warnings,
        };
      }
      return {
        data: {
          ...base,
          min: (geometry?.boundingBox.min as Triple | undefined) ?? null,
          max: (geometry?.boundingBox.max as Triple | undefined) ?? null,
          unit: "angstrom",
          atomSelection: ATOM_SELECTION,
        },
        warnings,
      };
    }
    case "confidence": {
      warnings.push(...carry(envelope, ["NO_CONFIDENCE_SOURCE"]));
      const confidence = result.confidence;
      return {
        data: {
          ...base,
          source: confidence?.source ?? null,
          mean: confidence?.mean ?? null,
          scale: "0-100",
          bfactorIsPlddt,
          chains: result.chains
            .filter((chain) => chain.type !== "water")
            .map((chain) => ({ authId: chain.authId, labelId: chain.labelId, meanPlddt: chain.meanPlddt ?? null })),
        },
        warnings,
      };
    }
    case "secondary-structure":
      return {
        data: {
          ...base,
          source: result.secondaryStructure.source,
          note: "Fractions are over residues the analyzer classified; unclassified residues are not counted as coil, and no global mean is computed.",
          chains: result.chains
            .filter((chain) => chain.type !== "water")
            .map((chain) => ({ authId: chain.authId, labelId: chain.labelId, fractions: chain.secondaryStructure ?? null })),
        },
        warnings,
      };
    case "chain-summary":
      return {
        data: {
          ...base,
          modelCount: result.modelCount,
          note: "residueCount is the number of modeled residues, not the full sequence length.",
          chains: result.chains.map((chain) => ({ authId: chain.authId, labelId: chain.labelId, type: chain.type, residueCount: chain.residueCount })),
        },
        warnings,
      };
    case "sequence-gaps":
      return {
        data: {
          ...base,
          note: "Numbering gaps (jumps in author residue numbers) and mmCIF unobserved-residue annotations mean different things; gaps are not proven deletions and no coordinates are invented.",
          chains: result.chains
            .filter((chain) => chain.gaps !== undefined)
            .map((chain) => ({ authId: chain.authId, labelId: chain.labelId, gaps: chain.gaps ?? [], unobserved: chain.unobserved ?? [] })),
        },
        warnings,
      };
  }
}

/** Analyze a structure file (declared-only confidence) and project one metric. */
export async function computeStructureMetric(
  metric: MetricName,
  file: string,
  options: { bfactorIsPlddt?: boolean } = {},
): Promise<MetricProjection> {
  const envelope = await analyzeStructureFile(file, {
    bfactorIsPlddt: options.bfactorIsPlddt === true,
    confidenceDiscovery: "declared-only",
  });
  return projectMetric(metric, envelope, options.bfactorIsPlddt === true);
}
