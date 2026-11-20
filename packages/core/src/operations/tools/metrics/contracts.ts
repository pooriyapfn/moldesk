import type { ToolOperationContract } from "@moldesk/adapters";
import { METRIC_NAMES, type MetricName } from "../../../analysis/metrics.js";
import { BFACTOR_PARAMETER, REPORT_OUTPUT, STRUCTURE_INPUT, toolContract } from "../shared.js";

const SUMMARIES: Readonly<Record<MetricName, string>> = {
  "radius-of-gyration": "Mass-weighted radius of gyration (angstrom) of heavy non-water atoms.",
  "center-of-mass": "Mass-weighted center of mass (angstrom) of heavy non-water atoms.",
  "bounding-box": "Axis-aligned bounding box (angstrom) of heavy non-water atoms.",
  confidence: "Mean and per-chain pLDDT from a declared source only.",
  "secondary-structure": "Per-chain helix/strand/coil fractions as classified by the analyzer.",
  "chain-summary": "Chain identities, types and modeled residue counts.",
  "sequence-gaps": "Numbering gaps and unobserved-residue annotations per polymer chain.",
};

/** Fixed declarative table: one contract per metric, all sharing a single handler. */
export function metricOperationId(metric: MetricName): string {
  return `moldesk/metric-${metric}@1`;
}

export function metricContract(metric: MetricName): ToolOperationContract {
  return toolContract({
    id: metricOperationId(metric),
    summary: SUMMARIES[metric],
    handler: `metric-${metric}`,
    inputs: [STRUCTURE_INPUT()],
    outputs: [REPORT_OUTPUT],
    ...(metric === "confidence" ? { parameters: [BFACTOR_PARAMETER] } : {}),
  });
}

export const METRIC_CONTRACTS: readonly ToolOperationContract[] = Object.freeze(METRIC_NAMES.map(metricContract));
