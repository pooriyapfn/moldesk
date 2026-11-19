/**
 * Executable integration hooks for a model adapter, kept separate from the serializable
 * `operation` metadata. A preset is an adapter-owned compatibility integration (for example the
 * legacy workflow `moldesk/boltz@1`): it does not create a shared descriptor and never makes its ID
 * valid in workflow YAML. Hooks receive plain data only; core owns every filesystem write, hash and
 * confinement check.
 */
import type { CollectedOutput, ModelAdapterDefinition } from "./index.js";
import type { OperationInputContract, OperationJsonValue } from "./operation-contract.js";
import {
  OPERATION_DANGEROUS_KEYS,
  OPERATION_EXTENSION_PATTERN,
  OPERATION_SAFE_IDENTIFIER,
  isOperationPlainObject,
  validateOperationPlainData,
} from "./operation-contract.js";

export interface PreparedOperationInput {
  readonly fileName: string;
  readonly contents: string;
}

export interface ModelOperationProjection {
  readonly name: string;
  readonly collection: string;
  readonly format: string;
}

export interface ModelOperationPreset {
  readonly id: string;
  readonly inputs: readonly OperationInputContract[];
  readonly parameters: Readonly<Record<string, string>>;
  readonly projections: readonly ModelOperationProjection[];
  prepareInput(
    values: Readonly<Record<string, OperationJsonValue>>,
  ): PreparedOperationInput | Promise<PreparedOperationInput>;
}

export interface ModelOutputGroup {
  readonly id: string;
  readonly key: Readonly<Record<string, string | number>>;
  readonly members: readonly {
    readonly role: string;
    readonly output: CollectedOutput;
  }[];
}

export interface ModelOperationRuntime {
  readonly presets?: readonly ModelOperationPreset[];
  describeOutputGroups?(
    context: { readonly outputDir: string },
    outputs: readonly CollectedOutput[],
  ): readonly ModelOutputGroup[] | Promise<readonly ModelOutputGroup[]>;
}

export const MODEL_PRESET_ID_PATTERN = /^[a-z][a-z0-9-]*(?:\/[a-z0-9][a-z0-9_-]*)+@[1-9][0-9]*$/;

const RUNTIME_FIELDS = ["presets", "describeOutputGroups"];
const PRESET_FIELDS = ["id", "inputs", "parameters", "projections", "prepareInput"];
const INPUT_FIELDS = ["name", "value", "required"];
const VALUE_FIELDS = ["kind", "semantic"];
const PROJECTION_FIELDS = ["name", "collection", "format"];
const INLINE_SEMANTICS = ["protein_sequence", "json"];

function describeKind(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/** Own data property value; accessors are reported by the caller via `isAccessor`. Never invokes a getter. */
function own(object: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
}

function hasAccessor(object: object, key: string): boolean {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  return descriptor !== undefined && !("value" in descriptor);
}

function isSafeName(value: unknown): value is string {
  return typeof value === "string" && OPERATION_SAFE_IDENTIFIER.test(value) && !OPERATION_DANGEROUS_KEYS.includes(value);
}

/**
 * Pure declaration check for `adapter.operationRuntime`. Inspects field shapes and function
 * presence; it never calls a hook, resolves a default or coerces a parameter value.
 */
export function validateModelOperationRuntime(adapter: ModelAdapterDefinition): string[] {
  const runtime: unknown = adapter.operationRuntime;
  if (runtime === undefined) return [];
  const prefix = `Adapter "${adapter.modelName}" operation runtime`;
  const errors: string[] = [];
  const add = (message: string): void => {
    errors.push(`${prefix}: ${message}`);
  };

  if (!isOperationPlainObject(runtime)) {
    add(`operationRuntime must be a plain object, not ${describeKind(runtime)}.`);
    return errors;
  }
  for (const key of Object.getOwnPropertyNames(runtime)) {
    if (own(runtime, key) !== undefined && !RUNTIME_FIELDS.includes(key)) add(`operationRuntime has unknown field "${key}".`);
    if (hasAccessor(runtime, key)) add(`operationRuntime.${key} must be a data property, not an accessor.`);
  }
  if (Object.getOwnPropertySymbols(runtime).length > 0) add("operationRuntime must not have symbol keys.");

  const hook = own(runtime, "describeOutputGroups");
  if (hook !== undefined && typeof hook !== "function") add("operationRuntime.describeOutputGroups must be a function.");

  const presets = own(runtime, "presets");
  if (presets === undefined) return errors;
  if (!Array.isArray(presets)) {
    add("operationRuntime.presets must be an array.");
    return errors;
  }

  const declaredParams = new Set((adapter.params ?? []).map((param) => param.name));
  const outputsById = new Map((adapter.operation?.outputs ?? []).map((output) => [output.id, output]));
  const seenPresets = new Set<string>();

  presets.forEach((preset: unknown, presetIndex) => {
    const at = `operationRuntime.presets[${presetIndex}]`;
    if (!isOperationPlainObject(preset)) {
      add(`${at} must be a plain object.`);
      return;
    }
    for (const key of Object.getOwnPropertyNames(preset)) {
      if (own(preset, key) !== undefined && !PRESET_FIELDS.includes(key)) add(`${at} has unknown field "${key}".`);
      if (hasAccessor(preset, key)) add(`${at}.${key} must be a data property, not an accessor.`);
    }
    if (typeof own(preset, "prepareInput") !== "function") add(`${at}.prepareInput must be a function.`);

    // Serializable fields are checked as plain data separately from the allowed hook function.
    const data: Record<string, unknown> = {};
    for (const key of ["id", "inputs", "parameters", "projections"]) {
      const value = own(preset, key);
      if (value !== undefined) data[key] = value;
    }
    const dataIssues = validateOperationPlainData(data, at);
    if (dataIssues.length > 0) {
      dataIssues.forEach(add);
      return;
    }

    const id = data.id;
    if (typeof id !== "string") {
      add(`${at}.id must be a string.`);
    } else {
      const version = /@([1-9][0-9]*)$/.exec(id);
      if (!MODEL_PRESET_ID_PATTERN.test(id) || !version || !Number.isSafeInteger(Number(version[1]))) {
        add(`${at}.id "${id}" must match ${String(MODEL_PRESET_ID_PATTERN)} with a safe positive-integer version.`);
      } else if (seenPresets.has(id)) {
        add(`${at}.id "${id}" is duplicated.`);
      }
      seenPresets.add(id);
    }

    // Inputs: inline values only in this version.
    const inputs = data.inputs;
    if (!Array.isArray(inputs)) {
      add(`${at}.inputs must be an array.`);
    } else {
      const seen = new Set<string>();
      inputs.forEach((input: unknown, index) => {
        const inputAt = `${at}.inputs[${index}]`;
        if (!isOperationPlainObject(input)) {
          add(`${inputAt} must be a plain object.`);
          return;
        }
        for (const key of Object.keys(input)) if (!INPUT_FIELDS.includes(key)) add(`${inputAt} has unknown field "${key}".`);
        if (!isSafeName(input.name)) {
          add(`${inputAt}.name must match ${String(OPERATION_SAFE_IDENTIFIER)} and not be a dangerous name.`);
        } else if (seen.has(input.name)) {
          add(`${inputAt}.name "${input.name}" is duplicated.`);
        } else {
          seen.add(input.name);
        }
        if (typeof input.required !== "boolean") add(`${inputAt}.required must be a boolean.`);
        const value = input.value;
        if (!isOperationPlainObject(value)) {
          add(`${inputAt}.value must be a plain object.`);
        } else {
          for (const key of Object.keys(value)) if (!VALUE_FIELDS.includes(key)) add(`${inputAt}.value has unknown field "${key}".`);
          if (value.kind !== "value") add(`${inputAt}.value.kind must be "value"; preset inputs are inline values.`);
          if (typeof value.semantic !== "string" || !INLINE_SEMANTICS.includes(value.semantic)) {
            add(`${inputAt}.value.semantic must be one of ${INLINE_SEMANTICS.join(", ")}.`);
          }
        }
      });
    }

    // Fixed parameters: strings, declared by the adapter. Not resolved or coerced here.
    const parameters = data.parameters;
    if (!isOperationPlainObject(parameters)) {
      add(`${at}.parameters must be a plain object.`);
    } else {
      for (const [name, value] of Object.entries(parameters)) {
        if (typeof value !== "string") add(`${at}.parameters.${name} must be a string.`);
        if (!declaredParams.has(name)) add(`${at}.parameters.${name} is not a parameter declared by the adapter.`);
      }
    }

    // Projections: nonempty; each selects one item from a declared collection.
    const projections = data.projections;
    if (!Array.isArray(projections) || projections.length === 0) {
      add(`${at}.projections must be a nonempty array.`);
    } else {
      const seen = new Set<string>();
      projections.forEach((projection: unknown, index) => {
        const projectionAt = `${at}.projections[${index}]`;
        if (!isOperationPlainObject(projection)) {
          add(`${projectionAt} must be a plain object.`);
          return;
        }
        for (const key of Object.keys(projection)) {
          if (!PROJECTION_FIELDS.includes(key)) add(`${projectionAt} has unknown field "${key}".`);
        }
        if (!isSafeName(projection.name)) {
          add(`${projectionAt}.name must match ${String(OPERATION_SAFE_IDENTIFIER)} and not be a dangerous name.`);
        } else if (seen.has(projection.name)) {
          add(`${projectionAt}.name "${projection.name}" is duplicated.`);
        } else {
          seen.add(projection.name);
        }
        const { collection, format } = projection;
        if (typeof format !== "string" || !OPERATION_EXTENSION_PATTERN.test(format)) {
          add(`${projectionAt}.format must be a lower-case extension with a leading dot.`);
        }
        if (!isSafeName(collection)) {
          add(`${projectionAt}.collection must match ${String(OPERATION_SAFE_IDENTIFIER)} and not be a dangerous name.`);
        } else if (adapter.operation === undefined) {
          add(`${projectionAt}.collection cannot be verified: the adapter has no operation metadata.`);
        } else {
          const output = outputsById.get(collection);
          if (output === undefined) {
            add(`${projectionAt}.collection "${collection}" is not an output declared in operation metadata.`);
          } else if (typeof format === "string" && !output.formats.includes(format)) {
            add(`${projectionAt}.format "${format}" is not a declared format of output "${collection}" (${output.formats.join(", ")}).`);
          }
        }
      });
    }
  });
  return errors;
}
