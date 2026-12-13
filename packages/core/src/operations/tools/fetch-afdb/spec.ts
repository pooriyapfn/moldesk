import type { FetchToolDefinitionSpec } from "../fetch-shared.js";

export const FETCH_AFDB_SPEC: FetchToolDefinitionSpec = {
  source: "afdb",
  operationId: "moldesk/fetch-afdb@1",
  handler: "fetch-afdb",
  summary: "Fetch a predicted structure from AlphaFold DB (public read at execution).",
  fileCollection: "structure",
  semantic: "structure",
  formats: [".cif", ".pdb"],
};
