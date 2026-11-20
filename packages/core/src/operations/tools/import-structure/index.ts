import { defineTool } from "../../tool-definition.js";
import { IMPORT_STRUCTURE_CONTRACT } from "./contract.js";
import { executeImportStructure } from "./handler.js";

export { IMPORT_STRUCTURE_CONTRACT };

export const importStructureTool = defineTool({
  contract: IMPORT_STRUCTURE_CONTRACT,
  implementationVersion: "1.0.0",
  execute: executeImportStructure,
});
