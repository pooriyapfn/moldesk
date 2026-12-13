import type { ModelOperationMetadata } from "../operation-contract.js";
import { MODEL_OPERATION_POLICIES } from "../operation-contract.js";

/** Semantic metadata only. Input extensions, output globs/requiredness and parameters stay in the manifest and adapter. */
export const rfd4ProteinaOperation = {
  schemaVersion: 1,
  id: "moldesk/model/rfd4-proteina@1",
  summary: "Run RFD4-Proteina on its native generation specification.",
  input: { name: "input", semantic: "model_input" },
  outputs: [
    { id: "resolved_spec", semantic: "json", formats: [".json"], cardinality: "one" },
    { id: "generated_structures", semantic: "structure", formats: [".cif"], cardinality: "many" },
    { id: "input_structures", semantic: "structure", formats: [".cif"], cardinality: "many" },
    { id: "summary", semantic: "json", formats: [".json"], cardinality: "one" },
  ],
  dynamicDefaultParameters: ["seed"],
  policies: MODEL_OPERATION_POLICIES,
} as const satisfies ModelOperationMetadata;
