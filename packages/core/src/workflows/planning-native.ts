import fs from "node:fs";
import path from "node:path";
import type { ModelManifestV1 } from "@moldesk/registry";
import { listAvailableModels } from "@moldesk/registry";
import { isWithinRoot, resolveCompanionInputSources } from "@moldesk/runtime";
import type { OperationValueDescriptor } from "@moldesk/adapters";
import { MAX_PROTEIN_SEQUENCE_LENGTH } from "@moldesk/adapters";
import { REPORT_LIMITS } from "@moldesk/visualizer";
import { parseStructure } from "../analysis/molstar-model.js";
import { readStructureInput } from "../analysis/structure-input.js";
import { MoldeskError } from "../errors.js";
import { digest, sha256Text } from "../hash.js";
import { readOperationArtifact } from "../operations/artifacts.js";
import { canonicalize } from "./canonical.js";
import {
  WORKFLOW_PLAN_SCHEMA_VERSION_V3,
  type PlanWorkflowOptions,
  type WorkflowPlanStepV3,
  type WorkflowToolStepMetadata,
  WorkflowCompileResult,
  WorkflowCompanionFileV2,
  WorkflowPlanResult,
  WorkflowResolvedInputV2,
  WorkflowSource,
  WorkflowStepCompanionsV2,
  WorkflowStepRequirement,
} from "./compiler.js";
import { getMoldeskPaths } from "@moldesk/runtime";
import { TOOL_DEFAULT_TIMEOUT_MS } from "../operations/run-tool.js";
import { buildToolIntegrationIdentity, toolDefinitionSha256 } from "../operations/tool-identity.js";
import type { ToolDependencyIdentity } from "../operations/tool-definition.js";
import { declaredDependencyIds } from "../operations/tool-registry.js";
import { currentWorkflowImplementationIdentity } from "./implementation-identity.js";
import { normalizeProteinSequence } from "./operations.js";
import type { WorkflowDiagnostic } from "./schema.js";
import { descriptorAcceptsExtension } from "./typing.js";

/** Bound for inline JSON values. */
export const MAX_INLINE_JSON_BYTES = 1024 * 1024;


type Resolve = {
  requirement: (modelName: string, field: string, manifests: readonly ModelManifestV1[]) => {
    requirement?: WorkflowStepRequirement["model"];
    diagnostics: WorkflowDiagnostic[];
  };
  positions: (diagnostics: WorkflowDiagnostic[]) => WorkflowDiagnostic[];
  sourceSha256: (source: WorkflowSource) => string;
};

function diagnosticFor(error: unknown, fieldPath: string): WorkflowDiagnostic {
  if (error instanceof MoldeskError) return { code: error.code, message: error.message, path: fieldPath };
  return {
    code: "WORKFLOW_INPUT_INVALID",
    message: error instanceof Error ? error.message : String(error),
    path: fieldPath,
  };
}

interface Workspace {
  root: string;
  rootReal: string;
}

function workspaceOf(options: PlanWorkflowOptions, fieldPath: string, diagnostics: WorkflowDiagnostic[]): Workspace | null | undefined {
  if (!options.workspaceRoot) return null;
  const root = path.resolve(options.workspaceRoot);
  try {
    if (!fs.statSync(root).isDirectory()) throw new Error("not a directory");
    return { root, rootReal: fs.realpathSync(root) };
  } catch {
    diagnostics.push({ code: "WORKFLOW_WORKSPACE_NOT_FOUND", message: `Workspace root not found: ${root}.`, path: fieldPath });
    return undefined;
  }
}

/** Lexical, then canonical (ancestors included) confinement to the Studio workspace. */
function confineToWorkspace(
  workspace: Workspace,
  candidate: string,
  fieldPath: string,
  diagnostics: WorkflowDiagnostic[],
): string | undefined {
  if (!isWithinRoot(workspace.root, candidate) && !isWithinRoot(workspace.rootReal, candidate)) {
    diagnostics.push({ code: "WORKFLOW_INPUT_OUTSIDE_WORKSPACE", message: `Input resolves outside the workspace: ${candidate}.`, path: fieldPath });
    return undefined;
  }
  let real: string;
  try {
    real = fs.realpathSync(candidate);
  } catch {
    diagnostics.push({ code: "INPUT_NOT_FOUND", message: `File not found: ${candidate}.`, path: fieldPath });
    return undefined;
  }
  if (!isWithinRoot(workspace.rootReal, real)) {
    diagnostics.push({ code: "WORKFLOW_INPUT_OUTSIDE_WORKSPACE", message: `Input escapes the workspace through a symlink: ${real}.`, path: fieldPath });
    return undefined;
  }
  return real;
}

function parseInlineJson(value: string): string {
  if (Buffer.byteLength(value, "utf8") > MAX_INLINE_JSON_BYTES) {
    throw new Error(`Inline JSON exceeds ${MAX_INLINE_JSON_BYTES} bytes.`);
  }
  const parsed: unknown = JSON.parse(value);
  const walk = (node: unknown, at: string): void => {
    if (node === null || typeof node === "string" || typeof node === "boolean") return;
    if (typeof node === "number") {
      if (!Number.isFinite(node)) throw new Error(`${at} must be a finite number.`);
      return;
    }
    if (Array.isArray(node)) return node.forEach((item, index) => walk(item, `${at}[${index}]`));
    if (typeof node === "object") {
      for (const [key, item] of Object.entries(node as Record<string, unknown>)) {
        if (key === "__proto__" || key === "constructor" || key === "prototype") throw new Error(`${at} has a forbidden key "${key}".`);
        walk(item, `${at}.${key}`);
      }
      return;
    }
    throw new Error(`${at} is not plain data.`);
  };
  walk(parsed, "$");
  return JSON.stringify(canonicalize(parsed));
}

async function resolveExternalInput(
  descriptor: OperationValueDescriptor,
  value: string,
  options: PlanWorkflowOptions,
  workspace: Workspace | null,
  fieldPath: string,
  diagnostics: WorkflowDiagnostic[],
): Promise<WorkflowResolvedInputV2 | undefined> {
  if (descriptor.kind === "value") {
    try {
      if (descriptor.semantic === "protein_sequence") {
        const sequence = normalizeProteinSequence(value);
        return { descriptor, value: sequence, sizeBytes: Buffer.byteLength(sequence, "utf8"), sha256: sha256Text(sequence) };
      }
      const text = parseInlineJson(value);
      return { descriptor, value: text, sizeBytes: Buffer.byteLength(text, "utf8"), sha256: sha256Text(text) };
    } catch (error) {
      diagnostics.push(diagnosticFor(error, fieldPath));
      return undefined;
    }
  }

  const base = workspace?.root ?? path.resolve(options.cwd ?? process.cwd());
  let resolved = path.isAbsolute(value) ? path.resolve(value) : path.resolve(base, value);
  if (workspace) {
    const confined = confineToWorkspace(workspace, resolved, fieldPath, diagnostics);
    if (!confined) return undefined;
    resolved = confined;
  }
  const extension = path.extname(resolved).toLowerCase();
  if (!descriptorAcceptsExtension(descriptor, extension)) {
    diagnostics.push({
      code: "WORKFLOW_INPUT_FORMAT",
      message: `File extension "${extension || "(none)"}" is not one of ${descriptor.formats.join(", ")}.`,
      path: fieldPath,
    });
    return undefined;
  }
  try {
    if (descriptor.semantic === "structure" && descriptor.containsProtein === true) {
      const input = readStructureInput(resolved);
      if (!parsedHasProtein(await parseStructure(input))) {
        diagnostics.push({ code: "WORKFLOW_STRUCTURE_NO_PROTEIN", message: "The structure contains no protein chain.", path: fieldPath });
        return undefined;
      }
      return { descriptor, value: resolved, fileName: path.basename(resolved), extension, sizeBytes: input.sizeBytes, sha256: input.sha256 };
    }
    const identity = await readOperationArtifact(resolved, { maxBytes: REPORT_LIMITS.maxResourceBytes });
    return { descriptor, value: path.resolve(identity.path), fileName: path.basename(resolved), extension, sizeBytes: identity.sizeBytes, sha256: identity.sha256 };
  } catch (error) {
    diagnostics.push(diagnosticFor(error, fieldPath));
    return undefined;
  }
}

function parsedHasProtein(parsed: Awaited<ReturnType<typeof parseStructure>>): boolean {
  return parsed.chains.some((chain) => chain.residues.some((residue) => residue.kind === "protein"));
}

export { MAX_PROTEIN_SEQUENCE_LENGTH };

/**
 * Planning for `v1alpha2` documents, producing shape-3 plans. Metadata comes from the catalog;
 * tool dependencies are resolved read-only (hashing actual files) and nothing is installed,
 * executed, fetched or launched.
 */
export async function planWorkflowV2(
  source: WorkflowSource,
  compiled: WorkflowCompileResult,
  options: PlanWorkflowOptions,
  helpers: Resolve,
  catalog: import("./operations.js").WorkflowOperationCatalog,
): Promise<WorkflowPlanResult> {
  const catalogAdapters = catalog.adapters;
  const workflow = compiled.workflowV2!;
  const steps = compiled.stepsV2!;
  const diagnostics: WorkflowDiagnostic[] = [];
  const supplied = options.inputs ?? {};
  const has = (name: string): boolean => Object.prototype.hasOwnProperty.call(supplied, name);
  const declaredNames = Object.keys(workflow.spec.inputs).sort();

  for (const name of Object.keys(supplied).sort()) {
    if (!Object.prototype.hasOwnProperty.call(workflow.spec.inputs, name)) {
      diagnostics.push({ code: "WORKFLOW_UNKNOWN_INPUT", message: `Unknown workflow input "${name}".`, path: `inputs.${name}` });
    }
  }
  for (const name of declaredNames) {
    if (!has(name)) diagnostics.push({ code: "WORKFLOW_MISSING_INPUT", message: `Missing workflow input "${name}".`, path: `inputs.${name}` });
  }
  if (diagnostics.length > 0) return { valid: false, diagnostics };

  const workspace = workspaceOf(options, "workspaceRoot", diagnostics);
  if (workspace === undefined) return { valid: false, diagnostics };

  const inputs: Record<string, WorkflowResolvedInputV2> = {};
  for (const name of declaredNames) {
    const resolved = await resolveExternalInput(
      workflow.spec.inputs[name]!.value,
      supplied[name]!,
      options,
      workspace,
      `inputs.${name}`,
      diagnostics,
    );
    if (resolved) inputs[name] = resolved;
  }
  if (diagnostics.length > 0) return { valid: false, diagnostics };

  const manifests = options.manifests ?? listAvailableModels();
  const requirements: WorkflowStepRequirement[] = [];
  const toolMetadata = new Map<string, WorkflowToolStepMetadata>();
  const companions: WorkflowStepCompanionsV2[] = [];

  for (const step of steps) {
    const declarationIndex = workflow.spec.steps.findIndex((entry) => entry.id === step.id);
    const stepField = `spec.steps[${declarationIndex}]`;
    const requirement: WorkflowStepRequirement = { stepId: step.id, backend: "local", operationVersion: step.operationVersion };
    if (step.contract.requirements.installation === "ready" && step.contract.kind === "model") {
      const resolution = helpers.requirement(step.contract.model.name, `${stepField}.uses`, manifests);
      diagnostics.push(...resolution.diagnostics);
      if (resolution.requirement) requirement.model = resolution.requirement;
    }
    requirements.push(requirement);

    if (step.contract.kind === "tool") {
      const definition = catalog.tools?.get(step.uses);
      if (!definition) {
        diagnostics.push({
          code: "WORKFLOW_OPERATION_ADAPTER_MISSING",
          message: `The injected catalog has no executable integration for tool "${step.uses}".`,
          path: `${stepField}.uses`,
        });
        continue;
      }
      const dependencies: ToolDependencyIdentity[] = [];
      for (const id of declaredDependencyIds(definition.contract)) {
        const resolver = catalog.tools!.dependencyResolver(id);
        try {
          if (!resolver) throw new Error(`No resolver is registered for dependency "${id}".`);
          dependencies.push(
            (await resolver.resolve({ paths: options.paths ?? getMoldeskPaths(), ...(options.dependencyOptions?.[id] ? { options: options.dependencyOptions[id]! } : {}) })).identity,
          );
        } catch (error) {
          diagnostics.push({
            code: error instanceof MoldeskError && error.code.startsWith("TOOL_DEPENDENCY") ? error.code : "TOOL_DEPENDENCY_MISSING",
            message: error instanceof Error ? error.message : String(error),
            path: `${stepField}.uses`,
          });
        }
      }
      if (dependencies.length === declaredDependencyIds(definition.contract).length) {
        toolMetadata.set(step.id, {
          identity: buildToolIntegrationIdentity({
            contract: definition.contract,
            implementationVersion: definition.implementationVersion,
            reportDataSchema: definition.reportDataSchema,
            dependencies,
          }),
          ...(definition.reportDataSchema ? { reportDataSchema: JSON.parse(JSON.stringify(definition.reportDataSchema)) as Record<string, unknown> } : {}),
          definitionSha256: toolDefinitionSha256({
            contract: definition.contract,
            implementationVersion: definition.implementationVersion,
            reportDataSchema: definition.reportDataSchema,
          }),
          effectiveParameters: JSON.parse(JSON.stringify(step.parameters.staticValues)) as WorkflowToolStepMetadata["effectiveParameters"],
          timeoutMs: options.toolTimeoutMs ?? TOOL_DEFAULT_TIMEOUT_MS,
        });
      }
      continue;
    }

    if (step.mode !== "native-model" || step.contract.kind !== "model") continue;
    const adapter = Object.prototype.hasOwnProperty.call(catalogAdapters, step.contract.model.name)
      ? catalogAdapters[step.contract.model.name]
      : undefined;
    if (!adapter) {
      diagnostics.push({
        code: "WORKFLOW_OPERATION_ADAPTER_MISSING",
        message: `The injected catalog has no adapter for model "${step.contract.model.name}", so "${step.uses}" cannot be validated.`,
        path: `${stepField}.uses`,
      });
      continue;
    }
    const primary = step.bindings.find((binding) => binding.input === "input");
    if (!primary) {
      diagnostics.push({
        code: "WORKFLOW_PLAN_INVALID",
        message: `Step "${step.id}" has no primary "input" binding, so its job cannot be validated.`,
        path: `${stepField}.with.input`,
      });
      continue;
    }
    const discovery = step.contract.companions.discovery;

    if (primary.source.kind === "step") {
      if (discovery === "adapter-hook") {
        diagnostics.push({
          code: "WORKFLOW_COMPANION_INPUT_UNRESOLVED",
          message: `Step "${step.id}" needs companion files discovered from its job, which cannot be bound to a producer step's output before execution.`,
          path: `${stepField}.with.input`,
        });
      } else {
        companions.push({ stepId: step.id, port: "input", discovery, files: [] });
      }
      continue;
    }

    const external = inputs[primary.source.name];
    if (!external || external.descriptor.kind !== "file") {
      diagnostics.push({
        code: "WORKFLOW_PLAN_INVALID",
        message: `Step "${step.id}" primary input must resolve to a file, so its job cannot be validated.`,
        path: `${stepField}.with.input`,
      });
      continue;
    }
    try {
      await adapter.validateInput(external.value);
    } catch (error) {
      diagnostics.push(diagnosticFor(error, `${stepField}.with.input`));
      continue;
    }
    if (discovery === "none") {
      companions.push({ stepId: step.id, port: "input", discovery, files: [] });
      continue;
    }
    try {
      const refs = (await adapter.resolveCompanionInputs?.(external.value)) ?? [];
      const sources = resolveCompanionInputSources({ jobFilePath: external.value, refs });
      const declared = new Map(refs.map((ref) => [ref.id, ref.sourcePath]));
      const files: WorkflowCompanionFileV2[] = [];
      for (const source of [...sources].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
        const declaredSourcePath = declared.get(source.id)!;
        if (workspace) {
          const jobDir = path.dirname(external.value);
          const lexical = path.isAbsolute(declaredSourcePath) ? path.resolve(declaredSourcePath) : path.resolve(jobDir, declaredSourcePath);
          const field = `${stepField}.with.input`;
          if (!confineToWorkspace(workspace, lexical, field, diagnostics)) continue;
          if (!confineToWorkspace(workspace, source.sourcePath, field, diagnostics)) continue;
        }
        const identity = await readOperationArtifact(source.sourcePath, { maxBytes: REPORT_LIMITS.maxResourceBytes });
        files.push({
          id: source.id,
          declaredSourcePath,
          sourcePath: source.sourcePath,
          fileName: source.fileName,
          sha256: identity.sha256,
          sizeBytes: identity.sizeBytes,
        });
      }
      companions.push({ stepId: step.id, port: "input", discovery, files });
    } catch (error) {
      diagnostics.push(diagnosticFor(error, `${stepField}.with.input`));
    }
  }
  if (diagnostics.length > 0) return { valid: false, diagnostics: helpers.positions(diagnostics) };

  const workflowSha256 = helpers.sourceSha256(source);
  const execution = { ...workflow.spec.execution };
  const planSteps: WorkflowPlanStepV3[] = steps.map((step) => ({
    ...step,
    implementation: currentWorkflowImplementationIdentity(),
    ...(toolMetadata.has(step.id) ? { tool: toolMetadata.get(step.id)! } : {}),
  }));
  const body = {
    schemaVersion: WORKFLOW_PLAN_SCHEMA_VERSION_V3,
    apiVersion: workflow.apiVersion,
    execution,
    workflowSha256,
    inputs,
    steps: planSteps,
    edges: compiled.edges,
    requirements,
    companions,
  };
  const planId = digest(canonicalize(body));
  return {
    valid: true,
    diagnostics,
    plan: { ...body, planId, diagnostics } as WorkflowPlanResult["plan"],
  };
}
