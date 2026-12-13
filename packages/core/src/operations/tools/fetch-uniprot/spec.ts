import type { FetchToolDefinitionSpec } from "../fetch-shared.js";

export const FETCH_UNIPROT_SPEC: FetchToolDefinitionSpec = {
  source: "uniprot",
  operationId: "moldesk/fetch-uniprot@1",
  handler: "fetch-uniprot",
  summary: "Fetch a protein sequence in FASTA from UniProt (public read at execution).",
  fileCollection: "sequences",
  semantic: "sequence",
  formats: [".fasta"],
};
