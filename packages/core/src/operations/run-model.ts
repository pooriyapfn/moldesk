/**
 * Generic native model runner. It executes any correctly registered native model contract through
 * the existing `runModel`, then verifies the child record and every declared output collection.
 * It contains no model-specific knowledge: input preparation, scientific association and file
 * naming belong to adapters; path/hash/confinement checks belong here.
 */
import path from "node:path";
import { isWithinRoot } from "@moldesk/runtime";
import { getAdapter, validateOperationPlainData } from "@moldesk/adapters";
import type {
  CollectedOutput,
  ModelAdapterDefinition,
  ModelOperationContract,
  ModelOutputGroup,
} from "@moldesk/adapters";
import { OPERATION_DANGEROUS_KEYS, OPERATION_SAFE_IDENTIFIER, isOperationPlainObject } from "@moldesk/adapters";
import { getMoldeskPaths, runDir, type MoldeskPaths, type RuntimeProvider } from "@moldesk/runtime";
import { MoldeskError } from "../errors.js";
import {
  runModel,
  type RunCompanionExpectation,
  type RunModelInstallationIdentity,
  type RunModelResult,
  type RunRecord,
} from "../run.js";
import {
  readOperationArtifact,
  verifyOperationArtifact,
  type OperationFileIdentity,
} from "./artifacts.js";
import { compareStrings, deepFreeze } from "./data.js";
import { operationContractFingerprint } from "./fingerprint.js";
import { getOperationContract, type OperationRegistry } from "./registry.js";
import { validateOperationContract } from "./validation.js";

export type { OperationFileIdentity };

export interface ModelOperationInput extends OperationFileIdentity {
  readonly root: string;
}

export interface ModelOperationArtifact extends OperationFileIdentity {
  /** The declared output collection this file belongs to. */
  readonly id: string;
  /** Lowercase dotted extension, e.g. `.cif`. */
  readonly format: string;
}

export interface ResolvedModelOutputGroup {
  readonly id: string;
  readonly key: Readonly<Record<string, string | number>>;
  readonly members: readonly {
    readonly role: string;
    readonly artifact: ModelOperationArtifact;
  }[];
}

export interface RunModelOperationOptions {
  paths?: MoldeskPaths;
  params?: Record<string, string>;
  expectedInstallation?: RunModelInstallationIdentity;
  /**
   * Frozen companion set bound to this run. Omission keeps ordinary discovery (direct callers);
   * workflows always pass a concrete set, including `[]`. Each file must live under the input's own
   * managed root; the child's recorded companions are re-verified before any output is accepted.
   */
  companionInputs?: readonly RunCompanionExpectation[];
  signal?: AbortSignal;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => void;
  runtimeProvider?: RuntimeProvider;
  onRunCreated?: (runId: string) => void;
}

export interface RunModelOperationDeps {
  registry?: OperationRegistry;
  runModel?: typeof runModel;
  getAdapter?: (modelName: string) => ModelAdapterDefinition | undefined;
}

export interface RunModelOperationResult {
  readonly contractId: string;
  readonly contractSha256: string;
  readonly childRunId: string;
  readonly record: RunRecord;
  readonly outputs: Readonly<Record<string, readonly ModelOperationArtifact[]>>;
  readonly groups: readonly ResolvedModelOutputGroup[];
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

function operationError(code: string, message: string, remediation: string, details?: Record<string, unknown>): MoldeskError {
  return new MoldeskError({ code, message, remediation, details });
}

function cancelledError(childRunId?: string): MoldeskError {
  return operationError(
    "OPERATION_CANCELLED",
    childRunId ? `The model operation was cancelled (child run ${childRunId}).` : "The model operation was cancelled.",
    "Retry when ready.",
    childRunId ? { childRunId } : undefined,
  );
}

function invalidContract(message: string, details?: Record<string, unknown>): MoldeskError {
  return operationError(
    "INVALID_OPERATION_CONTRACT",
    message,
    "Fix the registered manifest, adapter metadata and adapter lookup so they describe one integration.",
    details,
  );
}

function invalidInput(message: string): MoldeskError {
  return operationError("INVALID_OPERATION_INPUT", message, "Pass a verified file identity: path, root, lowercase SHA-256 and positive size.");
}

function key(id: string, file: string): string {
  return `${id}\0${path.normalize(file)}`;
}

function toPosix(relative: string): string {
  return relative.split(path.sep).join("/");
}

/** Run one native model operation through the generic path. Rejects on any operation failure. */
export async function runModelOperation(
  operationId: string,
  input: ModelOperationInput,
  options: RunModelOperationOptions = {},
  deps: RunModelOperationDeps = {},
): Promise<RunModelOperationResult> {
  const signal = options.signal;
  // 1. Cancellation before anything is written or launched; exact-ID contract resolution.
  if (signal?.aborted) throw cancelledError();
  const contract = deps.registry ? deps.registry.get(operationId) : getOperationContract(operationId);
  if (contract === undefined) {
    throw operationError("UNKNOWN_OPERATION", `Unknown operation "${operationId}".`, "Use a registered native model operation ID.");
  }
  if (contract.kind !== "model") {
    throw operationError("OPERATION_NOT_MODEL", `Operation "${operationId}" is not a native model operation.`, "Use a native model operation ID.");
  }
  const model: ModelOperationContract = contract;
  const diagnostics = validateOperationContract(contract);
  if (diagnostics.length > 0) throw invalidContract(`Operation contract "${operationId}" is invalid: ${diagnostics[0]}`, { diagnostics });

  // 2. Native file-input shape.
  const primary = contract.inputs.length === 1 ? contract.inputs[0]! : undefined;
  if (!primary || primary.name !== "input" || primary.value.kind !== "file") {
    throw invalidContract(`Operation "${operationId}" must declare exactly one file input named "input".`);
  }
  if (contract.execution.backend !== "local" || contract.execution.runner !== "runModel" || contract.execution.runtime !== "python") {
    throw invalidContract(`Operation "${operationId}" must run locally through runModel on the python runtime.`);
  }

  // 3. Adapter must describe the same integration as the contract.
  const modelName = contract.model.name;
  const adapter = (deps.getAdapter ?? getAdapter)(modelName);
  if (adapter === undefined) throw invalidContract(`No adapter is registered for model "${modelName}".`);
  if (adapter.modelName !== modelName || adapter.operation?.id !== contract.id) {
    throw invalidContract(`Adapter "${adapter.modelName}" does not match operation "${contract.id}".`);
  }
  const declared = adapter.operation.outputs.map((output) => output.id).sort(compareStrings).join(",");
  const registered = contract.outputs.map((output) => output.name).sort(compareStrings).join(",");
  if (declared !== registered) throw invalidContract(`Adapter outputs for "${modelName}" disagree with the registered contract.`);

  // 4. Request shape.
  if (typeof input !== "object" || input === null) throw invalidInput("input must be an object.");
  if (typeof input.root !== "string" || input.root.length === 0 || !path.isAbsolute(input.root)) throw invalidInput("input.root must be an absolute path.");
  if (typeof input.path !== "string" || input.path.length === 0 || !path.isAbsolute(input.path)) throw invalidInput("input.path must be an absolute path.");
  if (typeof input.sha256 !== "string" || !SHA256_PATTERN.test(input.sha256)) throw invalidInput("input.sha256 must be a lowercase 64-character hex digest.");
  if (typeof input.sizeBytes !== "number" || !Number.isSafeInteger(input.sizeBytes) || input.sizeBytes <= 0) {
    throw invalidInput("input.sizeBytes must be a positive safe integer.");
  }
  const extension = path.extname(input.path).toLowerCase();
  if (!primary.value.formats.includes(extension)) {
    throw invalidInput(`input must have one of the extensions ${primary.value.formats.join(", ")}; got "${extension}".`);
  }

  // 5. Never trust a caller's claim: re-verify the file.
  const submitted: OperationFileIdentity = Object.freeze({ path: input.path, sha256: input.sha256, sizeBytes: input.sizeBytes });
  try {
    await verifyOperationArtifact(submitted, { root: input.root, signal });
  } catch (error) {
    if (error instanceof MoldeskError && error.code === "OPERATION_CANCELLED") throw error;
    throw operationError(
      "OPERATION_INPUT_CHANGED",
      `The model input changed or is not a confined regular file: ${error instanceof Error ? error.message : String(error)}`,
      "Prepare and verify the input again, then retry.",
    );
  }

  // 6. Capture a copy of the parameters; runModel owns coercion, defaults and validation.
  const suppliedParams: Record<string, string> = {};
  if (options.params !== undefined) {
    if (!isOperationPlainObject(options.params)) throw invalidInput("params must be a plain object of strings.");
    for (const [name, value] of Object.entries(options.params)) {
      if (typeof value !== "string") throw invalidInput(`params.${name} must be a string.`);
      suppliedParams[name] = value;
    }
  }
  const expectedInstallation = options.expectedInstallation ? { ...options.expectedInstallation } : undefined;
  const paths = options.paths ?? getMoldeskPaths();
  let companions: RunCompanionExpectation[] | undefined;
  if (options.companionInputs !== undefined) {
    if (!Array.isArray(options.companionInputs)) throw invalidInput("companionInputs must be an array.");
    companions = options.companionInputs.map((entry, index) => {
      if (typeof entry !== "object" || entry === null) throw invalidInput(`companionInputs[${index}] must be an object.`);
      const copy = { ...entry };
      if (typeof copy.path !== "string" || typeof copy.root !== "string" || !path.isAbsolute(copy.path) || !path.isAbsolute(copy.root)) {
        throw invalidInput(`companionInputs[${index}] needs absolute path and root.`);
      }
      // Companions live inside the same managed input package as the primary job.
      if (path.resolve(copy.root) !== path.resolve(input.root) || !isWithinRoot(path.resolve(input.root), path.resolve(copy.path))) {
        throw invalidInput(`companionInputs[${index}] is outside the input's managed root.`);
      }
      return copy;
    });
    const adapterRefs = (await adapter.resolveCompanionInputs?.(submitted.path)) ?? [];
    const declaredIds = adapterRefs.map((ref) => ref.id).sort(compareStrings).join(",");
    const expectedIds = companions.map((entry) => entry.id).sort(compareStrings).join(",");
    if (declaredIds !== expectedIds) {
      throw operationError(
        "OPERATION_INPUT_CHANGED",
        "The model input's declared companions differ from the approved set.",
        "Plan and approve the workflow again.",
      );
    }
  }

  // 8. The child-run callback: validated, remembered, called synchronously, never swallowed.
  let childRunId: string | undefined;
  let notified = false;
  let callbackFailed = false;
  let callbackError: unknown;
  const notify = (runId: string): void => {
    if (typeof runId !== "string") {
      throw operationError("OPERATION_CHILD_RUN_INVALID", "The child run ID is not a string.", "Inspect the model runner.");
    }
    try {
      runDir(runId, { MOLDESK_HOME: paths.home });
    } catch {
      throw operationError("OPERATION_CHILD_RUN_INVALID", `The child run ID is not a valid managed run ID: ${JSON.stringify(runId)}.`, "Inspect the model runner.");
    }
    if (childRunId !== undefined && childRunId !== runId) {
      throw operationError(
        "OPERATION_CHILD_RUN_INVALID",
        `The runner reported two different child runs (${childRunId}, ${runId}).`,
        "Inspect the model runner.",
        { childRunId },
      );
    }
    childRunId = runId;
    if (notified) return;
    notified = true;
    options.onRunCreated?.(runId);
  };
  const onRunCreated = (runId: string): void => {
    try {
      notify(runId);
    } catch (error) {
      callbackFailed = true;
      callbackError = error;
      throw error;
    }
  };

  // 7. One runModel call. Cancellation is rechecked immediately before.
  if (signal?.aborted) throw cancelledError();
  let result: RunModelResult;
  try {
    result = await (deps.runModel ?? runModel)(modelName, submitted.path, {
      paths,
      runtime: "python",
      compute: "local",
      params: suppliedParams,
      expectedInput: { sha256: submitted.sha256, sizeBytes: submitted.sizeBytes },
      ...(companions ? { expectedCompanionInputs: companions } : {}),
      ...(expectedInstallation ? { expectedInstallation } : {}),
      signal,
      onLog: options.onLog,
      runtimeProvider: options.runtimeProvider,
      onRunCreated,
      visualize: false,
    });
  } catch (error) {
    // A failed callback is propagated unchanged (including `throw undefined`); otherwise the
    // pre-allocation rejection keeps its original code.
    if (callbackFailed) throw callbackError;
    if (error instanceof MoldeskError && error.code === "RUN_COMPANION_INPUT_CHANGED") {
      throw operationError("OPERATION_INPUT_CHANGED", error.message, "Plan and approve the workflow again.");
    }
    throw error;
  }
  if (callbackFailed) throw callbackError;

  const record = result?.record;
  const recordId: unknown = record?.id;
  if (typeof recordId !== "string") {
    throw operationError("OPERATION_CHILD_RUN_INVALID", "The model runner returned no child record ID.", "Inspect the model runner.");
  }
  // 10. A returned terminal result whose callback never fired (snapshot failure) is linked now, once.
  notify(recordId);
  const childId = recordId;
  const childInvalid = (message: string): MoldeskError =>
    operationError("OPERATION_CHILD_RUN_INVALID", `${message} (child run ${childId})`, "Inspect the child model run.", { childRunId: childId });

  // 11. Identity and status agreement.
  if (result.status !== record.status) throw childInvalid(`The returned status "${result.status}" disagrees with the child record status "${String(record.status)}".`);
  if (record.model !== modelName) throw childInvalid(`The child record is for model "${String(record.model)}", not "${modelName}".`);
  if (record.modelVersion !== contract.model.modelVersion || record.adapterVersion !== contract.model.adapterVersion) {
    throw childInvalid("The child record's model or adapter version disagrees with the operation contract.");
  }
  if (record.runtime !== "python") throw childInvalid(`The child record used the "${String(record.runtime)}" runtime, not python.`);
  if (record.compute !== undefined) throw childInvalid("The child record is a remote run; native operations are local only.");
  if (record.status !== "succeeded" && record.status !== "failed" && record.status !== "cancelled") {
    throw childInvalid(`The child record has a non-terminal status "${String(record.status)}".`);
  }

  // 12. Terminal outcomes.
  if (record.status === "cancelled" || signal?.aborted) throw cancelledError(childId);
  if (record.status === "failed" && record.error?.code === "RUN_COMPANION_INPUT_CHANGED") {
    throw operationError(
      "OPERATION_INPUT_CHANGED",
      `${record.error.message} (child run ${childId})`,
      "Plan and approve the workflow again.",
      { childRunId: childId },
    );
  }
  if (record.status === "failed") {
    throw operationError(
      "OPERATION_MODEL_FAILED",
      `${record.error?.message ?? `${modelName} failed.`} (child run ${childId})`,
      `Inspect child model run ${childId} for logs, then retry manually.`,
      { childRunId: childId, ...(record.error ? { childError: { code: record.error.code, message: record.error.message } } : {}) },
    );
  }

  try {
    return await verifyAndResolve();
  } catch (error) {
    if (error instanceof MoldeskError && error.code === "OPERATION_CANCELLED") throw cancelledError(childId);
    throw error;
  }

  async function verifyAndResolve(): Promise<RunModelOperationResult> {
    const outputInvalid = (message: string, extra?: Record<string, unknown>): MoldeskError =>
      operationError("OPERATION_OUTPUT_INVALID", `${message} (child run ${childId})`, "Inspect the child model run; do not trust its outputs.", {
        childRunId: childId,
        ...extra,
      });
    const translate = async <T>(work: Promise<T>, what: string): Promise<T> => {
      try {
        return await work;
      } catch (error) {
        if (error instanceof MoldeskError && error.code === "OPERATION_ARTIFACT_INVALID") throw outputInvalid(`${what}: ${error.message}`);
        throw error;
      }
    };

    // 13. Trusted roots derive from the child ID, never from the record's own paths.
    const childDir = runDir(childId, { MOLDESK_HOME: paths.home });
    const inputDir = path.join(childDir, "input");
    const outputDir = path.join(childDir, "output");

    // 14. Primary stored input.
    if (!Array.isArray(record.input)) throw childInvalid("The child record has no input list.");
    const primaries = record.input.filter((entry) => entry?.role === undefined || entry.role === "job");
    if (primaries.length !== 1) throw childInvalid(`The child record has ${primaries.length} primary inputs; exactly one is required.`);
    const stored = primaries[0]!;
    if (typeof stored.storedPath !== "string" || typeof stored.sha256 !== "string") throw childInvalid("The child record's primary input is malformed.");
    if (stored.sha256 !== submitted.sha256) throw childInvalid("The child record's primary input hash differs from the submitted input.");
    let storedIdentity: OperationFileIdentity;
    try {
      storedIdentity = await readOperationArtifact(path.resolve(stored.storedPath), { root: inputDir, signal });
    } catch (error) {
      if (error instanceof MoldeskError && error.code === "OPERATION_ARTIFACT_INVALID") {
        throw childInvalid(`The stored primary input is not a confined regular file: ${error.message}`);
      }
      throw error;
    }
    if (storedIdentity.sha256 !== submitted.sha256 || storedIdentity.sizeBytes !== submitted.sizeBytes) {
      throw childInvalid("The stored primary input does not match the submitted identity.");
    }
    if (companions) {
      const stagedEntries = record.input.filter((entry) => entry?.role !== undefined && entry.role !== "job");
      const recordedIds = stagedEntries.map((entry) => entry.role as string).sort(compareStrings);
      if (new Set(recordedIds).size !== recordedIds.length || recordedIds.join(",") !== companions.map((c) => c.id).sort(compareStrings).join(",")) {
        throw childInvalid("The child record's companion inputs differ from the approved set.");
      }
      for (const expected of companions) {
        const entry = stagedEntries.find((candidate) => candidate.role === expected.id)!;
        if (typeof entry.storedPath !== "string" || entry.sha256 !== expected.sha256) {
          throw childInvalid(`The child record's companion "${expected.id}" differs from the approved identity.`);
        }
        let identity: OperationFileIdentity;
        try {
          identity = await readOperationArtifact(path.resolve(entry.storedPath), { root: inputDir, signal });
        } catch (error) {
          if (error instanceof MoldeskError && error.code === "OPERATION_ARTIFACT_INVALID") {
            throw childInvalid(`The stored companion "${expected.id}" is not a confined regular file: ${error.message}`);
          }
          throw error;
        }
        if (identity.sha256 !== expected.sha256 || identity.sizeBytes !== expected.sizeBytes) {
          throw childInvalid(`The stored companion "${expected.id}" does not match the approved identity.`);
        }
      }
    }
    if (expectedInstallation) {
      if (record.manifestSha256 !== expectedInstallation.manifestSha256 || record.installationFingerprint !== expectedInstallation.runtimeFingerprint) {
        throw childInvalid("The child record's installation identity differs from the approved installation.");
      }
    }

    // 15. Every recorded output is validated and re-hashed, including optional sidecars.
    if (!Array.isArray(record.outputs)) throw outputInvalid("The child record has no output list.");
    const collections = new Map(model.outputs.map((collection) => [collection.name, collection]));
    const seen = new Set<string>();
    const verified = new Map<string, ModelOperationArtifact>();
    const byCollection = new Map<string, ModelOperationArtifact[]>(model.outputs.map((collection) => [collection.name, []]));
    for (const entry of record.outputs) {
      if (typeof entry !== "object" || entry === null || typeof entry.id !== "string" || typeof entry.path !== "string") {
        throw outputInvalid("A recorded output entry is malformed.");
      }
      const collection = collections.get(entry.id);
      if (collection === undefined || collection.value.kind !== "file") throw outputInvalid(`Output "${entry.id}" is not a declared collection.`, { output: entry.id });
      if (!path.isAbsolute(entry.path)) throw outputInvalid(`Output path is not absolute: ${entry.path}`);
      if (typeof entry.sha256 !== "string" || !SHA256_PATTERN.test(entry.sha256)) throw outputInvalid(`Output "${entry.path}" has a malformed hash.`);
      if (typeof entry.sizeBytes !== "number" || !Number.isSafeInteger(entry.sizeBytes) || entry.sizeBytes <= 0) {
        throw outputInvalid(`Output "${entry.path}" has a malformed size.`);
      }
      const format = path.extname(entry.path).toLowerCase();
      if (!collection.value.formats.includes(format)) {
        throw outputInvalid(`Output "${entry.path}" has extension "${format}", which collection "${entry.id}" does not declare.`);
      }
      const entryKey = key(entry.id, entry.path);
      if (seen.has(entryKey)) throw outputInvalid(`Output "${entry.path}" is recorded twice in collection "${entry.id}".`);
      seen.add(entryKey);
      const identity = await translate(
        verifyOperationArtifact({ path: entry.path, sha256: entry.sha256, sizeBytes: entry.sizeBytes }, { root: outputDir, signal }),
        `Output "${entry.path}" failed verification`,
      );
      const artifact: ModelOperationArtifact = { id: entry.id, format, path: identity.path, sha256: identity.sha256, sizeBytes: identity.sizeBytes };
      verified.set(entryKey, artifact);
      byCollection.get(entry.id)!.push(artifact);
    }

    // 16. Every collection appears, in contract order, with cardinality enforced and files sorted.
    const relativeTo = (artifact: ModelOperationArtifact): string => toPosix(path.relative(outputDir, artifact.path));
    const outputs: Record<string, readonly ModelOperationArtifact[]> = {};
    for (const collection of model.outputs) {
      const items = byCollection.get(collection.name)!.sort((a, b) => compareStrings(relativeTo(a), relativeTo(b)));
      if (items.length < collection.minItems) {
        throw outputInvalid(`Collection "${collection.name}" has ${items.length} items; at least ${collection.minItems} required.`, { output: collection.name });
      }
      if (collection.maxItems !== undefined && items.length > collection.maxItems) {
        throw outputInvalid(`Collection "${collection.name}" has ${items.length} items; at most ${collection.maxItems} allowed.`, { output: collection.name });
      }
      outputs[collection.name] = items;
    }

    // 18. Adapter-owned associations, only after all files verified.
    if (signal?.aborted) throw cancelledError(childId);
    let groups: ResolvedModelOutputGroup[] = [];
    const describe = adapter!.operationRuntime?.describeOutputGroups;
    if (describe !== undefined) {
      const refs: readonly CollectedOutput[] = Object.freeze(
        model.outputs.flatMap((collection) => outputs[collection.name]!.map((artifact) => Object.freeze({ id: artifact.id, path: artifact.path }))),
      );
      let described: readonly ModelOutputGroup[];
      try {
        described = await describe.call(adapter!.operationRuntime, Object.freeze({ outputDir }), refs);
      } catch (error) {
        if (signal?.aborted) throw cancelledError(childId);
        const reason = error instanceof Error ? error.message : String(error);
        throw outputInvalid(`The output association hook failed: ${reason}`, {
          hookError: error instanceof MoldeskError ? { code: error.code, message: error.message } : { message: reason },
        });
      }
      if (signal?.aborted) throw cancelledError(childId);
      groups = resolveGroups(described, verified, outputInvalid);
    }

    // 21. Final cancellation check; then isolate and freeze only what is newly built.
    if (signal?.aborted) throw cancelledError(childId);
    return deepFreeze({
      contractId: model.id,
      contractSha256: operationContractFingerprint(model),
      childRunId: childId,
      record: structuredClone(record),
      outputs,
      groups,
    }) as RunModelOperationResult;
  }
}

function resolveGroups(
  described: unknown,
  verified: ReadonlyMap<string, ModelOperationArtifact>,
  outputInvalid: (message: string, extra?: Record<string, unknown>) => MoldeskError,
): ResolvedModelOutputGroup[] {
  const issues = validateOperationPlainData(described, "groups");
  if (issues.length > 0) throw outputInvalid(`The output association hook returned invalid data: ${issues[0]}`);
  if (!Array.isArray(described)) throw outputInvalid("The output association hook must return an array.");
  const ids = new Set<string>();
  const resolved: ResolvedModelOutputGroup[] = [];
  described.forEach((group: unknown, index) => {
    const at = `groups[${index}]`;
    if (!isOperationPlainObject(group)) throw outputInvalid(`${at} must be a plain object.`);
    for (const name of Object.keys(group)) {
      if (name !== "id" && name !== "key" && name !== "members") throw outputInvalid(`${at} has unknown field "${name}".`);
    }
    if (typeof group.id !== "string" || group.id.length === 0) throw outputInvalid(`${at}.id must be a nonempty string.`);
    if (ids.has(group.id)) throw outputInvalid(`${at}.id "${group.id}" is duplicated.`);
    ids.add(group.id);
    if (!isOperationPlainObject(group.key)) throw outputInvalid(`${at}.key must be a plain object.`);
    const groupKey: Record<string, string | number> = {};
    for (const [name, value] of Object.entries(group.key)) {
      if (name.length === 0 || OPERATION_DANGEROUS_KEYS.includes(name)) throw outputInvalid(`${at}.key has an unsafe name "${name}".`);
      if (typeof value === "string" ? value.length === 0 : typeof value !== "number" || !Number.isFinite(value)) {
        throw outputInvalid(`${at}.key.${name} must be a nonempty string or finite number.`);
      }
      groupKey[name] = value as string | number;
    }
    if (!Array.isArray(group.members) || group.members.length === 0) throw outputInvalid(`${at}.members must be a nonempty array.`);
    const roles = new Set<string>();
    const members = group.members.map((member: unknown, memberIndex) => {
      const memberAt = `${at}.members[${memberIndex}]`;
      if (!isOperationPlainObject(member)) throw outputInvalid(`${memberAt} must be a plain object.`);
      for (const name of Object.keys(member)) if (name !== "role" && name !== "output") throw outputInvalid(`${memberAt} has unknown field "${name}".`);
      const { role, output } = member;
      if (typeof role !== "string" || !OPERATION_SAFE_IDENTIFIER.test(role) || OPERATION_DANGEROUS_KEYS.includes(role)) {
        throw outputInvalid(`${memberAt}.role must be a safe identifier.`);
      }
      if (roles.has(role)) throw outputInvalid(`${memberAt}.role "${role}" is duplicated in the group.`);
      roles.add(role);
      if (!isOperationPlainObject(output) || typeof output.id !== "string" || typeof output.path !== "string") {
        throw outputInvalid(`${memberAt}.output must be a collected output reference.`);
      }
      const artifact = verified.get(key(output.id, output.path));
      if (artifact === undefined) throw outputInvalid(`${memberAt}.output "${output.path}" is not a verified output of collection "${output.id}".`);
      return { role, artifact };
    });
    resolved.push({ id: group.id, key: groupKey, members });
  });
  return resolved;
}
