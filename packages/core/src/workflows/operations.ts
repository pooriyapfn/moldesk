import { STRUCTURE_EXTENSIONS } from "../analysis/structure-input.js";
import { MAX_PROTEIN_SEQUENCE_LENGTH, buildBoltzMonomerInput, normalizeProteinSequence } from "@moldesk/adapters";
import type { BoltzMonomerInput } from "@moldesk/adapters";

export type WorkflowValueType = "structure_file" | "protein_sequence" | "protein_structure" | "json";

export type WorkflowBackend = "local";

export interface WorkflowOperationInput {
  name: string;
  type: WorkflowValueType;
  required: boolean;
  formats?: readonly string[];
}

export interface WorkflowOperationOutput {
  name: string;
  type: WorkflowValueType;
}

export interface WorkflowOperation {
  uses: string;
  summary: string;
  backend: WorkflowBackend;
  inputs: readonly WorkflowOperationInput[];
  outputs: readonly WorkflowOperationOutput[];
  requirements: {
    model?: string;
    structureFormats?: readonly string[];
    singleChain?: boolean;
  };
}

export const WORKFLOW_INPUT_TYPES = ["structure_file", "protein_sequence"] as const;

const STRUCTURE_FORMATS = STRUCTURE_EXTENSIONS;

export const WORKFLOW_OPERATIONS = {
  "moldesk/import-structure@1": {
    uses: "moldesk/import-structure@1",
    summary: "Validate a local PDB/mmCIF file containing a protein chain.",
    backend: "local",
    inputs: [{ name: "file", type: "structure_file", required: true, formats: STRUCTURE_FORMATS }],
    outputs: [{ name: "structure", type: "protein_structure" }],
    requirements: { structureFormats: STRUCTURE_FORMATS },
  },
  "moldesk/structure-analysis@1": {
    uses: "moldesk/structure-analysis@1",
    summary: "Summarize a protein structure as a moldesk.analysis envelope.",
    backend: "local",
    inputs: [{ name: "structure", type: "protein_structure", required: true }],
    outputs: [{ name: "report", type: "json" }],
    requirements: {},
  },
  "moldesk/boltz@1": {
    uses: "moldesk/boltz@1",
    summary: "Predict one protein chain with a ready local Boltz installation.",
    backend: "local",
    inputs: [{ name: "sequence", type: "protein_sequence", required: true }],
    outputs: [{ name: "structure", type: "protein_structure" }],
    requirements: { model: "boltz", singleChain: true },
  },
} as const satisfies Record<string, WorkflowOperation>;

export type WorkflowOperationId = keyof typeof WORKFLOW_OPERATIONS;

export const WORKFLOW_OPERATION_IDS = Object.freeze(Object.keys(WORKFLOW_OPERATIONS)) as readonly WorkflowOperationId[];

export function getWorkflowOperation(uses: string): WorkflowOperation | undefined {
  return (WORKFLOW_OPERATIONS as Record<string, WorkflowOperation>)[uses];
}

export function workflowOperationCatalog(): WorkflowOperation[] {
  return WORKFLOW_OPERATION_IDS.map((uses) => WORKFLOW_OPERATIONS[uses]);
}

// Sequence normalization and the Boltz monomer job are adapter-owned; re-exported for compatibility.
export { MAX_PROTEIN_SEQUENCE_LENGTH, buildBoltzMonomerInput, normalizeProteinSequence };
export type { BoltzMonomerInput };
