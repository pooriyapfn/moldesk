/**
 * Shared, serializable operation-contract shapes (schemaVersion 1).
 *
 * These types DESCRIBE an operation; they hold no callbacks, `RunContext`, `AbortSignal`, commands,
 * installation paths, file bytes, dates or functions. `runner`/`handler` strings are declarative
 * identifiers, never shell commands, import paths or evaluated code. This module is metadata only:
 * it reads no files, resolves no defaults, invokes no adapter hook and imports nothing from core.
 */
import type { ParamDescriptor } from "./index.js";

export type OperationJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly OperationJsonValue[]
  | { readonly [key: string]: OperationJsonValue };

export type OperationFileSemantic =
  | "model_input"
  | "structure"
  | "ligand_structure"
  | "sequence"
  | "json"
  | "table"
  | "array"
  | "artifact";

export type OperationValueDescriptor =
  | {
      readonly kind: "file";
      readonly semantic: OperationFileSemantic;
      readonly formats: readonly string[];
      readonly containsProtein?: true;
    }
  | {
      readonly kind: "value";
      readonly semantic: "protein_sequence" | "json";
    };

export interface OperationInputContract {
  readonly name: string;
  readonly value: OperationValueDescriptor;
  readonly required: boolean;
}

export interface OperationOutputCollection {
  readonly name: string;
  readonly value: OperationValueDescriptor;
  readonly minItems: number;
  readonly maxItems?: number;
  readonly source:
    | { readonly kind: "model-output"; readonly id: string; readonly glob: string }
    | { readonly kind: "tool-result" };
}

export interface OperationPolicies {
  readonly cache:
    | { readonly mode: "disabled"; readonly reason: string }
    | {
        readonly mode: "content-addressed";
        readonly identity: readonly (
          | "contract"
          | "inputs"
          | "companion-inputs"
          | "effective-parameters"
          | "implementation"
        )[];
      };
  readonly recovery: {
    readonly interruptedAttempt: "restart" | "block";
    readonly completedOutputs: "verify-before-reuse";
    readonly retry: "manual";
  };
  readonly cancellation: "propagate-signal";
  readonly artifacts: {
    readonly confinement: "managed-output-directory";
    readonly integrity: "sha256-and-size";
    readonly associations: "integration-owned";
  };
}

/** Platform-keyed declarative descriptions of what a dynamic-default hook yields. Never executable. */
export type OperationPlatformDefaults = {
  readonly [platform: string]: { readonly [parameter: string]: string | number | boolean };
};

/** Platforms a declarative default table may name. Mirrors the registry's supported platform IDs. */
export const OPERATION_DEFAULT_PLATFORMS: readonly string[] = Object.freeze(["darwin-arm64", "linux-x64"]);

export interface OperationParameterDefaults {
  readonly dynamic: readonly string[];
  readonly random: readonly string[];
  readonly resolution: "execution-preflight";
  /** Optional description of existing hook behavior; the runtime hook stays authoritative. */
  readonly byPlatform?: OperationPlatformDefaults;
}

export interface OperationCompanionContract {
  readonly discovery: "none" | "adapter-hook";
  readonly scope: "declared-only";
  readonly snapshot: "primary-and-declared-companions";
  readonly identity: "primary-and-declared-companion-sha256";
}

export interface ModelOperationOutputMetadata {
  readonly id: string;
  readonly semantic: OperationFileSemantic;
  readonly formats: readonly string[];
  readonly cardinality: "one" | "many";
}

export interface ModelOperationMetadata {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly summary: string;
  readonly input: {
    readonly name: "input";
    readonly semantic: "model_input" | "structure";
  };
  readonly outputs: readonly ModelOperationOutputMetadata[];
  readonly dynamicDefaultParameters: readonly string[];
  /** Optional declarative per-platform defaults for dynamic parameters (description only). */
  readonly parameterDefaultsByPlatform?: OperationPlatformDefaults;
  readonly policies: OperationPolicies;
}

export interface OperationContractBase {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly summary: string;
  readonly inputs: readonly OperationInputContract[];
  readonly outputs: readonly OperationOutputCollection[];
  readonly parameters: readonly ParamDescriptor[];
  readonly parameterDefaults: OperationParameterDefaults;
  readonly companions: OperationCompanionContract;
  readonly policies: OperationPolicies;
}

export interface ModelOperationContract extends OperationContractBase {
  readonly kind: "model";
  readonly model: {
    readonly name: string;
    readonly modelVersion: string;
    readonly adapterVersion: string;
  };
  readonly execution: {
    readonly backend: "local";
    readonly runner: "runModel";
    readonly runtime: "python";
  };
  readonly requirements: { readonly installation: "ready" };
}

/** Serializable declaration that a tool needs a resolved external dependency (never a path or handle). */
export interface ToolDependencyRequirement {
  readonly id: string;
}

/** Closed metadata describing the externally visible effects of a tool. */
export interface ToolOperationEffects {
  readonly network: "none" | "public-read";
}

/** Closed, serializable cross-parameter constraints evaluated by the shared parameter validator. */
export type ToolParameterRule =
  | { readonly kind: "nonempty"; readonly parameter: string }
  | { readonly kind: "distinct"; readonly parameters: readonly [string, string] }
  | { readonly kind: "exclusive-minimum"; readonly parameter: string; readonly value: number }
  | {
      readonly kind: "forbids-when";
      readonly parameter: string;
      readonly equals: string | number | boolean;
      readonly forbidden: readonly string[];
    };

export type ToolOperationRequirements =
  | { readonly installation: "none" }
  | {
      readonly installation: "tool-dependencies";
      readonly dependencies: readonly ToolDependencyRequirement[];
    };

export interface ToolOperationContract extends OperationContractBase {
  readonly kind: "tool";
  readonly execution: {
    readonly backend: "local";
    readonly runner: "core-tool";
    readonly handler: string;
  };
  readonly requirements: ToolOperationRequirements;
  /** Absent means `network: "none"`. */
  readonly effects?: ToolOperationEffects;
  /** Absent means no extra rules. */
  readonly parameterRules?: readonly ToolParameterRule[];
}

export type OperationContract = ModelOperationContract | ToolOperationContract;

// ---------------------------------------------------------------------------------------------
// Constants shared by adapter-metadata and assembled-contract validation.
// ---------------------------------------------------------------------------------------------

export const OPERATION_FILE_SEMANTICS: readonly OperationFileSemantic[] = Object.freeze([
  "model_input",
  "structure",
  "ligand_structure",
  "sequence",
  "json",
  "table",
  "array",
  "artifact",
] as const);

/** Safe port / output identifier. Dangerous names are additionally rejected via `OPERATION_DANGEROUS_KEYS`. */
export const OPERATION_SAFE_IDENTIFIER = /^[a-z][a-z0-9_-]*$/;

/** Lower-case filename extension with a leading dot, e.g. `.cif`. Not a workflow storage-format token. */
export const OPERATION_EXTENSION_PATTERN = /^\.[a-z0-9][a-z0-9_-]*$/;

export const OPERATION_DANGEROUS_KEYS: readonly string[] = Object.freeze(["__proto__", "prototype", "constructor"]);

export const OPERATION_CACHE_IDENTITY_COMPONENTS = Object.freeze([
  "contract",
  "inputs",
  "companion-inputs",
  "effective-parameters",
  "implementation",
] as const);

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Reflect.ownKeys(value)) deepFreeze((value as Record<PropertyKey, unknown>)[key]);
  }
  return value;
}

/** Conservative policy shared by every model adapter. Freshly authored here, so freezing it is safe. */
export const MODEL_OPERATION_POLICIES = deepFreeze({
  cache: {
    mode: "disabled",
    reason: "Model result caching is not enabled by this contract version.",
  },
  recovery: {
    interruptedAttempt: "block",
    completedOutputs: "verify-before-reuse",
    retry: "manual",
  },
  cancellation: "propagate-signal",
  artifacts: {
    confinement: "managed-output-directory",
    integrity: "sha256-and-size",
    associations: "integration-owned",
  },
} as const satisfies OperationPolicies);

// ---------------------------------------------------------------------------------------------
// Pure structural helpers. None of these execute getters or touch the outside world.
// ---------------------------------------------------------------------------------------------

export function isOperationPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function describeKind(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/**
 * Report anything that is not JSON-compatible plain data: cycles, functions, symbols, bigint,
 * nonfinite numbers, non-plain objects, accessor properties and dangerous own keys. Optional
 * object properties holding `undefined` are treated as absent; `undefined` array elements are not.
 * Never invokes a getter.
 */
export function validateOperationPlainData(value: unknown, path: string): string[] {
  const issues: string[] = [];
  const ancestors = new Set<object>();

  const visit = (current: unknown, at: string, allowUndefined: boolean): void => {
    if (current === undefined) {
      if (!allowUndefined) issues.push(`${at} must not be undefined.`);
      return;
    }
    if (current === null || typeof current === "boolean" || typeof current === "string") return;
    if (typeof current === "number") {
      if (!Number.isFinite(current)) issues.push(`${at} must be a finite number.`);
      return;
    }
    if (typeof current !== "object") {
      issues.push(`${at} must be JSON-compatible data, not ${describeKind(current)}.`);
      return;
    }
    if (ancestors.has(current)) {
      issues.push(`${at} contains a cycle.`);
      return;
    }
    ancestors.add(current);
    try {
      if (Array.isArray(current)) {
        if (Object.getPrototypeOf(current) !== Array.prototype) {
          issues.push(`${at} must be a plain array.`);
          return;
        }
        if (Object.getOwnPropertySymbols(current).length > 0) issues.push(`${at} must not have symbol keys.`);
        for (const key of Object.getOwnPropertyNames(current)) {
          if (key !== "length" && !(/^(0|[1-9][0-9]*)$/.test(key) && Number(key) < current.length)) {
            issues.push(`${at} must not have extra array property "${key}".`);
          }
        }
        for (let index = 0; index < current.length; index += 1) {
          const descriptor = Object.getOwnPropertyDescriptor(current, index);
          if (descriptor === undefined) {
            issues.push(`${at}[${index}] must not be a sparse array hole.`);
          } else if (!("value" in descriptor)) {
            issues.push(`${at}[${index}] must be a data property, not an accessor.`);
          } else {
            visit(descriptor.value, `${at}[${index}]`, false);
          }
        }
        return;
      }
      if (!isOperationPlainObject(current)) {
        issues.push(`${at} must be a plain object.`);
        return;
      }
      if (Object.getOwnPropertySymbols(current).length > 0) issues.push(`${at} must not have symbol keys.`);
      for (const key of Object.getOwnPropertyNames(current)) {
        if (OPERATION_DANGEROUS_KEYS.includes(key)) {
          issues.push(`${at} must not have the dangerous key "${key}".`);
          continue;
        }
        const descriptor = Object.getOwnPropertyDescriptor(current, key);
        if (descriptor === undefined || !("value" in descriptor)) {
          issues.push(`${at}.${key} must be a data property, not an accessor.`);
          continue;
        }
        if (!descriptor.enumerable && descriptor.value !== undefined) {
          issues.push(`${at}.${key} must be an enumerable data property.`);
          continue;
        }
        visit(descriptor.value, `${at}.${key}`, true);
      }
    } finally {
      ancestors.delete(current);
    }
  };

  visit(value, path, false);
  return issues;
}

function checkKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  required: readonly string[],
  path: string,
  errors: string[],
): void {
  for (const key of Object.keys(value)) {
    if (value[key] === undefined) continue;
    if (!allowed.includes(key)) errors.push(`${path} has unknown field "${key}".`);
  }
  for (const key of required) {
    if (value[key] === undefined) errors.push(`${path}.${key} is required.`);
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

const PARAM_FIELDS = ["name", "type", "required", "default", "min", "max", "integer", "enum", "description", "randomDefault"];
const PARAM_TYPES = ["string", "number", "boolean"];

/**
 * Catalog-consistency checks for parameter descriptors. This is NOT run-parameter validation and
 * never coerces values; `validateParams` remains the only run-value validator. Messages are
 * prefixed with `parameters[i]`; callers add model/operation identity.
 */
export function validateOperationParameterDescriptors(descriptors: unknown): string[] {
  const dataIssues = validateOperationPlainData(descriptors, "parameters");
  if (dataIssues.length > 0) return dataIssues;
  if (!Array.isArray(descriptors)) return [`parameters must be an array, not ${describeKind(descriptors)}.`];

  const errors: string[] = [];
  const seen = new Set<string>();
  descriptors.forEach((entry, index) => {
    const at = `parameters[${index}]`;
    if (!isOperationPlainObject(entry)) {
      errors.push(`${at} must be a plain object.`);
      return;
    }
    checkKeys(entry, PARAM_FIELDS, ["name", "type"], at, errors);

    const { name, type } = entry;
    if (name !== undefined) {
      if (!isNonEmptyString(name)) errors.push(`${at}.name must be a nonempty string.`);
      else if (name !== name.trim()) errors.push(`${at}.name must not have surrounding whitespace.`);
      else if (OPERATION_DANGEROUS_KEYS.includes(name)) errors.push(`${at}.name "${name}" is a dangerous name.`);
      else if (seen.has(name)) errors.push(`${at}.name "${name}" is duplicated.`);
      else seen.add(name);
    }
    const typeValid = typeof type === "string" && PARAM_TYPES.includes(type);
    if (type !== undefined && !typeValid) errors.push(`${at}.type must be one of ${PARAM_TYPES.join(", ")}.`);

    for (const flag of ["required", "integer", "randomDefault"] as const) {
      if (entry[flag] !== undefined && typeof entry[flag] !== "boolean") errors.push(`${at}.${flag} must be a boolean.`);
    }
    if (entry.description !== undefined && typeof entry.description !== "string") {
      errors.push(`${at}.description must be a string.`);
    }
    if (entry.integer !== undefined && typeValid && type !== "number") {
      errors.push(`${at}.integer applies only to number parameters.`);
    }

    const bounds: Record<string, number> = {};
    for (const bound of ["min", "max"] as const) {
      const value = entry[bound];
      if (value === undefined) continue;
      if (typeof value !== "number" || !Number.isFinite(value)) errors.push(`${at}.${bound} must be a finite number.`);
      else if (typeValid && type !== "number") errors.push(`${at}.${bound} applies only to number parameters.`);
      else bounds[bound] = value;
    }
    if (bounds.min !== undefined && bounds.max !== undefined && bounds.min > bounds.max) {
      errors.push(`${at}.min (${bounds.min}) must not exceed max (${bounds.max}).`);
    }

    const matchesType = (value: unknown): boolean =>
      type === "number" ? typeof value === "number" && Number.isFinite(value) : typeof value === type;
    if (entry.default !== undefined && typeValid && !matchesType(entry.default)) {
      errors.push(`${at}.default must be a ${String(type)}.`);
    }
    if (entry.enum !== undefined) {
      if (!Array.isArray(entry.enum) || entry.enum.length === 0) {
        errors.push(`${at}.enum must be a nonempty array.`);
      } else if (typeValid && type === "boolean") {
        errors.push(`${at}.enum does not apply to boolean parameters.`);
      } else if (typeValid) {
        entry.enum.forEach((option, optionIndex) => {
          if (!matchesType(option)) errors.push(`${at}.enum[${optionIndex}] must be a ${String(type)}.`);
        });
      }
    }
    if (entry.randomDefault === true && entry.default !== undefined) {
      errors.push(`${at}.randomDefault parameters must not declare a static default.`);
    }
  });
  return errors;
}

/**
 * Validate a declarative platform-defaults table against declared parameter descriptors. Pure: never
 * calls a hook. Values follow existing parameter semantics (type, bounds, integer, enum).
 */
export function validateOperationPlatformDefaults(
  table: unknown,
  params: readonly ParamDescriptor[],
  dynamic: readonly string[],
  path: string,
): string[] {
  const dataIssues = validateOperationPlainData(table, path);
  if (dataIssues.length > 0) return dataIssues;
  if (!isOperationPlainObject(table)) return [`${path} must be a plain object.`];
  const errors: string[] = [];
  for (const platform of Object.keys(table)) {
    const at = `${path}.${platform}`;
    if (!OPERATION_DEFAULT_PLATFORMS.includes(platform)) {
      errors.push(`${at} is not a supported platform (${OPERATION_DEFAULT_PLATFORMS.join(", ")}).`);
      continue;
    }
    const entry = table[platform];
    if (!isOperationPlainObject(entry)) {
      errors.push(`${at} must be a plain object.`);
      continue;
    }
    for (const name of Object.keys(entry)) {
      const field = `${at}.${name}`;
      const param = params.find((candidate) => candidate.name === name);
      if (!param) {
        errors.push(`${field} is not a declared parameter.`);
        continue;
      }
      if (!dynamic.includes(name)) errors.push(`${field} must be a declared dynamic-default parameter.`);
      if (param.randomDefault === true) {
        errors.push(`${field} is a random-default parameter and must not have a platform default.`);
        continue;
      }
      const value = entry[name];
      if (typeof value !== param.type || (typeof value === "number" && !Number.isFinite(value))) {
        errors.push(`${field} must be a ${param.type}.`);
        continue;
      }
      if (typeof value === "number") {
        if (param.integer === true && !Number.isInteger(value)) errors.push(`${field} must be an integer.`);
        if (param.min !== undefined && value < param.min) errors.push(`${field} must be >= ${param.min}.`);
        if (param.max !== undefined && value > param.max) errors.push(`${field} must be <= ${param.max}.`);
      }
      if (param.enum !== undefined && !(param.enum as readonly unknown[]).includes(value)) {
        errors.push(`${field} must be one of ${param.enum.join(", ")}.`);
      }
    }
  }
  return errors;
}

function validateStringEnum(
  value: unknown,
  allowed: readonly string[],
  path: string,
  errors: string[],
): void {
  if (typeof value !== "string" || !allowed.includes(value)) {
    errors.push(`${path} must be one of ${allowed.map((item) => `"${item}"`).join(", ")}.`);
  }
}

/** Complete shape/enum check of an `OperationPolicies` value. `value` must already be plain data. */
export function validateOperationPolicies(value: unknown, path: string): string[] {
  const dataIssues = validateOperationPlainData(value, path);
  if (dataIssues.length > 0) return dataIssues;
  const errors: string[] = [];
  if (!isOperationPlainObject(value)) return [`${path} must be a plain object.`];
  checkKeys(value, ["cache", "recovery", "cancellation", "artifacts"], ["cache", "recovery", "cancellation", "artifacts"], path, errors);

  const cache = value.cache;
  if (cache !== undefined) {
    if (!isOperationPlainObject(cache)) {
      errors.push(`${path}.cache must be a plain object.`);
    } else if (cache.mode === "disabled") {
      checkKeys(cache, ["mode", "reason"], ["reason"], `${path}.cache`, errors);
      if (cache.reason !== undefined && !isNonEmptyString(cache.reason)) errors.push(`${path}.cache.reason must be a nonempty string.`);
    } else if (cache.mode === "content-addressed") {
      checkKeys(cache, ["mode", "identity"], ["identity"], `${path}.cache`, errors);
      const identity = cache.identity;
      if (identity !== undefined) {
        if (!Array.isArray(identity)) {
          errors.push(`${path}.cache.identity must be an array.`);
        } else {
          const seen = new Set<unknown>();
          identity.forEach((component, index) => {
            const at = `${path}.cache.identity[${index}]`;
            if (typeof component !== "string" || !OPERATION_CACHE_IDENTITY_COMPONENTS.includes(component as never)) {
              errors.push(`${at} must be one of ${OPERATION_CACHE_IDENTITY_COMPONENTS.join(", ")}.`);
            } else if (seen.has(component)) {
              errors.push(`${at} "${component}" is duplicated.`);
            }
            seen.add(component);
          });
          for (const component of OPERATION_CACHE_IDENTITY_COMPONENTS) {
            if (!identity.includes(component)) errors.push(`${path}.cache.identity is missing "${component}".`);
          }
        }
      }
    } else {
      errors.push(`${path}.cache.mode must be "disabled" or "content-addressed".`);
    }
  }

  const recovery = value.recovery;
  if (recovery !== undefined) {
    if (!isOperationPlainObject(recovery)) {
      errors.push(`${path}.recovery must be a plain object.`);
    } else {
      checkKeys(recovery, ["interruptedAttempt", "completedOutputs", "retry"], ["interruptedAttempt", "completedOutputs", "retry"], `${path}.recovery`, errors);
      if (recovery.interruptedAttempt !== undefined) validateStringEnum(recovery.interruptedAttempt, ["restart", "block"], `${path}.recovery.interruptedAttempt`, errors);
      if (recovery.completedOutputs !== undefined) validateStringEnum(recovery.completedOutputs, ["verify-before-reuse"], `${path}.recovery.completedOutputs`, errors);
      if (recovery.retry !== undefined) validateStringEnum(recovery.retry, ["manual"], `${path}.recovery.retry`, errors);
    }
  }
  if (value.cancellation !== undefined) validateStringEnum(value.cancellation, ["propagate-signal"], `${path}.cancellation`, errors);

  const artifacts = value.artifacts;
  if (artifacts !== undefined) {
    if (!isOperationPlainObject(artifacts)) {
      errors.push(`${path}.artifacts must be a plain object.`);
    } else {
      checkKeys(artifacts, ["confinement", "integrity", "associations"], ["confinement", "integrity", "associations"], `${path}.artifacts`, errors);
      if (artifacts.confinement !== undefined) validateStringEnum(artifacts.confinement, ["managed-output-directory"], `${path}.artifacts.confinement`, errors);
      if (artifacts.integrity !== undefined) validateStringEnum(artifacts.integrity, ["sha256-and-size"], `${path}.artifacts.integrity`, errors);
      if (artifacts.associations !== undefined) validateStringEnum(artifacts.associations, ["integration-owned"], `${path}.artifacts.associations`, errors);
    }
  }
  return errors;
}

/**
 * Validate adapter-owned semantic metadata against the adapter's own declarations. Returns
 * deterministic, field-specific messages (never throws on malformed input) and invokes no hook.
 */
export function validateModelOperationMetadata(
  metadata: unknown,
  context: {
    readonly modelName: string;
    readonly params: readonly ParamDescriptor[];
    readonly hasDefaultResolver: boolean;
  },
): string[] {
  const prefix = `Adapter "${context.modelName}" operation metadata`;
  const dataIssues = validateOperationPlainData(metadata, "operation");
  if (dataIssues.length > 0) return dataIssues.map((issue) => `${prefix}: ${issue}`);
  if (!isOperationPlainObject(metadata)) {
    return [`${prefix}: operation must be a plain object, not ${describeKind(metadata)}.`];
  }

  const errors: string[] = [];
  const add = (message: string): void => {
    errors.push(`${prefix}: ${message}`);
  };

  const unsafeUnknown: string[] = [];
  checkKeys(metadata, ["schemaVersion", "id", "summary", "input", "outputs", "dynamicDefaultParameters", "parameterDefaultsByPlatform", "policies"], ["schemaVersion", "id", "summary", "input", "outputs", "dynamicDefaultParameters", "policies"], "operation", unsafeUnknown);
  unsafeUnknown.forEach(add);

  if (metadata.schemaVersion !== undefined && metadata.schemaVersion !== 1) add("operation.schemaVersion must be 1.");
  const expectedId = `moldesk/model/${context.modelName}@1`;
  if (metadata.id !== undefined && metadata.id !== expectedId) add(`operation.id must be "${expectedId}".`);
  if (metadata.summary !== undefined && !isNonEmptyString(metadata.summary)) add("operation.summary must be a nonempty string.");

  const input = metadata.input;
  if (input !== undefined) {
    if (!isOperationPlainObject(input)) {
      add("operation.input must be a plain object.");
    } else {
      const inputErrors: string[] = [];
      checkKeys(input, ["name", "semantic"], ["name", "semantic"], "operation.input", inputErrors);
      inputErrors.forEach(add);
      if (input.name !== undefined && input.name !== "input") add('operation.input.name must be "input".');
      if (input.semantic !== undefined && input.semantic !== "model_input" && input.semantic !== "structure") {
        add('operation.input.semantic must be "model_input" or "structure".');
      }
    }
  }

  const outputs = metadata.outputs;
  if (outputs !== undefined) {
    if (!Array.isArray(outputs) || outputs.length === 0) {
      add("operation.outputs must be a nonempty array.");
    } else {
      const seenIds = new Set<string>();
      outputs.forEach((output, index) => {
        const at = `operation.outputs[${index}]`;
        if (!isOperationPlainObject(output)) {
          add(`${at} must be a plain object.`);
          return;
        }
        const outputErrors: string[] = [];
        checkKeys(output, ["id", "semantic", "formats", "cardinality"], ["id", "semantic", "formats", "cardinality"], at, outputErrors);
        outputErrors.forEach(add);
        const { id } = output;
        if (id !== undefined) {
          if (typeof id !== "string" || !OPERATION_SAFE_IDENTIFIER.test(id) || OPERATION_DANGEROUS_KEYS.includes(id)) {
            add(`${at}.id must match ${String(OPERATION_SAFE_IDENTIFIER)} and not be a dangerous name.`);
          } else if (seenIds.has(id)) {
            add(`${at}.id "${id}" is duplicated.`);
          } else {
            seenIds.add(id);
          }
        }
        if (output.semantic !== undefined && !OPERATION_FILE_SEMANTICS.includes(output.semantic as OperationFileSemantic)) {
          add(`${at}.semantic must be one of ${OPERATION_FILE_SEMANTICS.join(", ")}.`);
        }
        const formats = output.formats;
        if (formats !== undefined) {
          if (!Array.isArray(formats) || formats.length === 0) {
            add(`${at}.formats must be a nonempty array.`);
          } else {
            const seenFormats = new Set<unknown>();
            formats.forEach((format, formatIndex) => {
              if (typeof format !== "string" || !OPERATION_EXTENSION_PATTERN.test(format)) {
                add(`${at}.formats[${formatIndex}] must be a lower-case extension with a leading dot.`);
              } else if (seenFormats.has(format)) {
                add(`${at}.formats[${formatIndex}] "${format}" is duplicated.`);
              }
              seenFormats.add(format);
            });
          }
        }
        if (output.cardinality !== undefined && output.cardinality !== "one" && output.cardinality !== "many") {
          add(`${at}.cardinality must be "one" or "many".`);
        }
      });
    }
  }

  const params = context.params;
  const paramErrors = validateOperationParameterDescriptors(params);
  paramErrors.forEach((message) => add(`${message}`));

  const declared = new Set<string>();
  const randomNames: string[] = [];
  if (paramErrors.length === 0) {
    for (const param of params) {
      declared.add(param.name);
      if (param.randomDefault === true) randomNames.push(param.name);
    }
  }

  const dynamic = metadata.dynamicDefaultParameters;
  if (dynamic !== undefined) {
    if (!Array.isArray(dynamic)) {
      add("operation.dynamicDefaultParameters must be an array.");
    } else {
      const seen = new Set<string>();
      let wellFormed = true;
      dynamic.forEach((name, index) => {
        const at = `operation.dynamicDefaultParameters[${index}]`;
        if (typeof name !== "string" || name.length === 0) {
          add(`${at} must be a nonempty string.`);
          wellFormed = false;
        } else if (seen.has(name)) {
          add(`${at} "${name}" is duplicated.`);
          wellFormed = false;
        } else {
          seen.add(name);
          if (paramErrors.length === 0 && !declared.has(name)) add(`${at} "${name}" is not a declared parameter.`);
        }
      });
      if (dynamic.length > 0 && !context.hasDefaultResolver) {
        add("operation.dynamicDefaultParameters is declared but the adapter has no resolveParamDefaults hook.");
      }
      if (dynamic.length === 0 && context.hasDefaultResolver) {
        add("the adapter has a resolveParamDefaults hook but operation.dynamicDefaultParameters is empty.");
      }
      if (wellFormed) {
        for (const name of randomNames) {
          if (!seen.has(name)) add(`random-default parameter "${name}" must be listed in operation.dynamicDefaultParameters.`);
        }
      }
    }
  }
  if (randomNames.length > 0 && !context.hasDefaultResolver) {
    add("random-default parameters require a resolveParamDefaults hook.");
  }

  if (metadata.parameterDefaultsByPlatform !== undefined && paramErrors.length === 0) {
    const dynamicNames = Array.isArray(dynamic) ? dynamic.filter((name): name is string => typeof name === "string") : [];
    for (const message of validateOperationPlatformDefaults(
      metadata.parameterDefaultsByPlatform,
      params,
      dynamicNames,
      "operation.parameterDefaultsByPlatform",
    )) {
      add(message);
    }
  }

  if (metadata.policies !== undefined) {
    for (const message of validateOperationPolicies(metadata.policies, "operation.policies")) add(message);
  }
  return errors;
}
