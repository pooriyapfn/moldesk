import type { ToolOperationContract } from "@moldesk/adapters";
import { deepFreeze, isolate } from "./data.js";
import { IMPORT_STRUCTURE_CONTRACT } from "./tools/import-structure/contract.js";
import { STRUCTURE_ANALYSIS_V1_CONTRACT } from "./tools/structure-analysis-v1/contract.js";

/**
 * Metadata-only descriptors for the compiled tools: a detached frozen projection of the contract
 * modules that `tools/catalog.ts` registers. Carries no callable handler.
 */
export const BUILTIN_TOOL_OPERATION_CONTRACTS: readonly ToolOperationContract[] = deepFreeze([
  isolate(IMPORT_STRUCTURE_CONTRACT),
  isolate(STRUCTURE_ANALYSIS_V1_CONTRACT),
]);
