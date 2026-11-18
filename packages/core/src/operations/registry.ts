import type { ModelAdapterDefinition, ModelOperationContract, OperationContract, ToolOperationContract } from "@moldesk/adapters";
import { adapterCatalog, validateAdapterCatalog } from "@moldesk/adapters";
import { listAvailableModels } from "@moldesk/registry";
import type { ModelManifestV1 } from "@moldesk/registry";
import { MoldeskError } from "../errors.js";
import { BUILTIN_TOOL_OPERATION_CONTRACTS } from "./builtins.js";
import { compareStrings, isolate } from "./data.js";
import { createModelOperationContract } from "./model-contracts.js";
import { validateOperationContract } from "./validation.js";

export interface CreateOperationRegistryOptions {
  readonly manifests: readonly ModelManifestV1[];
  readonly adapters: Readonly<Record<string, ModelAdapterDefinition>>;
  readonly tools?: readonly ToolOperationContract[];
}

export interface OperationRegistry {
  list(): readonly OperationContract[];
  get(id: string): OperationContract | undefined;
  forModel(modelName: string): ModelOperationContract | undefined;
}

function invalid(message: string, diagnostics: readonly string[]): never {
  throw new MoldeskError({
    code: "INVALID_OPERATION_CONTRACT",
    message: `${message}: ${diagnostics[0]}${diagnostics.length > 1 ? ` (+${diagnostics.length - 1} more)` : ""}`,
    remediation: "Fix the reported manifest, adapter metadata or tool contract so every operation is valid and unique.",
    details: { diagnostics: [...diagnostics] },
  });
}

/**
 * Build a registry from explicitly supplied manifests, adapters and tools. It reads no default
 * manifests, global adapters, installed state, cwd or configuration, and runs no adapter hook.
 */
export function createOperationRegistry(options: CreateOperationRegistryOptions): OperationRegistry {
  const manifestsByName = new Map<string, ModelManifestV1>();
  const diagnostics: string[] = [];
  for (const manifest of options.manifests) {
    if (manifestsByName.has(manifest.name)) diagnostics.push(`Duplicate manifest name "${manifest.name}".`);
    manifestsByName.set(manifest.name, manifest);
  }
  if (diagnostics.length > 0) invalid("Invalid operation registry", diagnostics.sort(compareStrings));

  const catalogErrors = validateAdapterCatalog(options.manifests, options.adapters as Record<string, ModelAdapterDefinition>);
  if (catalogErrors.length > 0) invalid("Invalid operation registry", catalogErrors);

  const contracts: OperationContract[] = [];
  for (const name of Object.keys(options.adapters).sort(compareStrings)) {
    contracts.push(createModelOperationContract(manifestsByName.get(name)!, options.adapters[name]!));
  }
  for (const tool of options.tools ?? BUILTIN_TOOL_OPERATION_CONTRACTS) {
    const errors = validateOperationContract(tool);
    if (errors.length === 0 && (tool as { kind: unknown }).kind !== "tool") errors.push("Tool contract kind must be \"tool\".");
    if (errors.length > 0) invalid("Invalid tool operation contract", errors);
    contracts.push(isolate(tool));
  }

  const byId = new Map<string, OperationContract>();
  const byModel = new Map<string, ModelOperationContract>();
  for (const contract of contracts) {
    if (byId.has(contract.id)) diagnostics.push(`Duplicate operation id "${contract.id}".`);
    byId.set(contract.id, contract);
    if (contract.kind === "model") byModel.set(contract.model.name, contract);
  }
  if (diagnostics.length > 0) invalid("Invalid operation registry", diagnostics.sort(compareStrings));

  const sorted = Object.freeze([...contracts].sort((a, b) => compareStrings(a.id, b.id)));
  return Object.freeze({
    list: () => sorted,
    get: (id: string) => byId.get(id),
    forModel: (modelName: string) => byModel.get(modelName),
  });
}

let defaultRegistry: OperationRegistry | undefined;

function getDefaultRegistry(): OperationRegistry {
  defaultRegistry ??= createOperationRegistry({ manifests: listAvailableModels(), adapters: adapterCatalog });
  return defaultRegistry;
}

/** All shared operation contracts (native model contracts and CPU tools), sorted by ID. */
export function operationContractCatalog(): readonly OperationContract[] {
  return getDefaultRegistry().list();
}

export function getOperationContract(id: string): OperationContract | undefined {
  return getDefaultRegistry().get(id);
}

export function getModelOperationContract(modelName: string): ModelOperationContract | undefined {
  return getDefaultRegistry().forModel(modelName);
}
