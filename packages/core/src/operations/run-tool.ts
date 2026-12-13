/**
 * Generic tool runner. Contains no knowledge of any operation, model, dependency or format other
 * than what the registered definition and contract declare. It validates, verifies, executes once
 * inside a confined workspace and returns fully verified outputs; it never writes workflow rows.
 */
import fs from "node:fs";
import path from "node:path";
import { isWithinRoot, getMoldeskPaths, type MoldeskPaths } from "@moldesk/runtime";
import {
  OPERATION_DANGEROUS_KEYS,
  isOperationPlainObject,
  normalizeProteinSequence,
  validateOperationPlainData,
} from "@moldesk/adapters";
import type { OperationJsonValue, OperationValueDescriptor, ToolOperationContract } from "@moldesk/adapters";
import { REPORT_LIMITS } from "@moldesk/visualizer";
import { MoldeskError } from "../errors.js";
import { readOperationArtifact, verifyOperationArtifact, type OperationFileIdentity } from "./artifacts.js";
import { compareStrings, deepFreeze } from "./data.js";
import { validateProvidedOperationParameters } from "./parameters.js";
import type {
  ToolBoundInput,
  ToolDefinition,
  ToolIntegrationIdentity,
  ToolLogger,
  ToolProducedGroup,
  ToolVerifiedDependency,
} from "./tool-definition.js";
import { toolDependencyMissing } from "./tool-dependencies.js";
import { buildToolIntegrationIdentity, canonicalToolSha256 } from "./tool-identity.js";
import { declaredDependencyIds, unknownToolOperation, type ToolRegistry } from "./tool-registry.js";
import { validateToolReport } from "./tool-report.js";
import { createToolWorkspace, ensureToolDirectory, type ToolWorkspaceInput } from "./tool-workspace.js";

export const TOOL_DEFAULT_TIMEOUT_MS = 120_000;
export const TOOL_MIN_TIMEOUT_MS = 1_000;
export const TOOL_MAX_TIMEOUT_MS = 3_600_000;
export const TOOL_MAX_INLINE_BYTES = 1024 * 1024;
export const TOOL_MAX_OUTPUT_FILES = 1024;
export const TOOL_MAX_OUTPUT_BYTES = 128 * 1024 * 1024;
const LOG_LIMIT_BYTES = 4 * 1024 * 1024;
/** How long an integration that ignores abort is given to settle before the runner gives up. */
const ABORT_GRACE_MS = 5_000;

export type ToolOperationInput =
  | (OperationFileIdentity & { readonly root: string })
  | { readonly value: OperationJsonValue };

export interface RunToolOperationOptions {
  readonly workspace: { readonly root: string; readonly directory: string };
  readonly paths?: MoldeskPaths;
  readonly params?: Readonly<Record<string, string>>;
  readonly expectedIdentity?: ToolIntegrationIdentity;
  readonly signal?: AbortSignal;
  readonly logger?: ToolLogger;
  readonly timeoutMs?: number;
  /**
   * Re-materialize a previously cached result through the integration's `materializeCacheHit`
   * instead of executing it. The caller has already verified the cached files.
   */
  readonly cacheHit?: { readonly outputs: Readonly<Record<string, readonly { readonly path: string }[]>> };
  /** Trusted per-dependency API options (never workflow parameters). */
  readonly dependencyOptions?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

export interface RunToolOperationDeps {
  readonly registry?: ToolRegistry;
}

export interface ToolOperationArtifact extends OperationFileIdentity {
  readonly id: string;
  /** Lowercase dotted extension. */
  readonly format: string;
  /** POSIX path relative to the tool's `work` directory. */
  readonly relativePath: string;
}

export interface ToolOperationGroup {
  readonly id: string;
  readonly key: Readonly<Record<string, string | number>>;
  readonly members: readonly { readonly role: string; readonly artifact: ToolOperationArtifact }[];
}

export interface RunToolOperationResult {
  readonly operationId: string;
  readonly identity: ToolIntegrationIdentity;
  readonly suppliedParameters: Readonly<Record<string, string>>;
  readonly effectiveParameters: Readonly<Record<string, string | number | boolean>>;
  readonly inputs: Readonly<Record<string, { readonly sha256: string; readonly sizeBytes: number; readonly format?: string }>>;
  readonly outputs: Readonly<Record<string, readonly ToolOperationArtifact[]>>;
  readonly groups: readonly ToolOperationGroup[];
  readonly logs: { readonly stdout?: string; readonly stderr?: string };
  readonly provenance: {
    readonly status: "succeeded";
    readonly startedAt: string;
    readonly finishedAt: string;
    readonly durationMs: number;
    readonly workDirectory: string;
  };
}

type Phase = "start" | "inputs" | "parameters" | "dependencies" | "workspace" | "execute" | "outputs";

function toolError(
  code: string,
  message: string,
  operationId: string,
  phase: Phase,
  remediation: string,
  extra?: Record<string, unknown>,
  cause?: unknown,
): MoldeskError {
  return new MoldeskError({ code, message, remediation, cause, details: { operationId, phase, ...(extra ?? {}) } });
}

function cancelled(operationId: string, phase: Phase): MoldeskError {
  return toolError("TOOL_CANCELLED", "The tool operation was cancelled.", operationId, phase, "Retry when ready.");
}

function checkSignal(signal: AbortSignal | undefined, operationId: string, phase: Phase): void {
  if (signal?.aborted) throw cancelled(operationId, phase);
}

function extensionOf(file: string): string {
  return path.extname(file).toLowerCase();
}

/** Copy caller data without invoking accessors; rejects hostile shapes. */
function captureStringMap(value: unknown, label: string, operationId: string): Record<string, string> {
  const issues = validateOperationPlainData(value, label);
  if (issues.length > 0 || !isOperationPlainObject(value)) {
    throw toolError("INVALID_TOOL_PARAMS", `${label} is not plain data: ${issues[0] ?? "must be a plain object"}.`, operationId, "parameters", "Pass a plain string map.");
  }
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const key of Object.keys(value)) {
    if (typeof value[key] !== "string") {
      throw toolError("INVALID_TOOL_PARAMS", `Parameter "${key}" must be a string.`, operationId, "parameters", "Quote numbers and booleans.");
    }
    out[key] = value[key] as string;
  }
  return out;
}

interface PreparedInput {
  readonly bound: ToolBoundInput;
  readonly identity?: OperationFileIdentity & { root: string };
  readonly summary: { sha256: string; sizeBytes: number; format?: string };
}

async function prepareInputs(
  contract: ToolOperationContract,
  rawInputs: unknown,
  signal: AbortSignal,
): Promise<Map<string, PreparedInput>> {
  const id = contract.id;
  const bad = (message: string): never => {
    throw toolError("INVALID_TOOL_INPUT", message, id, "inputs", "Pass exactly the inputs the operation contract declares.");
  };
  const issues = validateOperationPlainData(rawInputs, "inputs");
  if (issues.length > 0 || !isOperationPlainObject(rawInputs)) return bad(`Inputs are not plain data: ${issues[0] ?? "must be a plain object"}.`);
  const declared = new Map(contract.inputs.map((input) => [input.name, input]));
  for (const name of Object.keys(rawInputs)) {
    if (OPERATION_DANGEROUS_KEYS.includes(name) || !declared.has(name)) bad(`Unknown input "${name}".`);
  }
  const prepared = new Map<string, PreparedInput>();
  for (const input of contract.inputs) {
    const raw = rawInputs[input.name];
    if (raw === undefined) {
      if (input.required) bad(`Missing required input "${input.name}".`);
      continue;
    }
    if (!isOperationPlainObject(raw)) return bad(`Input "${input.name}" must be an object.`);
    const descriptor: OperationValueDescriptor = input.value;
    if (descriptor.kind === "value") {
      if (!("value" in raw) || "path" in raw) return bad(`Input "${input.name}" must be an inline value, not a file.`);
      let value = raw.value as OperationJsonValue;
      if (descriptor.semantic === "protein_sequence") {
        try {
          value = normalizeProteinSequence(value);
        } catch (error) {
          return bad(`Input "${input.name}": ${(error as Error).message}`);
        }
      } else {
        const dataIssues = validateOperationPlainData(value, `input "${input.name}"`);
        if (dataIssues.length > 0) return bad(dataIssues[0]!);
      }
      const bytes = Buffer.byteLength(JSON.stringify(value), "utf8");
      if (bytes > TOOL_MAX_INLINE_BYTES) return bad(`Inline input "${input.name}" exceeds ${TOOL_MAX_INLINE_BYTES} bytes.`);
      prepared.set(input.name, {
        bound: { kind: "value", descriptor, value },
        summary: { sha256: canonicalToolSha256(value), sizeBytes: bytes },
      });
      continue;
    }
    if ("value" in raw || typeof raw.path !== "string" || typeof raw.root !== "string") {
      return bad(`Input "${input.name}" must be a verified file identity with path, root, sha256 and sizeBytes.`);
    }
    const identity = { path: raw.path, root: raw.root, sha256: raw.sha256 as string, sizeBytes: raw.sizeBytes as number };
    const format = extensionOf(identity.path);
    if (!descriptor.formats.includes(format)) {
      return bad(`Input "${input.name}" has extension "${format}"; expected one of ${descriptor.formats.join(", ")}.`);
    }
    try {
      await verifyOperationArtifact(identity, { root: identity.root, maxBytes: REPORT_LIMITS.maxResourceBytes, signal });
    } catch (error) {
      if (error instanceof MoldeskError && error.code === "OPERATION_CANCELLED") throw cancelled(id, "inputs");
      throw toolError(
        "INVALID_TOOL_INPUT",
        `Input "${input.name}" failed verification: ${(error as Error).message}`,
        id,
        "inputs",
        "Pass an unchanged regular file inside its managed root.",
        undefined,
        error,
      );
    }
    if (descriptor.containsProtein === true) {
      const { readStructureInput } = await import("../analysis/structure-input.js");
      const { parseStructure } = await import("../analysis/molstar-model.js");
      let hasProtein = false;
      try {
        const parsed = await parseStructure(readStructureInput(identity.path));
        hasProtein = parsed.chains.some((chain) => chain.residues.some((residue) => residue.kind === "protein"));
      } catch (error) {
        return bad(`Input "${input.name}" is not a readable structure: ${(error as Error).message}`);
      }
      if (!hasProtein) return bad(`Input "${input.name}" contains no protein chain.`);
    }
    prepared.set(input.name, {
      bound: { kind: "file", descriptor, artifact: Object.freeze({ ...identity }) },
      identity,
      summary: { sha256: identity.sha256, sizeBytes: identity.sizeBytes, format },
    });
  }
  return prepared;
}

async function resolveDependencies(
  contract: ToolOperationContract,
  registry: ToolRegistry,
  paths: MoldeskPaths,
  signal: AbortSignal,
  options: RunToolOperationOptions,
): Promise<ToolVerifiedDependency[]> {
  const out: ToolVerifiedDependency[] = [];
  for (const dependencyId of declaredDependencyIds(contract)) {
    checkSignal(signal, contract.id, "dependencies");
    const resolver = registry.dependencyResolver(dependencyId);
    if (!resolver) {
      throw toolError(
        "TOOL_DEPENDENCY_MISSING",
        `No resolver is registered for dependency "${dependencyId}".`,
        contract.id,
        "dependencies",
        "Register the dependency resolver in the tool catalog.",
        { dependency: dependencyId },
      );
    }
    const context = {
      paths,
      signal,
      ...(options.dependencyOptions?.[dependencyId] ? { options: options.dependencyOptions[dependencyId]! } : {}),
    };
    const expected = options.expectedIdentity?.dependencies.find((dep) => dep.id === dependencyId);
    try {
      out.push(expected ? await resolver.verify(expected, context) : await resolver.resolve(context));
    } catch (error) {
      if (error instanceof MoldeskError && (error.code === "TOOL_DEPENDENCY_MISSING" || error.code === "TOOL_DEPENDENCY_CHANGED")) {
        throw toolError(error.code, error.message, contract.id, "dependencies", error.remediation ?? "Repair the dependency.", { dependency: dependencyId, ...(error.details ?? {}) }, error);
      }
      if (error instanceof MoldeskError && error.code === "OPERATION_CANCELLED") throw cancelled(contract.id, "dependencies");
      throw toolDependencyMissing(
        dependencyId,
        `Dependency "${dependencyId}" is unavailable: ${(error as Error).message}`,
        "Install or repair the dependency, then retry.",
        { operationId: contract.id, phase: "dependencies" },
      );
    }
  }
  return out;
}

interface RelativeFile {
  readonly relative: string;
  readonly absolute: string;
}

function locateProduced(workRoot: string, produced: string, operationId: string, output: string): RelativeFile {
  const bad = (reason: string): never => {
    throw toolError("TOOL_OUTPUT_INVALID", `Output "${output}" ${reason}: ${produced}`, operationId, "outputs", "Integrations may only return files they created in the tool workspace.");
  };
  if (typeof produced !== "string" || produced.length === 0 || produced.includes("\0") || produced.includes("\\")) return bad("has an invalid path");
  const absolute = path.isAbsolute(produced) ? path.resolve(produced) : path.resolve(workRoot, ...produced.split("/"));
  if (!path.isAbsolute(produced) && produced.split("/").some((part) => part === ".." || part === "." || part === "")) return bad("has an unsafe relative path");
  if (!isWithinRoot(workRoot, absolute) || absolute === workRoot) return bad("is outside the tool workspace");
  return { relative: path.relative(workRoot, absolute).split(path.sep).join("/"), absolute };
}

async function verifyOutputs(
  definition: ToolDefinition,
  produced: Awaited<ReturnType<ToolDefinition["execute"]>>,
  workRoot: string,
  signal: AbortSignal,
): Promise<{ outputs: Record<string, ToolOperationArtifact[]>; groups: ToolOperationGroup[] }> {
  const contract = definition.contract;
  const id = contract.id;
  const bad = (message: string): never => {
    throw toolError("TOOL_OUTPUT_INVALID", message, id, "outputs", "Fix the integration so every declared output collection is produced correctly.");
  };
  if (!isOperationPlainObject(produced.outputs)) return bad("Integration returned no outputs object.");
  const declared = new Map(contract.outputs.map((output) => [output.name, output]));
  for (const name of Object.keys(produced.outputs)) {
    if (!declared.has(name)) bad(`Integration returned undeclared output "${name}".`);
  }
  const outputs: Record<string, ToolOperationArtifact[]> = {};
  const seenPaths = new Set<string>();
  let totalFiles = 0;
  let totalBytes = 0;
  const byRef = new Map<string, ToolOperationArtifact>();
  for (const output of contract.outputs) {
    const files = produced.outputs[output.name] ?? [];
    if (!Array.isArray(files)) return bad(`Output "${output.name}" must be an array of files.`);
    const descriptor = output.value;
    if (descriptor.kind !== "file") return bad(`Output "${output.name}" must be a file collection.`);
    const verified: ToolOperationArtifact[] = [];
    for (const file of files) {
      if (!isOperationPlainObject(file) || typeof file.path !== "string") return bad(`Output "${output.name}" has a malformed file entry.`);
      const located = locateProduced(workRoot, file.path, id, output.name);
      if (seenPaths.has(located.relative)) bad(`Output path returned more than once: ${located.relative}`);
      seenPaths.add(located.relative);
      const format = extensionOf(located.absolute);
      if (!descriptor.formats.includes(format)) bad(`Output "${output.name}" file ${located.relative} has extension "${format}"; expected ${descriptor.formats.join(", ")}.`);
      let identity: OperationFileIdentity;
      try {
        identity = await readOperationArtifact(located.absolute, { root: workRoot, maxBytes: REPORT_LIMITS.maxResourceBytes, signal });
      } catch (error) {
        if (error instanceof MoldeskError && error.code === "OPERATION_CANCELLED") throw cancelled(id, "outputs");
        throw toolError("TOOL_OUTPUT_INVALID", `Output "${output.name}" file ${located.relative} is invalid: ${(error as Error).message}`, id, "outputs", "Integrations must produce non-empty regular files inside the tool workspace.", undefined, error);
      }
      totalFiles += 1;
      totalBytes += identity.sizeBytes;
      if (totalFiles > TOOL_MAX_OUTPUT_FILES) bad(`Tool produced more than ${TOOL_MAX_OUTPUT_FILES} scientific files.`);
      if (totalBytes > TOOL_MAX_OUTPUT_BYTES) bad(`Tool output exceeds ${TOOL_MAX_OUTPUT_BYTES} bytes in total.`);
      const artifact: ToolOperationArtifact = { id: output.name, format, relativePath: located.relative, path: identity.path, sha256: identity.sha256, sizeBytes: identity.sizeBytes };
      verified.push(artifact);
      byRef.set(`${output.name}\0${located.relative}`, artifact);
    }
    if (verified.length < output.minItems) bad(`Output "${output.name}" has ${verified.length} file(s); at least ${output.minItems} required.`);
    if (output.maxItems !== undefined && verified.length > output.maxItems) bad(`Output "${output.name}" has ${verified.length} file(s); at most ${output.maxItems} allowed.`);
    verified.sort((a, b) => compareStrings(a.relativePath, b.relativePath));
    outputs[output.name] = verified;
  }
  const groups: ToolOperationGroup[] = [];
  const groupIds = new Set<string>();
  for (const group of (produced.groups ?? []) as readonly ToolProducedGroup[]) {
    if (!group || typeof group.id !== "string" || group.id.length === 0 || groupIds.has(group.id)) bad("Association groups need unique nonempty IDs.");
    groupIds.add(group.id);
    const roles = new Set<string>();
    const members = group.members.map((member) => {
      if (roles.has(member.role)) bad(`Group "${group.id}" repeats role "${member.role}".`);
      roles.add(member.role);
      const located = locateProduced(workRoot, member.output.path, id, member.output.name);
      const artifact = byRef.get(`${member.output.name}\0${located.relative}`);
      if (!artifact) return bad(`Group "${group.id}" references an unverified output ${member.output.name}:${located.relative}.`);
      return { role: member.role, artifact };
    });
    members.sort((a, b) => compareStrings(a.role, b.role));
    groups.push({ id: group.id, key: { ...group.key }, members });
  }
  groups.sort((a, b) => compareStrings(a.id, b.id));
  return { outputs, groups };
}

function createLogCapture(logger: ToolLogger | undefined): { log: ToolLogger; chunks: { stdout: string[]; stderr: string[] } } {
  const chunks = { stdout: [] as string[], stderr: [] as string[] };
  const sizes = { stdout: 0, stderr: 0 };
  return {
    chunks,
    log(stream, chunk) {
      if (sizes[stream] < LOG_LIMIT_BYTES) {
        chunks[stream].push(chunk);
        sizes[stream] += Buffer.byteLength(chunk);
      }
      try {
        logger?.(stream, chunk);
      } catch {
        /* a failing observer must not fail the tool */
      }
    },
  };
}

function writeLogs(attemptDir: string, chunks: { stdout: string[]; stderr: string[] }): { stdout?: string; stderr?: string } {
  const refs: { stdout?: string; stderr?: string } = {};
  try {
    const dir = path.join(attemptDir, "logs");
    ensureToolDirectory(attemptDir, dir);
    for (const stream of ["stdout", "stderr"] as const) {
      if (chunks[stream].length === 0) continue;
      const file = path.join(dir, `${stream}.log`);
      fs.writeFileSync(file, chunks[stream].join(""), { flag: "wx", mode: 0o600 });
      refs[stream] = file;
    }
  } catch {
    /* logs are diagnostics; never mask the primary result or error */
  }
  return refs;
}

export async function runToolOperation(
  operationId: string,
  inputs: Readonly<Record<string, ToolOperationInput>>,
  options: RunToolOperationOptions,
  deps: RunToolOperationDeps = {},
): Promise<RunToolOperationResult> {
  const callerSignal = options.signal;
  checkSignal(callerSignal, operationId, "start");
  const registry = deps.registry ?? (await import("./tools/catalog.js")).getDefaultToolRegistry();
  const definition = registry.get(operationId);
  if (!definition) throw unknownToolOperation(operationId);
  const contract = definition.contract;

  const timeoutMs = options.timeoutMs ?? TOOL_DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs < TOOL_MIN_TIMEOUT_MS || timeoutMs > TOOL_MAX_TIMEOUT_MS) {
    throw toolError("INVALID_TOOL_PARAMS", `timeoutMs must be between ${TOOL_MIN_TIMEOUT_MS} and ${TOOL_MAX_TIMEOUT_MS}.`, operationId, "start", "Use a supported timeout.");
  }
  const startedAtMs = Date.now();
  const controller = new AbortController();
  let timedOut = false;
  const onCallerAbort = (): void => controller.abort();
  callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const signal = controller.signal;
  const capture = createLogCapture(options.logger);
  const attemptDir = path.resolve(options.workspace.directory);
  let logs: { stdout?: string; stderr?: string } = {};

  const phaseError = (error: unknown, phase: Phase): MoldeskError => {
    if (error instanceof MoldeskError && /^(TOOL_|INVALID_TOOL_|UNKNOWN_TOOL_|WORKFLOW_)/.test(error.code)) {
      if (error.code === "TOOL_CANCELLED" && timedOut && !callerSignal?.aborted) {
        return toolError("TOOL_TIMED_OUT", `The tool operation exceeded its ${timeoutMs} ms deadline.`, operationId, phase, "Retry with a larger timeout.", { timeoutMs, logs });
      }
      return error;
    }
    if (timedOut && !callerSignal?.aborted) {
      return toolError("TOOL_TIMED_OUT", `The tool operation exceeded its ${timeoutMs} ms deadline.`, operationId, phase, "Retry with a larger timeout.", { timeoutMs, logs }, error);
    }
    if (callerSignal?.aborted || (error instanceof MoldeskError && error.code === "OPERATION_CANCELLED") || (error as Error)?.name === "AbortError") {
      return cancelled(operationId, phase);
    }
    return toolError(
      "TOOL_EXECUTION_FAILED",
      `Tool "${operationId}" failed${phase === "execute" ? "" : ` during ${phase}`}: ${(error as Error)?.message ?? String(error)}`,
      operationId,
      phase,
      "Inspect the preserved logs and the cause, then retry.",
      { logs, ...(error instanceof MoldeskError ? { causeCode: error.code } : {}) },
      error,
    );
  };

  let phase: Phase = "start";
  try {
    phase = "parameters";
    const supplied = captureStringMap(options.params ?? {}, "parameters", operationId);
    const validated = validateProvidedOperationParameters(contract, supplied);
    if (validated.errors.length > 0) {
      throw toolError("INVALID_TOOL_PARAMS", validated.errors[0]!.message, operationId, "parameters", "Fix the supplied parameters.", { errors: validated.errors });
    }
    if (validated.unresolved.length > 0) {
      throw toolError("INVALID_TOOL_PARAMS", `Parameters could not be resolved statically: ${validated.unresolved.join(", ")}.`, operationId, "parameters", "Tools support static defaults only.");
    }
    const effective = deepFreeze({ ...validated.staticValues }) as Record<string, string | number | boolean>;

    phase = "inputs";
    const prepared = await prepareInputs(contract, inputs, signal);

    phase = "dependencies";
    const paths = options.paths ?? getMoldeskPaths();
    const verifiedDeps = await resolveDependencies(contract, registry, paths, signal, options);
    const identity = buildToolIntegrationIdentity({
      contract,
      implementationVersion: definition.implementationVersion,
      reportDataSchema: definition.reportDataSchema,
      dependencies: verifiedDeps.map((dep) => dep.identity),
    });
    if (options.expectedIdentity) {
      const expected = options.expectedIdentity;
      if (canonicalToolSha256(expected) !== canonicalToolSha256(identity)) {
        const dependenciesOnly = canonicalToolSha256({ ...expected, dependencies: [] }) === canonicalToolSha256({ ...identity, dependencies: [] });
        throw toolError(
          dependenciesOnly ? "TOOL_DEPENDENCY_CHANGED" : "TOOL_IMPLEMENTATION_CHANGED",
          dependenciesOnly
            ? `A dependency of "${operationId}" changed after planning.`
            : `The implementation of "${operationId}" changed after planning.`,
          operationId,
          "dependencies",
          "Plan and approve the workflow again.",
        );
      }
    }

    phase = "workspace";
    const attemptRoot = path.resolve(options.workspace.root);
    ensureToolDirectory(attemptRoot, attemptDir);
    const workDir = path.join(attemptDir, "work");
    ensureToolDirectory(attemptRoot, workDir);
    const fileInputs = new Map<string, ToolWorkspaceInput>();
    for (const [name, input] of prepared) if (input.identity) fileInputs.set(name, input.identity);
    const workspace = createToolWorkspace({ root: workDir, inputs: fileInputs, signal });

    checkSignal(signal, operationId, "workspace");
    phase = "execute";
    if (options.cacheHit && !definition.materializeCacheHit) {
      throw toolError("TOOL_EXECUTION_FAILED", `Tool "${operationId}" cannot materialize cached results.`, operationId, "execute", "Recompute the step.");
    }
    const runContext = {
      operationId,
      inputs: deepFreeze(Object.fromEntries([...prepared].map(([name, input]) => [name, input.bound]))) as Readonly<Record<string, ToolBoundInput>>,
      parameters: effective,
      suppliedParameters: Object.freeze({ ...supplied }),
      dependencies: Object.freeze(Object.fromEntries(verifiedDeps.map((dep) => [dep.identity.id, dep]))),
      paths,
      workspace,
      signal,
      deadline: startedAtMs + timeoutMs,
      log: capture.log,
    };
    const execution = options.cacheHit
      ? definition.materializeCacheHit!({ ...runContext, cachedOutputs: options.cacheHit.outputs })
      : definition.execute(runContext);
    execution.catch(() => undefined);
    const aborted = new Promise<never>((_, reject) => {
      const reject_ = (): void => {
        setTimeout(() => reject(timedOut && !callerSignal?.aborted ? cancelled(operationId, "execute") : cancelled(operationId, "execute")), ABORT_GRACE_MS).unref();
      };
      if (signal.aborted) reject_();
      else signal.addEventListener("abort", reject_, { once: true });
    });
    aborted.catch(() => undefined);
    const produced = await Promise.race([execution, aborted]);
    checkSignal(signal, operationId, "execute");

    phase = "outputs";
    for (const input of prepared.values()) {
      if (input.identity) {
        await verifyOperationArtifact(input.identity, { root: input.identity.root, maxBytes: REPORT_LIMITS.maxResourceBytes, signal }).catch((error: unknown) => {
          throw toolError("INVALID_TOOL_INPUT", `An input changed during execution: ${(error as Error).message}`, operationId, "outputs", "Do not accept a result computed from altered inputs.", undefined, error);
        });
      }
    }
    const verified = await verifyOutputs(definition, produced, workDir, signal);
    if (definition.reportDataSchema) {
      for (const artifact of verified.outputs["report"] ?? []) {
        if (artifact.format !== ".json") continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(fs.readFileSync(artifact.path, "utf8"));
        } catch (error) {
          throw toolError("TOOL_OUTPUT_INVALID", `Report is not valid JSON: ${(error as Error).message}`, operationId, "outputs", "Fix the integration report output.", undefined, error);
        }
        // A declared report schema requires the full ToolReport envelope (kind included) and the
        // tool-specific data; neither a missing kind nor a malformed envelope is accepted.
        const issues = validateToolReport(parsed, definition.reportDataSchema);
        if (issues.length > 0) {
          throw toolError("TOOL_OUTPUT_INVALID", `Report does not match the tool report format: ${issues[0]}`, operationId, "outputs", "Fix the integration report output.", { issues });
        }
      }
    }
    checkSignal(signal, operationId, "outputs");
    logs = writeLogs(attemptDir, capture.chunks);
    const finishedAtMs = Date.now();
    return deepFreeze({
      operationId,
      identity,
      suppliedParameters: { ...supplied },
      effectiveParameters: { ...effective },
      inputs: Object.fromEntries([...prepared].map(([name, input]) => [name, { ...input.summary }])),
      outputs: verified.outputs,
      groups: verified.groups,
      logs,
      provenance: {
        status: "succeeded" as const,
        startedAt: new Date(startedAtMs).toISOString(),
        finishedAt: new Date(finishedAtMs).toISOString(),
        durationMs: finishedAtMs - startedAtMs,
        workDirectory: workDir,
      },
    });
  } catch (error) {
    controller.abort();
    logs = writeLogs(attemptDir, capture.chunks);
    throw phaseError(error, phase);
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", onCallerAbort);
  }
}
