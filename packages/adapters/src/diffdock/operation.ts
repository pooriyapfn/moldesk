import type { ModelOperationMetadata } from "../operation-contract.js";
import { MODEL_OPERATION_POLICIES } from "../operation-contract.js";

/** Semantic metadata only. Input extensions, output globs/requiredness and parameters stay in the manifest and adapter. */
export const diffdockOperation = {
  schemaVersion: 1,
  id: "moldesk/model/diffdock@1",
  summary: "Run DiffDock on its native docking job input.",
  input: { name: "input", semantic: "model_input" },
  outputs: [
    { id: "top_pose", semantic: "ligand_structure", formats: [".sdf"], cardinality: "many" },
    { id: "ranked_poses", semantic: "ligand_structure", formats: [".sdf"], cardinality: "many" },
    { id: "poses_summary", semantic: "json", formats: [".json"], cardinality: "one" },
  ],
  dynamicDefaultParameters: [],
  policies: MODEL_OPERATION_POLICIES,
} as const satisfies ModelOperationMetadata;
