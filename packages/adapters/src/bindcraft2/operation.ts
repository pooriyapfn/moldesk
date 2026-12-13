import type { ModelOperationMetadata } from "../operation-contract.js";
import { MODEL_OPERATION_POLICIES } from "../operation-contract.js";

/** Semantic metadata only. Input extensions, output globs/requiredness and parameters stay in the manifest and adapter. */
export const bindcraft2Operation = {
  schemaVersion: 1,
  id: "moldesk/model/bindcraft2@1",
  summary: "Run BindCraft2 on its native campaign input.",
  input: { name: "input", semantic: "model_input" },
  outputs: [
    { id: "campaign", semantic: "json", formats: [".json"], cardinality: "one" },
    { id: "metadata", semantic: "json", formats: [".json"], cardinality: "one" },
    { id: "trajectories", semantic: "table", formats: [".csv"], cardinality: "one" },
    { id: "trajectory_structures", semantic: "structure", formats: [".cif"], cardinality: "many" },
    { id: "refolded", semantic: "table", formats: [".csv"], cardinality: "one" },
    { id: "refolded_structures", semantic: "structure", formats: [".cif"], cardinality: "many" },
    { id: "ranked", semantic: "table", formats: [".csv"], cardinality: "one" },
    { id: "accepted_structures", semantic: "structure", formats: [".cif"], cardinality: "many" },
    { id: "upstream_summary", semantic: "table", formats: [".csv"], cardinality: "one" },
    { id: "summary", semantic: "json", formats: [".json"], cardinality: "one" },
  ],
  dynamicDefaultParameters: [],
  policies: MODEL_OPERATION_POLICIES,
} as const satisfies ModelOperationMetadata;
