/**
 * Executable tool integration types. One `ToolDefinition` joins a shared serializable contract with
 * the code that executes it. No workflow or store imports belong here.
 */
import type {
  OperationJsonValue,
  OperationValueDescriptor,
  ToolOperationContract,
} from "@moldesk/adapters";
import type { MoldeskPaths } from "@moldesk/runtime";
import { MoldeskError } from "../errors.js";
import type { OperationFileIdentity } from "./artifacts.js";
import { validateReportDataSchema } from "./tool-report.js";
import { validateOperationContract } from "./validation.js";
import type { ToolWorkspace } from "./tool-workspace.js";

export type { ToolOperationContract };

export interface ToolDependencyIdentity {
  readonly id: string;
  readonly kind: "managed-tool" | "browser" | "bundle";
  readonly version: string;
  /** Canonical SHA-256 of the complete verified identity. */
  readonly fingerprint: string;
  readonly files: readonly { readonly path: string; readonly sha256: string; readonly sizeBytes: number }[];
}

export interface ToolIntegrationIdentity {
  readonly operationId: string;
  readonly contractSha256: string;
  readonly definitionSha256: string;
  readonly implementationVersion: string;
  readonly dependencies: readonly ToolDependencyIdentity[];
  readonly effects: { readonly network: "none" | "public-read" };
}

export type ToolBoundInput =
  | {
      readonly kind: "file";
      readonly descriptor: Extract<OperationValueDescriptor, { kind: "file" }>;
      readonly artifact: OperationFileIdentity & { readonly root: string };
    }
  | {
      readonly kind: "value";
      readonly descriptor: Extract<OperationValueDescriptor, { kind: "value" }>;
      readonly value: OperationJsonValue;
    };

export interface ToolProducedFile {
  /** Workspace-relative POSIX path, or an absolute path inside the workspace. */
  readonly path: string;
}

export interface ToolProducedGroup {
  readonly id: string;
  readonly key: Readonly<Record<string, string | number>>;
  readonly members: readonly {
    readonly role: string;
    readonly output: { readonly name: string; readonly path: string };
  }[];
}

export interface ToolProducedResult {
  readonly outputs: Readonly<Record<string, readonly ToolProducedFile[]>>;
  readonly groups?: readonly ToolProducedGroup[];
}

export interface ToolLogger {
  (stream: "stdout" | "stderr", chunk: string): void;
}

/** A verified dependency handle given to the integration. Opaque to the runner. */
export interface ToolVerifiedDependency {
  readonly identity: ToolDependencyIdentity;
  readonly handle: unknown;
}

export interface ToolExecutionContext {
  readonly operationId: string;
  readonly inputs: Readonly<Record<string, ToolBoundInput>>;
  /** Frozen effective typed parameters (supplied values coerced plus static defaults). */
  readonly parameters: Readonly<Record<string, string | number | boolean>>;
  /** Raw supplied strings, provenance only. */
  readonly suppliedParameters: Readonly<Record<string, string>>;
  readonly dependencies: Readonly<Record<string, ToolVerifiedDependency>>;
  readonly paths: MoldeskPaths;
  readonly workspace: ToolWorkspace;
  readonly signal: AbortSignal;
  /** Absolute epoch-millisecond deadline. */
  readonly deadline: number;
  readonly log: ToolLogger;
}

export interface ToolCacheMaterializationContext extends ToolExecutionContext {
  /** Verified previously cached output files by collection, as workspace-copied inputs. */
  readonly cachedOutputs: Readonly<Record<string, readonly { readonly path: string }[]>>;
}

export interface ToolDefinition {
  readonly contract: ToolOperationContract;
  readonly implementationVersion: string;
  readonly reportDataSchema?: Record<string, unknown>;
  execute(context: ToolExecutionContext): Promise<ToolProducedResult>;
  materializeCacheHit?(context: ToolCacheMaterializationContext): Promise<ToolProducedResult>;
}

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function invalidToolDefinition(message: string, details?: Record<string, unknown>): MoldeskError {
  return new MoldeskError({
    code: "INVALID_TOOL_DEFINITION",
    message,
    remediation: "Fix the tool definition so its contract, version and callbacks are valid.",
    details,
  });
}

/** Pure validation of one definition. Returns diagnostics; invokes no hook. */
export function validateToolDefinition(definition: unknown): string[] {
  if (definition === null || typeof definition !== "object") return ["Tool definition must be an object."];
  const d = definition as Record<string, unknown>;
  const errors: string[] = [];
  const contractErrors = validateOperationContract(d.contract);
  errors.push(...contractErrors);
  const contract = d.contract as ToolOperationContract | undefined;
  if (contractErrors.length === 0 && contract) {
    if (contract.kind !== "tool") errors.push('Tool contract kind must be "tool".');
    const label = `Tool "${contract.id}"`;
    if (contract.parameterDefaults.dynamic.length > 0 || contract.parameterDefaults.random.length > 0) {
      errors.push(`${label}: dynamic or random parameter defaults are not supported for tools.`);
    }
    for (const output of contract.outputs) {
      if (output.value.kind !== "file") errors.push(`${label}: output "${output.name}" must be a file collection.`);
    }
    const dependencies = contract.requirements.installation === "tool-dependencies" ? contract.requirements.dependencies : [];
    if (contract.effects?.network === "public-read" && contract.policies.cache.mode !== "disabled") {
      errors.push(`${label}: public-read tools must disable workflow result caching.`);
    }
    void dependencies;
  }
  if (typeof d.implementationVersion !== "string" || !VERSION.test(d.implementationVersion)) {
    errors.push("Tool implementationVersion must be a semantic version (major.minor.patch).");
  }
  if (typeof d.execute !== "function") errors.push("Tool definition must provide an execute function.");
  if (d.materializeCacheHit !== undefined && typeof d.materializeCacheHit !== "function") {
    errors.push("Tool materializeCacheHit must be a function when present.");
  }
  if (d.reportDataSchema !== undefined && (d.reportDataSchema === null || typeof d.reportDataSchema !== "object" || Array.isArray(d.reportDataSchema))) {
    errors.push("Tool reportDataSchema must be a plain JSON schema object.");
  } else if (d.reportDataSchema !== undefined) {
    errors.push(...validateReportDataSchema(d.reportDataSchema));
  }
  return errors;
}

/** Pure validator/factory. Registry construction validates again and never trusts that this ran. */
export function defineTool<T extends ToolDefinition>(definition: T): T {
  const errors = validateToolDefinition(definition);
  if (errors.length > 0) {
    throw invalidToolDefinition(`Invalid tool definition: ${errors[0]}${errors.length > 1 ? ` (+${errors.length - 1} more)` : ""}`, {
      diagnostics: errors,
    });
  }
  return definition;
}
