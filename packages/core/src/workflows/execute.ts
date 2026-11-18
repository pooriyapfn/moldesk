import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getMoldeskPaths, isWithinRoot, type MoldeskPaths, type RuntimeProvider } from "@moldesk/runtime";
import { analyzeStructureFile } from "../analysis/analyze.js";
import { MOLSTAR_VERSION, parseStructure } from "../analysis/molstar-model.js";
import { readStructureInput } from "../analysis/structure-input.js";
import { MoldeskError } from "../errors.js";
import { digest, sha256File } from "../hash.js";
import { runModel, type RunModelResult } from "../run.js";
import { VERSION } from "../version.js";
import {
  resolveWorkflowModelRequirement,
  type WorkflowModelRequirement,
  type WorkflowPlan,
  type WorkflowPlanStep,
  type WorkflowResolvedInput,
} from "./compiler.js";
import { buildBoltzMonomerInput } from "./operations.js";
import {
  WorkflowStore,
  type RunOwner,
  type WorkflowArtifactRecord,
  type WorkflowAttemptOutputs,
  type WorkflowAttemptRecord,
  type WorkflowCacheFile,
  type NewWorkflowArtifact,
  type WorkflowErrorInfo,
  type WorkflowEventRecord,
  type WorkflowPrunePlan,
  type WorkflowRunRecord,
  type WorkflowRunStatus,
  type WorkflowStepOutput,
  type WorkflowStepStatus,
} from "./store.js";

export interface WorkflowStageInput extends WorkflowStepOutput {
  value?: string;
}

export interface WorkflowExecutionOptions {
  paths?: MoldeskPaths;
  signal?: AbortSignal;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => void;
  /** Injected for tests and for future non-Python runtimes. */
  runtimeProvider?: RuntimeProvider;
}

export interface SubmittedWorkflowRun {
  runId: string;
  planId: string;
  duplicate: boolean;
  runDir: string;
}

export interface WorkflowStepSummary {
  id: string;
  uses: string;
  status: WorkflowStepStatus;
  attempt: number;
  error?: WorkflowErrorInfo;
  outputs?: Record<string, WorkflowStepOutput>;
  /** The child model run behind a model step's attempt, for its logs and full outputs. */
  childRunId?: string;
}

export interface WorkflowRunSummary {
  runId: string;
  planId: string;
  status: WorkflowRunStatus;
  steps: WorkflowStepSummary[];
  artifacts: WorkflowArtifactRecord[];
  events: WorkflowEventRecord[];
  error?: WorkflowErrorInfo;
  runDir: string;
}

export interface WorkflowArtifactView extends WorkflowArtifactRecord {
  path: string;
  verified: boolean;
  /** True when explicit retention removed the file; distinct from a damaged artifact. */
  pruned: boolean;
}

export interface WorkflowStatusView {
  run: WorkflowRunRecord;
  steps: WorkflowStepSummary[];
  artifacts: WorkflowArtifactRecord[];
  events: WorkflowEventRecord[];
  runDir: string;
}

const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function workflowError(code: string, message: string, remediation: string, details?: Record<string, unknown>): MoldeskError {
  return new MoldeskError({ code, message, remediation, details });
}

function cancellationError(): MoldeskError {
  return workflowError(
    "WORKFLOW_RUN_CANCELLED",
    "The workflow run was cancelled before outputs were published.",
    "Resume the run when ready.",
  );
}

export function workflowRunDirectory(paths: MoldeskPaths, runId: string): string {
  if (!RUN_ID_PATTERN.test(runId)) {
    throw workflowError("WORKFLOW_RUN_NOT_FOUND", `Invalid workflow run ID "${runId}".`, "Check the run ID.");
  }
  return path.join(paths.runs, "workflows", runId);
}

function createRunId(): string {
  return `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}`;
}

function errorInfo(error: unknown, fallbackCode: string): WorkflowErrorInfo {
  if (error instanceof MoldeskError) return { code: error.code, message: error.message };
  return { code: fallbackCode, message: error instanceof Error ? error.message : String(error) };
}

/** Rechecks the installed model binding against the plan before any paid/slow work starts. */
function verifyModelRequirement(planned: WorkflowModelRequirement, paths: MoldeskPaths): void {
  const resolution = resolveWorkflowModelRequirement(planned.name, paths);
  const current = resolution.requirement;
  if (!current || resolution.diagnostics.length > 0) {
    throw workflowError(
      "WORKFLOW_MODEL_INSTALLATION_MISMATCH",
      resolution.diagnostics[0]?.message ?? `${planned.name} is no longer available.`,
      "Reinstall the matching model, then plan and approve the workflow again.",
      { diagnostics: resolution.diagnostics },
    );
  }
  if (
    current.installationId !== planned.installationId ||
    current.manifestSha256 !== planned.manifestSha256 ||
    current.runtime.fingerprint !== planned.runtime.fingerprint ||
    current.environmentFingerprint !== planned.environmentFingerprint
  ) {
    throw workflowError(
      "WORKFLOW_MODEL_INSTALLATION_MISMATCH",
      `The installed ${planned.name} environment changed after planning.`,
      "Plan and approve the workflow again against the current installation.",
    );
  }
}

function atomicWrite(file: string, contents: string): void {
  const temporary = `${file}.tmp-${process.pid}-${randomUUID()}`;
  fs.writeFileSync(temporary, contents, { mode: 0o600 });
  fs.renameSync(temporary, file);
}

function extensionFor(format: string | undefined): string {
  if (format === "pdb") return ".pdb";
  if (format === "mmcif") return ".cif";
  if (format === "json") return ".json";
  return ".txt";
}

function stageInputRelativePath(name: string, input: WorkflowResolvedInput): string {
  return path.join("inputs", `${name}${extensionFor(input.format)}`);
}

function stagedInputsPath(runDir: string): string {
  return path.join(runDir, "inputs.json");
}

function canonicalWorkspaceSource(value: string, workspaceRoot: string, name: string): string {
  const root = path.resolve(workspaceRoot);
  let rootReal: string;
  try {
    if (!fs.statSync(root).isDirectory()) throw new Error("not a directory");
    rootReal = fs.realpathSync(root);
  } catch {
    throw workflowError(
      "WORKFLOW_WORKSPACE_NOT_FOUND",
      `Workspace root not found: ${root}.`,
      "Restart Studio against an existing workspace directory.",
    );
  }
  const absolute = path.resolve(value);
  if (!isWithinRoot(root, absolute) && !isWithinRoot(rootReal, absolute)) {
    throw workflowError(
      "WORKFLOW_INPUT_OUTSIDE_WORKSPACE",
      `Workflow input "${name}" resolves outside the workspace: ${absolute}.`,
      "Choose an input inside the configured Studio workspace.",
    );
  }
  let real: string;
  try {
    real = fs.realpathSync(absolute);
  } catch {
    throw workflowError(
      "INPUT_NOT_FOUND",
      `Workflow input "${name}" is missing: ${absolute}.`,
      "Restore the input file and plan the workflow again.",
    );
  }
  if (!isWithinRoot(rootReal, real)) {
    throw workflowError(
      "WORKFLOW_INPUT_OUTSIDE_WORKSPACE",
      `Workflow input "${name}" escapes the workspace through a symlink: ${real}.`,
      "Choose an input inside the configured Studio workspace.",
    );
  }
  return real;
}

function stageRunDirectory(
  runDir: string,
  planRecord: { source: string; plan: WorkflowPlan },
  workspaceRoot?: string,
): Record<string, WorkflowStageInput> {
  fs.mkdirSync(runDir, { recursive: true });
  atomicWrite(path.join(runDir, "workflow.yaml"), planRecord.source);
  atomicWrite(path.join(runDir, "plan.json"), `${JSON.stringify(planRecord.plan, null, 2)}\n`);
  const staged: Record<string, WorkflowStageInput> = {};

  for (const [name, input] of Object.entries(planRecord.plan.inputs)) {
    const relativePath = stageInputRelativePath(name, input);
    const target = path.join(runDir, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (input.type === "structure_file") {
      const sourcePath = workspaceRoot ? canonicalWorkspaceSource(input.value, workspaceRoot, name) : input.value;
      fs.copyFileSync(sourcePath, target);
      const sha256 = sha256FileSync(target);
      if (sha256 !== input.sha256) {
        throw workflowError(
          "WORKFLOW_INPUT_CHANGED",
          `Workflow input "${name}" changed after planning.`,
          "Plan the workflow again with the current file.",
        );
      }
      staged[name] = {
        type: input.type,
        format: input.format,
        relativePath,
        sha256,
        sizeBytes: fs.statSync(target).size,
      };
    } else {
      fs.writeFileSync(target, input.value, { mode: 0o600 });
      const sha256 = sha256FileSync(target);
      if (sha256 !== input.sha256) {
        throw workflowError(
          "WORKFLOW_INPUT_CHANGED",
          `Workflow input "${name}" changed after planning.`,
          "Plan the workflow again with the current value.",
        );
      }
      staged[name] = {
        type: input.type,
        relativePath,
        sha256,
        sizeBytes: fs.statSync(target).size,
        value: input.value,
      };
    }
  }

  atomicWrite(stagedInputsPath(runDir), `${JSON.stringify(staged, null, 2)}\n`);
  return staged;
}

function sha256FileSync(file: string): string {
  // Staging is bounded by the planner's input limits; a sync hash keeps staging atomic and simple.
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/**
 * Rebuilds the expected staged snapshot from the stored plan and verifies every file before it is
 * used. Original input paths are never read, so a resume works after the originals are moved.
 */
async function loadStagedInputs(runDir: string, plan: WorkflowPlan): Promise<Record<string, WorkflowStageInput>> {
  const staged: Record<string, WorkflowStageInput> = {};
  for (const [name, input] of Object.entries(plan.inputs)) {
    const relativePath = stageInputRelativePath(name, input);
    let absolute: string;
    try {
      absolute = await verifyManagedFile(runDir, relativePath, { sha256: input.sha256, sizeBytes: input.sizeBytes });
    } catch (error) {
      if (error instanceof MoldeskError && error.code === "WORKFLOW_ARTIFACT_OUTSIDE_RUN") throw error;
      throw workflowError(
        "WORKFLOW_INPUT_CHANGED",
        `Workflow input "${name}" snapshot is missing or damaged.`,
        "Start a new run from a fresh approval; staged inputs are never trusted if their hash changes.",
        { input: name },
      );
    }
    if (input.type === "structure_file") {
      staged[name] = {
        type: input.type,
        format: input.format,
        relativePath,
        sha256: input.sha256,
        sizeBytes: input.sizeBytes,
      };
      continue;
    }
    let value: string;
    try {
      value = fs.readFileSync(absolute, "utf8");
    } catch {
      throw workflowError(
        "WORKFLOW_INPUT_CHANGED",
        `Workflow input "${name}" snapshot is unreadable.`,
        "Start a new run from a fresh approval.",
      );
    }
    if (value !== input.value) {
      throw workflowError(
        "WORKFLOW_INPUT_CHANGED",
        `Workflow input "${name}" no longer matches the approved value.`,
        "Start a new run from a fresh approval.",
      );
    }
    staged[name] = {
      type: input.type,
      relativePath,
      sha256: input.sha256,
      sizeBytes: input.sizeBytes,
      value,
    };
  }
  return staged;
}

async function verifyManagedFile(
  runDir: string,
  relativePath: string,
  expected: { sha256: string; sizeBytes: number },
): Promise<string> {
  const root = path.resolve(runDir);
  const absolute = path.resolve(root, relativePath);
  const outside = (): MoldeskError =>
    workflowError(
      "WORKFLOW_ARTIFACT_OUTSIDE_RUN",
      `Artifact escapes the run directory: ${relativePath}.`,
      "Start a new run from a fresh approval; do not reuse this run directory.",
    );
  if (!isWithinRoot(root, absolute)) throw outside();
  const damaged = (what: string): MoldeskError =>
    workflowError(
      "WORKFLOW_ARTIFACT_DAMAGED",
      `Artifact ${what}: ${relativePath}.`,
      "Start a new run from a fresh approval; this run's outputs can no longer be trusted.",
    );
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(absolute);
  } catch {
    throw damaged("is missing");
  }
  if (stat.isSymbolicLink() || !stat.isFile()) throw damaged("is not a regular file");
  let realRoot: string;
  let realFile: string;
  try {
    realRoot = fs.realpathSync(root);
    realFile = fs.realpathSync(absolute);
  } catch {
    throw damaged("is missing");
  }
  if (!isWithinRoot(realRoot, realFile)) throw outside();
  if (stat.size !== expected.sizeBytes) throw damaged("size changed");
  const sha256 = await sha256File(absolute);
  if (sha256 !== expected.sha256) throw damaged("hash changed");
  return absolute;
}

function outputPath(runDir: string, output: WorkflowStepOutput): string {
  return path.resolve(runDir, output.relativePath);
}

function cacheDirectory(paths: MoldeskPaths, cacheKey: string): string {
  return path.join(paths.cache, "workflows", cacheKey);
}

function cacheKeyFor(step: WorkflowPlanStep, bindings: Record<string, WorkflowStageInput>): string {
  return digest({
    schemaVersion: 1,
    operation: step.uses,
    operationVersion: step.operationVersion,
    moldeskVersion: VERSION,
    analysisDependency: { name: "molstar", version: MOLSTAR_VERSION },
    bindings: step.bindings.map((binding) => ({
      input: binding.input,
      type: binding.type,
      sha256: bindings[binding.input]!.sha256,
      format: bindings[binding.input]!.format ?? null,
    })),
    outputs: step.outputs,
  });
}

/**
 * Copies and hashes an output into the attempt directory. It does not touch the database: the
 * artifact rows are inserted by `finishAttempt` in the attempt's terminal-status transaction.
 */
async function stageFile(
  runDir: string,
  attemptDir: string,
  outputName: string,
  type: WorkflowStepOutput["type"],
  format: string,
  sourceFile: string,
  extension = extensionFor(format),
): Promise<WorkflowStepOutput> {
  fs.mkdirSync(attemptDir, { recursive: true });
  const destination = path.join(attemptDir, `${outputName}${extension}`);
  if (path.resolve(destination) !== path.resolve(sourceFile)) fs.copyFileSync(sourceFile, destination);
  const sha256 = await sha256File(destination);
  const sizeBytes = fs.statSync(destination).size;
  const relativePath = path.relative(runDir, destination);
  return { type, format, relativePath, sha256, sizeBytes };
}

function artifactsFor(runId: string, stepId: string, outputs: Record<string, WorkflowStepOutput>): NewWorkflowArtifact[] {
  return Object.entries(outputs).map(([name, output]) => ({
    id: `${runId}:${stepId}:${name}`,
    runId,
    stepId,
    producerStepId: stepId,
    type: output.type,
    format: output.format ?? "unknown",
    relativePath: output.relativePath,
    sha256: output.sha256,
    sizeBytes: output.sizeBytes,
  }));
}

/** Verifies every file binding (staged input or step output) before it is consumed or cache-hit. */
async function verifyUpstreamBindings(
  step: WorkflowPlanStep,
  bindings: Record<string, WorkflowStageInput>,
  runDir: string,
): Promise<void> {
  for (const binding of step.bindings) {
    const produced = bindings[binding.input]!;
    try {
      await verifyManagedFile(runDir, produced.relativePath, produced);
    } catch (error) {
      if (error instanceof MoldeskError) {
        const source = binding.source.kind === "input" ? `input "${binding.source.name}"` : `${binding.source.stepId}.${binding.source.output}`;
        throw workflowError(
          error.code,
          `Step "${step.id}" cannot consume ${source}: ${error.message}`,
          error.remediation ?? "Start a new run from a fresh approval.",
        );
      }
      throw error;
    }
  }
}

function resolveBindings(
  step: WorkflowPlanStep,
  externalInputs: Record<string, WorkflowStageInput>,
  outputsByStep: Map<string, Record<string, WorkflowStepOutput>>,
): Record<string, WorkflowStageInput> {
  const resolved: Record<string, WorkflowStageInput> = {};
  for (const binding of step.bindings) {
    if (binding.source.kind === "input") {
      const input = externalInputs[binding.source.name];
      if (!input) {
        throw workflowError(
          "WORKFLOW_RUN_STATE_DAMAGED",
          `Workflow input "${binding.source.name}" is missing from the run snapshot.`,
          "Start a new run from a fresh approval.",
        );
      }
      resolved[binding.input] = input;
    } else {
      const produced = outputsByStep.get(binding.source.stepId)?.[binding.source.output];
      if (!produced) {
        throw workflowError(
          "WORKFLOW_MISSING_OUTPUT",
          `Step "${step.id}" needs ${binding.source.stepId}.${binding.source.output}, which was not produced.`,
          "Fix the failing upstream step, then resume the run.",
        );
      }
      resolved[binding.input] = produced;
    }
  }
  return resolved;
}

function inputPath(bindings: Record<string, WorkflowStageInput>, port: string, runDir: string): string {
  const value = bindings[port];
  if (!value) {
    throw workflowError(
      "WORKFLOW_MISSING_OUTPUT",
      `Operation input "${port}" was not resolved.`,
      "Fix the workflow bindings and plan again.",
    );
  }
  return outputPath(runDir, value);
}

function hasProteinChain(parsed: Awaited<ReturnType<typeof parseStructure>>): boolean {
  return parsed.chains.some((chain) => chain.residues.some((residue) => residue.kind === "protein"));
}

async function executeImport(
  runDir: string,
  step: WorkflowPlanStep,
  attemptDir: string,
  bindings: Record<string, WorkflowStageInput>,
  signal: AbortSignal,
): Promise<WorkflowAttemptOutputs> {
  const file = inputPath(bindings, "file", runDir);
  const bound = bindings["file"]!;
  const input = readStructureInput(file);
  if (input.sha256 !== bound.sha256) {
    throw workflowError(
      "WORKFLOW_ARTIFACT_DAMAGED",
      `Structure input hash changed for step "${step.id}".`,
      "Start a new run from a fresh approval.",
    );
  }
  const parsed = await parseStructure(input);
  if (!hasProteinChain(parsed)) {
    throw workflowError(
      "WORKFLOW_STRUCTURE_NO_PROTEIN",
      `Structure for step "${step.id}" contains no protein chain.`,
      "Import a PDB/mmCIF file with at least one protein chain.",
    );
  }
  if (signal.aborted) throw cancellationError();
  const output = await stageFile(
    runDir,
    attemptDir,
    "structure",
    "protein_structure",
    input.format,
    file,
    extensionFor(input.format),
  );
  return { outputs: { structure: output } };
}

async function executeAnalysis(
  runDir: string,
  attemptDir: string,
  bindings: Record<string, WorkflowStageInput>,
  signal: AbortSignal,
): Promise<WorkflowAttemptOutputs> {
  const structure = inputPath(bindings, "structure", runDir);
  const envelope = await analyzeStructureFile(structure);
  if (signal.aborted) throw cancellationError();
  fs.mkdirSync(attemptDir, { recursive: true });
  const reportPath = path.join(attemptDir, "report.json");
  atomicWrite(reportPath, `${JSON.stringify(envelope, null, 2)}\n`);
  const output = await stageFile(
    runDir,
    attemptDir,
    "report",
    "json",
    "json",
    reportPath,
    ".json",
  );
  return { outputs: { report: output } };
}

async function executeBoltz(
  paths: MoldeskPaths,
  runDir: string,
  step: WorkflowPlanStep,
  attemptDir: string,
  bindings: Record<string, WorkflowStageInput>,
  options: WorkflowExecutionOptions,
  signal: AbortSignal,
  onChildRunCreated?: (childRunId: string) => void,
): Promise<WorkflowAttemptOutputs> {
  const sequence = bindings["sequence"]?.value;
  if (!sequence) {
    throw workflowError(
      "WORKFLOW_MISSING_OUTPUT",
      `Step "${step.id}" has no protein sequence binding.`,
      "Bind the sequence input to the Boltz step.",
    );
  }
  const job = buildBoltzMonomerInput(sequence);
  const jobDir = path.join(attemptDir, "job");
  fs.mkdirSync(jobDir, { recursive: true });
  const jobPath = path.join(jobDir, "protein.yaml");
  atomicWrite(jobPath, `${JSON.stringify(job, null, 2)}\n`);

  const result: RunModelResult = await runModel("boltz", jobPath, {
    paths,
    runtime: "python",
    params: { diffusion_samples: "1" },
    signal,
    onLog: options.onLog,
    runtimeProvider: options.runtimeProvider,
    ...(onChildRunCreated ? { onRunCreated: onChildRunCreated } : {}),
    visualize: false,
  });

  if (result.status === "cancelled") {
    throw workflowError("WORKFLOW_RUN_CANCELLED", "Boltz prediction was cancelled.", "Resume the run when ready.");
  }
  if (result.status !== "succeeded") {
    throw workflowError(
      "WORKFLOW_MODEL_FAILED",
      `${result.record.error?.message ?? "Boltz prediction failed."} (child run ${result.record.id})`,
      `Inspect the child model run ${result.record.id} for logs and retry.`,
      { childRunId: result.record.id },
    );
  }

  const structures = result.record.outputs.filter((output) => output.id === "structures");
  if (structures.length !== 1) {
    throw workflowError(
      "WORKFLOW_MODEL_OUTPUT_INVALID",
      `Boltz run ${result.record.id} produced ${structures.length} structure outputs; exactly one is required.`,
      "Retry the model step with a single-chain job.",
    );
  }
  const structure = structures[0]!;
  if (path.extname(structure.path).toLowerCase() !== ".cif") {
    throw workflowError(
      "WORKFLOW_MODEL_OUTPUT_INVALID",
      `Boltz structure output is not mmCIF: ${structure.path}.`,
      "Retry the model step; the copied structure must be a .cif file.",
    );
  }
  const childOutputDir = path.join(result.record.command.cwd, "output");
  const childPath = path.resolve(structure.path);
  if (!isWithinRoot(path.resolve(childOutputDir), childPath)) {
    throw workflowError(
      "WORKFLOW_MODEL_OUTPUT_INVALID",
      `Boltz structure output is outside the child run's output directory: ${structure.path}.`,
      "Re-run Boltz; the output path must stay inside its managed run.",
    );
  }
  const sha256 = await sha256File(childPath);
  if (sha256 !== structure.sha256) {
    throw workflowError(
      "WORKFLOW_MODEL_OUTPUT_INVALID",
      `Boltz structure output hash does not match its run record: ${structure.path}.`,
      "Re-run Boltz; the child output is damaged.",
    );
  }

  const output = await stageFile(
    runDir,
    attemptDir,
    "structure",
    "protein_structure",
    "mmcif",
    childPath,
    ".cif",
  );
  return {
    outputs: { structure: output },
    childRunId: result.record.id,
    fingerprints: {
      installationFingerprint: result.record.installationFingerprint,
      manifestSha256: result.record.manifestSha256,
    },
  };
}

function latestStatusByStep(store: WorkflowStore, runId: string, stepIds: readonly string[]): Map<string, WorkflowAttemptRecord> {
  const latest = new Map<string, WorkflowAttemptRecord>();
  for (const stepId of stepIds) {
    const attempt = store.latestAttempt(runId, stepId);
    if (attempt) latest.set(stepId, attempt);
  }
  return latest;
}

function summaryFor(store: WorkflowStore, paths: MoldeskPaths, run: WorkflowRunRecord, plan: WorkflowPlan): WorkflowRunSummary {
  const attempts = store.listAttempts(run.runId);
  const latest = new Map<string, WorkflowAttemptRecord>();
  for (const attempt of attempts) {
    const current = latest.get(attempt.stepId);
    if (!current || current.attemptNumber < attempt.attemptNumber) latest.set(attempt.stepId, attempt);
  }
  const steps = plan.steps.map((step) => {
    const attempt = latest.get(step.id);
    const childRunId = attempt?.childRunId ?? attempt?.outputs?.childRunId;
    return {
      id: step.id,
      uses: step.uses,
      status: attempt?.status ?? "pending",
      attempt: attempt?.attemptNumber ?? 0,
      ...(attempt?.error ? { error: attempt.error } : {}),
      ...(attempt?.outputs ? { outputs: attempt.outputs.outputs } : {}),
      ...(childRunId ? { childRunId } : {}),
    } satisfies WorkflowStepSummary;
  });
  return {
    runId: run.runId,
    planId: run.planId,
    status: run.status,
    steps,
    artifacts: store.listArtifacts(run.runId),
    events: store.listEvents(run.runId),
    ...(run.error ? { error: run.error } : {}),
    runDir: workflowRunDirectory(paths, run.runId),
  };
}

function writeManifest(store: WorkflowStore, paths: MoldeskPaths, runId: string): void {
  const run = store.getRun(runId);
  if (!run) return;
  const planRecord = store.getPlan(run.planId);
  if (!planRecord) return;
  const summary = summaryFor(store, paths, run, planRecord.plan);
  atomicWrite(
    path.join(summary.runDir, "manifest.json"),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        runId: summary.runId,
        planId: summary.planId,
        status: summary.status,
        steps: summary.steps,
        artifacts: summary.artifacts,
      },
      null,
      2,
    )}\n`,
  );
}

function ownerBusyError(store: WorkflowStore, run: WorkflowRunRecord): MoldeskError {
  if (store.isOwnerOnForeignHost(run)) {
    return workflowError(
      "WORKFLOW_OWNER_BUSY",
      `Workflow run "${run.runId}" is owned by process ${run.ownerPid} on another host (${run.ownerHost}); its liveness cannot be checked from this machine.`,
      "Check or stop the executor on that host, then try again. Use `moldesk workflow status` to follow the run.",
    );
  }
  return workflowError(
    "WORKFLOW_OWNER_BUSY",
    `Workflow run "${run.runId}" is owned by another live process.`,
    "Use `moldesk workflow status` to follow it, or stop that process first.",
  );
}

/**
 * Stages the resolved inputs and atomically consumes the approval. A duplicate submission
 * returns the run created by the first caller and never starts a second executor.
 */
export function submitWorkflowRun(
  approvalId: string,
  options: { paths?: MoldeskPaths; planId?: string; workspaceRoot?: string } = {},
): SubmittedWorkflowRun {
  const paths = options.paths ?? getMoldeskPaths();
  const store = WorkflowStore.open(paths);
  try {
    const approval = store.getApproval(approvalId);
    if (!approval) {
      throw workflowError(
        "WORKFLOW_APPROVAL_NOT_FOUND",
        `Unknown approval "${approvalId}".`,
        "Approve the plan first with `moldesk workflow approve`.",
      );
    }
    if (options.planId !== undefined && approval.planId !== options.planId) {
      throw workflowError(
        "WORKFLOW_APPROVAL_PLAN_MISMATCH",
        `Approval "${approvalId}" belongs to plan "${approval.planId}", not the selected plan "${options.planId}".`,
        "Approve the selected plan in a terminal and paste the new approvalId.",
      );
    }
    if (approval.runId) {
      return {
        runId: approval.runId,
        planId: approval.planId,
        duplicate: true,
        runDir: workflowRunDirectory(paths, approval.runId),
      };
    }
    const planRecord = store.getPlan(approval.planId);
    if (!planRecord) {
      throw workflowError(
        "WORKFLOW_PLAN_NOT_FOUND",
        `Approval "${approvalId}" references unknown plan "${approval.planId}".`,
        "Plan the workflow again.",
      );
    }
    for (const requirement of planRecord.plan.requirements) {
      if (requirement.model) verifyModelRequirement(requirement.model, paths);
    }

    const runId = createRunId();
    const runDir = workflowRunDirectory(paths, runId);
    stageRunDirectory(runDir, planRecord, options.workspaceRoot);
    const claimed = store.claimRun(
      approvalId,
      runId,
      planRecord.plan.steps.map((step) => step.id),
      options.planId,
    );
    if (!claimed.created) {
      fs.rmSync(runDir, { recursive: true, force: true });
      return {
        runId: claimed.runId,
        planId: planRecord.plan.planId,
        duplicate: true,
        runDir: workflowRunDirectory(paths, claimed.runId),
      };
    }
    return { runId, planId: planRecord.plan.planId, duplicate: false, runDir };
  } finally {
    store.close();
  }
}

/**
 * Executes a claimed run in planned order. The CLI waits on this promise; Studio can call it
 * in the background and poll `getWorkflowStatus`.
 */
export async function executeWorkflowRun(
  runId: string,
  options: WorkflowExecutionOptions = {},
): Promise<WorkflowRunSummary> {
  const paths = options.paths ?? getMoldeskPaths();
  const store = WorkflowStore.open(paths);
  const owner: RunOwner = { id: randomUUID(), pid: process.pid, host: os.hostname() };
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  if (options.signal?.aborted) controller.abort();
  options.signal?.addEventListener("abort", abort, { once: true });
  const cancelPoll = setInterval(() => {
    try {
      if (store.isCancelRequested(runId)) controller.abort();
    } catch {
      // The store may be closing; the execution loop still checks the signal.
    }
  }, 250);
  cancelPoll.unref?.();

  try {
    let run = store.getRun(runId);
    if (!run) {
      throw workflowError(
        "WORKFLOW_RUN_NOT_FOUND",
        `Unknown workflow run "${runId}".`,
        "Check the run ID and try again.",
      );
    }
    const planRecord = store.getPlan(run.planId);
    if (!planRecord) {
      throw workflowError(
        "WORKFLOW_PLAN_NOT_FOUND",
        `Run "${runId}" references unknown plan "${run.planId}".`,
        "Start a new run from a fresh plan.",
      );
    }
    if (run.status === "succeeded" || run.status === "cancelled") {
      return summaryFor(store, paths, run, planRecord.plan);
    }
    // acquireRun checks stale-owner liveness, records `interrupted`, and claims in one transaction.
    const acquired = store.acquireRun(runId, owner);
    if (!acquired.acquired) {
      run = store.getRun(runId)!;
      if (run.status === "succeeded" || run.status === "cancelled") {
        return summaryFor(store, paths, run, planRecord.plan);
      }
      throw run.status === "running"
        ? ownerBusyError(store, run)
        : workflowError(
            "WORKFLOW_OWNER_BUSY",
            `Workflow run "${runId}" is already owned by another executor.`,
            "Use `moldesk workflow status` to follow it.",
          );
    }

    const runDir = workflowRunDirectory(paths, runId);
    const externalInputs = await loadStagedInputs(runDir, planRecord.plan);
    const outputsByStep = new Map<string, Record<string, WorkflowStepOutput>>();
    let failure: WorkflowErrorInfo | undefined;
    let cancelled = false;
    const blocked = new Set<string>();

    for (const step of planRecord.plan.steps) {
      if (cancelled || controller.signal.aborted || store.isCancelRequested(runId)) {
        cancelled = true;
        store.skipStep(runId, step.id, "The run was cancelled.", owner.id);
        continue;
      }
      const brokenDependency = step.needs.find((need) => blocked.has(need));
      if (brokenDependency) {
        store.skipStep(
          runId,
          step.id,
          `Skipped because declared dependency "${brokenDependency}" did not complete.`,
          owner.id,
        );
        blocked.add(step.id);
        continue;
      }

      const previous = store.latestAttempt(runId, step.id);
      if (previous && (previous.status === "succeeded" || previous.status === "cached") && previous.outputs) {
        const outputs: Record<string, WorkflowStepOutput> = {};
        try {
          for (const [name, output] of Object.entries(previous.outputs.outputs)) {
            await verifyManagedFile(runDir, output.relativePath, output);
            outputs[name] = output;
          }
        } catch (error) {
          if (error instanceof MoldeskError && error.code === "WORKFLOW_ARTIFACT_OUTSIDE_RUN") throw error;
          throw workflowError(
            "WORKFLOW_ARTIFACT_DAMAGED",
            `Step "${step.id}" completed earlier but its output is damaged: ${errorInfo(error, "WORKFLOW_ARTIFACT_DAMAGED").message}`,
            `Resume will not reuse or recompute damaged outputs. Restore the files under ${runDir} or start a new run from a fresh approval.`,
            { stepId: step.id },
          );
        }
        outputsByStep.set(step.id, outputs);
        continue;
      }
      if (previous?.status === "running") {
        if (step.uses === "moldesk/boltz@1") {
          throw workflowError(
            "WORKFLOW_MODEL_ATTEMPT_UNRESOLVED",
            `Step "${step.id}" has an unresolved in-flight Boltz attempt (child run may still be live).`,
            `Inspect \`moldesk workflow status ${runId}\` and the child run logs before retrying.`,
          );
        }
        // A CPU attempt left running by a dead owner is closed before a new attempt is created.
        store.finishAttempt(previous.attemptId, "failed", {
          error: {
            code: "WORKFLOW_ATTEMPT_INTERRUPTED",
            message: "The executor stopped before this attempt finished; it was restarted as a new attempt.",
          },
          ownerId: owner.id,
        });
      }

      const model = planRecord.plan.requirements.find((requirement) => requirement.stepId === step.id)?.model;
      const bindings = resolveBindings(step, externalInputs, outputsByStep);
      await verifyUpstreamBindings(step, bindings, runDir);
      const reusePending = previous?.status === "pending";
      const attemptNumber = reusePending ? previous.attemptNumber : (previous?.attemptNumber ?? 0) + 1;
      const attemptDir = path.join(runDir, "steps", step.id, `attempt-${attemptNumber}`);
      fs.mkdirSync(attemptDir, { recursive: true });

      const isCacheable = planRecord.cacheEnabled && step.uses !== "moldesk/boltz@1";
      const cacheKey = isCacheable ? cacheKeyFor(step, bindings) : undefined;

      const attempt: WorkflowAttemptRecord = reusePending
        ? store.beginAttempt(previous.attemptId, owner)
        : store.createAttempt(runId, step.id, attemptNumber, owner);

      if (controller.signal.aborted || store.isCancelRequested(runId)) {
        store.finishAttempt(attempt.attemptId, "cancelled", {
          error: { code: "WORKFLOW_RUN_CANCELLED", message: "The run was cancelled before the step started." },
          ownerId: owner.id,
        });
        cancelled = true;
        continue;
      }

      if (cacheKey) {
        const cached = store.getCache(cacheKey);
        if (cached) {
          let outputs: Record<string, WorkflowStepOutput> | undefined;
          try {
            const staged: Record<string, WorkflowStepOutput> = {};
            const cacheDir = cacheDirectory(paths, cacheKey);
            for (const file of cached.files) {
              const source = await verifyManagedFile(cacheDir, file.relativeName, file);
              let sourceFile = source;
              if (step.uses === "moldesk/structure-analysis@1") {
                // Re-materialize the report so its provenance names this run's verified input.
                const envelope = JSON.parse(fs.readFileSync(source, "utf8")) as {
                  input?: { path?: string; format?: string; sha256?: string };
                };
                const currentInput = inputPath(bindings, "structure", runDir);
                envelope.input = { ...(envelope.input ?? {}), path: currentInput };
                const materialized = path.join(attemptDir, `${file.output}${extensionFor(file.format)}`);
                fs.mkdirSync(path.dirname(materialized), { recursive: true });
                atomicWrite(materialized, `${JSON.stringify(envelope, null, 2)}\n`);
                sourceFile = materialized;
              }
              const output = await stageFile(
                runDir,
                attemptDir,
                file.output,
                file.type,
                file.format,
                sourceFile,
                extensionFor(file.format),
              );
              if (step.uses !== "moldesk/structure-analysis@1" && output.sha256 !== file.sha256) {
                throw new Error("cache copy hash mismatch");
              }
              staged[file.output] = output;
            }
            outputs = staged;
          } catch {
            // Missing or corrupt cache entry: recompute below.
            outputs = undefined;
          }
          if (outputs) {
            const finished = store.finishAttempt(attempt.attemptId, "cached", {
              outputs: { outputs },
              cacheKey,
              artifacts: artifactsFor(runId, step.id, outputs),
              ownerId: owner.id,
            });
            if (finished.status === "cancelled") {
              cancelled = true;
              continue;
            }
            outputsByStep.set(step.id, outputs);
            continue;
          }
        }
      }

      try {
        if (model) verifyModelRequirement(model, paths);
        let result: WorkflowAttemptOutputs;
        if (step.uses === "moldesk/import-structure@1") {
          result = await executeImport(runDir, step, attemptDir, bindings, controller.signal);
        } else if (step.uses === "moldesk/structure-analysis@1") {
          result = await executeAnalysis(runDir, attemptDir, bindings, controller.signal);
        } else {
          result = await executeBoltz(
            paths,
            runDir,
            step,
            attemptDir,
            bindings,
            options,
            controller.signal,
            (childRunId) => store.recordChildRun(attempt.attemptId, childRunId, owner.id),
          );
        }
        if (controller.signal.aborted || store.isCancelRequested(runId)) {
          store.finishAttempt(attempt.attemptId, "cancelled", {
            error: {
              code: "WORKFLOW_RUN_CANCELLED",
              message: "The run was cancelled before outputs were published.",
            },
            ownerId: owner.id,
          });
          cancelled = true;
          continue;
        }
        const finished = store.finishAttempt(attempt.attemptId, "succeeded", {
          outputs: result,
          cacheKey,
          artifacts: artifactsFor(runId, step.id, result.outputs),
          ownerId: owner.id,
        });
        if (finished.status === "cancelled") {
          cancelled = true;
          continue;
        }
        outputsByStep.set(step.id, result.outputs);
        if (cacheKey) publishCache(store, paths, cacheKey, result.outputs, runDir);
      } catch (error) {
        const info = errorInfo(error, "WORKFLOW_STEP_FAILED");
        if (info.code === "WORKFLOW_OWNER_LOST") throw error;
        if (controller.signal.aborted || store.isCancelRequested(runId) || info.code === "WORKFLOW_RUN_CANCELLED") {
          cancelled = true;
          store.finishAttempt(attempt.attemptId, "cancelled", { error: info, ownerId: owner.id });
        } else {
          failure = { code: info.code, message: `Step "${step.id}": ${info.message}` };
          store.finishAttempt(attempt.attemptId, "failed", { error: info, ownerId: owner.id });
          blocked.add(step.id);
        }
      }
    }

    const status: WorkflowRunStatus = cancelled ? "cancelled" : failure ? "failed" : "succeeded";
    store.finishRun(runId, status, failure, owner.id);
    writeManifest(store, paths, runId);
    return summaryFor(store, paths, store.getRun(runId)!, planRecord.plan);
  } catch (error) {
    const info = errorInfo(error, "WORKFLOW_EXECUTION_FAILED");
    try {
      const current = store.getRun(runId);
      if (current?.status === "running" && current.ownerId === owner.id) {
        store.finishRun(runId, "interrupted", info, owner.id);
        writeManifest(store, paths, runId);
      }
    } catch {
      // Preserve the original error; the durable state can be inspected later.
    }
    throw error;
  } finally {
    clearInterval(cancelPoll);
    options.signal?.removeEventListener("abort", abort);
    store.close();
  }
}

function publishCache(
  store: WorkflowStore,
  paths: MoldeskPaths,
  cacheKey: string,
  outputs: Record<string, WorkflowStepOutput>,
  runDir: string,
): void {
  try {
    const files: WorkflowCacheFile[] = Object.entries(outputs).map(([output, value]) => ({
      output,
      relativeName: path.basename(value.relativePath),
      type: value.type,
      format: value.format ?? "unknown",
      sha256: value.sha256,
      sizeBytes: value.sizeBytes,
    }));
    // The caller's write callback runs inside the same immediate transaction as the cache row.
    store.publishCache(cacheKey, files, () => {
      const directory = cacheDirectory(paths, cacheKey);
      fs.mkdirSync(directory, { recursive: true });
      for (const [output, value] of Object.entries(outputs)) {
        const file = files.find((entry) => entry.output === output)!;
        const destination = path.join(directory, file.relativeName);
        const temporary = `${destination}.tmp-${process.pid}-${randomUUID()}`;
        try {
          fs.copyFileSync(outputPath(runDir, value), temporary);
          if (sha256FileSync(temporary) !== value.sha256) throw new Error("cache copy hash mismatch");
          fs.renameSync(temporary, destination);
        } catch (error) {
          fs.rmSync(temporary, { force: true });
          throw error;
        }
      }
    });
  } catch {
    // A cache write must never turn a successful scientific step into a failure.
  }
}

/** Resumes an interrupted/failed run, reusing verified completed attempts. */
/**
 * Synchronous resume preconditions. Returns the summary of an already-succeeded run, or
 * undefined when execution should (re)start. Throws for unknown, cancelled, or owner-busy runs.
 */
function checkResumable(runId: string, paths: MoldeskPaths): WorkflowRunSummary | undefined {
  const store = WorkflowStore.open(paths);
  try {
    const run = store.getRun(runId);
    if (!run) {
      throw workflowError("WORKFLOW_RUN_NOT_FOUND", `Unknown workflow run "${runId}".`, "Check the run ID.");
    }
    if (run.status === "succeeded") {
      const plan = store.getPlan(run.planId);
      if (!plan) throw workflowError("WORKFLOW_PLAN_NOT_FOUND", "Plan record is missing.", "Start a new run.");
      return summaryFor(store, paths, run, plan.plan);
    }
    if (run.status === "cancelled") {
      throw workflowError(
        "WORKFLOW_RUN_CANCELLED",
        `Workflow run "${runId}" was cancelled.`,
        "Create a new approval to run the workflow again.",
      );
    }
    if (run.status === "running" && store.isOwnerAlive(run)) throw ownerBusyError(store, run);
    return undefined;
  } finally {
    store.close();
  }
}

export async function resumeWorkflowRun(
  runId: string,
  options: WorkflowExecutionOptions = {},
): Promise<WorkflowRunSummary> {
  const done = checkResumable(runId, options.paths ?? getMoldeskPaths());
  return done ?? executeWorkflowRun(runId, options);
}

export interface StartedWorkflowResume {
  runId: string;
  /** Resolves when execution settles; rejects with the executor's failure. */
  done: Promise<WorkflowRunSummary>;
}

/**
 * Like `resumeWorkflowRun`, but the preconditions are checked synchronously, so an unknown,
 * cancelled, or owner-busy run throws here instead of inside the returned promise.
 */
export function startWorkflowResume(runId: string, options: WorkflowExecutionOptions = {}): StartedWorkflowResume {
  const finished = checkResumable(runId, options.paths ?? getMoldeskPaths());
  return { runId, done: finished ? Promise.resolve(finished) : executeWorkflowRun(runId, options) };
}

export function cancelWorkflowRun(runId: string, options: { paths?: MoldeskPaths } = {}): WorkflowRunRecord {
  const paths = options.paths ?? getMoldeskPaths();
  const store = WorkflowStore.open(paths);
  try {
    const before = store.getRun(runId);
    const run = store.requestCancel(runId);
    if (run.status === "cancelled" && before?.status !== "cancelled") {
      try {
        writeManifest(store, paths, runId);
      } catch {
        // The manifest is derived from committed records and can be regenerated.
      }
    }
    return run;
  } finally {
    store.close();
  }
}

export interface StartedWorkflowRun {
  runId: string;
  duplicate: boolean;
  /** Settles (never rejects) once background execution ends; already settled for a duplicate. */
  settled: Promise<void>;
}

/**
 * Submits an approval and, unless it was a duplicate, starts execution in the background and
 * returns the run ID immediately. Failures are recorded durably by the executor; the rejection
 * is routed to `onError` (default: stderr) so it is never unhandled.
 */
export function startWorkflowRun(
  approvalId: string,
  options: WorkflowExecutionOptions & {
    onError?: (error: unknown, runId: string) => void;
    planId?: string;
    workspaceRoot?: string;
  } = {},
): StartedWorkflowRun {
  const { onError, planId, workspaceRoot, ...execution } = options;
  const submitted = submitWorkflowRun(approvalId, { paths: execution.paths, planId, workspaceRoot });
  let settled: Promise<void> = Promise.resolve();
  if (!submitted.duplicate) {
    settled = executeWorkflowRun(submitted.runId, execution).then(
      () => undefined,
      (error: unknown) => {
        if (onError) onError(error, submitted.runId);
        else console.error(`Workflow run ${submitted.runId} stopped: ${errorInfo(error, "WORKFLOW_EXECUTION_FAILED").message}`);
      },
    );
  }
  return { runId: submitted.runId, duplicate: submitted.duplicate, settled };
}

export function getWorkflowStatus(runId: string, options: { paths?: MoldeskPaths } = {}): WorkflowStatusView {
  const paths = options.paths ?? getMoldeskPaths();
  const store = WorkflowStore.open(paths);
  try {
    const run = store.getRun(runId);
    if (!run) {
      throw workflowError("WORKFLOW_RUN_NOT_FOUND", `Unknown workflow run "${runId}".`, "Check the run ID.");
    }
    const planRecord = store.getPlan(run.planId);
    if (!planRecord) {
      throw workflowError("WORKFLOW_PLAN_NOT_FOUND", "Plan record is missing.", "Start a new run.");
    }
    const summary = summaryFor(store, paths, run, planRecord.plan);
    return {
      run,
      steps: summary.steps,
      artifacts: summary.artifacts,
      events: summary.events,
      runDir: summary.runDir,
    };
  } finally {
    store.close();
  }
}

export async function getWorkflowArtifacts(
  runId: string,
  options: { paths?: MoldeskPaths } = {},
): Promise<WorkflowArtifactView[]> {
  const paths = options.paths ?? getMoldeskPaths();
  const store = WorkflowStore.open(paths);
  try {
    const run = store.getRun(runId);
    if (!run) {
      throw workflowError("WORKFLOW_RUN_NOT_FOUND", `Unknown workflow run "${runId}".`, "Check the run ID.");
    }
    const runDir = workflowRunDirectory(paths, runId);
    const artifacts = store.listArtifacts(runId);
    const views: WorkflowArtifactView[] = [];
    for (const artifact of artifacts) {
      if (store.isArtifactPruned(artifact.id)) {
        views.push({ ...artifact, path: path.resolve(runDir, artifact.relativePath), verified: false, pruned: true });
        continue;
      }
      try {
        const absolute = await verifyManagedFile(runDir, artifact.relativePath, artifact);
        views.push({ ...artifact, path: absolute, verified: true, pruned: false });
      } catch {
        views.push({ ...artifact, path: path.resolve(runDir, artifact.relativePath), verified: false, pruned: false });
      }
    }
    return views;
  } finally {
    store.close();
  }
}

export interface PruneWorkflowsOptions {
  paths?: MoldeskPaths;
  /** Removal happens only when explicitly requested; the default is a dry-run report. */
  apply?: boolean;
  now?: string;
}

function unsafeRemoval(message: string, target?: string): MoldeskError {
  return workflowError(
    "WORKFLOW_PRUNE_UNSAFE_PATH",
    message,
    "Restore the managed path and rerun prune from the MoleDesk home that owns it.",
    target ? { path: target } : undefined,
  );
}

/** Resolves a managed root canonically. An absent root means every target below it is absent. */
function canonicalManagedRoot(root: string, label: string): string | undefined {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw workflowError(
      "WORKFLOW_PRUNE_REMOVAL_FAILED",
      `Could not inspect the managed ${label} root: ${root}.`,
      "Check permissions and retry prune.",
    );
  }
  if (!stat.isDirectory() && !stat.isSymbolicLink()) {
    throw unsafeRemoval(`The managed ${label} root is not a directory: ${root}.`, root);
  }
  let canonical: string;
  try {
    canonical = fs.realpathSync(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw workflowError(
      "WORKFLOW_PRUNE_REMOVAL_FAILED",
      `Could not resolve the managed ${label} root: ${root}.`,
      "Check permissions and retry prune.",
    );
  }
  if (!fs.statSync(canonical).isDirectory()) {
    throw unsafeRemoval(`The managed ${label} root is not a directory: ${canonical}.`, canonical);
  }
  return canonical;
}

function managedComponent(value: string, label: string): string {
  if (!value || value === "." || value === ".." || value.includes(path.sep) || value.includes("/") || value.includes("\\")) {
    throw unsafeRemoval(`Invalid ${label} in a managed path: ${value}.`, value);
  }
  return value;
}

function managedRelativeParts(relativePath: string): string[] {
  if (path.isAbsolute(relativePath)) throw unsafeRemoval(`Managed path is absolute: ${relativePath}.`, relativePath);
  const normalized = path.normalize(relativePath);
  if (normalized === ".." || normalized.startsWith(`..${path.sep}`) || path.isAbsolute(normalized)) {
    throw unsafeRemoval(`Managed path escapes its root: ${relativePath}.`, relativePath);
  }
  const parts = normalized.split(path.sep).filter((part) => part !== "" && part !== ".");
  if (parts.length === 0) throw unsafeRemoval(`Managed path is empty: ${relativePath}.`, relativePath);
  return parts;
}

/**
 * Walks every user-controlled path component from the canonical managed root. Symlinks and
 * non-directory ancestors are rejected; a missing component means the target is genuinely absent.
 */
function validateManagedDirectories(
  root: string,
  parts: readonly string[],
  label: string,
): { path: string; missing: boolean } {
  let current = root;
  for (const part of parts) {
    const next = path.join(current, part);
    if (!isWithinRoot(root, next)) throw unsafeRemoval(`${label} escapes its managed root: ${next}.`, next);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(next);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { path: current, missing: true };
      throw workflowError(
        "WORKFLOW_PRUNE_REMOVAL_FAILED",
        `Could not inspect ${label}: ${next}.`,
        "Check permissions and retry prune.",
      );
    }
    if (stat.isSymbolicLink()) throw unsafeRemoval(`${label} is a symlink: ${next}.`, next);
    if (!stat.isDirectory()) throw unsafeRemoval(`${label} is not a directory: ${next}.`, next);
    let canonical: string;
    try {
      canonical = fs.realpathSync(next);
    } catch {
      throw unsafeRemoval(`${label} cannot be resolved: ${next}.`, next);
    }
    if (path.resolve(canonical) !== path.resolve(next)) {
      throw unsafeRemoval(`${label} is redirected through a symlink: ${next}.`, next);
    }
    current = next;
  }
  return { path: current, missing: false };
}

function verifyManagedTarget(
  root: string,
  parts: readonly string[],
  expected: { sha256: string; sizeBytes: number } | undefined,
  label: string,
): { target?: string; absent: boolean } {
  const parent = validateManagedDirectories(root, parts.slice(0, -1), label);
  if (parent.missing) return { absent: true };
  const last = parts[parts.length - 1];
  if (!last) throw unsafeRemoval(`${label} has no file component.`);
  const target = path.join(parent.path, last);
  if (!isWithinRoot(root, target)) throw unsafeRemoval(`${label} escapes its managed root: ${target}.`, target);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { absent: true };
    throw workflowError(
      "WORKFLOW_PRUNE_REMOVAL_FAILED",
      `Could not inspect ${label}: ${target}.`,
      "Check permissions and retry prune.",
    );
  }
  if (stat.isSymbolicLink()) throw unsafeRemoval(`${label} is a symlink: ${target}.`, target);
  if (!stat.isFile()) throw unsafeRemoval(`${label} is not a regular file: ${target}.`, target);
  if (expected) {
    if (stat.size !== expected.sizeBytes) {
      throw workflowError(
        "WORKFLOW_PRUNE_TARGET_CHANGED",
        `${label} size changed; its contents were retained: ${target}.`,
        "Restore the recorded artifact or start a new run; prune will not remove a changed file.",
        { path: target },
      );
    }
    const sha256 = sha256FileSync(target);
    if (sha256 !== expected.sha256) {
      throw workflowError(
        "WORKFLOW_PRUNE_TARGET_CHANGED",
        `${label} hash changed; its contents were retained: ${target}.`,
        "Restore the recorded artifact or start a new run; prune will not remove a changed file.",
        { path: target },
      );
    }
  }
  return { target, absent: false };
}

function removeManagedArtifact(
  root: string,
  artifact: { runId: string; relativePath: string; sha256: string; sizeBytes: number },
): void {
  const parts = [managedComponent(artifact.runId, "run ID"), ...managedRelativeParts(artifact.relativePath)];
  const first = verifyManagedTarget(root, parts, artifact, "Artifact");
  if (first.absent) return;
  // Repeat containment, parent and identity checks immediately before removal.
  const second = verifyManagedTarget(root, parts, artifact, "Artifact");
  if (second.absent) return;
  fs.unlinkSync(second.target!);
}

function removeManagedCache(
  root: string,
  cacheKey: string,
  entry: { files: WorkflowCacheFile[] } | undefined,
): void {
  const key = managedComponent(cacheKey, "cache key");
  const first = validateManagedDirectories(root, [key], "Cache directory");
  if (first.missing) return;
  for (const file of entry?.files ?? []) {
    const parts = [key, ...managedRelativeParts(file.relativeName)];
    verifyManagedTarget(root, parts, undefined, "Cache file");
  }
  // Repeat the ancestor check immediately before removal.
  const second = validateManagedDirectories(root, [key], "Cache directory");
  if (second.missing) return;
  fs.rmSync(second.path, { recursive: true, force: true });
}

/**
 * Explicit retention for workflow data. Run history, plans, approvals and events are preserved;
 * only old CPU cache entries and artifacts of succeeded/cancelled runs are candidates.
 */
export function pruneWorkflowData(options: PruneWorkflowsOptions = {}): WorkflowPrunePlan {
  const paths = options.paths ?? getMoldeskPaths();
  const store = WorkflowStore.open(paths);
  try {
    const planned = store.planPrune(options.now);
    if (!options.apply) return planned;

    const runsRoot = canonicalManagedRoot(path.join(paths.runs, "workflows"), "runs");
    const cacheRoot = canonicalManagedRoot(path.join(paths.cache, "workflows"), "cache");
    // Persist pending work before any filesystem removal so a failure or interruption can retry.
    store.beginPrune(planned, options.now);

    const outcomes: WorkflowPrunePlan["outcomes"] = [];
    const errors: WorkflowPrunePlan["errors"] = [];
    let removedArtifacts = 0;
    let removedCacheEntries = 0;

    for (const artifact of planned.artifacts) {
      const outcome = store.applyArtifactDeletion(
        artifact.artifactId,
        (pending) => {
          if (!runsRoot) return;
          removeManagedArtifact(runsRoot, pending);
        },
        options.now,
      );
      outcomes.push(outcome);
      if (outcome.error) errors.push({ kind: "artifact", id: outcome.id, ...outcome.error });
      if (outcome.state === "completed") removedArtifacts += 1;
    }

    for (const entry of planned.cacheEntries) {
      const outcome = store.applyCacheDeletion(
        entry.cacheKey,
        planned.cacheCutoff,
        (current) => {
          if (!cacheRoot) return;
          removeManagedCache(cacheRoot, entry.cacheKey, current);
        },
        options.now,
      );
      outcomes.push(outcome);
      if (outcome.error) errors.push({ kind: "cache", id: outcome.id, ...outcome.error });
      if (outcome.state === "completed") removedCacheEntries += 1;
    }

    return { ...planned, applied: true, outcomes, errors, removedArtifacts, removedCacheEntries };
  } finally {
    store.close();
  }
}