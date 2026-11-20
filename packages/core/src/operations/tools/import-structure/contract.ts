import type { ToolOperationContract } from "@moldesk/adapters";
import { structureFormats, toolContract } from "../shared.js";

export const IMPORT_STRUCTURE_CONTRACT: ToolOperationContract = toolContract({
  id: "moldesk/import-structure@1",
  summary: "Validate a local PDB/mmCIF file containing a protein chain.",
  handler: "import-structure",
  inputs: [{ name: "file", value: { kind: "file", semantic: "structure", formats: structureFormats() }, required: true }],
  outputs: [
    {
      name: "structure",
      value: { kind: "file", semantic: "structure", formats: structureFormats(), containsProtein: true },
      minItems: 1,
      maxItems: 1,
      source: { kind: "tool-result" },
    },
  ],
});
