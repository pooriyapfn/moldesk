import {
  MODEL_OPERATION_POLICIES,
  OPERATION_DANGEROUS_KEYS,
  OPERATION_EXTENSION_PATTERN,
  OPERATION_FILE_SEMANTICS,
  OPERATION_SAFE_IDENTIFIER,
  isOperationPlainObject,
  validateOperationParameterDescriptors,
  validateOperationPlainData,
  validateOperationPlatformDefaults,
  validateOperationPolicies,
} from "@moldesk/adapters";

const OPERATION_ID = /^[a-z][a-z0-9-]*(?:\/[a-z0-9][a-z0-9_-]*)+@[1-9][0-9]*$/;
/** The registry's model-name grammar (lowercase kebab-case; a leading digit is allowed). */
const MODEL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MODEL_VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const ADAPTER_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const HANDLER_KEY = /^[a-z][a-z0-9_-]*$/;

function isSafeRelativeGlob(glob: string): boolean {
  if (!glob || glob.includes("\\") || glob.startsWith("/") || /^[A-Za-z]:/.test(glob)) return false;
  return glob.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function keys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  required: readonly string[],
  path: string,
  errors: string[],
): void {
  for (const key of Object.keys(value)) {
    if (value[key] !== undefined && !allowed.includes(key)) errors.push(`${path} has unknown field "${key}".`);
  }
  for (const key of required) if (value[key] === undefined) errors.push(`${path}.${key} is required.`);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function safeName(value: unknown): value is string {
  return typeof value === "string" && OPERATION_SAFE_IDENTIFIER.test(value) && !OPERATION_DANGEROUS_KEYS.includes(value);
}

function validateValueDescriptor(value: unknown, path: string, errors: string[]): void {
  if (!isOperationPlainObject(value)) {
    errors.push(`${path} must be a plain object.`);
    return;
  }
  if (value.kind === "file") {
    keys(value, ["kind", "semantic", "formats", "containsProtein"], ["semantic", "formats"], path, errors);
    if (value.semantic !== undefined && !OPERATION_FILE_SEMANTICS.includes(value.semantic as never)) {
      errors.push(`${path}.semantic must be one of ${OPERATION_FILE_SEMANTICS.join(", ")} for a file value.`);
    }
    if (value.formats !== undefined) {
      if (!Array.isArray(value.formats) || value.formats.length === 0) {
        errors.push(`${path}.formats must be a nonempty array.`);
      } else {
        const seen = new Set<unknown>();
        value.formats.forEach((format, index) => {
          if (typeof format !== "string" || !OPERATION_EXTENSION_PATTERN.test(format)) {
            errors.push(`${path}.formats[${index}] must be a lower-case extension with a leading dot.`);
          } else if (seen.has(format)) {
            errors.push(`${path}.formats[${index}] "${format}" is duplicated.`);
          }
          seen.add(format);
        });
      }
    }
    if (value.containsProtein !== undefined) {
      if (value.containsProtein !== true) errors.push(`${path}.containsProtein must be true when present.`);
      else if (value.semantic !== "structure") errors.push(`${path}.containsProtein is only valid on structure files.`);
    }
  } else if (value.kind === "value") {
    keys(value, ["kind", "semantic"], ["semantic"], path, errors);
    if (value.semantic !== undefined && value.semantic !== "protein_sequence" && value.semantic !== "json") {
      errors.push(`${path}.semantic must be "protein_sequence" or "json" for an inline value.`);
    }
  } else {
    errors.push(`${path}.kind must be "file" or "value".`);
  }
}

const TOOL_EXTRA_FIELDS = ["effects", "parameterRules"];
const DEPENDENCY_ID = /^[a-z][a-z0-9-]*$/;

function validateToolParameterRules(
  rules: unknown,
  parameters: unknown,
  errors: string[],
): void {
  const at = "contract.parameterRules";
  if (!Array.isArray(rules)) {
    errors.push(`${at} must be an array.`);
    return;
  }
  const descriptors = new Map<string, Record<string, unknown>>();
  if (Array.isArray(parameters)) {
    for (const entry of parameters) {
      if (isOperationPlainObject(entry) && typeof entry.name === "string") descriptors.set(entry.name, entry);
    }
  }
  const declared = (name: unknown, path: string): Record<string, unknown> | undefined => {
    if (typeof name !== "string" || !descriptors.has(name)) {
      errors.push(`${path} must name a declared parameter.`);
      return undefined;
    }
    return descriptors.get(name);
  };
  rules.forEach((rule, index) => {
    const path = `${at}[${index}]`;
    if (!isOperationPlainObject(rule)) {
      errors.push(`${path} must be a plain object.`);
      return;
    }
    if (rule.kind === "nonempty") {
      keys(rule, ["kind", "parameter"], ["parameter"], path, errors);
      const param = declared(rule.parameter, `${path}.parameter`);
      if (param && param.type !== "string") errors.push(`${path}.parameter must be a string parameter.`);
    } else if (rule.kind === "distinct") {
      keys(rule, ["kind", "parameters"], ["parameters"], path, errors);
      const list = rule.parameters;
      if (!Array.isArray(list) || list.length !== 2) {
        errors.push(`${path}.parameters must be a pair of parameter names.`);
      } else {
        const [a, b] = list.map((name, i) => declared(name, `${path}.parameters[${i}]`));
        if (list[0] === list[1]) errors.push(`${path}.parameters must name two different parameters.`);
        if (a && b && a.type !== b.type) errors.push(`${path}.parameters must have the same type.`);
      }
    } else if (rule.kind === "exclusive-minimum") {
      keys(rule, ["kind", "parameter", "value"], ["parameter", "value"], path, errors);
      const param = declared(rule.parameter, `${path}.parameter`);
      if (param && param.type !== "number") errors.push(`${path}.parameter must be a number parameter.`);
      if (typeof rule.value !== "number" || !Number.isFinite(rule.value)) errors.push(`${path}.value must be a finite number.`);
    } else if (rule.kind === "forbids-when") {
      keys(rule, ["kind", "parameter", "equals", "forbidden"], ["parameter", "equals", "forbidden"], path, errors);
      const param = declared(rule.parameter, `${path}.parameter`);
      if (param && typeof rule.equals !== param.type) errors.push(`${path}.equals must match the parameter type.`);
      if (!Array.isArray(rule.forbidden) || rule.forbidden.length === 0) {
        errors.push(`${path}.forbidden must be a nonempty array.`);
      } else {
        const seen = new Set<unknown>();
        rule.forbidden.forEach((name, i) => {
          declared(name, `${path}.forbidden[${i}]`);
          if (name === rule.parameter) errors.push(`${path}.forbidden[${i}] must not be the controlling parameter.`);
          if (seen.has(name)) errors.push(`${path}.forbidden[${i}] "${String(name)}" is duplicated.`);
          seen.add(name);
        });
      }
    } else {
      errors.push(`${path}.kind must be "nonempty", "distinct", "exclusive-minimum" or "forbids-when".`);
    }
  });
}

const BASE_FIELDS = [
  "schemaVersion",
  "id",
  "summary",
  "kind",
  "inputs",
  "outputs",
  "parameters",
  "parameterDefaults",
  "companions",
  "policies",
  "execution",
  "requirements",
];

/**
 * Validate a (possibly untrusted) assembled operation contract. Pure: no filesystem, defaults
 * resolution, installation or subprocess access. Never repairs or coerces; returns deterministic
 * diagnostics, each naming the operation and field.
 */
export function validateOperationContract(contract: unknown): string[] {
  const dataIssues = validateOperationPlainData(contract, "contract");
  if (dataIssues.length > 0) return dataIssues;
  if (!isOperationPlainObject(contract)) return ["contract must be a plain object."];

  const label = typeof contract.id === "string" ? `Operation "${contract.id}"` : "Operation contract";
  const errors: string[] = [];
  const add = (message: string): void => {
    errors.push(`${label}: ${message}`);
  };
  const addAll = (messages: readonly string[]): void => messages.forEach(add);

  const kind = contract.kind;
  const kindFields =
    kind === "model" ? [...BASE_FIELDS, "model"] : kind === "tool" ? [...BASE_FIELDS, ...TOOL_EXTRA_FIELDS] : BASE_FIELDS;
  const own: string[] = [];
  keys(contract, kindFields, ["schemaVersion", "id", "summary", "kind", "inputs", "outputs", "parameters", "parameterDefaults", "companions", "policies", "execution", "requirements"], "contract", own);
  addAll(own);

  if (contract.schemaVersion !== undefined && contract.schemaVersion !== 1) add("contract.schemaVersion must be 1.");
  let versionOk = false;
  if (contract.id !== undefined) {
    if (typeof contract.id !== "string" || !OPERATION_ID.test(contract.id)) {
      add(`contract.id must match ${String(OPERATION_ID)}.`);
    } else if (!Number.isSafeInteger(Number(contract.id.slice(contract.id.lastIndexOf("@") + 1)))) {
      add("contract.id version must be a safe positive integer.");
    } else {
      versionOk = true;
    }
  }
  if (contract.summary !== undefined && !nonEmpty(contract.summary)) add("contract.summary must be a nonempty string.");
  if (kind !== undefined && kind !== "model" && kind !== "tool") add('contract.kind must be "model" or "tool".');

  // Inputs
  if (contract.inputs !== undefined) {
    if (!Array.isArray(contract.inputs)) {
      add("contract.inputs must be an array.");
    } else {
      const seen = new Set<string>();
      contract.inputs.forEach((input, index) => {
        const at = `contract.inputs[${index}]`;
        if (!isOperationPlainObject(input)) return add(`${at} must be a plain object.`);
        const e: string[] = [];
        keys(input, ["name", "value", "required"], ["name", "value", "required"], at, e);
        addAll(e);
        if (input.name !== undefined) {
          if (!safeName(input.name)) add(`${at}.name must be a safe identifier.`);
          else if (seen.has(input.name)) add(`${at}.name "${input.name}" is duplicated.`);
          else seen.add(input.name);
        }
        if (input.required !== undefined && typeof input.required !== "boolean") add(`${at}.required must be a boolean.`);
        if (input.value !== undefined) {
          const v: string[] = [];
          validateValueDescriptor(input.value, `${at}.value`, v);
          addAll(v);
        }
      });
    }
  }

  // Outputs
  const outputsArray = Array.isArray(contract.outputs) ? contract.outputs : undefined;
  if (contract.outputs !== undefined) {
    if (outputsArray === undefined || outputsArray.length === 0) {
      add("contract.outputs must be a nonempty array.");
    } else {
      const seen = new Set<string>();
      outputsArray.forEach((output, index) => {
        const at = `contract.outputs[${index}]`;
        if (!isOperationPlainObject(output)) return add(`${at} must be a plain object.`);
        const e: string[] = [];
        keys(output, ["name", "value", "minItems", "maxItems", "source"], ["name", "value", "minItems", "source"], at, e);
        addAll(e);
        if (output.name !== undefined) {
          if (!safeName(output.name)) add(`${at}.name must be a safe identifier.`);
          else if (seen.has(output.name)) add(`${at}.name "${output.name}" is duplicated.`);
          else seen.add(output.name);
        }
        if (output.value !== undefined) {
          const v: string[] = [];
          validateValueDescriptor(output.value, `${at}.value`, v);
          addAll(v);
        }
        const { minItems, maxItems } = output;
        if (minItems !== undefined && (!Number.isSafeInteger(minItems) || (minItems as number) < 0)) {
          add(`${at}.minItems must be a non-negative safe integer.`);
        }
        if (maxItems !== undefined) {
          if (!Number.isSafeInteger(maxItems) || (maxItems as number) < 0) {
            add(`${at}.maxItems must be a non-negative safe integer.`);
          } else if (Number.isSafeInteger(minItems) && (maxItems as number) < (minItems as number)) {
            add(`${at}.maxItems must not be less than minItems.`);
          }
        }
        const source = output.source;
        if (source !== undefined) {
          if (!isOperationPlainObject(source)) {
            add(`${at}.source must be a plain object.`);
          } else if (source.kind === "model-output") {
            const s: string[] = [];
            keys(source, ["kind", "id", "glob"], ["id", "glob"], `${at}.source`, s);
            addAll(s);
            if (kind === "tool") add(`${at}.source must be "tool-result" for a tool contract.`);
            if (source.id !== undefined && source.id !== output.name) add(`${at}.source.id must equal the collection name.`);
            if (source.glob !== undefined) {
              const glob = source.glob;
              if (!nonEmpty(glob)) add(`${at}.source.glob must be a nonempty string.`);
              else if (!isSafeRelativeGlob(glob) || glob.includes("\0")) add(`${at}.source.glob must be a safe relative path.`);
            }
          } else if (source.kind === "tool-result") {
            const s: string[] = [];
            keys(source, ["kind"], [], `${at}.source`, s);
            addAll(s);
            if (kind === "model") add(`${at}.source must be "model-output" for a model contract.`);
          } else {
            add(`${at}.source.kind must be "model-output" or "tool-result".`);
          }
        }
      });
    }
  }

  // Parameters and defaults
  const paramErrors = contract.parameters === undefined ? [] : validateOperationParameterDescriptors(contract.parameters);
  paramErrors.forEach((message) => add(`contract.${message}`));
  const declared = new Set<string>();
  const random: string[] = [];
  if (paramErrors.length === 0 && Array.isArray(contract.parameters)) {
    for (const param of contract.parameters as Array<Record<string, unknown>>) {
      declared.add(param.name as string);
      if (param.randomDefault === true) random.push(param.name as string);
    }
  }
  const defaults = contract.parameterDefaults;
  if (defaults !== undefined) {
    if (!isOperationPlainObject(defaults)) {
      add("contract.parameterDefaults must be a plain object.");
    } else {
      const e: string[] = [];
      keys(defaults, ["dynamic", "random", "resolution", "byPlatform"], ["dynamic", "random", "resolution"], "contract.parameterDefaults", e);
      addAll(e);
      if (defaults.resolution !== undefined && defaults.resolution !== "execution-preflight") {
        add('contract.parameterDefaults.resolution must be "execution-preflight".');
      }
      for (const field of ["dynamic", "random"] as const) {
        const list = defaults[field];
        if (list === undefined) continue;
        if (!Array.isArray(list)) {
          add(`contract.parameterDefaults.${field} must be an array.`);
          continue;
        }
        const seen = new Set<unknown>();
        list.forEach((name, index) => {
          const at = `contract.parameterDefaults.${field}[${index}]`;
          if (typeof name !== "string" || name.length === 0) add(`${at} must be a nonempty string.`);
          else if (seen.has(name)) add(`${at} "${name}" is duplicated.`);
          else if (paramErrors.length === 0 && !declared.has(name)) add(`${at} "${name}" is not a declared parameter.`);
          seen.add(name);
        });
      }
      if (Array.isArray(defaults.dynamic) && Array.isArray(defaults.random) && paramErrors.length === 0) {
        if (JSON.stringify(defaults.random) !== JSON.stringify(random)) {
          add("contract.parameterDefaults.random must list the randomDefault parameters in parameter order.");
        }
        for (const name of random) {
          if (!defaults.dynamic.includes(name)) add(`random-default parameter "${name}" must also be dynamic.`);
        }
      }
      if (defaults.byPlatform !== undefined && paramErrors.length === 0 && Array.isArray(defaults.dynamic)) {
        addAll(
          validateOperationPlatformDefaults(
            defaults.byPlatform,
            contract.parameters as never,
            defaults.dynamic.filter((name): name is string => typeof name === "string"),
            "contract.parameterDefaults.byPlatform",
          ),
        );
      }
    }
  }

  // Companions
  const companions = contract.companions;
  if (companions !== undefined) {
    if (!isOperationPlainObject(companions)) {
      add("contract.companions must be a plain object.");
    } else {
      const e: string[] = [];
      keys(companions, ["discovery", "scope", "snapshot", "identity"], ["discovery", "scope", "snapshot", "identity"], "contract.companions", e);
      addAll(e);
      const expect = (field: string, allowed: readonly string[]): void => {
        const value = companions[field];
        if (value !== undefined && !allowed.includes(value as string)) {
          add(`contract.companions.${field} must be one of ${allowed.map((item) => `"${item}"`).join(", ")}.`);
        }
      };
      expect("discovery", ["none", "adapter-hook"]);
      expect("scope", ["declared-only"]);
      expect("snapshot", ["primary-and-declared-companions"]);
      expect("identity", ["primary-and-declared-companion-sha256"]);
    }
  }

  // Policies
  if (contract.policies !== undefined) addAll(validateOperationPolicies(contract.policies, "contract.policies"));

  // Variant-specific
  const execution = contract.execution;
  const requirements = contract.requirements;
  if (kind === "model") {
    if (contract.model === undefined) add("contract.model is required.");
    if (contract.model !== undefined) {
      if (!isOperationPlainObject(contract.model)) {
        add("contract.model must be a plain object.");
      } else {
        const model = contract.model;
        const e: string[] = [];
        keys(model, ["name", "modelVersion", "adapterVersion"], ["name", "modelVersion", "adapterVersion"], "contract.model", e);
        addAll(e);
        if (model.name !== undefined && (typeof model.name !== "string" || !MODEL_NAME.test(model.name))) {
          add("contract.model.name must be lowercase kebab-case.");
        } else if (typeof model.name === "string" && versionOk && contract.id !== `moldesk/model/${model.name}@1`) {
          add(`contract.id must be "moldesk/model/${model.name}@1" for model "${model.name}".`);
        }
        for (const field of ["modelVersion", "adapterVersion"] as const) {
          if (model[field] !== undefined) {
            const pattern = field === "modelVersion" ? MODEL_VERSION : ADAPTER_VERSION;
            if (typeof model[field] !== "string" || !pattern.test(model[field])) {
              add(`contract.model.${field} must be ${field === "modelVersion" ? "a safe version segment" : "a semantic version"}.`);
            }
          }
        }
      }
    }
    if (execution !== undefined) {
      if (!isOperationPlainObject(execution)) {
        add("contract.execution must be a plain object.");
      } else {
        const e: string[] = [];
        keys(execution, ["backend", "runner", "runtime"], ["backend", "runner", "runtime"], "contract.execution", e);
        addAll(e);
        if (execution.backend !== undefined && execution.backend !== "local") add('contract.execution.backend must be "local".');
        if (execution.runner !== undefined && execution.runner !== "runModel") add('contract.execution.runner must be "runModel".');
        if (execution.runtime !== undefined && execution.runtime !== "python") add('contract.execution.runtime must be "python".');
      }
    }
    if (isOperationPlainObject(requirements)) {
      const e: string[] = [];
      keys(requirements, ["installation"], ["installation"], "contract.requirements", e);
      addAll(e);
      if (requirements.installation !== undefined && requirements.installation !== "ready") {
        add('contract.requirements.installation must be "ready" for a model contract.');
      }
    } else if (requirements !== undefined) {
      add("contract.requirements must be a plain object.");
    }
    if (contract.policies !== undefined && JSON.stringify(sortKeys(contract.policies)) !== JSON.stringify(sortKeys(MODEL_OPERATION_POLICIES))) {
      add("contract.policies must equal the model operation policies.");
    }
  } else if (kind === "tool") {
    if (contract.model !== undefined) add("contract.model is not allowed on a tool contract.");
    if (execution !== undefined) {
      if (!isOperationPlainObject(execution)) {
        add("contract.execution must be a plain object.");
      } else {
        const e: string[] = [];
        keys(execution, ["backend", "runner", "handler"], ["backend", "runner", "handler"], "contract.execution", e);
        addAll(e);
        if (execution.backend !== undefined && execution.backend !== "local") add('contract.execution.backend must be "local".');
        if (execution.runner !== undefined && execution.runner !== "core-tool") add('contract.execution.runner must be "core-tool".');
        if (execution.handler !== undefined && (typeof execution.handler !== "string" || !HANDLER_KEY.test(execution.handler))) {
          add(`contract.execution.handler must match ${String(HANDLER_KEY)}.`);
        }
      }
    }
    if (isOperationPlainObject(requirements)) {
      const e: string[] = [];
      if (requirements.installation === "tool-dependencies") {
        keys(requirements, ["installation", "dependencies"], ["installation", "dependencies"], "contract.requirements", e);
        addAll(e);
        const deps = requirements.dependencies;
        if (deps !== undefined) {
          if (!Array.isArray(deps) || deps.length === 0) {
            add("contract.requirements.dependencies must be a nonempty array.");
          } else {
            const seen = new Set<string>();
            deps.forEach((dep, index) => {
              const at = `contract.requirements.dependencies[${index}]`;
              if (!isOperationPlainObject(dep)) return add(`${at} must be a plain object.`);
              const de: string[] = [];
              keys(dep, ["id"], ["id"], at, de);
              addAll(de);
              if (dep.id !== undefined) {
                if (typeof dep.id !== "string" || !DEPENDENCY_ID.test(dep.id) || OPERATION_DANGEROUS_KEYS.includes(dep.id)) {
                  add(`${at}.id must match ${String(DEPENDENCY_ID)}.`);
                } else if (seen.has(dep.id)) {
                  add(`${at}.id "${dep.id}" is duplicated.`);
                } else {
                  seen.add(dep.id);
                }
              }
            });
          }
        }
      } else {
        keys(requirements, ["installation"], ["installation"], "contract.requirements", e);
        addAll(e);
        if (requirements.installation !== undefined && requirements.installation !== "none") {
          add('contract.requirements.installation must be "none" or "tool-dependencies" for a tool contract.');
        }
      }
    } else if (requirements !== undefined) {
      add("contract.requirements must be a plain object.");
    }
    const effects = contract.effects;
    if (effects !== undefined) {
      if (!isOperationPlainObject(effects)) {
        add("contract.effects must be a plain object.");
      } else {
        const e: string[] = [];
        keys(effects, ["network"], ["network"], "contract.effects", e);
        addAll(e);
        if (effects.network !== undefined && effects.network !== "none" && effects.network !== "public-read") {
          add('contract.effects.network must be "none" or "public-read".');
        }
      }
    }
    if (contract.parameterRules !== undefined) {
      const e: string[] = [];
      validateToolParameterRules(contract.parameterRules, paramErrors.length === 0 ? contract.parameters : undefined, e);
      addAll(e);
    }
  }
  return errors;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}
