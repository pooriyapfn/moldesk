import { defineTool } from "../../tool-definition.js";
import { NEW_TOOL_IMPLEMENTATION_VERSION } from "../shared.js";
import { VALIDATE_FASTA_CONTRACT } from "./contract.js";
import { executeValidateFasta, VALIDATE_FASTA_DATA_SCHEMA } from "./handler.js";

export { VALIDATE_FASTA_CONTRACT };

export const validateFastaTool = defineTool({
  contract: VALIDATE_FASTA_CONTRACT,
  implementationVersion: NEW_TOOL_IMPLEMENTATION_VERSION,
  reportDataSchema: VALIDATE_FASTA_DATA_SCHEMA,
  execute: executeValidateFasta,
});
