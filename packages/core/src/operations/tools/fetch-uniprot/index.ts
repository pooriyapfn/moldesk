import { createFetchTool, fetchContract } from "../fetch-shared.js";
import { FETCH_UNIPROT_SPEC } from "./spec.js";

export { FETCH_UNIPROT_SPEC };
export const FETCH_UNIPROT_CONTRACT = fetchContract(FETCH_UNIPROT_SPEC);
export const fetchUniprotTool = createFetchTool(FETCH_UNIPROT_SPEC);
