import type { InterfaceArtifactsOptions } from "../../../analysis/interface.js";
import { defineTool } from "../../tool-definition.js";
import { NEW_TOOL_IMPLEMENTATION_VERSION } from "../shared.js";
import { INTERFACE_SCORE_CONTRACT } from "./contract.js";
import { interfaceScoreExecutor, INTERFACE_SCORE_DATA_SCHEMA } from "./handler.js";

export { INTERFACE_SCORE_CONTRACT };

export function createInterfaceScoreTool(seam: Pick<InterfaceArtifactsOptions, "runner"> = {}) {
  return defineTool({
    contract: INTERFACE_SCORE_CONTRACT,
    implementationVersion: NEW_TOOL_IMPLEMENTATION_VERSION,
    reportDataSchema: INTERFACE_SCORE_DATA_SCHEMA,
    execute: interfaceScoreExecutor(seam),
  });
}

export const interfaceScoreTool = createInterfaceScoreTool();
