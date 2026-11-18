import type { ToolOperationContract } from "@moldesk/adapters";
import { STRUCTURE_EXTENSIONS } from "../analysis/structure-input.js";
import { deepFreeze } from "./data.js";

function structureFormats(): string[] {
  return [...STRUCTURE_EXTENSIONS];
}

const CPU_TOOL_POLICIES = {
  cache: {
    mode: "content-addressed",
    identity: ["contract", "inputs", "companion-inputs", "effective-parameters", "implementation"],
  },
  recovery: { interruptedAttempt: "restart", completedOutputs: "verify-before-reuse", retry: "manual" },
  cancellation: "propagate-signal",
  artifacts: {
    confinement: "managed-output-directory",
    integrity: "sha256-and-size",
    associations: "integration-owned",
  },
} as const;

function tool(
  fields: Pick<ToolOperationContract, "id" | "summary" | "inputs" | "outputs"> & { handler: string },
): ToolOperationContract {
  const { handler, ...rest } = fields;
  return {
    schemaVersion: 1,
    ...rest,
    kind: "tool",
    execution: { backend: "local", runner: "core-tool", handler },
    requirements: { installation: "none" },
    parameters: [],
    parameterDefaults: { dynamic: [], random: [], resolution: "execution-preflight" },
    companions: {
      discovery: "none",
      scope: "declared-only",
      snapshot: "primary-and-declared-companions",
      identity: "primary-and-declared-companion-sha256",
    },
    policies: CPU_TOOL_POLICIES,
  };
}

/** Metadata-only descriptors for the two existing CPU workflow tools. Carries no callable handler. */
export const BUILTIN_TOOL_OPERATION_CONTRACTS: readonly ToolOperationContract[] = deepFreeze([
  tool({
    id: "moldesk/import-structure@1",
    summary: "Validate a local PDB/mmCIF file containing a protein chain.",
    handler: "import-structure",
    inputs: [{ name: "file", value: { kind: "file", semantic: "structure", formats: structureFormats() }, required: true }],
    outputs: [
      {
        name: "structure",
        value: { kind: "file", semantic: "structure", formats: structureFormats(), containsProtein: true },
        minItems: 1,
        maxItems: 1,
        source: { kind: "tool-result" },
      },
    ],
  }),
  tool({
    id: "moldesk/structure-analysis@1",
    summary: "Summarize a protein structure as a moldesk.analysis envelope.",
    handler: "structure-analysis",
    inputs: [
      {
        name: "structure",
        value: { kind: "file", semantic: "structure", formats: structureFormats(), containsProtein: true },
        required: true,
      },
    ],
    outputs: [
      {
        name: "report",
        value: { kind: "file", semantic: "json", formats: [".json"] },
        minItems: 1,
        maxItems: 1,
        source: { kind: "tool-result" },
      },
    ],
  }),
]);
