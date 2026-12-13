/** Immutable registry of compiled tool definitions. Construction is pure. */
import type { ToolOperationContract } from "@moldesk/adapters";
import { MoldeskError } from "../errors.js";
import { cloneData, compareStrings, deepFreeze } from "./data.js";
import {
  invalidToolDefinition,
  validateToolDefinition,
  type ToolDefinition,
} from "./tool-definition.js";
import type { ToolDependencyResolver } from "./tool-dependencies.js";
import { toolDefinitionSha256 } from "./tool-identity.js";

export interface ToolRegistryDescription {
  readonly contract: ToolOperationContract;
  readonly implementationVersion: string;
  readonly definitionSha256: string;
  readonly reportDataSchema?: Record<string, unknown>;
  readonly dependencies: readonly string[];
  readonly effects: { readonly network: "none" | "public-read" };
  readonly cache: ToolOperationContract["policies"]["cache"];
}

export interface CreateToolRegistryOptions {
  readonly definitions: readonly ToolDefinition[];
  readonly dependencies: readonly ToolDependencyResolver[];
}

export interface ToolRegistry {
  list(): readonly ToolDefinition[];
  get(operationId: string): ToolDefinition | undefined;
  getByHandler(handlerKey: string): ToolDefinition | undefined;
  contracts(): readonly ToolOperationContract[];
  describe(operationId: string): ToolRegistryDescription | undefined;
  dependencyResolver(id: string): ToolDependencyResolver | undefined;
  dependencyResolvers(): readonly ToolDependencyResolver[];
}

export function declaredDependencyIds(contract: ToolOperationContract): string[] {
  return contract.requirements.installation === "tool-dependencies"
    ? contract.requirements.dependencies.map((dep) => dep.id)
    : [];
}

export function createToolRegistry(options: CreateToolRegistryOptions): ToolRegistry {
  const diagnostics: string[] = [];
  const resolvers = new Map<string, ToolDependencyResolver>();
  for (const resolver of options.dependencies) {
    if (!resolver || typeof resolver.id !== "string" || typeof resolver.resolve !== "function" || typeof resolver.verify !== "function") {
      diagnostics.push("Dependency resolver must have an id, resolve and verify.");
      continue;
    }
    if (resolvers.has(resolver.id)) diagnostics.push(`Duplicate dependency resolver "${resolver.id}".`);
    resolvers.set(resolver.id, resolver);
  }

  const byId = new Map<string, ToolDefinition>();
  const byHandler = new Map<string, ToolDefinition>();
  const stored: ToolDefinition[] = [];
  for (const definition of options.definitions) {
    const errors = validateToolDefinition(definition);
    if (errors.length > 0) {
      diagnostics.push(...errors);
      continue;
    }
    const contract = deepFreeze(cloneData(definition.contract));
    const schema = definition.reportDataSchema === undefined ? undefined : deepFreeze(cloneData(definition.reportDataSchema));
    const frozen: ToolDefinition = Object.freeze({
      contract,
      implementationVersion: definition.implementationVersion,
      ...(schema === undefined ? {} : { reportDataSchema: schema }),
      execute: definition.execute,
      ...(definition.materializeCacheHit ? { materializeCacheHit: definition.materializeCacheHit } : {}),
    });
    if (byId.has(contract.id)) diagnostics.push(`Duplicate tool operation id "${contract.id}".`);
    const handler = contract.execution.handler;
    if (byHandler.has(handler)) diagnostics.push(`Duplicate tool handler key "${handler}".`);
    for (const id of declaredDependencyIds(contract)) {
      if (!resolvers.has(id)) diagnostics.push(`Tool "${contract.id}" declares dependency "${id}" with no registered resolver.`);
    }
    byId.set(contract.id, frozen);
    byHandler.set(handler, frozen);
    stored.push(frozen);
  }
  if (diagnostics.length > 0) {
    const unique = [...new Set(diagnostics)].sort(compareStrings);
    throw invalidToolDefinition(`Invalid tool registry: ${unique[0]}${unique.length > 1 ? ` (+${unique.length - 1} more)` : ""}`, {
      diagnostics: unique,
    });
  }

  const sorted = Object.freeze([...stored].sort((a, b) => compareStrings(a.contract.id, b.contract.id)));
  const contracts = Object.freeze(sorted.map((definition) => definition.contract));
  const resolverList = Object.freeze([...resolvers.values()].sort((a, b) => compareStrings(a.id, b.id)));

  return Object.freeze({
    list: () => sorted,
    get: (operationId: string) => byId.get(operationId),
    getByHandler: (handlerKey: string) => byHandler.get(handlerKey),
    contracts: () => contracts,
    describe(operationId: string): ToolRegistryDescription | undefined {
      const definition = byId.get(operationId);
      if (!definition) return undefined;
      const contract = cloneData(definition.contract);
      const schema = definition.reportDataSchema === undefined ? undefined : cloneData(definition.reportDataSchema);
      return {
        contract,
        implementationVersion: definition.implementationVersion,
        definitionSha256: toolDefinitionSha256({
          contract: definition.contract,
          implementationVersion: definition.implementationVersion,
          reportDataSchema: definition.reportDataSchema,
        }),
        ...(schema === undefined ? {} : { reportDataSchema: schema }),
        dependencies: declaredDependencyIds(definition.contract),
        effects: { network: definition.contract.effects?.network ?? "none" },
        cache: cloneData(definition.contract.policies.cache),
      };
    },
    dependencyResolver: (id: string) => resolvers.get(id),
    dependencyResolvers: () => resolverList,
  });
}

export function unknownToolOperation(operationId: string): MoldeskError {
  return new MoldeskError({
    code: "UNKNOWN_TOOL_OPERATION",
    message: `No tool operation is registered for ${JSON.stringify(operationId)}.`,
    remediation: "Use an operation ID listed by `moldesk tools list`.",
  });
}
