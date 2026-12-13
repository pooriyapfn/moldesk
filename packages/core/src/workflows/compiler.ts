import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { listAvailableModels, type ModelManifestV1 } from "@moldesk/registry";
import { getMoldeskPaths, isWithinRoot, type MoldeskPaths } from "@moldesk/runtime";
import { readStructureInput } from "../analysis/structure-input.js";
import { MoldeskError } from "../errors.js";
import { digest, sha256Text } from "../hash.js";
import { listInstalledModels } from "../install-state.js";
import type { OperationContract, OperationValueDescriptor } from "@moldesk/adapters";
import { validateProvidedOperationParameters } from "../operations/parameters.js";
import type { ToolIntegrationIdentity } from "../operations/tool-definition.js";
import {
  WORKFLOW_OPERATIONS,
  defaultWorkflowOperationCatalog,
  normalizeProteinSequence,
  type WorkflowOperation,
  type WorkflowOperationCatalog,
  type WorkflowOperationId,
  type WorkflowPresetBinding,
  type WorkflowValueType,
  type WorkflowVersionPorts,
} from "./operations.js";
import {
  parseWorkflowDocument,
  parseWorkflowReference,
  type WorkflowAnyDocument,
  type WorkflowDiagnostic,
  type WorkflowDocument,
  type WorkflowDocumentV2,
  type WorkflowParseResult,
  type WorkflowReference,
} from "./schema.js";
import { checkAssignable, type WorkflowCardinality } from "./typing.js";
import type { WorkflowImplementationIdentity } from "./implementation-identity.js";
import { WORKFLOW_API_VERSION_V1ALPHA2, operationVersion, type WorkflowApiVersion } from "./versions.js";

export const WORKFLOW_PLAN_SCHEMA_VERSION = 1;

export interface WorkflowPlanEdge {
  from: string;
  to: string;
}

export interface WorkflowPlanBinding {
  /** Operation input port name. */
  input: string;
  type: WorkflowValueType;
  source: WorkflowReference;
}

export interface WorkflowPlanStep {
  id: string;
  uses: WorkflowOperationId;
  operationVersion: number;
  needs: string[];
  bindings: WorkflowPlanBinding[];
  outputs: Array<{ name: string; type: WorkflowValueType }>;
}

/**
 * Workflow source. Pass the file's raw bytes when you have them: `workflowSha256` is
 * then the sha256 of exactly those bytes. A string is hashed as its UTF-8 encoding.
 */
export type WorkflowSource = string | Uint8Array;

/** A `v1alpha2` binding: the producer's descriptor and cardinality are proven assignable. */
export interface WorkflowPlanBindingV2 {
  input: string;
  value: OperationValueDescriptor;
  source: WorkflowReference;
}

/** Output collection of a `v1alpha2` step, derived from its resolved contract. */
export interface WorkflowPlanOutputV2 {
  name: string;
  value: OperationValueDescriptor;
  minItems: number;
  maxItems?: number;
}

/** A `v1alpha2` step resolved against the catalog (no filesystem, installation or hook access). */
export interface WorkflowPlanStepV2 {
  id: string;
  uses: string;
  operationVersion: number;
  needs: string[];
  mode: "tool" | "native-model" | "preset";
  contract: OperationContract;
  operationContractFingerprint: string;
  preset?: WorkflowPresetBinding;
  ports: WorkflowVersionPorts;
  bindings: WorkflowPlanBindingV2[];
  outputs: WorkflowPlanOutputV2[];
  /** Present on planned steps: the core/tool implementation identity. */
  implementation?: WorkflowImplementationIdentity;
  parameters: {
    /** Supplied strings, verbatim. */
    supplied: Record<string, string>;
    /** Known effective values (supplied coerced, static defaults not overridable by a hook). */
    staticValues: Record<string, unknown>;
    /** Sorted names decided only at execution preflight. */
    deferred: string[];
  };
}

export interface ValidateWorkflowOptions {
  /** Injected operation catalog; defaults to the bundled one. No fallback on a miss. */
  catalog?: WorkflowOperationCatalog;
}

export interface WorkflowCompileResult {
  valid: boolean;
  diagnostics: WorkflowDiagnostic[];
  apiVersion?: WorkflowApiVersion;
  /** The parsed `v1alpha1` document. */
  workflow?: WorkflowDocument;
  /** The parsed `v1alpha2` document. */
  workflowV2?: WorkflowDocumentV2;
  /** Steps in execution order for `v1alpha1`. Empty when validation fails or the document is `v1alpha2`. */
  steps: WorkflowPlanStep[];
  /** Steps in execution order for `v1alpha2`. */
  stepsV2?: WorkflowPlanStepV2[];
  edges: WorkflowPlanEdge[];
  /** Source position lookup for later planning diagnostics. Not serialized. */
  positionOf?: WorkflowParseResult["positionOf"];
}

export interface WorkflowResolvedInput {
  type: WorkflowValueType;
  /** A normalized sequence, or the resolved absolute path of a structure file. */
  value: string;
  /** Structure file format (`pdb` or `mmcif`); file inputs only. */
  format?: string;
  sizeBytes: number;
  sha256: string;
}

export interface WorkflowModelAsset {
  id: string;
  sha256: string;
  sizeBytes: number;
}

export interface WorkflowModelRequirement {
  name: string;
  modelVersion: string;
  adapterVersion: string;
  manifestSha256: string;
  installationId: string;
  runtime: { kind: "python"; fingerprint: string };
  environmentFingerprint: string;
  source?: { repository: string; revision: string };
  assets: WorkflowModelAsset[];
}

export interface WorkflowStepRequirement {
  stepId: string;
  backend: "local";
  operationVersion: number;
  model?: WorkflowModelRequirement;
}

/** Resolved external input of a shape-2 plan: carries its full shared descriptor. */
export interface WorkflowResolvedInputV2 {
  descriptor: OperationValueDescriptor;
  /** Normalized sequence, canonical JSON text, or the canonical absolute path of a file. */
  value: string;
  sizeBytes: number;
  sha256: string;
  /** Files only: original basename and lower-case dotted extension. */
  fileName?: string;
  extension?: string;
}

export interface WorkflowCompanionFileV2 {
  id: string;
  declaredSourcePath: string;
  sourcePath: string;
  fileName: string;
  sha256: string;
  sizeBytes: number;
}

/** Companion inventory for one consuming step input; never merged across steps by path. */
export interface WorkflowStepCompanionsV2 {
  stepId: string;
  port: string;
  discovery: "none" | "adapter-hook";
  files: WorkflowCompanionFileV2[];
}

export const WORKFLOW_PLAN_SCHEMA_VERSION_V2 = 2;

/** Shape-2 plan for shared-contract-native steps. Distinct from the YAML API version, `@N` and SQLite versions. */
export interface WorkflowPlanV2 {
  schemaVersion: typeof WORKFLOW_PLAN_SCHEMA_VERSION_V2;
  apiVersion: WorkflowApiVersion;
  execution: { backend: "local"; cache: boolean; max_parallel: 1 };
  workflowSha256: string;
  /** Canonical digest of the full body (source hash, inputs with paths, steps with contract snapshots, companions, requirements). */
  planId: string;
  inputs: Record<string, WorkflowResolvedInputV2>;
  steps: WorkflowPlanStepV2[];
  edges: WorkflowPlanEdge[];
  requirements: WorkflowStepRequirement[];
  companions: WorkflowStepCompanionsV2[];
  diagnostics: WorkflowDiagnostic[];
}

export const WORKFLOW_PLAN_SCHEMA_VERSION_V3 = 3;

/** Resolved integration facts for one tool step of a shape-3 plan. */
export interface WorkflowToolStepMetadata {
  identity: ToolIntegrationIdentity;
  /** Serializable snapshot of the tool's report-data schema, for historical validation. */
  reportDataSchema?: Record<string, unknown>;
  /** Hash of contract + implementation version + report schema. */
  definitionSha256: string;
  effectiveParameters: Record<string, string | number | boolean>;
  timeoutMs: number;
}

export interface WorkflowPlanStepV3 extends WorkflowPlanStepV2 {
  /** Present on every tool step and absent on model steps. */
  tool?: WorkflowToolStepMetadata;
}

/** Shape-3 plan: shape 2 plus resolved tool integration metadata. Used by new `v1alpha2` plans. */
export interface WorkflowPlanV3 extends Omit<WorkflowPlanV2, "schemaVersion" | "steps"> {
  schemaVersion: typeof WORKFLOW_PLAN_SCHEMA_VERSION_V3;
  steps: WorkflowPlanStepV3[];
}

/** Shape-1 plan (legacy language). Its meaning never changes. */
export interface WorkflowPlanV1 {
  schemaVersion: typeof WORKFLOW_PLAN_SCHEMA_VERSION;
  workflowSha256: string;
  /**
   * sha256 of the canonical JSON of `workflowSha256`, resolved inputs, steps, edges and
   * requirements. Resolved file inputs include their canonical absolute path, which the
   * executor reads, so the same bytes at a different path (another checkout or workspace)
   * intentionally produce a different plan ID.
   */
  planId: string;
  inputs: Record<string, WorkflowResolvedInput>;
  steps: WorkflowPlanStep[];
  edges: WorkflowPlanEdge[];
  requirements: WorkflowStepRequirement[];
  /** Always empty in a valid plan; kept in the payload so every compile result carries diagnostics. */
  diagnostics: WorkflowDiagnostic[];
}

/** A stored or freshly computed plan, discriminated by `schemaVersion`. */
export type WorkflowPlan = WorkflowPlanV1 | WorkflowPlanV2 | WorkflowPlanV3;

/** Contract-native plans (shapes 2 and 3) share one orchestration path. */
export type WorkflowNativePlan = WorkflowPlanV2 | WorkflowPlanV3;

export function isNativeWorkflowPlan(plan: WorkflowPlan): plan is WorkflowNativePlan {
  return plan.schemaVersion === 2 || plan.schemaVersion === 3;
}

export interface PlanWorkflowOptions {
  /** External input values by declaration name. */
  inputs?: Record<string, string>;
  /** Base directory for relative file inputs. Defaults to the process cwd. */
  cwd?: string;
  /** Confinement boundary for file inputs. Relative inputs resolve against it. */
  workspaceRoot?: string;
  paths?: MoldeskPaths;
  /** Injected operation catalog; defaults to the bundled one. */
  catalog?: WorkflowOperationCatalog;
  /** Trusted per-dependency API options for tool dependency resolution (never workflow parameters). */
  dependencyOptions?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** Trusted tool timeout override in milliseconds (default 120000). */
  toolTimeoutMs?: number;
  /** Manifests used to resolve installations; defaults to the bundled catalog. */
  manifests?: readonly ModelManifestV1[];
}

export interface WorkflowPlanResult {
  valid: boolean;
  diagnostics: WorkflowDiagnostic[];
  plan?: WorkflowPlan;
}

function report(
  diagnostics: WorkflowDiagnostic[],
  code: string,
  message: string,
  fieldPath: string,
): void {
  diagnostics.push({ code, message, path: fieldPath });
}

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Decodes workflow bytes strictly. `undefined` reports malformed UTF-8 so callers can reject the
 * source before a plan ID is derived or any file is staged.
 */
export function decodeWorkflowSource(source: WorkflowSource): { text?: string; malformedUtf8: boolean } {
  if (typeof source === "string") return { text: source, malformedUtf8: false };
  try {
    return { text: UTF8_DECODER.decode(source), malformedUtf8: false };
  } catch {
    return { malformedUtf8: true };
  }
}

function sourceSha256(source: WorkflowSource): string {
  return typeof source === "string" ? sha256Text(source) : createHash("sha256").update(source).digest("hex");
}

/** Adds one-based line/column to diagnostics whose path names a workflow field. */
function withPositions(
  diagnostics: WorkflowDiagnostic[],
  positionOf: WorkflowParseResult["positionOf"],
): WorkflowDiagnostic[] {
  if (!positionOf) return diagnostics;
  return diagnostics.map((diagnostic) =>
    diagnostic.line === undefined && diagnostic.path.startsWith("spec.")
      ? { ...diagnostic, ...positionOf(diagnostic.path) }
      : diagnostic,
  );
}


type AnyStep = { id: string; needs: string[] };

/** Duplicate-ID, dependency and self-dependency checks shared by both language versions. */
function collectDependencies(
  steps: readonly AnyStep[],
  diagnostics: WorkflowDiagnostic[],
): { indexById: Map<string, number>; duplicateIds: boolean; edges: WorkflowPlanEdge[] } {
  const indexById = new Map<string, number>();
  let duplicateIds = false;
  steps.forEach((step, index) => {
    const fieldPath = `spec.steps[${index}].id`;
    if (indexById.has(step.id)) {
      duplicateIds = true;
      report(diagnostics, "WORKFLOW_DUPLICATE_STEP", `Duplicate step id "${step.id}".`, fieldPath);
      return;
    }
    indexById.set(step.id, index);
  });
  const edges: WorkflowPlanEdge[] = [];
  steps.forEach((step, index) => {
    const stepPath = `spec.steps[${index}]`;
    const seenNeeds = new Set<string>();
    step.needs.forEach((need, needIndex) => {
      const needPath = `${stepPath}.needs[${needIndex}]`;
      if (need === step.id) {
        report(diagnostics, "WORKFLOW_SELF_DEPENDENCY", `Step "${step.id}" cannot depend on itself.`, needPath);
        return;
      }
      if (seenNeeds.has(need)) {
        report(
          diagnostics,
          "WORKFLOW_DUPLICATE_DEPENDENCY",
          `Step "${step.id}" lists dependency "${need}" more than once.`,
          needPath,
        );
        return;
      }
      seenNeeds.add(need);
      if (!indexById.has(need)) {
        report(diagnostics, "WORKFLOW_UNKNOWN_DEPENDENCY", `Step "${step.id}" needs unknown step "${need}".`, needPath);
        return;
      }
      edges.push({ from: need, to: step.id });
    });
  });
  return { indexById, duplicateIds, edges };
}

/**
 * Resolves the DAG, typed bindings, and operation ports for either language version. This only needs
 * the workflow bytes and the operation catalog: no file or installation access, no runner or adapter
 * hook calls, no default resolution.
 */
export function validateWorkflow(source: WorkflowSource, options: ValidateWorkflowOptions = {}): WorkflowCompileResult {
  const decoded = decodeWorkflowSource(source);
  if (decoded.malformedUtf8 || decoded.text === undefined) {
    return {
      valid: false,
      diagnostics: [
        {
          code: "WORKFLOW_INVALID_UTF8",
          message: "The workflow source is not valid UTF-8.",
          path: "source",
        },
      ],
      steps: [],
      edges: [],
    };
  }
  const catalog = options.catalog ?? defaultWorkflowOperationCatalog();
  const parsed = parseWorkflowDocument(decoded.text, { catalog });
  if (!parsed.valid || !parsed.document) {
    return { valid: false, diagnostics: parsed.diagnostics, steps: [], edges: [] };
  }
  if (parsed.workflowV2) return validateV2(parsed, parsed.workflowV2, catalog);
  return validateV1(parsed, parsed.workflow!, catalog);
}

function validateV1(
  parsed: WorkflowParseResult,
  workflow: WorkflowDocument,
  catalog: WorkflowOperationCatalog,
): WorkflowCompileResult {
  const diagnostics: WorkflowDiagnostic[] = [];
  const apiVersion = workflow.apiVersion as WorkflowApiVersion;
  const { indexById, duplicateIds, edges } = collectDependencies(workflow.spec.steps, diagnostics);
  const bindingsByIndex = new Map<number, WorkflowPlanBinding[]>();

  workflow.spec.steps.forEach((step, index) => {
    const stepPath = `spec.steps[${index}]`;
    const operation = catalog.resolve(step.uses, apiVersion);
    if (!operation) return;
    const ports = operation.ports[apiVersion]!;

    const bindings: WorkflowPlanBinding[] = [];
    for (const port of ports.inputs) {
      const fieldPath = `${stepPath}.with.${port.name}`;
      const reference = parseWorkflowReference(step.with[port.name] ?? "");
      if (!reference) {
        report(diagnostics, "WORKFLOW_INVALID_REFERENCE", `Invalid binding for "with.${port.name}".`, fieldPath);
        continue;
      }

      let actualType: WorkflowValueType | undefined;
      if (reference.kind === "input") {
        const declaration = workflow.spec.inputs[reference.name];
        if (!declaration) {
          report(diagnostics, "WORKFLOW_UNKNOWN_INPUT", `Unknown workflow input "${reference.name}".`, fieldPath);
        } else {
          actualType = declaration.type;
        }
      } else {
        const target = indexById.get(reference.stepId);
        if (target === undefined) {
          report(diagnostics, "WORKFLOW_UNKNOWN_STEP", `Unknown producer step "${reference.stepId}".`, fieldPath);
        } else {
          const targetStep = workflow.spec.steps[target]!;
          if (!Object.prototype.hasOwnProperty.call(targetStep.outputs, reference.output)) {
            report(
              diagnostics,
              "WORKFLOW_UNKNOWN_OUTPUT",
              `Step "${reference.stepId}" declares no output "${reference.output}".`,
              fieldPath,
            );
          } else {
            actualType = targetStep.outputs[reference.output];
          }
          if (!step.needs.includes(reference.stepId)) {
            report(
              diagnostics,
              "WORKFLOW_UNDECLARED_DEPENDENCY",
              `Step "${step.id}" references "${reference.stepId}" but does not list it in needs.`,
              fieldPath,
            );
          }
        }
      }

      if (actualType !== undefined && actualType !== port.legacyType) {
        report(
          diagnostics,
          "WORKFLOW_TYPE_MISMATCH",
          `Binding for "${step.id}.${port.name}" expects ${port.legacyType}, received ${actualType}.`,
          fieldPath,
        );
        continue;
      }
      if (actualType !== undefined) bindings.push({ input: port.name, type: actualType, source: reference });
    }
    bindingsByIndex.set(index, bindings);

    for (const output of ports.outputs) {
      if (step.outputs[output.name] !== output.legacyType) {
        report(
          diagnostics,
          "WORKFLOW_TYPE_MISMATCH",
          `Output "${step.id}.${output.name}" must be declared as ${output.legacyType}.`,
          `${stepPath}.outputs.${output.name}`,
        );
      }
    }
  });

  const order = orderOrReport(workflow, edges, indexById, duplicateIds, diagnostics);
  if (diagnostics.length > 0 || !order) {
    return { valid: false, diagnostics: withPositions(diagnostics, parsed.positionOf), apiVersion, workflow, steps: [], edges: [] };
  }

  const steps = order.map((id) => {
    const index = indexById.get(id)!;
    const step = workflow.spec.steps[index]!;
    const operation = catalog.resolve(step.uses, apiVersion)!;
    return {
      id: step.id,
      uses: step.uses,
      operationVersion: operationVersion(step.uses),
      needs: [...step.needs],
      bindings: bindingsByIndex.get(index) ?? [],
      outputs: operation.ports[apiVersion]!.outputs.map((output) => ({ name: output.name, type: output.legacyType! })),
    };
  });

  return { valid: true, diagnostics, apiVersion, workflow, steps, edges, positionOf: parsed.positionOf };
}

function validateV2(
  parsed: WorkflowParseResult,
  workflow: WorkflowDocumentV2,
  catalog: WorkflowOperationCatalog,
): WorkflowCompileResult {
  const diagnostics: WorkflowDiagnostic[] = [];
  const apiVersion = WORKFLOW_API_VERSION_V1ALPHA2;
  const { indexById, duplicateIds, edges } = collectDependencies(workflow.spec.steps, diagnostics);
  const resolvedByIndex = new Map<number, WorkflowPlanStepV2>();

  workflow.spec.steps.forEach((step, index) => {
    const stepPath = `spec.steps[${index}]`;
    const operation = catalog.resolve(step.uses, apiVersion);
    if (!operation) return;
    const ports = operation.ports[apiVersion]!;

    const bindings: WorkflowPlanBindingV2[] = [];
    for (const port of ports.inputs) {
      const fieldPath = `${stepPath}.with.${port.name}`;
      if (step.with[port.name] === undefined) continue; // absent optional port
      const reference = parseWorkflowReference(step.with[port.name]!);
      if (!reference) {
        report(diagnostics, "WORKFLOW_INVALID_REFERENCE", `Invalid binding for "with.${port.name}".`, fieldPath);
        continue;
      }

      let producer: OperationValueDescriptor | undefined;
      let cardinality: WorkflowCardinality | undefined;
      if (reference.kind === "input") {
        const declaration = workflow.spec.inputs[reference.name];
        if (!declaration) {
          report(diagnostics, "WORKFLOW_UNKNOWN_INPUT", `Unknown workflow input "${reference.name}".`, fieldPath);
        } else {
          producer = declaration.value;
        }
      } else {
        const target = indexById.get(reference.stepId);
        if (target === undefined) {
          report(diagnostics, "WORKFLOW_UNKNOWN_STEP", `Unknown producer step "${reference.stepId}".`, fieldPath);
        } else {
          const targetStep = workflow.spec.steps[target]!;
          const targetOp = catalog.resolve(targetStep.uses, apiVersion);
          const output = targetOp?.ports[apiVersion]!.outputs.find((candidate) => candidate.name === reference.output);
          if (targetOp && !output) {
            report(
              diagnostics,
              "WORKFLOW_UNKNOWN_OUTPUT",
              `Step "${reference.stepId}" has no output "${reference.output}".`,
              fieldPath,
            );
          } else if (output) {
            producer = output.value;
            cardinality = { minItems: output.minItems, ...(output.maxItems !== undefined ? { maxItems: output.maxItems } : {}) };
          }
          if (!step.needs.includes(reference.stepId)) {
            report(
              diagnostics,
              "WORKFLOW_UNDECLARED_DEPENDENCY",
              `Step "${step.id}" references "${reference.stepId}" but does not list it in needs.`,
              fieldPath,
            );
          }
        }
      }

      if (producer !== undefined) {
        const mismatches = checkAssignable(producer, port.value, cardinality);
        if (mismatches.length > 0) {
          report(
            diagnostics,
            "WORKFLOW_TYPE_MISMATCH",
            `Binding for "${step.id}.${port.name}" is not assignable: ${mismatches.map((m) => m.message).join(" ")}`,
            fieldPath,
          );
          continue;
        }
        bindings.push({ input: port.name, value: producer, source: reference });
      }
    }

    const provided = validateProvidedOperationParameters(operation.contract, step.parameters);
    for (const error of provided.errors) {
      report(
        diagnostics,
        "WORKFLOW_INVALID_PARAMETER",
        error.message,
        error.name !== undefined ? `${stepPath}.parameters.${error.name}` : `${stepPath}.parameters`,
      );
    }

    resolvedByIndex.set(index, {
      id: step.id,
      uses: step.uses,
      operationVersion: operationVersion(step.uses),
      needs: [...step.needs],
      mode: operation.mode,
      contract: operation.contract,
      operationContractFingerprint: operation.operationContractFingerprint,
      ...(operation.preset ? { preset: operation.preset } : {}),
      ports,
      bindings,
      outputs: ports.outputs.map((output) => ({ ...output })),
      parameters: { supplied: provided.supplied, staticValues: provided.staticValues, deferred: provided.unresolved },
    });
  });

  const order = orderOrReport(workflow, edges, indexById, duplicateIds, diagnostics);
  if (diagnostics.length > 0 || !order) {
    return { valid: false, diagnostics: withPositions(diagnostics, parsed.positionOf), apiVersion, workflowV2: workflow, steps: [], edges: [] };
  }
  const stepsV2 = order.map((id) => resolvedByIndex.get(indexById.get(id)!)!);
  return { valid: true, diagnostics, apiVersion, workflowV2: workflow, steps: [], stepsV2, edges, positionOf: parsed.positionOf };
}

function orderOrReport(
  workflow: { spec: { steps: readonly AnyStep[] } },
  edges: WorkflowPlanEdge[],
  indexById: Map<string, number>,
  duplicateIds: boolean,
  diagnostics: WorkflowDiagnostic[],
): string[] | undefined {
  if (duplicateIds) return undefined;
  const sorted = topologicalOrder(workflow, edges);
  if (!sorted.order) {
    for (const stepId of sorted.blocked) {
      report(diagnostics, "WORKFLOW_CYCLE", `Step "${stepId}" is blocked by a dependency cycle.`, `spec.steps[${indexById.get(stepId)}].needs`);
    }
  }
  return sorted.order;
}

/** Kahn's algorithm with declaration order as the ready-list tie breaker. */
function topologicalOrder(
  workflow: { spec: { steps: readonly AnyStep[] } },
  edges: WorkflowPlanEdge[],
): { order?: string[]; blocked: string[] } {
  const indexById = new Map(workflow.spec.steps.map((step, index) => [step.id, index]));
  const inDegree = new Map(workflow.spec.steps.map((step) => [step.id, 0]));
  const dependents = new Map(workflow.spec.steps.map((step) => [step.id, [] as string[]]));

  for (const edge of edges) {
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
    dependents.get(edge.from)?.push(edge.to);
  }

  const ready = workflow.spec.steps.filter((step) => inDegree.get(step.id) === 0).map((step) => step.id);
  const order: string[] = [];
  while (ready.length > 0) {
    ready.sort((a, b) => (indexById.get(a) ?? 0) - (indexById.get(b) ?? 0));
    const id = ready.shift()!;
    order.push(id);
    for (const dependent of dependents.get(id) ?? []) {
      const remaining = (inDegree.get(dependent) ?? 0) - 1;
      inDegree.set(dependent, remaining);
      if (remaining === 0) ready.push(dependent);
    }
  }

  const completed = new Set(order);
  return {
    ...(order.length === workflow.spec.steps.length ? { order } : {}),
    blocked: workflow.spec.steps.filter((step) => !completed.has(step.id)).map((step) => step.id),
  };
}

function inputDiagnostic(error: unknown, fieldPath: string): WorkflowDiagnostic {
  if (error instanceof MoldeskError) {
    return { code: error.code, message: error.message, path: fieldPath };
  }
  return {
    code: "WORKFLOW_INPUT_INVALID",
    message: error instanceof Error ? error.message : String(error),
    path: fieldPath,
  };
}

function resolveStructureFile(
  value: string,
  options: PlanWorkflowOptions,
  fieldPath: string,
  diagnostics: WorkflowDiagnostic[],
): WorkflowResolvedInput | undefined {
  const root = options.workspaceRoot ? path.resolve(options.workspaceRoot) : undefined;
  const base = root ?? path.resolve(options.cwd ?? process.cwd());
  let resolved = path.isAbsolute(value) ? path.resolve(value) : path.resolve(base, value);

  if (root) {
    let rootReal: string;
    try {
      if (!fs.statSync(root).isDirectory()) throw new Error("not a directory");
      rootReal = fs.realpathSync(root);
    } catch {
      report(diagnostics, "WORKFLOW_WORKSPACE_NOT_FOUND", `Workspace root not found: ${root}.`, fieldPath);
      return undefined;
    }
    if (!isWithinRoot(root, resolved) && !isWithinRoot(rootReal, resolved)) {
      report(diagnostics, "WORKFLOW_INPUT_OUTSIDE_WORKSPACE", `Input resolves outside the workspace: ${resolved}.`, fieldPath);
      return undefined;
    }
    try {
      resolved = fs.realpathSync(resolved);
    } catch {
      report(diagnostics, "INPUT_NOT_FOUND", `File not found: ${resolved}.`, fieldPath);
      return undefined;
    }
    if (!isWithinRoot(rootReal, resolved)) {
      report(
        diagnostics,
        "WORKFLOW_INPUT_OUTSIDE_WORKSPACE",
        `Input escapes the workspace through a symlink: ${resolved}.`,
        fieldPath,
      );
      return undefined;
    }
  }

  try {
    const input = readStructureInput(resolved);
    return {
      type: "structure_file",
      value: resolved,
      format: input.format,
      sizeBytes: input.sizeBytes,
      sha256: input.sha256,
    };
  } catch (error) {
    diagnostics.push(inputDiagnostic(error, fieldPath));
    return undefined;
  }
}

function resolveInput(
  type: WorkflowValueType,
  value: string,
  options: PlanWorkflowOptions,
  fieldPath: string,
  diagnostics: WorkflowDiagnostic[],
): WorkflowResolvedInput | undefined {
  if (type === "protein_sequence") {
    try {
      const sequence = normalizeProteinSequence(value);
      return {
        type,
        value: sequence,
        sizeBytes: Buffer.byteLength(sequence, "utf8"),
        sha256: sha256Text(sequence),
      };
    } catch (error) {
      diagnostics.push(inputDiagnostic(error, fieldPath));
      return undefined;
    }
  }
  if (type === "structure_file") {
    return resolveStructureFile(value, options, fieldPath, diagnostics);
  }
  report(diagnostics, "WORKFLOW_UNSUPPORTED_INPUT", `Unsupported workflow input type: ${type}.`, fieldPath);
  return undefined;
}

/** Re-resolves the installed model binding. Step 3 calls this again at submit and before execution. */
export function resolveWorkflowModelRequirement(
  modelName: string,
  paths: MoldeskPaths = getMoldeskPaths(),
  fieldPath = "spec.steps",
  manifests: readonly ModelManifestV1[] = listAvailableModels(),
): { requirement?: WorkflowModelRequirement; diagnostics: WorkflowDiagnostic[] } {
  const diagnostics: WorkflowDiagnostic[] = [];
  const manifest = manifests.find((entry) => entry.name === modelName);
  if (!manifest) {
    report(
      diagnostics,
      "WORKFLOW_UNKNOWN_MODEL",
      `Workflow operation requires unknown model "${modelName}".`,
      fieldPath,
    );
    return { diagnostics };
  }

  const installed = listInstalledModels(paths).find(
    (record) => record.model === modelName && record.runtime.kind === "python" && Boolean(record.runtime.python),
  );
  if (!installed) {
    report(
      diagnostics,
      "WORKFLOW_MODEL_NOT_INSTALLED",
      `${modelName} is not installed for the python runtime. Run \`moldesk install ${modelName}\`.`,
      fieldPath,
    );
    return { diagnostics };
  }

  const manifestSha256 = digest(manifest);
  if (
    installed.modelVersion !== manifest.modelVersion ||
    installed.adapterVersion !== manifest.adapterVersion ||
    installed.manifestSha256 !== manifestSha256
  ) {
    report(
      diagnostics,
      "WORKFLOW_MODEL_INSTALLATION_MISMATCH",
      `Installed ${modelName} (${installed.modelVersion}, adapter ${installed.adapterVersion}) does not match the catalog manifest (${manifest.modelVersion}, adapter ${manifest.adapterVersion}). Reinstall with \`moldesk install ${modelName} --reinstall\`.`,
      fieldPath,
    );
    return { diagnostics };
  }

  return {
    requirement: {
      name: installed.model,
      modelVersion: installed.modelVersion,
      adapterVersion: installed.adapterVersion,
      manifestSha256,
      installationId: installed.installationId,
      runtime: { kind: "python", fingerprint: installed.runtime.fingerprint },
      environmentFingerprint: installed.environmentFingerprint,
      ...(installed.source
        ? { source: { repository: installed.source.repository, revision: installed.source.revision } }
        : {}),
      assets: installed.assets.map((asset) => ({
        id: asset.id,
        sha256: asset.sha256,
        sizeBytes: asset.sizeBytes,
      })),
    },
    diagnostics,
  };
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((key) => [key, canonicalize((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}

/**
 * Plans a workflow. Asynchronous because adapter validation and companion discovery are async;
 * callers must await it. `submitWorkflowRun`/`startWorkflowRun` are asynchronous too (they verify the
 * plan's recorded tool dependencies) and consume the already-resolved plan.
 */
export async function planWorkflow(source: WorkflowSource, options: PlanWorkflowOptions = {}): Promise<WorkflowPlanResult> {
  const catalog = options.catalog ?? defaultWorkflowOperationCatalog();
  const compiled = validateWorkflow(source, { catalog });
  if (compiled.valid && compiled.workflowV2) {
    const { planWorkflowV2 } = await import("./planning-native.js");
    return planWorkflowV2(
      source,
      compiled,
      options,
      {
        requirement: (name, fieldPath, manifests) => resolveWorkflowModelRequirement(name, options.paths, fieldPath, manifests),
        positions: (items) => withPositions(items, compiled.positionOf),
        sourceSha256,
      },
      catalog,
    );
  }
  if (!compiled.valid || !compiled.workflow) {
    return { valid: false, diagnostics: compiled.diagnostics };
  }

  const workflow = compiled.workflow;
  const diagnostics: WorkflowDiagnostic[] = [];
  const supplied = options.inputs ?? {};
  const has = (name: string): boolean => Object.prototype.hasOwnProperty.call(supplied, name);
  const declaredNames = Object.keys(workflow.spec.inputs).sort();

  for (const name of Object.keys(supplied).sort()) {
    if (!Object.prototype.hasOwnProperty.call(workflow.spec.inputs, name)) {
      report(diagnostics, "WORKFLOW_UNKNOWN_INPUT", `Unknown workflow input "${name}".`, `inputs.${name}`);
    }
  }
  for (const name of declaredNames) {
    if (!has(name)) {
      report(diagnostics, "WORKFLOW_MISSING_INPUT", `Missing workflow input "${name}".`, `inputs.${name}`);
    }
  }
  if (diagnostics.length > 0) return { valid: false, diagnostics };

  const inputs: Record<string, WorkflowResolvedInput> = {};
  for (const name of declaredNames) {
    const declaration = workflow.spec.inputs[name]!;
    const resolved = resolveInput(declaration.type, supplied[name]!, options, `inputs.${name}`, diagnostics);
    if (resolved) inputs[name] = resolved;
  }
  if (diagnostics.length > 0) return { valid: false, diagnostics };

  const requirements: WorkflowStepRequirement[] = [];
  for (const step of compiled.steps) {
    const operation = (WORKFLOW_OPERATIONS as Record<string, WorkflowOperation>)[step.uses]!;
    const declarationIndex = workflow.spec.steps.findIndex((entry) => entry.id === step.id);
    const requirement: WorkflowStepRequirement = {
      stepId: step.id,
      backend: operation.backend,
      operationVersion: step.operationVersion,
    };
    if (operation.requirements.model) {
      const resolution = resolveWorkflowModelRequirement(
        operation.requirements.model,
        options.paths,
        `spec.steps[${declarationIndex}].uses`,
      );
      if (resolution.diagnostics.length > 0) diagnostics.push(...resolution.diagnostics);
      if (resolution.requirement) requirement.model = resolution.requirement;
    }
    requirements.push(requirement);
  }
  if (diagnostics.length > 0) return { valid: false, diagnostics: withPositions(diagnostics, compiled.positionOf) };

  const workflowSha256 = sourceSha256(source);
  const planId = digest(canonicalize({ workflowSha256, inputs, steps: compiled.steps, edges: compiled.edges, requirements }));

  return {
    valid: true,
    diagnostics,
    plan: {
      schemaVersion: WORKFLOW_PLAN_SCHEMA_VERSION,
      workflowSha256,
      planId,
      inputs,
      steps: compiled.steps,
      edges: compiled.edges,
      requirements,
      diagnostics,
    },
  };
}
