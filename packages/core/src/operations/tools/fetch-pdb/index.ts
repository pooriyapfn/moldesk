import { createFetchTool, fetchContract } from "../fetch-shared.js";
import { FETCH_PDB_SPEC } from "./spec.js";

export { FETCH_PDB_SPEC };
export const FETCH_PDB_CONTRACT = fetchContract(FETCH_PDB_SPEC);
export const fetchPdbTool = createFetchTool(FETCH_PDB_SPEC);
