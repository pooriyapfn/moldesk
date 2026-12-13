import type { ModelOperationMetadata } from "../operation-contract.js";
import { MODEL_OPERATION_POLICIES } from "../operation-contract.js";

/** Semantic metadata only. Input extensions, output globs/requiredness and parameters stay in the manifest and adapter. */
export const boltzOperation = {
  schemaVersion: 1,
  id: "moldesk/model/boltz@1",
  summary: "Run Boltz on its native job or FASTA input.",
  input: { name: "input", semantic: "model_input" },
  outputs: [
    { id: "structures", semantic: "structure", formats: [".cif"], cardinality: "many" },
    { id: "confidence", semantic: "json", formats: [".json"], cardinality: "many" },
    { id: "affinity", semantic: "json", formats: [".json"], cardinality: "many" },
    { id: "pae", semantic: "array", formats: [".npz"], cardinality: "many" },
    { id: "plddt", semantic: "array", formats: [".npz"], cardinality: "many" },
  ],
  dynamicDefaultParameters: ["accelerator", "write_full_pae"],
  parameterDefaultsByPlatform: {
    "darwin-arm64": { accelerator: "mps", write_full_pae: true },
    "linux-x64": { accelerator: "gpu", write_full_pae: false },
  },
  policies: MODEL_OPERATION_POLICIES,
} as const satisfies ModelOperationMetadata;
