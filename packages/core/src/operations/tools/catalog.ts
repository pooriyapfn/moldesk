/**
 * The sole ordered list of compiled tool definitions and dependency resolvers. Importing this file
 * executes no operation, dependency probe or preflight. Adding an ordinary tool means adding one
 * definition here (and, for a new external dependency, one resolver).
 */
import type { ToolDefinition } from "../tool-definition.js";
import type { ToolDependencyResolver } from "../tool-dependencies.js";
import { chromiumDependency } from "../dependencies/chromium.js";
import { ipsaeDependency } from "../dependencies/ipsae.js";
import { usalignDependency } from "../dependencies/usalign.js";
import { viewerBundleDependency } from "../dependencies/viewer-bundle.js";
import { createToolRegistry, type ToolRegistry } from "../tool-registry.js";
import { importStructureTool } from "./import-structure/index.js";
import { comparisonReportTool } from "./comparison-report/index.js";
import { extractFastaTool } from "./extract-fasta/index.js";
import { interfaceScoreTool } from "./interface-score/index.js";
import {
  metricBoundingBoxTool,
  metricCenterOfMassTool,
  metricChainSummaryTool,
  metricConfidenceTool,
  metricRadiusOfGyrationTool,
  metricSecondaryStructureTool,
  metricSequenceGapsTool,
} from "./metrics/index.js";
import { structureAnalysisV2Tool } from "./structure-analysis-v2/index.js";
import { structurePngTool } from "./structure-png/index.js";
import { structureReportTool } from "./structure-report/index.js";
import { structureCompareTool } from "./structure-compare/index.js";
import { structureInspectTool } from "./structure-inspect/index.js";
import { assayRankingTool } from "./assay-ranking/index.js";
import { validateFastaTool } from "./validate-fasta/index.js";
import { fetchAfdbTool } from "./fetch-afdb/index.js";
import { fetchPdbTool } from "./fetch-pdb/index.js";
import { fetchUniprotTool } from "./fetch-uniprot/index.js";
import { structureAnalysisV1Tool } from "./structure-analysis-v1/index.js";

export const COMPILED_TOOL_DEFINITIONS: readonly ToolDefinition[] = Object.freeze([
  importStructureTool,
  structureAnalysisV1Tool,
  structureAnalysisV2Tool,
  structureInspectTool,
  extractFastaTool,
  validateFastaTool,
  assayRankingTool,
  metricRadiusOfGyrationTool,
  metricCenterOfMassTool,
  metricBoundingBoxTool,
  metricConfidenceTool,
  metricSecondaryStructureTool,
  metricChainSummaryTool,
  metricSequenceGapsTool,
  structureCompareTool,
  interfaceScoreTool,
  structureReportTool,
  comparisonReportTool,
  structurePngTool,
  fetchPdbTool,
  fetchAfdbTool,
  fetchUniprotTool,
]);

export const COMPILED_TOOL_DEPENDENCY_RESOLVERS: readonly ToolDependencyResolver[] = Object.freeze([
  usalignDependency,
  ipsaeDependency,
  viewerBundleDependency,
  chromiumDependency,
]);

let defaultRegistry: ToolRegistry | undefined;

/** Lazy default composition. Construction is pure. */
export function getDefaultToolRegistry(): ToolRegistry {
  defaultRegistry ??= createToolRegistry({
    definitions: COMPILED_TOOL_DEFINITIONS,
    dependencies: COMPILED_TOOL_DEPENDENCY_RESOLVERS,
  });
  return defaultRegistry;
}
