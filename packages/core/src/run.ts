import path from "node:path";
import { getAdapter, type RunContext } from "@moldesk/adapters";
import { listAvailableModels, type RuntimeKind } from "@moldesk/registry";
import {
  getMoldeskPaths,
  redactEnv,
  PythonRuntimeProvider,
  type MoldeskPaths,
  type RemoteResourceUsage,
  type RuntimeProvider,
  type SystemReport,
} from "@moldesk/runtime";
import type { CloudRunDeps, CloudRunOptions } from "./cloud/run.js";
import { MoldeskError } from "./errors.js";
import { digest } from "./hash.js";
import { listInstalledModels } from "./install-state.js";
import { verifyOperationArtifact } from "./operations/artifacts.js";
import { allocateRunDirectory, assertDeclarationsMatch, collectRunOutputs, companionChanged, createRunSnapshot, finalizeRun, prepareRunParams, toErrorInfo, writeRunRecord } from "./run-lifecycle.js";
import type { RunArtifact, RunWarning } from "./run-report.js";

/**
 * `runModel` only rejects for usage errors discovered before a run directory
 * is allocated (unknown model, not installed, invalid input/params — spec
 * §4.2 steps 1-3). From the moment a run directory exists (step 4 onward),
 * every outcome — success, nonzero exit, missing output, cancellation, or an
 * unexpected internal failure — resolves as a typed `RunModelResult` with a
 * finalized `run.json`, never a rejection. The CLI distinguishes the two by
 * catch (usage error, mapped via `MoldeskError.code`) vs. `result.status`.
 */
/** Identity the copied primary input must have; checked against the snapshot actually consumed. */
export interface RunInputIdentity {
  readonly sha256: string;
  readonly sizeBytes: number;
}

/**
 * One frozen companion a workflow approved. `path` is the managed copy under `root`; the primary
 * job's declaration (`id` and `declaredSourcePath`) must still match what its bytes declare.
 */
export interface RunCompanionExpectation {
  readonly id: string;
  readonly declaredSourcePath: string;
  readonly path: string;
  readonly root: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

/** The ready local installation a caller approved. Compared before a run directory is allocated. */
export interface RunModelInstallationIdentity {
  readonly installationId: string;
  readonly manifestSha256: string;
  readonly runtimeFingerprint: string;
  readonly environmentFingerprint: string;
}

export interface RunModelOptions {
  paths?: MoldeskPaths;
  runtime?: RuntimeKind;
  /** Raw `--param key=value` strings, validated against the adapter's declared params. */
  params?: Record<string, string>;
  /** Copy declared outputs here after a successful run. Refuses to overwrite existing files. */
  outputDir?: string;
  /** CLI-constructed abort signal (SIGINT/SIGTERM) for graceful cancellation. */
  signal?: AbortSignal;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => void;
  /** Injected for testability; defaults to a real `PythonRuntimeProvider`. */
  runtimeProvider?: RuntimeProvider;
  /**
   * Called with the child run ID after its initial record is durable and before the provider runs,
   * so a caller such as a workflow can expose and link the model run while it is still in flight.
   */
  onRunCreated?: (runId: string) => void;
  /** Create the offline molecular report for a successful run when the adapter describes one. Default true. */
  visualize?: boolean;
  /** `"local"` (default) runs on this machine; `"runpod"` runs on rented compute and requires `cloud`. */
  compute?: "local" | "runpod";
  /** Approved quote and limits for a remote run. Rejected for local runs. */
  cloud?: CloudRunOptions;
  /** Injected for tests; defaults to the production Runpod wiring. */
  cloudDeps?: CloudRunDeps;
  onProgress?: (event: { stage: string; message?: string }) => void;
  /**
   * Local runs only. The copied primary input must match; a mismatch finalizes the allocated child
   * as failed with `RUN_INPUT_CHANGED` before any command or provider work. Companion files are not
   * covered by this expectation.
   */
  expectedInput?: RunInputIdentity;
  /**
   * Local runs only. The complete frozen companion set. `undefined` keeps ordinary discovery and
   * staging; `[]` binds the run to an empty declared set. The declarations found in the primary
   * job must match this set exactly (IDs and declared source strings); the guard can neither add nor
   * suppress a required companion. Mismatches fail as `RUN_COMPANION_INPUT_CHANGED`.
   */
  expectedCompanionInputs?: readonly RunCompanionExpectation[];
  /** Local runs only. A mismatch with the selected installation rejects with `RUN_INSTALLATION_CHANGED` before allocation. */
  expectedInstallation?: RunModelInstallationIdentity;
}

export interface RunRecord {
  schemaVersion: 1;
  id: string;
  status: "preparing" | "running" | "succeeded" | "failed" | "cancelled";
  model: string;
  modelVersion: string;
  adapterVersion: string;
  moldeskVersion: string;
  runtime: RuntimeKind;
  installationFingerprint: string;
  manifestSha256: string;
  hardware: SystemReport;
  /** `role` is `"job"` for the primary submitted input and the companion's
   * declared `id` for anything staged via `resolveCompanionInputs`/
   * `stageCompanionInputs`. Optional/additive so existing single-input records
   * (every entry implicitly the primary input) remain valid. */
  input: Array<{ originalPath: string; storedPath: string; sha256: string; role?: string }>;
  parameters: { supplied: Record<string, unknown>; effective: Record<string, unknown> };
  command: { executable: string; args: string[]; cwd: string; env?: Record<string, string> };
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  process?: { pid?: number; exitCode?: number; signal?: string };
  outputs: Array<{ id: string; path: string; sha256: string; sizeBytes: number }>;
  logs: { stdout: string; stderr: string };
  error?: { code: string; message: string };
  /** Derived files (not scientific outputs). Updating one later does not rewrite this record. */
  artifacts?: RunArtifact[];
  /** Nonfatal problems, e.g. the report could not be created. They never change `status`. */
  warnings?: RunWarning[];
  /** Present only for remote runs. `hardware` above stays the local client's; the machine that ran inference is here. */
  compute?: RunCompute;
}

export interface RunCompute {
  provider: string;
  cachePolicy: "ephemeral" | "persistent";
  quoteId: string;
  /** Last pipeline stage reached, e.g. "running" or "collecting". */
  stage: string;
  datacenterId: string;
  gpuId: string;
  /** Provider resource IDs that were created for this run (pods and volumes). */
  resources: Array<{ role: "cpu" | "gpu" | "volume"; providerId: string }>;
  /** What actually ran inference, reported by the worker. */
  hardware?: { name: string; memoryMb?: number; driverVersion?: string; cudaVersion?: string };
  /** POSIX command and cwd on the worker; `record.command.cwd` stays the local run directory. */
  remoteCommand?: { executable: string; args: string[]; cwd: string };
  pythonVersion?: string;
  dependencyFreeze?: string[];
  sourceRevision?: string;
  /** Peak GPU memory and disk the worker observed; the basis for a manifest's measured `cloud` sizes. */
  usage?: RemoteResourceUsage;
  cleanup: "confirmed" | "pending";
  /** Warnings the user explicitly acknowledged before approval, e.g. "lifetime-risk". */
  acknowledgedRisks?: string[];
  workerLogCursor?: number;
  /** `complete: false` means the worker evicted log chunks before they could be fetched (bounded tail). */
  logs?: { complete: boolean; lostChunks: number };
}

export type { RunArtifact, RunWarning };

export interface RunModelResult {
  status: "succeeded" | "failed" | "cancelled";
  record: RunRecord;
  /** Set only if `--output` copy failed after an otherwise-succeeded run; see the module doc. */
  exportError?: { code: string; message: string };
  /** Remote runs only: paid resources could not be confirmed deleted. The scientific result is still valid. */
  cleanupPending?: { code: "CLOUD_CLEANUP_PENDING"; resources: Array<{ role: "cpu" | "gpu" | "volume"; providerId: string }> };
}

function runFailure(code: string, message: string, remediation: string, details?: Record<string, unknown>): MoldeskError {
  return new MoldeskError({ code, message, remediation, details });
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function invalidExpectation(message: string): MoldeskError {
  return runFailure("INVALID_RUN_EXPECTATION", message, "Pass the exact identity of the verified input or approved installation.");
}

/** Copies expectation primitives synchronously so later mutation by the caller cannot change them. */
const COMPANION_ID = /^[A-Za-z0-9_-]+$/;
const COMPANION_FIELDS = "declaredSourcePath,id,path,root,sha256,sizeBytes";

function captureCompanions(value: unknown): RunCompanionExpectation[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
    throw invalidExpectation("expectedCompanionInputs must be an array.");
  }
  const seen = new Set<string>();
  const out: RunCompanionExpectation[] = [];
  value.forEach((entry: unknown, index) => {
    const at = `expectedCompanionInputs[${index}]`;
    if (!isPlainRecord(entry) || Object.keys(entry).sort().join() !== COMPANION_FIELDS) {
      throw invalidExpectation(`${at} must contain exactly id, declaredSourcePath, path, root, sha256 and sizeBytes.`);
    }
    const { id, declaredSourcePath, path: file, root, sha256, sizeBytes } = entry;
    if (typeof id !== "string" || !COMPANION_ID.test(id) || ["__proto__", "constructor", "prototype"].includes(id)) {
      throw invalidExpectation(`${at}.id must be a safe identifier.`);
    }
    if (seen.has(id)) throw invalidExpectation(`${at}.id "${id}" is duplicated.`);
    seen.add(id);
    if (typeof declaredSourcePath !== "string" || declaredSourcePath.length === 0 || declaredSourcePath.includes("\0")) {
      throw invalidExpectation(`${at}.declaredSourcePath must be a nonempty string.`);
    }
    for (const [name, text] of Object.entries({ path: file, root })) {
      if (typeof text !== "string" || !path.isAbsolute(text) || text.includes("\0")) {
        throw invalidExpectation(`${at}.${name} must be an absolute path.`);
      }
    }
    if (typeof sha256 !== "string" || !SHA256_PATTERN.test(sha256)) {
      throw invalidExpectation(`${at}.sha256 must be a lowercase 64-character hex digest.`);
    }
    if (typeof sizeBytes !== "number" || !Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
      throw invalidExpectation(`${at}.sizeBytes must be a positive safe integer.`);
    }
    out.push({ id, declaredSourcePath, path: file as string, root: root as string, sha256, sizeBytes });
  });
  return out;
}

function captureExpectations(options: RunModelOptions): {
  expectedInput?: RunInputIdentity;
  expectedInstallation?: RunModelInstallationIdentity;
  expectedCompanionInputs?: RunCompanionExpectation[];
} {
  const out: {
    expectedInput?: RunInputIdentity;
    expectedInstallation?: RunModelInstallationIdentity;
    expectedCompanionInputs?: RunCompanionExpectation[];
  } = {};
  if (options.expectedCompanionInputs !== undefined) out.expectedCompanionInputs = captureCompanions(options.expectedCompanionInputs);
  const input: unknown = options.expectedInput;
  if (input !== undefined) {
    if (!isPlainRecord(input) || Object.keys(input).sort().join() !== "sha256,sizeBytes") {
      throw invalidExpectation("expectedInput must contain exactly sha256 and sizeBytes.");
    }
    const { sha256, sizeBytes } = input;
    if (typeof sha256 !== "string" || !SHA256_PATTERN.test(sha256)) {
      throw invalidExpectation("expectedInput.sha256 must be a lowercase 64-character hex digest.");
    }
    if (typeof sizeBytes !== "number" || !Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
      throw invalidExpectation("expectedInput.sizeBytes must be a positive safe integer.");
    }
    out.expectedInput = { sha256, sizeBytes };
  }
  const installation: unknown = options.expectedInstallation;
  if (installation !== undefined) {
    if (
      !isPlainRecord(installation) ||
      Object.keys(installation).sort().join() !== "environmentFingerprint,installationId,manifestSha256,runtimeFingerprint"
    ) {
      throw invalidExpectation(
        "expectedInstallation must contain exactly installationId, manifestSha256, runtimeFingerprint and environmentFingerprint.",
      );
    }
    const { installationId, manifestSha256, runtimeFingerprint, environmentFingerprint } = installation;
    for (const [name, value] of Object.entries({ installationId, runtimeFingerprint, environmentFingerprint })) {
      if (typeof value !== "string" || value.length === 0) {
        throw invalidExpectation(`expectedInstallation.${name} must be a nonempty string.`);
      }
    }
    if (typeof manifestSha256 !== "string" || !SHA256_PATTERN.test(manifestSha256)) {
      throw invalidExpectation("expectedInstallation.manifestSha256 must be a lowercase 64-character hex digest.");
    }
    out.expectedInstallation = {
      installationId: installationId as string,
      manifestSha256,
      runtimeFingerprint: runtimeFingerprint as string,
      environmentFingerprint: environmentFingerprint as string,
    };
  }
  return out;
}

/**
 * Guarded local preflight: the frozen set must equal what the verified primary bytes declare, every
 * managed file must still match its root/hash/size, and adapter validation runs against the managed
 * files (never the original locations).
 */
async function checkCompanionGuard(
  adapter: NonNullable<ReturnType<typeof getAdapter>>,
  primaryPath: string,
  expected: readonly RunCompanionExpectation[],
): Promise<void> {
  const declared = (await adapter.resolveCompanionInputs?.(primaryPath)) ?? [];
  assertDeclarationsMatch(declared, expected);
  for (const entry of expected) {
    try {
      await verifyOperationArtifact({ path: entry.path, sha256: entry.sha256, sizeBytes: entry.sizeBytes }, { root: entry.root });
    } catch (error) {
      throw companionChanged(`Companion "${entry.id}" no longer matches its approved identity: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  await adapter.validateInput(primaryPath, { companionInputs: expected.map((entry) => ({ id: entry.id, path: entry.path })) });
}

export async function runModel(
  modelName: string,
  inputPath: string,
  options: RunModelOptions = {},
): Promise<RunModelResult> {
  const paths = options.paths ?? getMoldeskPaths();

  // --- Remote execution is dispatched before any local installation lookup: it never needs one. ---
  if (options.compute === "runpod") {
    if (
      options.expectedInput !== undefined ||
      options.expectedInstallation !== undefined ||
      options.expectedCompanionInputs !== undefined
    ) {
      throw runFailure(
        "RUN_EXPECTATION_UNSUPPORTED",
        "Input, companion and installation expectations are supported only for local runs.",
        "Remove the expectation, or run locally.",
      );
    }
    if (!options.cloud) {
      throw runFailure("CLOUD_OPTIONS_REQUIRED", "Cloud execution needs an approved quote.", "Pass --cache-policy, --max-budget and --max-lifetime and approve the quote.");
    }
    if (options.runtime === "docker") {
      throw runFailure("CLOUD_RUNTIME_UNSUPPORTED", "The docker runtime is not supported for cloud execution.", "Use the python runtime.");
    }
    const { runCloudModel } = await import("./cloud/run.js");
    const { createRunpodCloudDeps } = await import("./cloud/deps.js");
    const deps = options.cloudDeps ?? (await createRunpodCloudDeps({ paths }));
    return runCloudModel(
      modelName,
      inputPath,
      {
        params: options.params,
        outputDir: options.outputDir,
        signal: options.signal,
        onLog: options.onLog,
        visualize: options.visualize,
        cloud: options.cloud,
        onProgress: options.onProgress,
      },
      { ...deps, paths },
    );
  }
  if (options.cloud || options.cloudDeps) {
    throw runFailure("CLOUD_OPTIONS_WITHOUT_CLOUD", "Cloud options were given for a local run.", "Add --compute runpod, or remove the cloud options.");
  }

  // Captured and validated before any await or allocation.
  const expectations = captureExpectations(options);

  // --- Step 1: load and validate manifest. No run directory yet: a failure here rejects. ---
  const manifest = listAvailableModels().find((entry) => entry.name === modelName);
  if (!manifest) {
    throw runFailure("UNKNOWN_MODEL", `Unknown model "${modelName}".`, "Run `moldesk list` to see available models.");
  }

  // --- Step 2: resolve a ready installation. ---
  const allInstalled = listInstalledModels(paths).filter((record) => record.model === modelName);
  const candidates = options.runtime ? allInstalled.filter((record) => record.runtime.kind === options.runtime) : allInstalled;
  if (candidates.length === 0) {
    throw runFailure(
      "MODEL_NOT_INSTALLED",
      options.runtime
        ? `${modelName} is not installed for the "${options.runtime}" runtime.`
        : `${modelName} is not installed.`,
      `Run \`moldesk install ${modelName}\`.`,
    );
  }
  if (!options.runtime && candidates.length > 1) {
    throw runFailure(
      "RUN_RUNTIME_SELECTION_REQUIRED",
      `${modelName} has ${candidates.length} installed runtime variants.`,
      "Pass --runtime python|docker to select one.",
    );
  }
  const installed = candidates[0];
  if (installed.runtime.kind !== "python" || !installed.runtime.python) {
    throw runFailure(
      "RUNTIME_EXECUTION_UNSUPPORTED",
      `Running ${modelName} via the "${installed.runtime.kind}" runtime is not yet supported.`,
      "Install and run a Python-runtime variant of this model instead.",
    );
  }

  if (expectations.expectedInstallation) {
    const expected = expectations.expectedInstallation;
    if (
      installed.installationId !== expected.installationId ||
      digest(manifest) !== expected.manifestSha256 ||
      installed.runtime.fingerprint !== expected.runtimeFingerprint ||
      installed.environmentFingerprint !== expected.environmentFingerprint
    ) {
      throw runFailure(
        "RUN_INSTALLATION_CHANGED",
        `The installed ${modelName} environment differs from the approved installation.`,
        "Plan and approve the work again against the current installation.",
      );
    }
  }

  // --- Step 3: validate input and params. Still no run directory: failures here reject. ---
  const adapter = getAdapter(modelName);
  if (!adapter) {
    throw runFailure("ADAPTER_NOT_FOUND", `No adapter is registered for ${modelName}.`, "Repair the registry installation.");
  }
  const resolvedInputPath = path.resolve(inputPath);
  if (expectations.expectedCompanionInputs) {
    await checkCompanionGuard(adapter, resolvedInputPath, expectations.expectedCompanionInputs);
  } else {
    await adapter.validateInput(resolvedInputPath);
  }

  const { effectiveParams } = prepareRunParams(adapter, manifest.name, { runtime: installed.runtime }, options.params);

  // --- Step 4: allocate run ID and directory. From here on, every outcome resolves. ---
  const dirs = allocateRunDirectory(paths);
  const { runDirPath, outputDir } = dirs;

  // --- Steps 5-6: snapshot inputs and write the initial record. ---
  const snapshot = await createRunSnapshot({
    dirs,
    manifest,
    adapter,
    runtime: installed.runtime.kind,
    installationFingerprint: installed.runtime.fingerprint,
    resolvedInputPath,
    suppliedParams: options.params ?? {},
    effectiveParams,
    signal: options.signal,
    expectedInput: expectations.expectedInput,
    ...(expectations.expectedCompanionInputs ? { expectedCompanionInputs: expectations.expectedCompanionInputs } : {}),
  });
  if (!snapshot.ok) return { status: snapshot.record.status as RunModelResult["status"], record: snapshot.record };
  const { record, startedAt, storedInputPath, companionInputs } = snapshot;

  const runContext: RunContext = {
    manifestName: manifest.name,
    inputPath: storedInputPath,
    outputDir,
    modelDir: installed.installDir,
    assetsDir: path.join(installed.installDir, "assets"),
    params: effectiveParams,
    runtimeExecutable: installed.runtime.python.executable,
    platform: installed.runtime.python.platform,
    ...(companionInputs.length > 0 ? { companionInputs } : {}),
  };

  const cancelled = (): MoldeskError =>
    runFailure("RUN_CANCELLED", "Run was cancelled.", "Start a new run when ready.");

  try {
    // The caller (e.g. a workflow journal) links the child before any command or provider work. A throw
    // here is finalized below like any other failure, so the record never stays "preparing".
    options.onRunCreated?.(record.id);
    if (options.signal?.aborted) throw cancelled();

    // --- Step 7: build the structured command. ---
    const commandSpec = await adapter.command(runContext);
    if (options.signal?.aborted) throw cancelled();
    record.command = {
      executable: commandSpec.executable,
      args: commandSpec.args,
      cwd: runDirPath,
      ...(commandSpec.env ? { env: redactEnv(commandSpec.env) } : {}),
    };

    // --- Step 8: execute. Rewritten to "running" with a real pid the instant the process spawns. ---
    const provider = options.runtimeProvider ?? new PythonRuntimeProvider();
    const execution = await provider.execute({
      executable: commandSpec.executable,
      args: commandSpec.args,
      cwd: runDirPath,
      env: commandSpec.env,
      signal: options.signal,
      onSpawn: (pid) => {
        record.status = "running";
        record.process = { pid };
        writeRunRecord(runDirPath, record);
      },
      // --- Step 9: live log tee for the CLI; the provider itself persists stdout.log/stderr.log. ---
      onStdout: (chunk) => options.onLog?.("stdout", chunk),
      onStderr: (chunk) => options.onLog?.("stderr", chunk),
    });
    record.logs = { stdout: execution.stdoutPath, stderr: execution.stderrPath };
    // `execution.pid` is optional per `ExecutionResult`; fall back to the pid already
    // captured via `onSpawn` rather than letting a provider that omits it erase the record.
    record.process = { pid: execution.pid ?? record.process?.pid, exitCode: execution.exitCode, signal: execution.signal };

    // --- Step 11: exit-code precedence — cancelled, then nonzero exit, then "exit 0 isn't sufficient". ---
    if (execution.cancelled) {
      record.status = "cancelled";
      record.error = { code: "RUN_CANCELLED", message: "Run was cancelled." };
    } else if (execution.exitCode !== 0) {
      record.status = "failed";
      record.error = {
        code: "RUN_EXECUTION_FAILED",
        message: `${modelName} exited with code ${execution.exitCode}.`,
      };
    } else {
      // --- Step 12: checksum + size each output. ---
      record.outputs = await collectRunOutputs(adapter, runContext);
      record.status = "succeeded";
    }
  } catch (error) {
    record.status = options.signal?.aborted ? "cancelled" : "failed";
    record.error = toErrorInfo(error, "RUN_EXECUTION_FAILED");
  }

  return finalizeRun({
    adapter,
    context: runContext,
    runDirPath,
    record,
    startedAt,
    signal: options.signal,
    visualize: options.visualize,
    outputDir: options.outputDir,
  });
}
