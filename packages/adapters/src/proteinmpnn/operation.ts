import type { ModelOperationMetadata } from "../operation-contract.js";
import { MODEL_OPERATION_POLICIES } from "../operation-contract.js";

/** Semantic metadata only. Input extensions, output globs/requiredness and parameters stay in the manifest and adapter. */
export const proteinmpnnOperation = {
  schemaVersion: 1,
  id: "moldesk/model/proteinmpnn@1",
  summary: "Run ProteinMPNN on a PDB structure.",
  input: { name: "input", semantic: "structure" },
  outputs: [
    { id: "sequences", semantic: "sequence", formats: [".fa"], cardinality: "many" },
  ],
  dynamicDefaultParameters: [],
  policies: MODEL_OPERATION_POLICIES,
} as const satisfies ModelOperationMetadata;
