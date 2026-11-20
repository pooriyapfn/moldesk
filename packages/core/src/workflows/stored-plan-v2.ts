import type { OperationContract, OperationValueDescriptor } from "@moldesk/adapters";
import { isOperationPlainObject } from "@moldesk/adapters";
import { MoldeskError } from "../errors.js";
import { operationContractFingerprint } from "../operations/fingerprint.js";
import { validateProvidedOperationParameters } from "../operations/parameters.js";
import { validateOperationContract } from "../operations/validation.js";
import { canonicalSha256 } from "./canonical.js";
import type { WorkflowNativePlan, WorkflowPlanV2, WorkflowPlanV3 } from "./compiler.js";
import { validateStoredToolMetadata } from "./stored-plan-v3.js";
import { contractPorts } from "./operations.js";
import { checkAssignable, type WorkflowCardinality } from "./typing.js";
import { WORKFLOW_API_VERSION_V1ALPHA2, operationVersion } from "./versions.js";

const SHA256 = /^[0-9a-f]{64}$/;
const SAFE_ID = /^[a-z][a-z0-9_-]{0,63}$/;
const COMPANION_ID = /^[A-Za-z0-9_-]+$/;

export const invalidStoredPlan = (message: string): MoldeskError =>
  new MoldeskError({
    code: "WORKFLOW_PLAN_INVALID",
    message: `Stored workflow plan is damaged: ${message}`,
    remediation: "Plan the workflow again.",
  });
const invalid = invalidStoredPlan;

type Obj = Record<string, unknown>;

function obj(value: unknown, at: string): Obj {
  if (!isOperationPlainObject(value)) throw invalid(`${at} must be an object.`);
  return value;
}
function arr(value: unknown, at: string): unknown[] {
  if (!Array.isArray(value)) throw invalid(`${at} must be an array.`);
  return value;
}
function str(value: unknown, at: string): string {
  if (typeof value !== "string" || value.length === 0) throw invalid(`${at} must be a non-empty string.`);
  return value;
}
function exactKeys(value: Obj, keys: readonly string[], at: string): void {
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw invalid(`${at} has unexpected field "${key}".`);
}
const same = (a: unknown, b: unknown): boolean => canonicalSha256(a) === canonicalSha256(b);

function descriptor(value: unknown, at: string): OperationValueDescriptor {
  const d = obj(value, at);
  if (d["kind"] === "file") {
    exactKeys(d, ["kind", "semantic", "formats", "containsProtein"], at);
    str(d["semantic"], `${at}.semantic`);
    const formats = arr(d["formats"], `${at}.formats`);
    if (formats.length === 0) throw invalid(`${at}.formats must not be empty.`);
    for (const format of formats) str(format, `${at}.formats[]`);
    if (d["containsProtein"] !== undefined && typeof d["containsProtein"] !== "boolean") throw invalid(`${at}.containsProtein must be a boolean.`);
  } else if (d["kind"] === "value") {
    exactKeys(d, ["kind", "semantic"], at);
    str(d["semantic"], `${at}.semantic`);
  } else {
    throw invalid(`${at}.kind must be "file" or "value".`);
  }
  return d as unknown as OperationValueDescriptor;
}

interface StepFacts {
  id: string;
  contract: OperationContract;
  needs: string[];
  outputs: ReturnType<typeof contractPorts>["outputs"];
  inputs: ReturnType<typeof contractPorts>["inputs"];
}

/**
 * Semantic validation of a shape-2 plan body: every field is checked structurally before use, and the
 * step's ports, bindings, parameters, requirements, companions and dependency graph are cross-checked
 * against its stored contract. The caller still verifies the canonical plan ID afterwards.
 */
export function validateStoredPlanV2(value: Obj): WorkflowPlanV2 {
  return validateStoredNativePlan(value, 2) as WorkflowPlanV2;
}

/** Shape-3 plans: the shape-2 rules plus mandatory tool metadata on every tool step. */
export function validateStoredPlanV3(value: Obj): WorkflowPlanV3 {
  return validateStoredNativePlan(value, 3) as WorkflowPlanV3;
}

function validateStoredNativePlan(value: Obj, shape: 2 | 3): WorkflowNativePlan {
  if (value["apiVersion"] !== WORKFLOW_API_VERSION_V1ALPHA2) throw invalid("apiVersion is unsupported for shape-2 plans.");
  const execution = obj(value["execution"], "execution");
  if (execution["backend"] !== "local" || typeof execution["cache"] !== "boolean" || execution["max_parallel"] !== 1) {
    throw invalid("execution is malformed.");
  }

  const inputs = obj(value["inputs"], "inputs");
  for (const [name, raw] of Object.entries(inputs)) {
    const input = obj(raw, `inputs.${name}`);
    descriptor(input["descriptor"], `inputs.${name}.descriptor`);
    str(input["value"], `inputs.${name}.value`);
    if (typeof input["sha256"] !== "string" || !SHA256.test(input["sha256"])) throw invalid(`inputs.${name} has an invalid hash.`);
    if (!Number.isSafeInteger(input["sizeBytes"]) || (input["sizeBytes"] as number) < 0) throw invalid(`inputs.${name} has an invalid size.`);
  }

  const rawSteps = arr(value["steps"], "steps");
  const order = new Map<string, number>();
  const facts = new Map<string, StepFacts>();

  // Pass 1: structure, contract snapshot, mode, ports, outputs, needs, implementation.
  rawSteps.forEach((rawStep, index) => {
    const at = `steps[${index}]`;
    const step = obj(rawStep, at);
    const id = str(step["id"], `${at}.id`);
    if (!SAFE_ID.test(id)) throw invalid("a step has an unsafe id.");
    if (order.has(id)) throw invalid(`step "${id}" is duplicated.`);
    order.set(id, index);

    const uses = str(step["uses"], `${at}.uses`);
    const contractIssues = validateOperationContract(step["contract"]);
    if (contractIssues.length > 0) throw invalid(`step "${id}" has an invalid contract snapshot: ${contractIssues[0]}`);
    const contract = step["contract"] as OperationContract;
    if (typeof step["operationContractFingerprint"] !== "string" || operationContractFingerprint(contract) !== step["operationContractFingerprint"]) {
      throw invalid(`step "${id}" contract snapshot does not match its fingerprint.`);
    }
    if (contract.id !== uses) throw invalid(`step "${id}" uses a different operation than its snapshot.`);
    if (step["operationVersion"] !== operationVersion(uses)) throw invalid(`step "${id}" operation version disagrees with its operation ID.`);
    const expectedMode = contract.kind === "tool" ? "tool" : "native-model";
    if (step["mode"] !== expectedMode) throw invalid(`step "${id}" mode disagrees with its contract.`);
    if (step["preset"] !== undefined) throw invalid(`step "${id}" carries a preset binding, which shape-2 plans do not use.`);

    const expected = contractPorts(contract);
    if (!same(step["ports"], expected)) throw invalid(`step "${id}" ports disagree with its contract.`);
    if (!same(step["outputs"], expected.outputs)) throw invalid(`step "${id}" outputs disagree with its contract.`);

    const needs = arr(step["needs"], `${at}.needs`).map((need) => str(need, `${at}.needs[]`));
    const impl = obj(step["implementation"], `${at}.implementation`);
    exactKeys(impl, ["name", "version", "analysis"], `${at}.implementation`);
    for (const field of ["name", "version", "analysis"]) str(impl[field], `${at}.implementation.${field}`);

    if (shape === 2 && step["tool"] !== undefined) throw invalid(`step "${id}" carries tool metadata, which shape-2 plans do not use.`);
    if (shape === 2 && contract.kind === "tool" && contract.requirements.installation !== "none") {
      throw invalid(`step "${id}" declares tool dependencies, which shape-2 plans cannot carry.`);
    }
    facts.set(id, { id, contract, needs, outputs: expected.outputs, inputs: expected.inputs });
  });

  // Dependencies: unknown, self, duplicate, edge agreement, valid order (hence acyclic).
  const expectedEdges: Array<{ from: string; to: string }> = [];
  for (const step of facts.values()) {
    const seen = new Set<string>();
    for (const need of step.needs) {
      if (need === step.id) throw invalid(`step "${step.id}" depends on itself.`);
      if (seen.has(need)) throw invalid(`step "${step.id}" lists dependency "${need}" more than once.`);
      seen.add(need);
      if (!facts.has(need)) throw invalid(`step "${step.id}" needs unknown step "${need}".`);
      if (order.get(need)! > order.get(step.id)!) throw invalid(`step "${step.id}" is ordered before its dependency "${need}".`);
      expectedEdges.push({ from: need, to: step.id });
    }
  }
  const edges = arr(value["edges"], "edges").map((edge, index) => {
    const e = obj(edge, `edges[${index}]`);
    exactKeys(e, ["from", "to"], `edges[${index}]`);
    return { from: str(e["from"], `edges[${index}].from`), to: str(e["to"], `edges[${index}].to`) };
  });
  const edgeKey = (edge: { from: string; to: string }): string => `${edge.from}\u0000${edge.to}`;
  const actualKeys = edges.map(edgeKey);
  if (new Set(actualKeys).size !== actualKeys.length) throw invalid("an edge is duplicated.");
  if (!same([...actualKeys].sort(), expectedEdges.map(edgeKey).sort())) throw invalid("edges disagree with the steps' dependencies.");

  // Pass 2: bindings and parameters.
  rawSteps.forEach((rawStep, index) => {
    const step = rawStep as Obj;
    const fact = facts.get(step["id"] as string)!;
    const at = `steps[${index}]`;
    const bound = new Set<string>();
    for (const [bindingIndex, rawBinding] of arr(step["bindings"], `${at}.bindings`).entries()) {
      const bat = `${at}.bindings[${bindingIndex}]`;
      const binding = obj(rawBinding, bat);
      exactKeys(binding, ["input", "value", "source"], bat);
      const name = str(binding["input"], `${bat}.input`);
      const port = fact.inputs.find((candidate) => candidate.name === name);
      if (!port) throw invalid(`step "${fact.id}" binds undeclared input "${name}".`);
      if (bound.has(name)) throw invalid(`step "${fact.id}" binds input "${name}" more than once.`);
      bound.add(name);
      const bindingValue = descriptor(binding["value"], `${bat}.value`);
      const source = obj(binding["source"], `${bat}.source`);

      let producer: OperationValueDescriptor;
      let cardinality: WorkflowCardinality | undefined;
      if (source["kind"] === "input") {
        exactKeys(source, ["kind", "name"], `${bat}.source`);
        const inputName = str(source["name"], `${bat}.source.name`);
        if (!Object.prototype.hasOwnProperty.call(inputs, inputName)) throw invalid(`step "${fact.id}" binds unknown workflow input "${inputName}".`);
        producer = (inputs[inputName] as Obj)["descriptor"] as OperationValueDescriptor;
      } else if (source["kind"] === "step") {
        exactKeys(source, ["kind", "stepId", "output"], `${bat}.source`);
        const stepId = str(source["stepId"], `${bat}.source.stepId`);
        const outputName = str(source["output"], `${bat}.source.output`);
        const producerFacts = facts.get(stepId);
        if (!producerFacts || stepId === fact.id) throw invalid(`step "${fact.id}" binds an unknown producer step "${stepId}".`);
        const output = producerFacts.outputs.find((candidate) => candidate.name === outputName);
        if (!output) throw invalid(`step "${fact.id}" binds unknown output "${stepId}.${outputName}".`);
        if (!fact.needs.includes(stepId)) throw invalid(`step "${fact.id}" binds "${stepId}" without listing it in needs.`);
        producer = output.value;
        cardinality = { minItems: output.minItems, ...(output.maxItems !== undefined ? { maxItems: output.maxItems } : {}) };
      } else {
        throw invalid(`${bat}.source.kind is unknown.`);
      }
      if (!same(bindingValue, producer)) throw invalid(`step "${fact.id}" binding "${name}" does not carry its producer's descriptor.`);
      const mismatches = checkAssignable(producer, port.value, cardinality);
      if (mismatches.length > 0) {
        throw invalid(`step "${fact.id}" binding "${name}" is not assignable: ${mismatches.map((m) => m.message).join(" ")}`);
      }
    }
    for (const port of fact.inputs) {
      if (port.required && !bound.has(port.name)) throw invalid(`step "${fact.id}" is missing its required input "${port.name}".`);
    }
    if (fact.contract.kind === "model" && !bound.has("input")) throw invalid(`step "${fact.id}" has no primary input binding.`);

    const parameters = obj(step["parameters"], `${at}.parameters`);
    exactKeys(parameters, ["supplied", "staticValues", "deferred"], `${at}.parameters`);
    const provided = validateProvidedOperationParameters(fact.contract, parameters["supplied"]);
    if (provided.errors.length > 0) throw invalid(`step "${fact.id}" has invalid parameters: ${provided.errors[0]!.message}`);
    if (!same(provided.supplied, parameters["supplied"])) throw invalid(`step "${fact.id}" supplied parameters are malformed.`);
    if (!same(provided.staticValues, parameters["staticValues"])) throw invalid(`step "${fact.id}" static parameter values disagree with its contract.`);
    if (!same(provided.unresolved, parameters["deferred"])) throw invalid(`step "${fact.id}" deferred parameters disagree with its contract.`);
    if (shape === 3) validateStoredToolMetadata(fact.id, fact.contract, step, invalid);
  });

  // Requirements: exactly one per step, agreeing with the contract.
  const requirementIds = new Set<string>();
  for (const [index, raw] of arr(value["requirements"], "requirements").entries()) {
    const at = `requirements[${index}]`;
    const requirement = obj(raw, at);
    const stepId = str(requirement["stepId"], `${at}.stepId`);
    const fact = facts.get(stepId);
    if (!fact) throw invalid("a requirement references an unknown step.");
    if (requirementIds.has(stepId)) throw invalid(`step "${stepId}" has more than one requirement entry.`);
    requirementIds.add(stepId);
    if (requirement["backend"] !== "local") throw invalid(`${at}.backend must be "local".`);
    const step = rawSteps[order.get(stepId)!] as Obj;
    if (requirement["operationVersion"] !== step["operationVersion"]) throw invalid(`step "${stepId}" requirement operation version disagrees with the step.`);
    if (fact.contract.requirements.installation === "ready") {
      if (fact.contract.kind !== "model") throw invalid(`step "${stepId}" installation requirement disagrees with its contract.`);
      const model = obj(requirement["model"], `${at}.model`);
      if (
        model["name"] !== fact.contract.model.name ||
        model["modelVersion"] !== fact.contract.model.modelVersion ||
        model["adapterVersion"] !== fact.contract.model.adapterVersion
      ) {
        throw invalid(`step "${stepId}" installation requirement disagrees with its contract.`);
      }
      if (typeof model["manifestSha256"] !== "string" || !SHA256.test(model["manifestSha256"])) throw invalid(`${at}.model.manifestSha256 is invalid.`);
      str(model["installationId"], `${at}.model.installationId`);
      str(model["environmentFingerprint"], `${at}.model.environmentFingerprint`);
      const runtime = obj(model["runtime"], `${at}.model.runtime`);
      if (runtime["kind"] !== "python") throw invalid(`${at}.model.runtime.kind must be "python".`);
      str(runtime["fingerprint"], `${at}.model.runtime.fingerprint`);
      arr(model["assets"], `${at}.model.assets`);
    } else if (requirement["model"] !== undefined) {
      throw invalid(`step "${stepId}" has an installation requirement its contract does not declare.`);
    }
  }
  for (const id of facts.keys()) if (!requirementIds.has(id)) throw invalid(`step "${id}" has no requirement entry.`);

  // Companions: one inventory per native step's primary port, agreeing with the contract.
  const groups = new Set<string>();
  for (const [index, raw] of arr(value["companions"], "companions").entries()) {
    const at = `companions[${index}]`;
    const group = obj(raw, at);
    exactKeys(group, ["stepId", "port", "discovery", "files"], at);
    const stepId = str(group["stepId"], `${at}.stepId`);
    const fact = facts.get(stepId);
    if (!fact) throw invalid("a companion group references an unknown step.");
    if (fact.contract.kind !== "model") throw invalid(`step "${stepId}" is not a native model step and has no companion inventory.`);
    const port = str(group["port"], `${at}.port`);
    if (port !== "input") throw invalid(`${at}.port is not the primary input.`);
    if (groups.has(stepId)) throw invalid(`step "${stepId}" has more than one companion inventory.`);
    groups.add(stepId);
    const discovery = fact.contract.companions.discovery;
    if (group["discovery"] !== discovery) throw invalid(`step "${stepId}" companion discovery disagrees with its contract.`);
    const files = arr(group["files"], `${at}.files`);
    if (discovery === "none" && files.length > 0) throw invalid(`step "${stepId}" declares companion files but its contract has none.`);
    const step = rawSteps[order.get(stepId)!] as Obj;
    const primary = (step["bindings"] as Obj[]).find((binding) => binding["input"] === "input");
    const fromStep = (primary?.["source"] as Obj | undefined)?.["kind"] === "step";
    if (fromStep && discovery === "adapter-hook") throw invalid(`step "${stepId}" needs companions that cannot be bound to a producer step.`);
    let previous = "";
    const seen = new Set<string>();
    for (const [fileIndex, rawFile] of files.entries()) {
      const fat = `${at}.files[${fileIndex}]`;
      const file = obj(rawFile, fat);
      exactKeys(file, ["id", "declaredSourcePath", "sourcePath", "fileName", "sha256", "sizeBytes"], fat);
      const id = str(file["id"], `${fat}.id`);
      if (!COMPANION_ID.test(id) || seen.has(id)) throw invalid("a companion has an unsafe or duplicate id.");
      seen.add(id);
      if (id < previous) throw invalid(`${at}.files are not sorted by id.`);
      previous = id;
      for (const field of ["declaredSourcePath", "sourcePath", "fileName"]) str(file[field], `${fat}.${field}`);
      if (typeof file["sha256"] !== "string" || !SHA256.test(file["sha256"])) throw invalid("a companion has an invalid hash.");
      if (!Number.isSafeInteger(file["sizeBytes"]) || (file["sizeBytes"] as number) <= 0) throw invalid("a companion has an invalid size.");
    }
  }
  for (const fact of facts.values()) {
    if (fact.contract.kind === "model" && !groups.has(fact.id)) throw invalid(`step "${fact.id}" is missing its companion inventory.`);
  }
  return value as unknown as WorkflowNativePlan;
}
