import type { FetchToolDefinitionSpec } from "../fetch-shared.js";

export const FETCH_PDB_SPEC: FetchToolDefinitionSpec = {
  source: "pdb",
  operationId: "moldesk/fetch-pdb@1",
  handler: "fetch-pdb",
  summary: "Fetch an experimental structure from RCSB PDB (public read at execution).",
  fileCollection: "structure",
  semantic: "structure",
  formats: [".cif", ".pdb"],
};
