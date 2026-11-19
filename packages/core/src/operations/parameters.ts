import type { OperationContract } from "@moldesk/adapters";
import { OPERATION_DANGEROUS_KEYS, isOperationPlainObject, validateParams } from "@moldesk/adapters";
import { compareStrings } from "./data.js";

export interface ProvidedOperationParameters {
  /** Per-parameter diagnostics: `{ name?, message }`. Empty when valid. */
  errors: Array<{ name?: string; message: string }>;
  /** Copy of the supplied string map (only when it was a valid plain string map). */
  supplied: Record<string, string>;
  /** Coerced values that are already known: supplied values and static defaults not overridable by a hook. */
  staticValues: Record<string, unknown>;
  /** Sorted names whose effective value is only decided at execution preflight (dynamic/random defaults). */
  unresolved: string[];
}

/**
 * Pure validation of user-supplied string parameters against a shared contract. Reuses
 * `validateParams` so CLI semantics (coercion, integer, bounds, enum) are identical. Never calls
 * `resolveParamDefaults`, never draws random values and never reads installed state: unresolved
 * dynamic/random defaults are only reported by name. Final resolution stays in `prepareRunParams`.
 */
export function validateProvidedOperationParameters(
  contract: Pick<OperationContract, "parameters" | "parameterDefaults">,
  supplied: unknown,
): ProvidedOperationParameters {
  const result: ProvidedOperationParameters = { errors: [], supplied: {}, staticValues: {}, unresolved: [] };
  if (!isOperationPlainObject(supplied)) {
    result.errors.push({ message: "parameters must be a plain map of strings." });
    return result;
  }
  const copy: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const key of Object.getOwnPropertyNames(supplied)) {
    if (OPERATION_DANGEROUS_KEYS.includes(key)) {
      result.errors.push({ name: key, message: `Parameter name "${key}" is not allowed.` });
      continue;
    }
    const descriptor = Object.getOwnPropertyDescriptor(supplied, key);
    if (!descriptor || !("value" in descriptor)) {
      result.errors.push({ name: key, message: `Parameter "${key}" must be a data property.` });
      continue;
    }
    if (typeof descriptor.value !== "string") {
      result.errors.push({ name: key, message: `Parameter "${key}" must be a string; quote numbers and booleans.` });
      continue;
    }
    copy[key] = descriptor.value;
  }
  if (result.errors.length > 0) return result;

  const dynamic = new Set(contract.parameterDefaults.dynamic);
  // A required parameter a static default or a declared dynamic default can provide need not be supplied.
  const descriptors = contract.parameters.map((param) =>
    param.required === true && (param.default !== undefined || dynamic.has(param.name))
      ? { ...param, required: false }
      : { ...param },
  );
  const validated = validateParams(descriptors, copy);
  for (const message of validated.errors) {
    const named = /parameter "([^"]+)"|--param ([^:]+):/.exec(message);
    result.errors.push({ ...(named ? { name: named[1] ?? named[2] } : {}), message });
  }
  const provided = new Set(Object.keys(copy));
  const unresolved = new Set<string>();
  for (const name of dynamic) if (!provided.has(name)) unresolved.add(name);
  for (const name of contract.parameterDefaults.random) if (!provided.has(name)) unresolved.add(name);
  for (const [name, value] of Object.entries(validated.effective)) {
    if (!unresolved.has(name)) result.staticValues[name] = value;
  }
  result.supplied = { ...copy };
  result.unresolved = [...unresolved].sort(compareStrings);
  return result;
}
