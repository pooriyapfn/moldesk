/**
 * Compatibility bridge from an existing workflow model operation to the generic native runner.
 * Nothing here names a model: the adapter's preset prepares the job bytes, the generic runner runs
 * and verifies the native operation, and each declared projection copies exactly one verified
 * output into the attempt directory. It writes no database rows; the executor publishes.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getAdapter, validateOperationPlainData } from "@moldesk/adapters";
import type {
  ModelAdapterDefinition,
  ModelOperationContract,
  ModelOperationPreset,
  OperationJsonValue,
  OperationPolicies,
} from "@moldesk/adapters";
import { getMoldeskPaths, runDir as childRunDirectory } from "@moldesk/runtime";
import { MoldeskError } from "../errors.js";
import { ensureManagedDirectory } from "./managed-files.js";
import { assertOperationDirectory, copyOperationArtifact, readOperationArtifact, verifyOperationArtifact } from "../operations/artifacts.js";
import { getModelOperationContract } from "../operations/registry.js";
import { runModelOperation, type RunModelOperationDeps } from "../operations/run-model.js";
import type { WorkflowModelRequirement, WorkflowPlanStep, WorkflowPlanStepV3 } from "./compiler.js";
import type { WorkflowExecutionOptions, WorkflowStageInput } from "./execute.js";
import { defaultWorkflowOperationCatalog, getWorkflowOperation, type WorkflowOperation, type WorkflowOperationCatalog } from "./operations.js";
import type {
  WorkflowAttemptOutputs,
  WorkflowNativeAttemptOutputs,
  WorkflowNativeCollection,
  WorkflowNativeGroup,
  WorkflowStepOutput,
} from "./store.js";

export interface ExecuteWorkflowModelStepRequest {
  step: WorkflowPlanStep;
  requirement: WorkflowModelRequirement;
  runDir: string;
  attemptDir: string;
  bindings: Readonly<Record<string, WorkflowStageInput>>;
}

export interface WorkflowModelStepDeps extends RunModelOperationDeps {
  getWorkflowOperation?: (uses: string) => WorkflowOperation | undefined;
}

const MAX_INLINE_BYTES = 1024 * 1024;
const SAFE_BASENAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function workflowError(code: string, message: string, remediation: string, details?: Record<string, unknown>): MoldeskError {
  return new MoldeskError({ code, message, remediation, details });
}

function bindingInvalid(message: string): MoldeskError {
  return workflowError(
    "WORKFLOW_MODEL_BINDING_INVALID",
    message,
    "Fix the operation's adapter preset or declaration so they agree.",
  );
}

function cancelled(details?: Record<string, unknown>): MoldeskError {
  return workflowError("WORKFLOW_RUN_CANCELLED", "The model operation was cancelled.", "Resume the run when ready.", details);
}

/**
 * Shared execution policies for a workflow operation, resolved through the operation catalog (the
 * shared contract), never through a model name or a legacy `requirements.model` field.
 */
export function getWorkflowExecutionPolicies(
  uses: string,
  deps: { catalog?: WorkflowOperationCatalog } = {},
): OperationPolicies {
  const catalog = deps.catalog ?? defaultWorkflowOperationCatalog();
  const entry = catalog.resolve(uses);
  if (!entry) {
    throw workflowError("WORKFLOW_OPERATION_UNKNOWN", `Unknown workflow operation "${uses}".`, "Use a supported workflow operation.");
  }
  return entry.contract.policies;
}

function legacyFormat(extension: string): string | undefined {
  if (extension === ".cif" || extension === ".mmcif") return "mmcif";
  if (extension === ".pdb" || extension === ".ent") return "pdb";
  if (extension === ".json") return "json";
  return undefined;
}

function legacyTypeAccepts(type: string, format: string): boolean {
  if (type === "protein_structure") return format === "mmcif" || format === "pdb";
  if (type === "json") return format === "json";
  return false;
}

interface ResolvedBinding {
  contract: ModelOperationContract;
  adapter: ModelAdapterDefinition;
  preset: ModelOperationPreset;
  operation: WorkflowOperation;
}

function resolveBinding(request: ExecuteWorkflowModelStepRequest, deps: WorkflowModelStepDeps): ResolvedBinding {
  const { step, requirement } = request;
  const operation = (deps.getWorkflowOperation ?? getWorkflowOperation)(step.uses);
  const model = operation?.requirements.model;
  if (!operation || model === undefined) throw bindingInvalid(`Workflow operation "${step.uses}" does not declare a model.`);
  if (model !== requirement.name) {
    throw bindingInvalid(`Workflow operation "${step.uses}" requires model "${model}", but the plan requires "${requirement.name}".`);
  }
  const contract = deps.registry ? deps.registry.forModel(model) : getModelOperationContract(model);
  if (!contract) throw bindingInvalid(`No native operation contract exists for model "${model}".`);
  const adapter = (deps.getAdapter ?? getAdapter)(model);
  if (!adapter) throw bindingInvalid(`No adapter is registered for model "${model}".`);
  const presets = (adapter.operationRuntime?.presets ?? []).filter((candidate) => candidate.id === step.uses);
  if (presets.length !== 1) {
    throw bindingInvalid(`Adapter "${model}" has ${presets.length} presets for "${step.uses}"; exactly one is required.`);
  }
  const preset = presets[0]!;

  // Preset and legacy declaration must agree on every port.
  const names = (items: readonly { name: string }[]): string => items.map((item) => item.name).sort().join(",");
  if (names(preset.inputs) !== names(operation.inputs)) {
    throw bindingInvalid(`Preset inputs (${names(preset.inputs)}) do not match the operation inputs (${names(operation.inputs)}).`);
  }
  for (const input of preset.inputs) {
    const declared = operation.inputs.find((item) => item.name === input.name)!;
    if (input.value.kind !== "value" || input.value.semantic !== declared.type || input.required !== declared.required) {
      throw bindingInvalid(`Preset input "${input.name}" is unsupported or disagrees with the operation declaration.`);
    }
  }
  if (names(preset.projections) !== names(operation.outputs)) {
    throw bindingInvalid(`Preset projections (${names(preset.projections)}) do not match the operation outputs (${names(operation.outputs)}).`);
  }
  for (const projection of preset.projections) {
    const declared = operation.outputs.find((item) => item.name === projection.name)!;
    const collection = contract.outputs.find((item) => item.name === projection.collection);
    if (!collection || collection.value.kind !== "file" || !collection.value.formats.includes(projection.format)) {
      throw bindingInvalid(`Projection "${projection.name}" does not reference a declared native collection format.`);
    }
    const format = legacyFormat(projection.format);
    if (!format || !legacyTypeAccepts(declared.type, format)) {
      throw bindingInvalid(`Projection "${projection.name}" (${projection.format}) is unsupported for output type "${declared.type}".`);
    }
  }
  return { contract, adapter, preset, operation };
}

async function readBoundValue(
  name: string,
  type: string,
  binding: WorkflowStageInput,
  runDir: string,
): Promise<OperationJsonValue> {
  const absolute = path.resolve(runDir, binding.relativePath);
  let bytes: Buffer;
  try {
    await verifyOperationArtifact(
      { path: absolute, sha256: binding.sha256, sizeBytes: binding.sizeBytes },
      { root: runDir, maxBytes: MAX_INLINE_BYTES },
    );
    // Hash the exact bytes consumed, not just the file that was verified a moment earlier.
    bytes = fs.readFileSync(absolute);
    if (createHash("sha256").update(bytes).digest("hex") !== binding.sha256 || bytes.length !== binding.sizeBytes) {
      throw new MoldeskError({ code: "OPERATION_ARTIFACT_INVALID", message: "changed while read", remediation: "" });
    }
  } catch (error) {
    if (error instanceof MoldeskError && error.details?.["reason"] === "outside-root") {
      throw workflowError(
        "WORKFLOW_ARTIFACT_OUTSIDE_RUN",
        `Artifact escapes the run directory: ${binding.relativePath}.`,
        "Start a new run from a fresh approval; do not reuse this run directory.",
      );
    }
    throw workflowError(
      "WORKFLOW_ARTIFACT_DAMAGED",
      `Artifact is missing, changed or unreadable: ${binding.relativePath}.`,
      "Start a new run from a fresh approval; this run's inputs can no longer be trusted.",
    );
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw workflowError("WORKFLOW_INPUT_CHANGED", `Input "${name}" is not valid UTF-8.`, "Start a new run from a fresh approval.");
  }
  if (binding.value !== undefined && binding.value !== text) {
    throw workflowError(
      "WORKFLOW_INPUT_CHANGED",
      `Workflow input "${name}" no longer matches its staged value.`,
      "Start a new run from a fresh approval.",
    );
  }
  if (type === "json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw bindingInvalid(`Input "${name}" is not valid JSON.`);
    }
    const issues = validateOperationPlainData(parsed, name);
    if (issues.length > 0) throw bindingInvalid(`Input "${name}" is not plain JSON data: ${issues[0]}`);
    return parsed as OperationJsonValue;
  }
  return text;
}

function translateNative(error: unknown): never {
  if (!(error instanceof MoldeskError)) throw error;
  const childDetails = error.details?.["childRunId"] ? { childRunId: error.details["childRunId"] } : undefined;
  switch (error.code) {
    case "OPERATION_CANCELLED":
      throw cancelled(childDetails);
    case "OPERATION_MODEL_FAILED":
      throw workflowError("WORKFLOW_MODEL_FAILED", error.message, error.remediation ?? "Inspect the child model run and retry.", childDetails);
    case "OPERATION_OUTPUT_INVALID":
    case "OPERATION_CHILD_RUN_INVALID":
      throw workflowError("WORKFLOW_MODEL_OUTPUT_INVALID", error.message, error.remediation ?? "Re-run the model step.", childDetails);
    case "OPERATION_INPUT_CHANGED":
      throw workflowError("WORKFLOW_INPUT_CHANGED", error.message, "Start a new run from a fresh approval.");
    case "RUN_INSTALLATION_CHANGED":
      throw workflowError(
        "WORKFLOW_MODEL_INSTALLATION_MISMATCH",
        error.message,
        "Plan and approve the workflow again against the current installation.",
      );
    default:
      throw error;
  }
}

export async function executeWorkflowModelStep(
  request: ExecuteWorkflowModelStepRequest,
  options: WorkflowExecutionOptions,
  onChildRunCreated: (runId: string) => void,
  deps: WorkflowModelStepDeps = {},
): Promise<WorkflowAttemptOutputs> {
  const { step, requirement, runDir, attemptDir, bindings } = request;
  const signal = options.signal;
  if (signal?.aborted) throw cancelled();
  const { contract, preset, operation } = resolveBinding(request, deps);
  const paths = options.paths ?? getMoldeskPaths();

  // Re-verify every bound input under the run root; never read an original external path.
  const values: Record<string, OperationJsonValue> = {};
  for (const input of preset.inputs) {
    const binding = bindings[input.name];
    if (!binding) {
      if (!input.required) continue;
      throw workflowError(
        "WORKFLOW_MISSING_OUTPUT",
        `Step "${step.id}" has no "${input.name}" binding.`,
        `Bind the ${input.name} input to the step.`,
      );
    }
    values[input.name] = await readBoundValue(input.name, input.value.kind === "value" ? input.value.semantic : "", binding, runDir);
  }

  // The adapter prepares job bytes; core validates the name and owns the exclusive write.
  const prepared: unknown = await preset.prepareInput(Object.freeze({ ...values }));
  const fileName = (prepared as { fileName?: unknown } | null)?.fileName;
  const contents = (prepared as { contents?: unknown } | null)?.contents;
  const inputFormats = contract.inputs[0]!.value.kind === "file" ? contract.inputs[0]!.value.formats : [];
  if (
    typeof fileName !== "string" ||
    typeof contents !== "string" ||
    fileName.length > 128 ||
    !SAFE_BASENAME.test(fileName) ||
    fileName.includes("..") ||
    !inputFormats.includes(path.extname(fileName).toLowerCase())
  ) {
    throw bindingInvalid(`The adapter prepared an unsafe or unsupported job input name for "${step.uses}".`);
  }
  if (Buffer.byteLength(contents, "utf8") > MAX_INLINE_BYTES || contents.length === 0) {
    throw bindingInvalid("The adapter prepared an empty or oversized job input.");
  }
  const jobDir = path.join(attemptDir, "job");
  const unconfined = (what: string, where: string): MoldeskError =>
    workflowError("WORKFLOW_INPUT_CHANGED", `The ${what} is not a confined regular directory: ${where}.`, "Start a new attempt.");
  // Validate before any mutation: nothing is created or written through a symlinked or escaping path.
  try {
    assertOperationDirectory(attemptDir, runDir);
  } catch (error) {
    if (error instanceof MoldeskError && error.code === "OPERATION_ARTIFACT_INVALID") throw unconfined("attempt directory", attemptDir);
    throw error;
  }
  try {
    fs.mkdirSync(jobDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  try {
    assertOperationDirectory(jobDir, runDir);
  } catch (error) {
    if (error instanceof MoldeskError && error.code === "OPERATION_ARTIFACT_INVALID") throw unconfined("job directory", jobDir);
    throw error;
  }
  const jobPath = path.join(jobDir, fileName);
  try {
    fs.writeFileSync(jobPath, contents, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw workflowError("WORKFLOW_INPUT_CHANGED", `A job input already exists for this attempt: ${jobPath}.`, "Start a new attempt.");
    }
    throw error;
  }
  let job;
  try {
    job = await readOperationArtifact(jobPath, { root: attemptDir, signal });
  } catch (error) {
    if (error instanceof MoldeskError && error.code === "OPERATION_CANCELLED") throw cancelled();
    throw workflowError("WORKFLOW_INPUT_CHANGED", `The prepared job input is not a confined regular file: ${jobPath}.`, "Start a new attempt.");
  }

  let result;
  try {
    result = await runModelOperation(
      contract.id,
      { ...job, root: jobDir },
      {
        paths,
        params: { ...preset.parameters },
        expectedInstallation: {
          installationId: requirement.installationId,
          manifestSha256: requirement.manifestSha256,
          runtimeFingerprint: requirement.runtime.fingerprint,
          environmentFingerprint: requirement.environmentFingerprint,
        },
        signal,
        onLog: options.onLog,
        runtimeProvider: options.runtimeProvider,
        onRunCreated: onChildRunCreated,
      },
      { registry: deps.registry, runModel: deps.runModel, getAdapter: deps.getAdapter },
    );
  } catch (error) {
    translateNative(error);
  }

  const childOutputDir = path.join(childRunDirectory(result.childRunId, { MOLDESK_HOME: paths.home }), "output");
  const outputs: Record<string, WorkflowStepOutput> = {};
  try {
    for (const projection of preset.projections) {
      const declared = operation.outputs.find((item) => item.name === projection.name)!;
      const items = result.outputs[projection.collection] ?? [];
      if (items.length !== 1) {
        throw workflowError(
          "WORKFLOW_MODEL_OUTPUT_INVALID",
          `Model run ${result.childRunId} produced ${items.length} "${projection.collection}" outputs; exactly one is required for "${projection.name}".`,
          "Retry the model step with a single-chain job.",
          { childRunId: result.childRunId },
        );
      }
      const item = items[0]!;
      const format = legacyFormat(item.format);
      if (item.format !== projection.format || !format || !legacyTypeAccepts(declared.type, format)) {
        throw workflowError(
          "WORKFLOW_MODEL_OUTPUT_INVALID",
          `Output ${item.path} has format "${item.format}", expected "${projection.format}".`,
          "Retry the model step; the output format must match its declaration.",
          { childRunId: result.childRunId },
        );
      }
      const destination = path.join(attemptDir, `${projection.name}${item.format}`);
      const copied = await copyOperationArtifact(item, destination, {
        sourceRoot: childOutputDir,
        destinationRoot: runDir,
        signal,
      });
      outputs[projection.name] = {
        type: declared.type,
        format,
        relativePath: path.relative(runDir, copied.path),
        sha256: copied.sha256,
        sizeBytes: copied.sizeBytes,
      };
    }
  } catch (error) {
    if (error instanceof MoldeskError && error.code === "OPERATION_CANCELLED") throw cancelled({ childRunId: result.childRunId });
    if (error instanceof MoldeskError && error.code === "OPERATION_ARTIFACT_INVALID") {
      throw workflowError(
        "WORKFLOW_MODEL_OUTPUT_INVALID",
        `A model output could not be copied with its verified identity: ${error.message} (child run ${result.childRunId})`,
        "Re-run the model step; the child output is damaged.",
        { childRunId: result.childRunId },
      );
    }
    throw error;
  }
  if (signal?.aborted) throw cancelled({ childRunId: result.childRunId });

  return {
    outputs,
    childRunId: result.childRunId,
    fingerprints: {
      installationFingerprint: result.record.installationFingerprint,
      manifestSha256: result.record.manifestSha256,
      operationContractSha256: result.contractSha256,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Native model steps: the verified managed primary goes straight to the generic runner.
// ---------------------------------------------------------------------------------------------

export interface NativeModelStepCompanion {
  id: string;
  declaredSourcePath: string;
  /** Absolute managed path inside the primary's input package. */
  path: string;
  sha256: string;
  sizeBytes: number;
}

export interface ExecuteNativeModelStepRequest {
  step: WorkflowPlanStepV3;
  requirement: WorkflowModelRequirement;
  runDir: string;
  attemptDir: string;
  /** Absolute managed primary file and its input package root. */
  primary: { path: string; root: string; sha256: string; sizeBytes: number };
  /** The frozen companion set approved at planning time (possibly empty). */
  companions: readonly NativeModelStepCompanion[];
}

const NATIVE_SAFE_COMPONENT = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/**
 * Runs a planned native model step. Nothing here names a model or needs an adapter preset: the
 * contract in the plan, the string parameters and the frozen companion set drive the generic runner.
 * Every verified output collection is copied to `outputs/<collection>/<index><ext>`; groups are
 * remapped to durable `{collection, index}` references. Writes no database rows.
 */
export async function executeNativeModelStep(
  request: ExecuteNativeModelStepRequest,
  options: WorkflowExecutionOptions,
  onChildRunCreated: (runId: string) => void,
  deps: RunModelOperationDeps = {},
): Promise<WorkflowNativeAttemptOutputs> {
  const { step, requirement, runDir, attemptDir, primary, companions } = request;
  const signal = options.signal;
  if (signal?.aborted) throw cancelled();
  if (step.contract.kind !== "model") throw bindingInvalid(`Step "${step.id}" is not a native model operation.`);
  const paths = options.paths ?? getMoldeskPaths();

  let result;
  try {
    result = await runModelOperation(
      step.contract.id,
      { path: primary.path, root: primary.root, sha256: primary.sha256, sizeBytes: primary.sizeBytes },
      {
        paths,
        params: { ...step.parameters.supplied },
        expectedInstallation: {
          installationId: requirement.installationId,
          manifestSha256: requirement.manifestSha256,
          runtimeFingerprint: requirement.runtime.fingerprint,
          environmentFingerprint: requirement.environmentFingerprint,
        },
        companionInputs: companions.map((companion) => ({ ...companion, root: primary.root })),
        signal,
        onLog: options.onLog,
        runtimeProvider: options.runtimeProvider,
        onRunCreated: onChildRunCreated,
      },
      { registry: deps.registry, runModel: deps.runModel, getAdapter: deps.getAdapter },
    );
  } catch (error) {
    translateNative(error);
  }

  const childId = result.childRunId;
  const childOutputDir = path.join(childRunDirectory(childId, { MOLDESK_HOME: paths.home }), "output");
  const collections: Record<string, WorkflowNativeCollection> = {};
  const indexOf = new Map<string, { collection: string; index: number }>();
  const outputFailure = (message: string): MoldeskError =>
    workflowError("WORKFLOW_MODEL_OUTPUT_INVALID", message, "Re-run the model step; the child output is damaged.", { childRunId: childId });
  try {
    assertOperationDirectory(attemptDir, runDir);
    const outputsRoot = path.join(attemptDir, "outputs");
    for (const declared of step.outputs) {
      if (!NATIVE_SAFE_COMPONENT.test(declared.name)) throw outputFailure(`Output collection "${declared.name}" has an unsafe name.`);
      const items = result.outputs[declared.name] ?? [];
      if (items.length < declared.minItems || (declared.maxItems !== undefined && items.length > declared.maxItems)) {
        throw outputFailure(`Collection "${declared.name}" has ${items.length} items, outside its declared bounds (child run ${childId}).`);
      }
      const copiedItems: WorkflowNativeCollection["items"] = [];
      if (items.length > 0) {
        ensureManagedDirectory(runDir, path.join(outputsRoot, declared.name));
      }
      for (const [index, item] of items.entries()) {
        if (declared.value.kind !== "file" || !declared.value.formats.includes(item.format)) {
          throw outputFailure(`Output ${item.path} has format "${item.format}", which "${declared.name}" does not declare.`);
        }
        const destination = path.join(outputsRoot, declared.name, `${index}${item.format}`);
        const copied = await copyOperationArtifact(item, destination, { sourceRoot: childOutputDir, destinationRoot: runDir, signal });
        copiedItems.push({
          relativePath: path.relative(runDir, copied.path),
          sha256: copied.sha256,
          sizeBytes: copied.sizeBytes,
          extension: item.format,
        });
        indexOf.set(`${declared.name}\0${path.normalize(item.path)}`, { collection: declared.name, index });
      }
      collections[declared.name] = { value: structuredClone(declared.value), items: copiedItems };
    }

    const groups: WorkflowNativeGroup[] = result.groups.map((group) => ({
      id: group.id,
      key: { ...group.key },
      members: group.members.map((member) => {
        const reference = indexOf.get(`${member.artifact.id}\0${path.normalize(member.artifact.path)}`);
        if (!reference) throw outputFailure(`Group "${group.id}" references an output that was not copied.`);
        return { role: member.role, collection: reference.collection, index: reference.index };
      }),
    }));
    if (signal?.aborted) throw cancelled({ childRunId: childId });
    return {
      schemaVersion: 2,
      outputs: collections,
      groups,
      childRunId: childId,
      fingerprints: {
        installationFingerprint: result.record.installationFingerprint,
        manifestSha256: result.record.manifestSha256,
        operationContractSha256: result.contractSha256,
      },
      parameters: {
        supplied: Object.fromEntries(Object.entries(result.record.parameters.supplied).map(([k, v]) => [k, String(v)])),
        effective: { ...result.record.parameters.effective },
      },
    };
  } catch (error) {
    if (error instanceof MoldeskError && error.code === "OPERATION_CANCELLED") throw cancelled({ childRunId: childId });
    if (error instanceof MoldeskError && error.code === "OPERATION_ARTIFACT_INVALID") {
      throw outputFailure(`A model output could not be copied with its verified identity: ${error.message} (child run ${childId})`);
    }
    throw error;
  }
}
