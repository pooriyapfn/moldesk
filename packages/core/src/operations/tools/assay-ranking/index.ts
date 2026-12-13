import { defineTool } from "../../tool-definition.js";
import { NEW_TOOL_IMPLEMENTATION_VERSION } from "../shared.js";
import { ASSAY_RANKING_CONTRACT } from "./contract.js";
import { ASSAY_RANKING_DATA_SCHEMA, executeAssayRanking } from "./handler.js";

export { ASSAY_RANKING_CONTRACT };

export const assayRankingTool = defineTool({
  contract: ASSAY_RANKING_CONTRACT,
  implementationVersion: NEW_TOOL_IMPLEMENTATION_VERSION,
  reportDataSchema: ASSAY_RANKING_DATA_SCHEMA,
  execute: executeAssayRanking,
});
