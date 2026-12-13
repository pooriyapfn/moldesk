/** Integration-only helpers shared by tool contract modules. Not used by the generic runner. */
import type { ToolOperationContract } from "@moldesk/adapters";
import { STRUCTURE_EXTENSIONS } from "../../analysis/structure-input.js";

export function structureFormats(): string[] {
  return [...STRUCTURE_EXTENSIONS];
}

export const CPU_TOOL_POLICIES = {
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

type ToolContractFields = Pick<ToolOperationContract, "id" | "summary" | "inputs" | "outputs"> & {
  handler: string;
  parameters?: ToolOperationContract["parameters"];
  requirements?: ToolOperationContract["requirements"];
  effects?: ToolOperationContract["effects"];
  parameterRules?: ToolOperationContract["parameterRules"];
  policies?: ToolOperationContract["policies"];
};

/** Assemble a tool contract. Optional fields are omitted entirely when absent so old fingerprints stay byte-identical. */
export function toolContract(fields: ToolContractFields): ToolOperationContract {
  const { handler, parameters, requirements, effects, parameterRules, policies, ...rest } = fields;
  return {
    schemaVersion: 1,
    ...rest,
    kind: "tool",
    execution: { backend: "local", runner: "core-tool", handler },
    requirements: requirements ?? { installation: "none" },
    parameters: parameters ?? [],
    parameterDefaults: { dynamic: [], random: [], resolution: "execution-preflight" },
    companions: {
      discovery: "none",
      scope: "declared-only",
      snapshot: "primary-and-declared-companions",
      identity: "primary-and-declared-companion-sha256",
    },
    policies: policies ?? CPU_TOOL_POLICIES,
    ...(effects === undefined ? {} : { effects }),
    ...(parameterRules === undefined ? {} : { parameterRules }),
  };
}

// ---- Report and input helpers for tool integrations (not used by the generic runner) ----

import type { OperationJsonValue } from "@moldesk/adapters";
import type { ToolExecutionContext } from "../tool-definition.js";
import { createToolReport, serializeToolReport, type ToolReportWarning } from "../tool-report.js";

/** Every new definition uses the same implementation version until it changes. */
export const NEW_TOOL_IMPLEMENTATION_VERSION = "1.0.0";

/** Policies for operations whose workflow result caching is disabled. */
export function uncachedPolicies(reason: string): ToolOperationContract["policies"] {
  return { ...CPU_TOOL_POLICIES, cache: { mode: "disabled", reason } };
}

export function boundFile(context: ToolExecutionContext, port: string): { path: string; sha256: string; sizeBytes: number } {
  const input = context.inputs[port];
  if (!input || input.kind !== "file") throw new Error(`Operation input "${port}" was not resolved.`);
  return input.artifact;
}

export function optionalBoundFile(context: ToolExecutionContext, port: string): { path: string; sha256: string; sizeBytes: number } | undefined {
  const input = context.inputs[port];
  return input && input.kind === "file" ? input.artifact : undefined;
}

export function extensionFormat(file: string): string {
  const match = /\.([A-Za-z0-9]+)$/.exec(file);
  return match ? match[1]!.toLowerCase() : "unknown";
}

/** Strip runtime-only absolute paths: data stored in reports refers to inputs by port name. */
export function inputReference(context: ToolExecutionContext, port: string): { port: string; sha256: string; sizeBytes: number } {
  const file = boundFile(context, port);
  return { port, sha256: file.sha256, sizeBytes: file.sizeBytes };
}

/** Write the canonical tool report to `report.json` in the workspace. */
export async function writeToolReport(
  context: ToolExecutionContext,
  schema: Record<string, unknown>,
  data: unknown,
  warnings: readonly ToolReportWarning[] = [],
  relative = "report.json",
): Promise<void> {
  const inputs: Record<string, { sha256: string; sizeBytes: number; format?: string }> = {};
  for (const [port, input] of Object.entries(context.inputs)) {
    if (input.kind !== "file") continue;
    inputs[port] = {
      sha256: input.artifact.sha256,
      sizeBytes: input.artifact.sizeBytes,
      format: extensionFormat(input.artifact.path),
    };
  }
  const report = createToolReport({
    operationId: context.operationId,
    implementationVersion: NEW_TOOL_IMPLEMENTATION_VERSION,
    inputs,
    parameters: { ...context.parameters },
    dependencies: Object.values(context.dependencies)
      .map((d) => ({ id: d.identity.id, version: d.identity.version, fingerprint: d.identity.fingerprint }))
      .sort((a, b) => (a.id < b.id ? -1 : 1)),
    data: JSON.parse(JSON.stringify(data)) as OperationJsonValue,
    warnings: [...warnings],
  });
  await context.workspace.writeFile(relative, serializeToolReport(report, schema));
}

export const OPEN_REPORT_DATA_SCHEMA: Record<string, unknown> = { type: "object" };

export const BFACTOR_PARAMETER = {
  name: "bfactor_is_plddt",
  type: "boolean",
  default: false,
  description: "State that the structure's B-factor column holds pLDDT (never assumed otherwise).",
} as const;

export const REPORT_OUTPUT = {
  name: "report",
  value: { kind: "file", semantic: "json", formats: [".json"] },
  minItems: 1,
  maxItems: 1,
  source: { kind: "tool-result" },
} as const;

export const STRUCTURE_INPUT = (name = "structure") =>
  ({ name, value: { kind: "file", semantic: "structure", formats: structureFormats() }, required: true }) as const;

export function warningsOf(envelope: { warnings: ReadonlyArray<{ code: string; message: string }> }): { code: string; message: string }[] {
  return envelope.warnings.map((w) => ({ code: w.code, message: w.message }));
}

/** Read the optional declared scene JSON (size-bounded) for the view tools. */
export async function readSceneText(context: ToolExecutionContext): Promise<string | undefined> {
  const scene = optionalBoundFile(context, "scene");
  if (!scene) return undefined;
  const fs = await import("node:fs");
  return fs.readFileSync(scene.path, "utf8");
}
