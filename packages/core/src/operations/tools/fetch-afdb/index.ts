import { createFetchTool, fetchContract } from "../fetch-shared.js";
import { FETCH_AFDB_SPEC } from "./spec.js";

export { FETCH_AFDB_SPEC };
export const FETCH_AFDB_CONTRACT = fetchContract(FETCH_AFDB_SPEC);
export const fetchAfdbTool = createFetchTool(FETCH_AFDB_SPEC);
