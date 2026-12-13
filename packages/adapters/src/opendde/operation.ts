import type { ModelOperationMetadata } from "../operation-contract.js";
import { MODEL_OPERATION_POLICIES } from "../operation-contract.js";

/** Semantic metadata only. Input extensions, output globs/requiredness and parameters stay in the manifest and adapter. */
export const openddeOperation = {
  schemaVersion: 1,
  id: "moldesk/model/opendde@1",
  summary: "Run OpenDDE on its native job input.",
  input: { name: "input", semantic: "model_input" },
  outputs: [
    { id: "structures", semantic: "structure", formats: [".cif"], cardinality: "many" },
    { id: "confidence", semantic: "json", formats: [".json"], cardinality: "many" },
    { id: "atom_confidence", semantic: "json", formats: [".json"], cardinality: "many" },
    { id: "structures_pdb", semantic: "structure", formats: [".pdb"], cardinality: "many" },
    { id: "pdb_export_errors", semantic: "json", formats: [".json"], cardinality: "one" },
    { id: "resolved_job", semantic: "json", formats: [".json"], cardinality: "one" },
  ],
  dynamicDefaultParameters: ["device"],
  parameterDefaultsByPlatform: {
    "darwin-arm64": { device: "mps" },
    "linux-x64": { device: "cuda" },
  },
  policies: MODEL_OPERATION_POLICIES,
} as const satisfies ModelOperationMetadata;
