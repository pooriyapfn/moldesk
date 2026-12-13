/**
 * Shape-3 plan validation: shape 2 plus a `tool` metadata entry on every tool step. Validation never
 * consults the current registry; every field is cross-checked against the stored snapshots.
 */
import { isOperationPlainObject } from "@moldesk/adapters";
import type { OperationContract, ToolOperationContract } from "@moldesk/adapters";
import type { MoldeskError } from "../errors.js";
import { operationContractFingerprint } from "../operations/fingerprint.js";
import { TOOL_MAX_TIMEOUT_MS, TOOL_MIN_TIMEOUT_MS } from "../operations/run-tool.js";
import { toolDefinitionSha256, toolDependencyFingerprint } from "../operations/tool-identity.js";
import { validateReportDataSchema } from "../operations/tool-report.js";
import { canonicalSha256 } from "./canonical.js";

const SHA256 = /^[0-9a-f]{64}$/;
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const KINDS = ["managed-tool", "browser", "bundle"];
type Obj = Record<string, unknown>;
type Invalid = (message: string) => MoldeskError;

const same = (a: unknown, b: unknown): boolean => canonicalSha256(a) === canonicalSha256(b);

function keysOnly(value: Obj, allowed: readonly string[], at: string, invalid: Invalid): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw invalid(`${at} has unexpected field "${key}".`);
}

function obj(value: unknown, at: string, invalid: Invalid): Obj {
  if (!isOperationPlainObject(value)) throw invalid(`${at} must be an object.`);
  return value;
}

/** Structural and semantic validation of one step's `tool` metadata against its stored contract. */
export function validateStoredToolMetadata(
  stepId: string,
  contract: OperationContract,
  step: Obj,
  invalid: Invalid,
): void {
  const at = `step "${stepId}" tool`;
  if (contract.kind !== "tool") {
    if (step["tool"] !== undefined) throw invalid(`step "${stepId}" is not a tool step but carries tool metadata.`);
    return;
  }
  const toolContract = contract as ToolOperationContract;
  const tool = obj(step["tool"], at, invalid);
  keysOnly(tool, ["identity", "reportDataSchema", "definitionSha256", "effectiveParameters", "timeoutMs"], at, invalid);

  const identity = obj(tool["identity"], `${at}.identity`, invalid);
  keysOnly(identity, ["operationId", "contractSha256", "definitionSha256", "implementationVersion", "dependencies", "effects"], `${at}.identity`, invalid);
  if (identity["operationId"] !== contract.id) throw invalid(`${at} identity names a different operation.`);
  if (identity["contractSha256"] !== operationContractFingerprint(contract)) throw invalid(`${at} identity contract hash disagrees with its snapshot.`);
  const version = identity["implementationVersion"];
  if (typeof version !== "string" || !SEMVER.test(version)) throw invalid(`${at} has an invalid implementation version.`);

  const schema = tool["reportDataSchema"];
  if (schema !== undefined) {
    if (!isOperationPlainObject(schema)) throw invalid(`${at} reportDataSchema must be an object.`);
    const issues = validateReportDataSchema(schema);
    if (issues.length > 0) throw invalid(`${at} reportDataSchema is invalid: ${issues[0]}`);
  }
  const expectedDefinition = toolDefinitionSha256({
    contract: toolContract,
    implementationVersion: version,
    reportDataSchema: schema as Record<string, unknown> | undefined,
  });
  if (tool["definitionSha256"] !== expectedDefinition || identity["definitionSha256"] !== expectedDefinition) {
    throw invalid(`${at} definition hash does not match its contract, version and report schema.`);
  }

  const effects = obj(identity["effects"], `${at}.identity.effects`, invalid);
  keysOnly(effects, ["network"], `${at}.identity.effects`, invalid);
  if (effects["network"] !== (toolContract.effects?.network ?? "none")) throw invalid(`${at} effects disagree with its contract.`);

  const declared =
    toolContract.requirements.installation === "tool-dependencies" ? toolContract.requirements.dependencies.map((dep) => dep.id) : [];
  if (!Array.isArray(identity["dependencies"])) throw invalid(`${at} dependencies must be an array.`);
  const seen = new Set<string>();
  let previous = "";
  for (const [index, raw] of identity["dependencies"].entries()) {
    const dat = `${at}.identity.dependencies[${index}]`;
    const dep = obj(raw, dat, invalid);
    keysOnly(dep, ["id", "kind", "version", "fingerprint", "files"], dat, invalid);
    const id = dep["id"];
    if (typeof id !== "string" || !declared.includes(id)) throw invalid(`${dat} is not a declared dependency.`);
    if (seen.has(id)) throw invalid(`${dat} duplicates dependency "${id}".`);
    if (id < previous) throw invalid(`${at} dependencies are not sorted.`);
    seen.add(id);
    previous = id;
    if (!KINDS.includes(dep["kind"] as string)) throw invalid(`${dat}.kind is invalid.`);
    if (typeof dep["version"] !== "string" || dep["version"].length === 0) throw invalid(`${dat}.version is invalid.`);
    if (!Array.isArray(dep["files"])) throw invalid(`${dat}.files must be an array.`);
    const files = dep["files"].map((rawFile, fileIndex) => {
      const file = obj(rawFile, `${dat}.files[${fileIndex}]`, invalid);
      keysOnly(file, ["path", "sha256", "sizeBytes"], `${dat}.files[${fileIndex}]`, invalid);
      if (typeof file["path"] !== "string" || file["path"].length === 0) throw invalid(`${dat}.files[${fileIndex}].path is invalid.`);
      if (typeof file["sha256"] !== "string" || !SHA256.test(file["sha256"])) throw invalid(`${dat}.files[${fileIndex}].sha256 is invalid.`);
      if (!Number.isSafeInteger(file["sizeBytes"]) || (file["sizeBytes"] as number) < 0) throw invalid(`${dat}.files[${fileIndex}].sizeBytes is invalid.`);
      return { path: file["path"], sha256: file["sha256"], sizeBytes: file["sizeBytes"] as number };
    });
    const recomputed = toolDependencyFingerprint({ id, kind: dep["kind"] as "managed-tool", version: dep["version"], files });
    if (dep["fingerprint"] !== recomputed) throw invalid(`${dat}.fingerprint does not match its contents.`);
  }
  for (const id of declared) if (!seen.has(id)) throw invalid(`${at} is missing dependency "${id}".`);

  const parameters = obj(step["parameters"], `step "${stepId}".parameters`, invalid);
  if (!same(tool["effectiveParameters"], parameters["staticValues"])) throw invalid(`${at} effective parameters disagree with the step's static values.`);
  const deferred = parameters["deferred"];
  if (!Array.isArray(deferred) || deferred.length > 0) throw invalid(`${at} must not defer parameters.`);
  const timeout = tool["timeoutMs"];
  if (!Number.isSafeInteger(timeout) || (timeout as number) < TOOL_MIN_TIMEOUT_MS || (timeout as number) > TOOL_MAX_TIMEOUT_MS) {
    throw invalid(`${at} timeout is out of range.`);
  }
}
