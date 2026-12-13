/**
 * Execution of shape-2 (`moldesk.ai/v1alpha2`) plans: private input packages, descriptor-based
 * dispatch (`tool` through the closed handler table, `native-model` through the generic runner),
 * collection-valued outputs, the new cache identity and recovery from the shared policies.
 * Nothing here names an operation or a model.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isWithinRoot, type MoldeskPaths } from "@moldesk/runtime";
import { MoldeskError } from "../errors.js";
import { copyOperationArtifact, readOperationArtifact } from "../operations/artifacts.js";
import { digest, sha256File } from "../hash.js";
import { canonicalSha256 } from "./canonical.js";
import type { WorkflowNativePlan, WorkflowPlanStepV3 } from "./compiler.js";
import { currentWorkflowImplementationIdentity } from "./implementation-identity.js";
import {
  atomicWrite,
  cacheDirectory,
  canonicalWorkspaceSource,
  ensureManagedDirectory,
  errorInfo,
  sha256FileSync,
  verifyManagedFile,
  verifyModelRequirement,
  workflowError,
} from "./managed-files.js";
import { executeNativeModelStep } from "./model-step.js";
import { verifyWorkflowPlanBindings } from "./plan-compatibility.js";
import {
  isNativeAttemptOutputs,
  type NewWorkflowArtifact,
  type RunOwner,
  type WorkflowAttemptRecord,
  type WorkflowCacheFile,
  type WorkflowErrorInfo,
  type WorkflowNativeAttemptOutputs,
  type WorkflowNativeCachePayload,
  type WorkflowNativeCollection,
  type WorkflowStore,
} from "./store.js";
import { getToolHandler, type ToolHandlerInput } from "./tool-handlers.js";
import { runToolOperation, type RunToolOperationResult, type ToolOperationInput } from "../operations/run-tool.js";
import type { ToolRegistry } from "../operations/tool-registry.js";
import { defaultWorkflowOperationCatalog, type WorkflowOperationCatalog } from "./operations.js";
import type { WorkflowExecutionOptions } from "./execute.js";

// ---------------------------------------------------------------------------------------------
// Staging layout. Reconstructed from the stored plan; `staging.json` only records the layout name.
// ---------------------------------------------------------------------------------------------

export const NATIVE_STAGING_LAYOUT = "native-v1";

/** A verified file inside the run directory. */
export interface NativeBoundFile {
  relativePath: string;
  sha256: string;
  sizeBytes: number;
  extension: string;
  /** Inline values only. */
  value?: string;
}

interface StagedPackage {
  /** Absolute package root (`inputs/<stepId>/<port>`). */
  root: string;
  primary: NativeBoundFile;
  companions: Array<NativeBoundFile & { id: string; declaredSourcePath: string }>;
}

const key = (stepId: string, port: string): string => `${stepId}\0${port}`;

function valueFileName(semantic: string): string {
  return semantic === "protein_sequence" ? "value.txt" : "value.json";
}

function primaryRelativePath(stepId: string, port: string, input: WorkflowNativePlan["inputs"][string]): string {
  const name = input.descriptor.kind === "file" ? input.fileName! : valueFileName(input.descriptor.semantic);
  return path.join("inputs", stepId, port, name);
}

function companionRelativePath(stepId: string, port: string, id: string, fileName: string): string {
  return path.join("inputs", stepId, port, "companions", id, fileName);
}

function externalBindings(plan: WorkflowNativePlan): Array<{ step: WorkflowPlanStepV3; port: string; inputName: string }> {
  const out: Array<{ step: WorkflowPlanStepV3; port: string; inputName: string }> = [];
  for (const step of plan.steps as WorkflowPlanStepV3[]) {
    for (const binding of step.bindings) {
      if (binding.source.kind === "input") out.push({ step, port: binding.input, inputName: binding.source.name });
    }
  }
  return out;
}

function stageSource(
  source: string,
  target: string,
  expected: { sha256: string; sizeBytes: number },
  label: string,
  workspaceRoot: string | undefined,
): void {
  const confined = workspaceRoot ? canonicalWorkspaceSource(source, workspaceRoot, label) : source;
  let real: string;
  try {
    real = fs.realpathSync(confined);
    if (!fs.statSync(real).isFile()) throw new Error("not a regular file");
  } catch {
    throw workflowError(
      "WORKFLOW_INPUT_CHANGED",
      `Workflow input "${label}" is missing or not a regular file: ${source}.`,
      "Restore the input and plan the workflow again.",
    );
  }
  try {
    fs.copyFileSync(real, target, fs.constants.COPYFILE_EXCL);
  } catch {
    throw workflowError("WORKFLOW_INPUT_CHANGED", `Cannot stage workflow input "${label}".`, "Plan the workflow again.");
  }
  if (sha256FileSync(target) !== expected.sha256 || fs.statSync(target).size !== expected.sizeBytes) {
    throw workflowError(
      "WORKFLOW_INPUT_CHANGED",
      `Workflow input "${label}" changed after planning.`,
      "Plan the workflow again with the current file.",
    );
  }
}

/**
 * Stages every external input into a per-step, per-port private package, plus the frozen companion
 * set of that package. Exclusive destinations; hashes and sizes are checked against the plan.
 */
export function stageNativeRunDirectory(
  runDir: string,
  planRecord: { source: string; plan: WorkflowNativePlan },
  workspaceRoot?: string,
): void {
  const { plan } = planRecord;
  fs.mkdirSync(runDir, { recursive: true });
  atomicWrite(path.join(runDir, "workflow.yaml"), planRecord.source);
  atomicWrite(path.join(runDir, "plan.json"), `${JSON.stringify(plan, null, 2)}\n`);
  atomicWrite(path.join(runDir, "staging.json"), `${JSON.stringify({ layout: NATIVE_STAGING_LAYOUT }, null, 2)}\n`);

  for (const { step, port, inputName } of externalBindings(plan)) {
    const input = plan.inputs[inputName]!;
    const relative = primaryRelativePath(step.id, port, input);
    const target = path.join(runDir, relative);
    if (!isWithinRoot(path.resolve(runDir), path.resolve(target))) {
      throw workflowError("WORKFLOW_ARTIFACT_OUTSIDE_RUN", `Staged path escapes the run directory: ${relative}.`, "Plan the workflow again.");
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (input.descriptor.kind === "file") {
      stageSource(input.value, target, input, `${inputName}`, workspaceRoot);
    } else {
      fs.writeFileSync(target, input.value, { flag: "wx", mode: 0o600 });
      if (sha256FileSync(target) !== input.sha256) {
        throw workflowError("WORKFLOW_INPUT_CHANGED", `Workflow input "${inputName}" changed after planning.`, "Plan the workflow again.");
      }
    }
    const group = plan.companions.find((entry) => entry.stepId === step.id && entry.port === port);
    for (const file of group?.files ?? []) {
      const companion = path.join(runDir, companionRelativePath(step.id, port, file.id, file.fileName));
      fs.mkdirSync(path.dirname(companion), { recursive: true });
      stageSource(file.sourcePath, companion, file, `${inputName}/${file.id}`, workspaceRoot);
    }
  }
}

/** Verifies and loads the staged packages from the stored plan; original paths are never reopened. */
export async function loadNativeStaged(runDir: string, plan: WorkflowNativePlan): Promise<Map<string, StagedPackage>> {
  const staged = new Map<string, StagedPackage>();
  const damaged = (what: string, details: Record<string, unknown>): MoldeskError =>
    workflowError("WORKFLOW_INPUT_CHANGED", `${what} snapshot is missing or damaged.`, "Start a new run from a fresh approval; staged inputs are never trusted if their hash changes.", details);
  for (const { step, port, inputName } of externalBindings(plan)) {
    const input = plan.inputs[inputName]!;
    const relative = primaryRelativePath(step.id, port, input);
    let absolute: string;
    try {
      absolute = await verifyManagedFile(runDir, relative, input);
    } catch (error) {
      if (error instanceof MoldeskError && error.code === "WORKFLOW_ARTIFACT_OUTSIDE_RUN") throw error;
      throw damaged(`Workflow input "${inputName}"`, { input: inputName, step: step.id });
    }
    const primary: NativeBoundFile = {
      relativePath: relative,
      sha256: input.sha256,
      sizeBytes: input.sizeBytes,
      extension: input.extension ?? "",
    };
    if (input.descriptor.kind === "value") {
      const value = fs.readFileSync(absolute, "utf8");
      if (value !== input.value) throw damaged(`Workflow input "${inputName}" value`, { input: inputName });
      primary.value = value;
    }
    const companions: StagedPackage["companions"] = [];
    const group = plan.companions.find((entry) => entry.stepId === step.id && entry.port === port);
    for (const file of group?.files ?? []) {
      const relativeCompanion = companionRelativePath(step.id, port, file.id, file.fileName);
      try {
        await verifyManagedFile(runDir, relativeCompanion, file);
      } catch (error) {
        if (error instanceof MoldeskError && error.code === "WORKFLOW_ARTIFACT_OUTSIDE_RUN") throw error;
        throw damaged(`Companion "${file.id}" of "${inputName}"`, { companion: file.id });
      }
      companions.push({
        id: file.id,
        declaredSourcePath: file.declaredSourcePath,
        relativePath: relativeCompanion,
        sha256: file.sha256,
        sizeBytes: file.sizeBytes,
        extension: path.extname(file.fileName).toLowerCase(),
      });
    }
    staged.set(key(step.id, port), { root: path.dirname(absolute), primary, companions });
  }
  return staged;
}

// ---------------------------------------------------------------------------------------------
// Collections, artifacts and cache payloads
// ---------------------------------------------------------------------------------------------

type Collections = Record<string, WorkflowNativeCollection>;

export function nativeArtifacts(runId: string, stepId: string, collections: Collections): NewWorkflowArtifact[] {
  const out: NewWorkflowArtifact[] = [];
  for (const [name, collection] of Object.entries(collections)) {
    collection.items.forEach((item, index) => {
      out.push({
        // The run ID keeps IDs globally unique; the suffix is the stable `${step}.${collection}.${index}` identity.
        id: `${runId}:${stepId}.${name}.${index}`,
        runId,
        stepId,
        producerStepId: stepId,
        type: collection.value.semantic,
        format: item.extension,
        relativePath: item.relativePath,
        sha256: item.sha256,
        sizeBytes: item.sizeBytes,
        outputName: name,
        outputIndex: index,
        valueDescriptor: collection.value,
      });
    });
  }
  return out;
}

async function verifyCollections(runDir: string, collections: Collections): Promise<void> {
  for (const collection of Object.values(collections)) {
    for (const item of collection.items) await verifyManagedFile(runDir, item.relativePath, item);
  }
}

function checkOutputsAgainstPlan(step: WorkflowPlanStepV3, collections: Collections): void {
  const declared = step.outputs.map((output) => output.name).sort().join(",");
  if (Object.keys(collections).sort().join(",") !== declared) {
    throw workflowError("WORKFLOW_RUN_STATE_DAMAGED", `Step "${step.id}" outputs do not match its planned collections.`, "Start a new run from a fresh approval.");
  }
  for (const output of step.outputs) {
    const collection = collections[output.name]!;
    const count = collection.items.length;
    if (
      canonicalSha256(collection.value) !== canonicalSha256(output.value) ||
      count < output.minItems ||
      (output.maxItems !== undefined && count > output.maxItems)
    ) {
      throw workflowError(
        "WORKFLOW_RUN_STATE_DAMAGED",
        `Collection "${step.id}.${output.name}" disagrees with its planned descriptor or bounds.`,
        "Start a new run from a fresh approval.",
      );
    }
  }
}

function cachePayload(collections: Collections, groups: WorkflowNativeAttemptOutputs["groups"]): { files: WorkflowCacheFile[]; payload: WorkflowNativeCachePayload } {
  const files: WorkflowCacheFile[] = [];
  const payload: WorkflowNativeCachePayload = { schemaVersion: 2, collections: {}, groups };
  for (const [name, collection] of Object.entries(collections)) {
    payload.collections[name] = { value: collection.value, items: [] };
    collection.items.forEach((item, index) => {
      const relativeName = `${name}.${index}${item.extension}`;
      payload.collections[name]!.items.push({ relativeName, extension: item.extension, sha256: item.sha256, sizeBytes: item.sizeBytes });
      files.push({ output: name, relativeName, type: collection.value.semantic, format: item.extension, sha256: item.sha256, sizeBytes: item.sizeBytes });
    });
  }
  return { files, payload };
}

/** New namespace: old cache rows (`schemaVersion: 1` keys) can never collide with these. */
function nativeCacheKey(plan: WorkflowNativePlan, step: WorkflowPlanStepV3, bound: Record<string, NativeBoundFile>, packages: Map<string, StagedPackage>): string {
  const tool = step.tool;
  return digest({
    namespace: tool ? "moldesk.workflow.cache.tool" : "moldesk.workflow.cache",
    schemaVersion: tool ? 4 : 3,
    ...(tool
      ? {
          tool: {
            definitionSha256: tool.definitionSha256,
            implementationVersion: tool.identity.implementationVersion,
            dependencies: tool.identity.dependencies.map((dep) => dep.fingerprint),
            effectiveParameters: tool.effectiveParameters,
            effects: tool.identity.effects,
          },
        }
      : {}),
    operation: step.uses,
    operationVersion: step.operationVersion,
    contractFingerprint: step.operationContractFingerprint,
    implementation: currentWorkflowImplementationIdentity(),
    bindings: step.bindings.map((binding) => ({
      input: binding.input,
      descriptor: binding.value,
      sha256: bound[binding.input]!.sha256,
      sizeBytes: bound[binding.input]!.sizeBytes,
      extension: bound[binding.input]!.extension,
    })),
    companions: (packages.get(key(step.id, "input"))?.companions ?? []).map((c) => ({ id: c.id, sha256: c.sha256, sizeBytes: c.sizeBytes })),
    parameters: step.parameters.supplied,
    outputs: step.outputs,
    executionCache: plan.execution.cache,
  });
}

// ---------------------------------------------------------------------------------------------
// The run loop
// ---------------------------------------------------------------------------------------------

export interface NativeRunContext {
  store: WorkflowStore;
  paths: MoldeskPaths;
  runId: string;
  runDir: string;
  plan: WorkflowNativePlan;
  cacheEnabled: boolean;
  owner: RunOwner;
  signal: AbortSignal;
  options: WorkflowExecutionOptions;
}

export interface NativeRunOutcome {
  failure?: WorkflowErrorInfo;
  cancelled: boolean;
}

function toolInputs(runDir: string, bound: Record<string, NativeBoundFile>): Record<string, ToolHandlerInput> {
  return Object.fromEntries(Object.entries(bound).map(([port, file]) => [port, { path: path.resolve(runDir, file.relativePath), sha256: file.sha256 }]));
}

function resolveNativeBindings(
  step: WorkflowPlanStepV3,
  packages: Map<string, StagedPackage>,
  produced: Map<string, Collections>,
): Record<string, NativeBoundFile> {
  const bound: Record<string, NativeBoundFile> = {};
  for (const binding of step.bindings) {
    if (binding.source.kind === "input") {
      const staged = packages.get(key(step.id, binding.input));
      if (!staged) {
        throw workflowError("WORKFLOW_RUN_STATE_DAMAGED", `Input "${binding.source.name}" is missing from the run snapshot.`, "Start a new run from a fresh approval.");
      }
      bound[binding.input] = staged.primary;
      continue;
    }
    const collection = produced.get(binding.source.stepId)?.[binding.source.output];
    if (!collection) {
      throw workflowError(
        "WORKFLOW_MISSING_OUTPUT",
        `Step "${step.id}" needs ${binding.source.stepId}.${binding.source.output}, which was not produced.`,
        "Fix the failing upstream step, then resume the run.",
      );
    }
    const port = step.ports.inputs.find((candidate) => candidate.name === binding.input)!;
    if (collection.items.length !== 1) {
      throw workflowError(
        "WORKFLOW_MISSING_OUTPUT",
        `Step "${step.id}" input "${binding.input}" needs exactly one file from ${binding.source.stepId}.${binding.source.output}, got ${collection.items.length}.`,
        "Collection selection is not supported; bind a single-item output.",
      );
    }
    const item = collection.items[0]!;
    const accepts = port.value.kind === "file" && port.value.formats.includes(item.extension) && collection.value.semantic === port.value.semantic;
    if (!accepts || canonicalSha256(collection.value) !== canonicalSha256(binding.value)) {
      throw workflowError(
        "WORKFLOW_TYPE_MISMATCH",
        `Output ${binding.source.stepId}.${binding.source.output} (${item.extension}) is not accepted by "${step.id}.${binding.input}".`,
        "Fix the workflow bindings and plan again.",
      );
    }
    bound[binding.input] = { relativePath: item.relativePath, sha256: item.sha256, sizeBytes: item.sizeBytes, extension: item.extension };
  }
  return bound;
}

/** Maps the shared artifact primitives' invalid-artifact/cancel errors onto workflow errors. */
function translateArtifactError(error: unknown): never {
  if (error instanceof MoldeskError && error.code === "OPERATION_CANCELLED") {
    throw workflowError("WORKFLOW_RUN_CANCELLED", "The workflow run was cancelled before outputs were published.", "Resume the run when ready.");
  }
  if (error instanceof MoldeskError && error.code === "OPERATION_ARTIFACT_INVALID") {
    throw workflowError(
      "WORKFLOW_ARTIFACT_OUTSIDE_RUN",
      `A step file is not a confined regular file: ${error.message}`,
      "Start a new run from a fresh approval; do not reuse this run directory.",
    );
  }
  throw error;
}

async function readManaged(ctx: NativeRunContext, file: string): Promise<{ path: string; sha256: string; sizeBytes: number }> {
  try {
    return await readOperationArtifact(file, { root: ctx.runDir, signal: ctx.signal });
  } catch (error) {
    return translateArtifactError(error);
  }
}

async function copyManaged(
  ctx: NativeRunContext,
  identity: { path: string; sha256: string; sizeBytes: number },
  destination: string,
  sourceRoot: string,
): Promise<{ sha256: string; sizeBytes: number }> {
  try {
    return await copyOperationArtifact(identity, destination, { sourceRoot, destinationRoot: ctx.runDir, signal: ctx.signal });
  } catch (error) {
    return translateArtifactError(error);
  }
}

async function executeToolStep(
  ctx: NativeRunContext,
  step: WorkflowPlanStepV3,
  attemptDir: string,
  bound: Record<string, NativeBoundFile>,
): Promise<WorkflowNativeAttemptOutputs> {
  if (step.contract.kind !== "tool") throw workflowError("WORKFLOW_OPERATION_UNKNOWN", `Step "${step.id}" is not a tool operation.`, "Use a supported workflow operation.");
  if (step.tool) return executeRegisteredToolStep(ctx, step, attemptDir, bound);
  const handler = getToolHandler(step.contract.execution.handler);
  const produced = await handler.run({ stepId: step.id, inputs: toolInputs(ctx.runDir, bound), attemptDir, signal: ctx.signal, runRoot: ctx.runDir });
  if (Object.keys(produced).sort().join(",") !== step.outputs.map((o) => o.name).sort().join(",")) {
    throw workflowError("WORKFLOW_MODEL_OUTPUT_INVALID", `Handler for "${step.id}" did not produce exactly its declared outputs.`, "Repair the tool handler.");
  }
  const collections: Collections = {};
  for (const declared of step.outputs) {
    const out = produced[declared.name]!;
    if (declared.value.kind !== "file" || !declared.value.formats.includes(out.extension)) {
      throw workflowError("WORKFLOW_MODEL_OUTPUT_INVALID", `Output "${declared.name}" has extension "${out.extension}", which it does not declare.`, "Repair the tool handler.");
    }
    // The produced file must be a confined regular file inside the run; its identity is established
    // here and re-verified by the shared copy helper.
    const identity = await readManaged(ctx, out.path);
    const directory = path.join(attemptDir, "outputs", declared.name);
    ensureManagedDirectory(ctx.runDir, directory);
    const destination = path.join(directory, `0${out.extension}`);
    const copied = await copyManaged(ctx, identity, destination, ctx.runDir);
    collections[declared.name] = {
      value: structuredClone(declared.value),
      items: [{ relativePath: path.relative(ctx.runDir, destination), sha256: copied.sha256, sizeBytes: copied.sizeBytes, extension: out.extension }],
    };
  }
  return { schemaVersion: 2, outputs: collections, groups: [] };
}

function toolRegistryOf(ctx: NativeRunContext): ToolRegistry {
  const registry = (ctx.options.catalog ?? defaultWorkflowOperationCatalog()).tools;
  if (!registry) {
    throw workflowError("WORKFLOW_TOOL_HANDLER_UNSUPPORTED", "The operation catalog has no executable tool registry.", "Use a catalog built with executable tools.");
  }
  return registry;
}

function boundToolInputs(ctx: NativeRunContext, step: WorkflowPlanStepV3, bound: Record<string, NativeBoundFile>): Record<string, ToolOperationInput> {
  const inputs: Record<string, ToolOperationInput> = {};
  for (const [port, file] of Object.entries(bound)) {
    const descriptor = step.ports.inputs.find((candidate) => candidate.name === port)!.value;
    if (descriptor.kind === "value") {
      inputs[port] = { value: descriptor.semantic === "json" ? (JSON.parse(file.value!) as never) : (file.value as never) };
    } else {
      inputs[port] = { path: path.resolve(ctx.runDir, file.relativePath), root: ctx.runDir, sha256: file.sha256, sizeBytes: file.sizeBytes };
    }
  }
  return inputs;
}

/** Translate runner errors to workflow errors, keeping tool codes and details. */
function translateToolError(error: unknown): never {
  if (error instanceof MoldeskError && error.code === "TOOL_CANCELLED") {
    throw workflowError("WORKFLOW_RUN_CANCELLED", "The workflow run was cancelled before outputs were published.", "Resume the run when ready.");
  }
  throw error;
}

/** Copies every verified tool artifact into the published `outputs/<collection>/<index><ext>` layout. */
async function publishToolResult(
  ctx: NativeRunContext,
  step: WorkflowPlanStepV3,
  attemptDir: string,
  result: RunToolOperationResult,
  fromCache: boolean,
): Promise<WorkflowNativeAttemptOutputs> {
  const collections: Collections = {};
  const position = new Map<string, { collection: string; index: number }>();
  for (const declared of step.outputs) {
    const directory = path.join(attemptDir, "outputs", declared.name);
    ensureManagedDirectory(ctx.runDir, directory);
    const items: WorkflowNativeCollection["items"] = [];
    for (const [index, artifact] of (result.outputs[declared.name] ?? []).entries()) {
      const destination = path.join(directory, `${index}${artifact.format}`);
      const copied = await copyManaged(ctx, artifact, destination, ctx.runDir);
      items.push({ relativePath: path.relative(ctx.runDir, destination), sha256: copied.sha256, sizeBytes: copied.sizeBytes, extension: artifact.format });
      position.set(`${declared.name}\0${artifact.relativePath}`, { collection: declared.name, index });
    }
    collections[declared.name] = { value: structuredClone(declared.value), items };
  }
  const groups = result.groups.map((group) => ({
    id: group.id,
    key: { ...group.key },
    members: group.members.map((member) => {
      const at = position.get(`${member.artifact.id}\0${member.artifact.relativePath}`)!;
      return { role: member.role, collection: at.collection, index: at.index };
    }),
  }));
  return {
    schemaVersion: 2,
    outputs: collections,
    groups,
    tool: {
      schemaVersion: 1,
      operationId: result.operationId,
      identity: JSON.parse(JSON.stringify(result.identity)),
      suppliedParameters: { ...result.suppliedParameters },
      effectiveParameters: { ...result.effectiveParameters },
      inputs: JSON.parse(JSON.stringify(result.inputs)),
      logs: { ...result.logs },
      status: "succeeded",
      startedAt: result.provenance.startedAt,
      finishedAt: result.provenance.finishedAt,
      durationMs: result.provenance.durationMs,
      ...(fromCache ? { fromCache: true as const } : {}),
    },
  };
}

/**
 * Re-resolves every dependency a shape-3 tool step recorded at planning time and requires the exact
 * identity. Used before an approval is consumed, before completed outputs are reused on resume and
 * before each step starts.
 */
export async function verifyToolStepDependencies(
  registry: ToolRegistry,
  step: WorkflowPlanStepV3,
  context: { paths: MoldeskPaths; signal?: AbortSignal },
): Promise<void> {
  if (!step.tool) return;
  for (const dependency of step.tool.identity.dependencies) {
    const resolver = registry.dependencyResolver(dependency.id);
    if (!resolver) {
      throw new MoldeskError({
        code: "TOOL_DEPENDENCY_MISSING",
        message: `No resolver is registered for dependency "${dependency.id}".`,
        remediation: "Plan and approve the workflow again.",
        details: { dependency: dependency.id },
      });
    }
    await resolver.verify(dependency, { paths: context.paths, ...(context.signal ? { signal: context.signal } : {}) });
  }
}

/** Verifies the recorded dependencies of every shape-3 tool step in a plan (pre-submission check). */
export async function verifyPlanToolDependencies(
  plan: WorkflowNativePlan,
  options: { paths: MoldeskPaths; catalog?: WorkflowOperationCatalog; signal?: AbortSignal },
): Promise<void> {
  const steps = (plan.steps as WorkflowPlanStepV3[]).filter((step) => step.tool);
  if (steps.length === 0) return;
  const registry = (options.catalog ?? defaultWorkflowOperationCatalog()).tools;
  if (!registry) {
    throw workflowError("WORKFLOW_TOOL_HANDLER_UNSUPPORTED", "The operation catalog has no executable tool registry.", "Use a catalog built with executable tools.");
  }
  for (const step of steps) await verifyToolStepDependencies(registry, step, options);
}

async function verifyStepToolDependencies(ctx: NativeRunContext, step: WorkflowPlanStepV3): Promise<void> {
  await verifyToolStepDependencies(toolRegistryOf(ctx), step, { paths: ctx.paths, signal: ctx.signal });
}

async function executeRegisteredToolStep(
  ctx: NativeRunContext,
  step: WorkflowPlanStepV3,
  attemptDir: string,
  bound: Record<string, NativeBoundFile>,
  cacheHit?: { outputs: Record<string, { path: string }[]> },
): Promise<WorkflowNativeAttemptOutputs> {
  const tool = step.tool!;
  let result: RunToolOperationResult;
  try {
    result = await runToolOperation(
      step.uses,
      boundToolInputs(ctx, step, bound),
      {
        workspace: { root: ctx.runDir, directory: attemptDir },
        paths: ctx.paths,
        params: step.parameters.supplied,
        expectedIdentity: tool.identity,
        signal: ctx.signal,
        timeoutMs: tool.timeoutMs,
        ...(ctx.options.onLog ? { logger: ctx.options.onLog } : {}),
        ...(cacheHit ? { cacheHit } : {}),
      },
      { registry: toolRegistryOf(ctx) },
    );
  } catch (error) {
    return translateToolError(error);
  }
  return publishToolResult(ctx, step, attemptDir, result, cacheHit !== undefined);
}

function executeModelStep(
  ctx: NativeRunContext,
  step: WorkflowPlanStepV3,
  attemptDir: string,
  bound: Record<string, NativeBoundFile>,
  packages: Map<string, StagedPackage>,
  attempt: WorkflowAttemptRecord,
): Promise<WorkflowNativeAttemptOutputs> {
  const requirement = ctx.plan.requirements.find((entry) => entry.stepId === step.id)?.model;
  if (!requirement) throw workflowError("WORKFLOW_RUN_STATE_DAMAGED", `Step "${step.id}" has no installation requirement.`, "Plan the workflow again.");
  const primaryBound = bound["input"];
  if (!primaryBound) throw workflowError("WORKFLOW_MISSING_OUTPUT", `Step "${step.id}" has no "input" binding.`, "Fix the workflow bindings and plan again.");
  const staged = packages.get(key(step.id, "input"));
  const absolute = path.resolve(ctx.runDir, primaryBound.relativePath);
  const root = staged ? staged.root : path.dirname(absolute);
  return executeNativeModelStep(
    {
      step,
      requirement,
      runDir: ctx.runDir,
      attemptDir,
      primary: { path: absolute, root, sha256: primaryBound.sha256, sizeBytes: primaryBound.sizeBytes },
      companions: (staged?.companions ?? []).map((c) => ({
        id: c.id,
        declaredSourcePath: c.declaredSourcePath,
        path: path.resolve(ctx.runDir, c.relativePath),
        sha256: c.sha256,
        sizeBytes: c.sizeBytes,
      })),
    },
    { ...ctx.options, paths: ctx.paths, signal: ctx.signal },
    (childRunId) => {
      ctx.store.recordChildRun(attempt.attemptId, childRunId, ctx.owner.id);
    },
  );
}

async function tryCacheHit(
  ctx: NativeRunContext,
  step: WorkflowPlanStepV3,
  cacheKey: string,
  attemptDir: string,
  bound: Record<string, NativeBoundFile>,
): Promise<WorkflowNativeAttemptOutputs | undefined> {
  const cached = ctx.store.getCache(cacheKey);
  const payload = cached?.payload;
  if (!cached || !payload || payload.schemaVersion !== 2 || step.contract.kind !== "tool") return undefined;
  try {
    const toolDefinition = step.tool ? toolRegistryOf(ctx).get(step.uses) : undefined;
    if (step.tool && !toolDefinition) return undefined;
    const handler = step.tool ? undefined : getToolHandler(step.contract.execution.handler);
    // The payload and the file inventory must agree before anything is reused.
    const expected = cachePayload(
      Object.fromEntries(Object.entries(payload.collections).map(([name, c]) => [name, { value: c.value, items: c.items.map((i) => ({ relativePath: i.relativeName, sha256: i.sha256, sizeBytes: i.sizeBytes, extension: i.extension })) }])),
      payload.groups,
    );
    if (canonicalSha256(expected.files) !== canonicalSha256(cached.files)) return undefined;
    const names = Object.keys(payload.collections).sort().join(",");
    if (names !== step.outputs.map((o) => o.name).sort().join(",")) return undefined;
    const cacheDir = cacheDirectory(ctx.paths, cacheKey);
    if (toolDefinition?.materializeCacheHit) {
      // The integration re-materializes through the generic runner path (verified like a fresh run).
      const cachedOutputs: Record<string, { path: string }[]> = {};
      for (const [name, entry] of Object.entries(payload.collections)) {
        cachedOutputs[name] = [];
        for (const item of entry.items) cachedOutputs[name]!.push({ path: await verifyManagedFile(cacheDir, item.relativeName, item) });
      }
      ensureManagedDirectory(ctx.runDir, attemptDir);
      return await executeRegisteredToolStep(ctx, step, attemptDir, bound, { outputs: cachedOutputs });
    }
    const collections: Collections = {};
    for (const declared of step.outputs) {
      const entry = payload.collections[declared.name]!;
      if (canonicalSha256(entry.value) !== canonicalSha256(declared.value)) return undefined;
      if (entry.items.length < declared.minItems || (declared.maxItems !== undefined && entry.items.length > declared.maxItems)) return undefined;
      const items: WorkflowNativeCollection["items"] = [];
      for (const [index, item] of entry.items.entries()) {
        const source = await verifyManagedFile(cacheDir, item.relativeName, item);
        let identity: { path: string; sha256: string; sizeBytes: number } = { path: source, sha256: item.sha256, sizeBytes: item.sizeBytes };
        let sourceRoot = cacheDir;
        if (handler?.rematerializeCacheHit) {
          ensureManagedDirectory(ctx.runDir, attemptDir);
          const materialized = await handler.rematerializeCacheHit({ stepId: step.id, output: declared.name, cachedPath: source, inputs: toolInputs(ctx.runDir, bound), attemptDir, extension: item.extension, runRoot: ctx.runDir, signal: ctx.signal });
          identity = await readManaged(ctx, materialized);
          sourceRoot = ctx.runDir;
        }
        const directory = path.join(attemptDir, "outputs", declared.name);
        ensureManagedDirectory(ctx.runDir, directory);
        const destination = path.join(directory, `${index}${item.extension}`);
        const copied = await copyManaged(ctx, identity, destination, sourceRoot);
        items.push({ relativePath: path.relative(ctx.runDir, destination), sha256: copied.sha256, sizeBytes: copied.sizeBytes, extension: item.extension });
      }
      collections[declared.name] = { value: structuredClone(declared.value), items };
    }
    return { schemaVersion: 2, outputs: collections, groups: structuredClone(payload.groups) };
  } catch (error) {
    // Owner loss and cancellation are never a cache miss: they must not lead to recomputation.
    if (error instanceof MoldeskError && error.code === "WORKFLOW_OWNER_LOST") throw error;
    if (
      ctx.signal.aborted ||
      ctx.store.isCancelRequested(ctx.runId) ||
      (error instanceof MoldeskError && (error.code === "WORKFLOW_RUN_CANCELLED" || error.code === "OPERATION_CANCELLED"))
    ) {
      throw workflowError("WORKFLOW_RUN_CANCELLED", "The workflow run was cancelled before outputs were published.", "Resume the run when ready.");
    }
    // Missing or corrupt cache: recompute. Whatever a failed materialization wrote into the
    // unpublished attempt directory is removed first so it cannot collide with fresh execution.
    discardUnpublishedAttemptFiles(ctx, attemptDir);
    return undefined;
  }
}

/** True when the tree holds only regular files and directories (no symlink or special entry). */
function isPlainTree(directory: string): boolean {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) return false;
    if (entry.isDirectory()) {
      if (!isPlainTree(full)) return false;
    } else if (!entry.isFile()) {
      return false;
    }
  }
  return true;
}

/**
 * Removes the contents (never the validated directory itself) of an attempt that published nothing,
 * so a failed cache materialization cannot poison fresh execution. A tree holding any symlink or
 * special entry is left exactly as found: fresh execution then refuses it with the usual confinement
 * failure instead of the cleanup touching anything it should not.
 */
function discardUnpublishedAttemptFiles(ctx: NativeRunContext, attemptDir: string): void {
  try {
    ensureManagedDirectory(ctx.runDir, attemptDir);
    if (!isPlainTree(attemptDir)) return;
    for (const entry of fs.readdirSync(attemptDir)) {
      fs.rmSync(path.join(attemptDir, entry), { recursive: true, force: true });
    }
  } catch {
    // Best effort: fresh execution re-validates the directory and reports a structured failure.
  }
}

function publishNativeCache(ctx: NativeRunContext, cacheKey: string, result: WorkflowNativeAttemptOutputs): void {
  try {
    const { files, payload } = cachePayload(result.outputs, result.groups);
    ctx.store.publishCache(
      cacheKey,
      files,
      () => {
        const directory = cacheDirectory(ctx.paths, cacheKey);
        fs.mkdirSync(path.join(ctx.paths.cache, "workflows"), { recursive: true });
        ensureManagedDirectory(path.join(ctx.paths.cache, "workflows"), directory);
        for (const file of files) {
          const index = result.outputs[file.output]!.items.findIndex((candidate, i) => `${file.output}.${i}${candidate.extension}` === file.relativeName);
          const item = result.outputs[file.output]!.items[index]!;
          const destination = path.join(directory, file.relativeName);
          const temporary = `${destination}.tmp-${process.pid}-${randomUUID()}`;
          try {
            fs.copyFileSync(path.resolve(ctx.runDir, item.relativePath), temporary);
            if (sha256FileSync(temporary) !== item.sha256) throw new Error("cache copy hash mismatch");
            fs.renameSync(temporary, destination);
          } catch (error) {
            fs.rmSync(temporary, { force: true });
            throw error;
          }
        }
      },
      payload,
    );
  } catch {
    // A cache write must never turn a successful scientific step into a failure.
  }
}

/** Executes a claimed shape-2 run in planned order and reports its outcome; the caller finishes the run. */
export async function runNativePlan(ctx: NativeRunContext): Promise<NativeRunOutcome> {
  const { store, runId, runDir, plan, owner, signal } = ctx;
  // Contract, preset and implementation drift is refused before any reuse or new work.
  verifyWorkflowPlanBindings(plan, ctx.options.catalog);
  for (const step of plan.steps as WorkflowPlanStepV3[]) {
    if (step.contract.kind === "tool" && !step.tool) getToolHandler(step.contract.execution.handler);
  }
  const packages = await loadNativeStaged(runDir, plan);
  const produced = new Map<string, Collections>();
  const blocked = new Set<string>();
  let failure: WorkflowErrorInfo | undefined;
  let cancelled = false;

  for (const step of plan.steps as WorkflowPlanStepV3[]) {
    if (cancelled || signal.aborted || store.isCancelRequested(runId)) {
      cancelled = true;
      store.skipStep(runId, step.id, "The run was cancelled.", owner.id);
      continue;
    }
    const brokenDependency = step.needs.find((need) => blocked.has(need));
    if (brokenDependency) {
      store.skipStep(runId, step.id, `Skipped because declared dependency "${brokenDependency}" did not complete.`, owner.id);
      blocked.add(step.id);
      continue;
    }

    const previous = store.latestAttempt(runId, step.id);
    if (previous && (previous.status === "succeeded" || previous.status === "cached") && previous.outputs) {
      // Completed outputs of a shape-3 tool step are reused only while its recorded dependencies still match.
      if (step.tool) await verifyStepToolDependencies(ctx, step);
      try {
        if (!isNativeAttemptOutputs(previous.outputs)) throw new Error("the stored outputs are not a native collection payload");
        checkOutputsAgainstPlan(step, previous.outputs.outputs);
        await verifyCollections(runDir, previous.outputs.outputs);
      } catch (error) {
        if (error instanceof MoldeskError && error.code === "WORKFLOW_ARTIFACT_OUTSIDE_RUN") throw error;
        throw workflowError(
          "WORKFLOW_ARTIFACT_DAMAGED",
          `Step "${step.id}" completed earlier but its output is damaged: ${errorInfo(error, "WORKFLOW_ARTIFACT_DAMAGED").message}`,
          `Resume will not reuse or recompute damaged outputs. Restore the files under ${runDir} or start a new run from a fresh approval.`,
          { stepId: step.id },
        );
      }
      produced.set(step.id, previous.outputs.outputs);
      continue;
    }

    const policies = step.contract.policies;
    if (previous?.status === "running") {
      if (policies.recovery.interruptedAttempt === "block") {
        throw workflowError(
          "WORKFLOW_MODEL_ATTEMPT_UNRESOLVED",
          `Step "${step.id}" has an unresolved in-flight model attempt (child run may still be live).`,
          `Inspect \`moldesk workflow status ${runId}\` and the child run logs before retrying.`,
        );
      }
      store.finishAttempt(previous.attemptId, "failed", {
        error: { code: "WORKFLOW_ATTEMPT_INTERRUPTED", message: "The executor stopped before this attempt finished; it was restarted as a new attempt." },
        ownerId: owner.id,
      });
    }

    const bound = resolveNativeBindings(step, packages, produced);
    for (const [port, file] of Object.entries(bound)) {
      try {
        await verifyManagedFile(runDir, file.relativePath, file);
      } catch (error) {
        if (error instanceof MoldeskError) {
          throw workflowError(error.code, `Step "${step.id}" cannot consume input "${port}": ${error.message}`, error.remediation ?? "Start a new run from a fresh approval.");
        }
        throw error;
      }
    }
    const reusePending = previous?.status === "pending";
    const attemptNumber = reusePending ? previous.attemptNumber : (previous?.attemptNumber ?? 0) + 1;
    const attemptDir = path.join(runDir, "steps", step.id, `attempt-${attemptNumber}`);

    const isCacheable = ctx.cacheEnabled && policies.cache.mode === "content-addressed";
    const cacheKey = isCacheable ? nativeCacheKey(plan, step, bound, packages) : undefined;
    const attempt: WorkflowAttemptRecord = reusePending ? store.beginAttempt(previous.attemptId, owner) : store.createAttempt(runId, step.id, attemptNumber, owner);

    if (signal.aborted || store.isCancelRequested(runId)) {
      store.finishAttempt(attempt.attemptId, "cancelled", {
        error: { code: "WORKFLOW_RUN_CANCELLED", message: "The run was cancelled before the step started." },
        ownerId: owner.id,
      });
      cancelled = true;
      continue;
    }

    // The whole attempt-directory chain is validated (no symlinks, even in-run ones) before any
    // handler, copy or cache materialization can write beneath it. A failure is a failed step.
    try {
      ensureManagedDirectory(runDir, attemptDir);
    } catch (error) {
      const info = errorInfo(error, "WORKFLOW_STEP_FAILED");
      if (info.code === "WORKFLOW_OWNER_LOST") throw error;
      failure = { code: info.code, message: `Step "${step.id}": ${info.message}` };
      store.finishAttempt(attempt.attemptId, "failed", { error: info, ownerId: owner.id });
      blocked.add(step.id);
      continue;
    }

    const finishCancelled = (message: string): void => {
      store.finishAttempt(attempt.attemptId, "cancelled", { error: { code: "WORKFLOW_RUN_CANCELLED", message }, ownerId: owner.id });
      cancelled = true;
    };

    // Dependency identities are re-verified before a cached result is reused or new work starts.
    if (step.tool) {
      try {
        await verifyStepToolDependencies(ctx, step);
      } catch (error) {
        const info = errorInfo(error, "WORKFLOW_STEP_FAILED");
        if (info.code === "WORKFLOW_OWNER_LOST") throw error;
        if (signal.aborted || store.isCancelRequested(runId) || (error instanceof MoldeskError && error.code === "OPERATION_CANCELLED")) {
          finishCancelled("The run was cancelled while tool dependencies were verified.");
          continue;
        }
        failure = { code: info.code, message: `Step "${step.id}": ${info.message}` };
        store.finishAttempt(attempt.attemptId, "failed", { error: info, ownerId: owner.id });
        blocked.add(step.id);
        continue;
      }
    }

    if (cacheKey) {
      let hit: WorkflowNativeAttemptOutputs | undefined;
      try {
        hit = await tryCacheHit(ctx, step, cacheKey, attemptDir, bound);
      } catch (error) {
        if (errorInfo(error, "WORKFLOW_STEP_FAILED").code !== "WORKFLOW_RUN_CANCELLED") throw error;
        finishCancelled("The run was cancelled while a cached result was being materialized.");
        continue;
      }
      // Cancellation is rechecked after materialization and before anything is committed, for a hit
      // and for a miss alike (a miss must not fall through to recomputation).
      if (signal.aborted || store.isCancelRequested(runId)) {
        finishCancelled("The run was cancelled before cached outputs were published.");
        continue;
      }
      if (hit) {
        const finished = store.finishAttempt(attempt.attemptId, "cached", {
          outputs: hit,
          cacheKey,
          artifacts: nativeArtifacts(runId, step.id, hit.outputs),
          ownerId: owner.id,
        });
        if (finished.status === "cancelled") {
          cancelled = true;
          continue;
        }
        produced.set(step.id, hit.outputs);
        continue;
      }
    }

    try {
      let result: WorkflowNativeAttemptOutputs;
      if (step.mode === "tool") {
        result = await executeToolStep(ctx, step, attemptDir, bound);
      } else if (step.mode === "native-model") {
        const requirement = plan.requirements.find((entry) => entry.stepId === step.id)?.model;
        if (requirement) verifyModelRequirement(requirement, ctx.paths);
        result = await executeModelStep(ctx, step, attemptDir, bound, packages, attempt);
      } else {
        throw workflowError("WORKFLOW_OPERATION_UNKNOWN", `Step "${step.id}" has mode "${step.mode}", which has no execution path.`, "Use a supported workflow operation.");
      }
      checkOutputsAgainstPlan(step, result.outputs);
      if (signal.aborted || store.isCancelRequested(runId)) {
        store.finishAttempt(attempt.attemptId, "cancelled", {
          error: { code: "WORKFLOW_RUN_CANCELLED", message: "The run was cancelled before outputs were published." },
          ownerId: owner.id,
        });
        cancelled = true;
        continue;
      }
      const finished = store.finishAttempt(attempt.attemptId, "succeeded", {
        outputs: result,
        cacheKey,
        artifacts: nativeArtifacts(runId, step.id, result.outputs),
        ownerId: owner.id,
      });
      if (finished.status === "cancelled") {
        cancelled = true;
        continue;
      }
      produced.set(step.id, result.outputs);
      if (cacheKey) publishNativeCache(ctx, cacheKey, result);
    } catch (error) {
      const info = errorInfo(error, "WORKFLOW_STEP_FAILED");
      if (info.code === "WORKFLOW_OWNER_LOST") throw error;
      if (signal.aborted || store.isCancelRequested(runId) || info.code === "WORKFLOW_RUN_CANCELLED") {
        cancelled = true;
        store.finishAttempt(attempt.attemptId, "cancelled", { error: info, ownerId: owner.id });
      } else {
        failure = { code: info.code, message: `Step "${step.id}": ${info.message}` };
        store.finishAttempt(attempt.attemptId, "failed", { error: info, ownerId: owner.id });
        blocked.add(step.id);
      }
    }
  }
  return { ...(failure ? { failure } : {}), cancelled };
}
