import { defineTool } from "../../tool-definition.js";
import { NEW_TOOL_IMPLEMENTATION_VERSION } from "../shared.js";
import { EXTRACT_FASTA_CONTRACT } from "./contract.js";
import { executeExtractFasta, EXTRACT_FASTA_DATA_SCHEMA } from "./handler.js";

export { EXTRACT_FASTA_CONTRACT };

export const extractFastaTool = defineTool({
  contract: EXTRACT_FASTA_CONTRACT,
  implementationVersion: NEW_TOOL_IMPLEMENTATION_VERSION,
  reportDataSchema: EXTRACT_FASTA_DATA_SCHEMA,
  execute: executeExtractFasta,
});
