import { STRUCTURE_EXTENSIONS } from "../analysis/structure-input.js";
import {
  MAX_PROTEIN_SEQUENCE_LENGTH,
  adapterCatalog,
  buildBoltzMonomerInput,
  normalizeProteinSequence,
} from "@moldesk/adapters";
import type {
  BoltzMonomerInput,
  ModelAdapterDefinition,
  ModelOperationProjection,
  OperationContract,
  OperationInputContract,
  OperationValueDescriptor,
} from "@moldesk/adapters";
import { listAvailableModels } from "@moldesk/registry";
import { MoldeskError } from "../errors.js";
import { operationContractFingerprint } from "../operations/fingerprint.js";
import { createOperationRegistry, type OperationRegistry } from "../operations/registry.js";
import type { ToolRegistry } from "../operations/tool-registry.js";
import { getDefaultToolRegistry } from "../operations/tools/catalog.js";
import { canonicalSha256 } from "./canonical.js";
import {
  WORKFLOW_API_VERSION_V1ALPHA1,
  WORKFLOW_API_VERSION_V1ALPHA2,
  type WorkflowApiVersion,
} from "./versions.js";

export type WorkflowValueType = "structure_file" | "protein_sequence" | "protein_structure" | "json";

export type WorkflowBackend = "local";

export interface WorkflowOperationInput {
  name: string;
  type: WorkflowValueType;
  required: boolean;
  formats?: readonly string[];
}

export interface WorkflowOperationOutput {
  name: string;
  type: WorkflowValueType;
}

export interface WorkflowOperation {
  uses: string;
  summary: string;
  backend: WorkflowBackend;
  inputs: readonly WorkflowOperationInput[];
  outputs: readonly WorkflowOperationOutput[];
  requirements: {
    model?: string;
    structureFormats?: readonly string[];
    singleChain?: boolean;
  };
}

export const WORKFLOW_INPUT_TYPES = ["structure_file", "protein_sequence"] as const;

const STRUCTURE_FORMATS = STRUCTURE_EXTENSIONS;

export const WORKFLOW_OPERATIONS = {
  "moldesk/import-structure@1": {
    uses: "moldesk/import-structure@1",
    summary: "Validate a local PDB/mmCIF file containing a protein chain.",
    backend: "local",
    inputs: [{ name: "file", type: "structure_file", required: true, formats: STRUCTURE_FORMATS }],
    outputs: [{ name: "structure", type: "protein_structure" }],
    requirements: { structureFormats: STRUCTURE_FORMATS },
  },
  "moldesk/structure-analysis@1": {
    uses: "moldesk/structure-analysis@1",
    summary: "Summarize a protein structure as a moldesk.analysis envelope.",
    backend: "local",
    inputs: [{ name: "structure", type: "protein_structure", required: true }],
    outputs: [{ name: "report", type: "json" }],
    requirements: {},
  },
  "moldesk/boltz@1": {
    uses: "moldesk/boltz@1",
    summary: "Predict one protein chain with a ready local Boltz installation.",
    backend: "local",
    inputs: [{ name: "sequence", type: "protein_sequence", required: true }],
    outputs: [{ name: "structure", type: "protein_structure" }],
    requirements: { model: "boltz", singleChain: true },
  },
} as const satisfies Record<string, WorkflowOperation>;

export type WorkflowOperationId = keyof typeof WORKFLOW_OPERATIONS;

export const WORKFLOW_OPERATION_IDS = Object.freeze(Object.keys(WORKFLOW_OPERATIONS)) as readonly WorkflowOperationId[];

export function getWorkflowOperation(uses: string): WorkflowOperation | undefined {
  return (WORKFLOW_OPERATIONS as Record<string, WorkflowOperation>)[uses];
}

/** One discovery entry: the legacy fields for the three historical IDs, plus additive shared data. */
export type WorkflowCatalogEntry = Partial<WorkflowOperation> & {
  uses: string;
  summary: string;
  backend: WorkflowBackend;
  apiVersions: WorkflowApiVersion[];
  mode: WorkflowOperationMode;
  /** The underlying shared descriptor. */
  operation: OperationContract;
  operationContractFingerprint: string;
  ports: Partial<Record<WorkflowApiVersion, WorkflowVersionPorts>>;
};

/**
 * Complete workflow discovery catalog: the three historical entries first (existing order and
 * public fields), then native IDs sorted locale-independently. One entry per `uses`.
 */
export function workflowOperationCatalog(catalog: WorkflowOperationCatalog = defaultWorkflowOperationCatalog()): WorkflowCatalogEntry[] {
  return catalog.list().map((entry) => {
    const legacy = (WORKFLOW_OPERATIONS as Record<string, WorkflowOperation>)[entry.uses];
    return {
      ...(legacy ? JSON.parse(JSON.stringify(legacy)) : { backend: "local" as const }),
      uses: entry.uses,
      summary: entry.summary,
      apiVersions: [...entry.apiVersions],
      mode: entry.mode,
      operation: JSON.parse(JSON.stringify(entry.contract)),
      operationContractFingerprint: entry.operationContractFingerprint,
      ports: JSON.parse(JSON.stringify(entry.ports)),
    } as WorkflowCatalogEntry;
  });
}

// Sequence normalization and the Boltz monomer job are adapter-owned; re-exported for compatibility.
export { MAX_PROTEIN_SEQUENCE_LENGTH, buildBoltzMonomerInput, normalizeProteinSequence };
export type { BoltzMonomerInput };

// ---------------------------------------------------------------------------------------------
// Workflow catalog: resolved operation descriptors built from a shared registry plus explicit
// legacy compatibility projections. Serializable; never holds a function.
// ---------------------------------------------------------------------------------------------

export type WorkflowOperationMode = "tool" | "native-model" | "preset";

export interface WorkflowInputPort {
  name: string;
  value: OperationValueDescriptor;
  required: boolean;
  /** Historical v1alpha1 token; present only on legacy-language ports. */
  legacyType?: WorkflowValueType;
}

export interface WorkflowOutputPort {
  name: string;
  value: OperationValueDescriptor;
  minItems: number;
  maxItems?: number;
  legacyType?: WorkflowValueType;
}

export interface WorkflowVersionPorts {
  inputs: WorkflowInputPort[];
  outputs: WorkflowOutputPort[];
}

export interface WorkflowPresetBinding {
  id: string;
  /** Contract ID of the native model contract the preset drives. */
  contractId: string;
  inputs: WorkflowInputPort[];
  fixedParameters: Record<string, string>;
  projections: Array<{ name: string; collection: string; format: string }>;
  /** Covers ID, declared inputs, fixed parameters and projections (never callback source). */
  bindingFingerprint: string;
}

export interface WorkflowResolvedOperation {
  uses: string;
  summary: string;
  apiVersions: WorkflowApiVersion[];
  mode: WorkflowOperationMode;
  contract: OperationContract;
  operationContractFingerprint: string;
  /** Version-specific ports; only entries for supported versions exist. */
  ports: Partial<Record<WorkflowApiVersion, WorkflowVersionPorts>>;
  preset?: WorkflowPresetBinding;
}

export interface WorkflowOperationCatalog {
  /** Three historical entries first (existing order), then native IDs sorted locale-independently. */
  list(): readonly WorkflowResolvedOperation[];
  /** Exact lookup; `apiVersion` restricts to operations supported by that language version. */
  resolve(uses: string, apiVersion?: WorkflowApiVersion): WorkflowResolvedOperation | undefined;
  readonly registry: OperationRegistry;
  readonly adapters: Readonly<Record<string, ModelAdapterDefinition>>;
  /** Executable tool definitions backing every runnable tool entry. Absent for metadata-only catalogs. */
  readonly tools?: ToolRegistry;
}

export interface CreateWorkflowOperationCatalogOptions {
  registry: OperationRegistry;
  adapters: Readonly<Record<string, ModelAdapterDefinition>>;
  /**
   * Authoritative executable tools. When supplied, every tool must match the shared registry's
   * contract exactly, and every non-legacy tool is advertised for `v1alpha2`.
   */
  tools?: ToolRegistry;
}

const LEGACY_IDS = Object.keys(WORKFLOW_OPERATIONS);
const LEGACY_PRESET_ALIASES: Readonly<Record<string, string>> = Object.freeze({ "moldesk/boltz@1": "boltz" });

const bad = (message: string): never => {
  throw new MoldeskError({
    code: "INVALID_WORKFLOW_CATALOG",
    message: `Cannot build the workflow operation catalog: ${message}`,
    remediation: "Fix the operation contract, adapter preset or legacy projection so they agree.",
  });
};

function legacyTokenOf(value: OperationValueDescriptor): WorkflowValueType {
  if (value.kind === "value") return value.semantic === "protein_sequence" ? "protein_sequence" : "json";
  if (value.semantic === "json") return "json";
  return value.containsProtein === true ? "protein_structure" : "structure_file";
}

export function contractPorts(contract: OperationContract): WorkflowVersionPorts {
  return {
    inputs: contract.inputs.map((input) => ({ name: input.name, value: structuredClone(input.value), required: input.required })),
    outputs: contract.outputs.map((output) => ({
      name: output.name,
      value: structuredClone(output.value),
      minItems: output.minItems,
      ...(output.maxItems !== undefined ? { maxItems: output.maxItems } : {}),
    })),
  };
}

function withLegacy(ports: WorkflowVersionPorts): WorkflowVersionPorts {
  return {
    inputs: ports.inputs.map((input) => ({ ...input, legacyType: legacyTokenOf(input.value) })),
    outputs: ports.outputs.map((output) => ({ ...output, legacyType: legacyTokenOf(output.value) })),
  };
}

function legacyFacade(entry: WorkflowResolvedOperation): WorkflowOperation {
  const ports = entry.ports[WORKFLOW_API_VERSION_V1ALPHA1]!;
  const known = WORKFLOW_OPERATIONS[entry.uses as WorkflowOperationId] as WorkflowOperation;
  return {
    uses: entry.uses,
    summary: entry.summary,
    backend: "local",
    inputs: ports.inputs.map((port) => ({
      name: port.name,
      type: port.legacyType!,
      required: port.required,
      ...(port.value.kind === "file" && known.inputs.find((i) => i.name === port.name)?.formats ? { formats: port.value.formats } : {}),
    })),
    outputs: ports.outputs.map((port) => ({ name: port.name, type: port.legacyType! })),
    requirements: known.requirements,
  };
}

function presetEntry(
  uses: string,
  modelName: string,
  registry: OperationRegistry,
  adapters: Readonly<Record<string, ModelAdapterDefinition>>,
): WorkflowResolvedOperation | undefined {
  const adapter = adapters[modelName];
  const contract = registry.forModel(modelName);
  const preset = adapter?.operationRuntime?.presets?.find((candidate) => candidate.id === uses);
  if (!adapter || !contract || !preset) return undefined;
  const duplicates = adapter.operationRuntime!.presets!.filter((candidate) => candidate.id === uses);
  if (duplicates.length > 1) bad(`preset "${uses}" is declared more than once.`);
  const projections = preset.projections as readonly ModelOperationProjection[];
  const outputs: WorkflowOutputPort[] = projections.map((projection) => {
    const collection = contract.outputs.find((output) => output.name === projection.collection);
    if (!collection) return bad(`preset "${uses}" projects unknown collection "${projection.collection}".`);
    if (collection.value.kind !== "file" || !collection.value.formats.includes(projection.format)) {
      return bad(`preset "${uses}" projects format ${projection.format}, absent from "${projection.collection}".`);
    }
    // The preset prepares one protein chain: its projection is an explicit exact-one protein structure.
    return {
      name: projection.name,
      value: { kind: "file", semantic: collection.value.semantic, formats: [projection.format], containsProtein: true },
      minItems: 1,
      maxItems: 1,
    };
  });
  const inputs: WorkflowInputPort[] = (preset.inputs as readonly OperationInputContract[]).map((input) => ({
    name: input.name,
    value: structuredClone(input.value),
    required: input.required,
  }));
  for (const name of Object.keys(preset.parameters)) {
    if (!contract.parameters.some((param) => param.name === name)) bad(`preset "${uses}" fixes undeclared parameter "${name}".`);
  }
  const body = {
    id: preset.id,
    inputs,
    fixedParameters: { ...preset.parameters },
    projections: projections.map((p) => ({ name: p.name, collection: p.collection, format: p.format })),
  };
  return {
    uses,
    summary: (WORKFLOW_OPERATIONS as Record<string, WorkflowOperation>)[uses]?.summary ?? contract.summary,
    apiVersions: [WORKFLOW_API_VERSION_V1ALPHA1],
    mode: "preset",
    contract,
    operationContractFingerprint: operationContractFingerprint(contract),
    ports: { [WORKFLOW_API_VERSION_V1ALPHA1]: withLegacy({ inputs, outputs }) },
    preset: { ...body, contractId: contract.id, bindingFingerprint: canonicalSha256(body) },
  };
}

/**
 * Build the catalog from an injected registry and adapters. They are authoritative: nothing falls
 * back to global contracts or adapters, and no adapter hook is invoked.
 */
export function createWorkflowOperationCatalog(options: CreateWorkflowOperationCatalogOptions): WorkflowOperationCatalog {
  const { registry, adapters, tools } = options;
  if (tools) {
    for (const definition of tools.list()) {
      const shared = registry.get(definition.contract.id);
      if (!shared || canonicalSha256(shared) !== canonicalSha256(definition.contract)) {
        bad(`tool "${definition.contract.id}" is missing from, or disagrees with, the shared operation registry.`);
      }
    }
  }
  const entries: WorkflowResolvedOperation[] = [];
  const seen = new Set<string>();
  const push = (entry: WorkflowResolvedOperation): void => {
    if (seen.has(entry.uses)) bad(`operation "${entry.uses}" is exposed more than once.`);
    seen.add(entry.uses);
    entries.push(entry);
  };

  for (const uses of LEGACY_IDS) {
    let entry: WorkflowResolvedOperation | undefined;
    if (uses in LEGACY_PRESET_ALIASES) {
      entry = presetEntry(uses, LEGACY_PRESET_ALIASES[uses]!, registry, adapters);
    } else {
      const contract = registry.get(uses);
      if (contract?.kind === "tool") {
        if (tools && !tools.get(uses)) bad(`tool "${uses}" has no executable definition.`);
        entry = {
          uses,
          summary: contract.summary,
          apiVersions: [WORKFLOW_API_VERSION_V1ALPHA1, WORKFLOW_API_VERSION_V1ALPHA2],
          mode: "tool",
          contract,
          operationContractFingerprint: operationContractFingerprint(contract),
          ports: {
            [WORKFLOW_API_VERSION_V1ALPHA1]: withLegacy(contractPorts(contract)),
            [WORKFLOW_API_VERSION_V1ALPHA2]: contractPorts(contract),
          },
        };
      }
    }
    if (!entry) continue;
    const facade = legacyFacade(entry);
    const known = (WORKFLOW_OPERATIONS as Record<string, WorkflowOperation>)[uses]!;
    if (canonicalSha256({ ...facade, summary: "" }) !== canonicalSha256({ ...known, summary: "" })) {
      bad(`legacy projection for "${uses}" disagrees with its shared contract.`);
    }
    push(entry);
  }

  const legacy = new Set(LEGACY_IDS);
  const native = registry
    .list()
    .filter((contract) => !legacy.has(contract.id) && (contract.kind === "model" || (tools !== undefined && tools.get(contract.id) !== undefined)))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const contract of native) {
    push({
      uses: contract.id,
      summary: contract.summary,
      apiVersions: [WORKFLOW_API_VERSION_V1ALPHA2],
      mode: contract.kind === "tool" ? "tool" : "native-model",
      contract,
      operationContractFingerprint: operationContractFingerprint(contract),
      ports: { [WORKFLOW_API_VERSION_V1ALPHA2]: contractPorts(contract) },
    });
  }

  const byId = new Map(entries.map((entry) => [entry.uses, entry]));
  return Object.freeze({
    list: () => entries,
    resolve: (uses: string, apiVersion?: WorkflowApiVersion) => {
      const entry = byId.get(uses);
      if (!entry) return undefined;
      return apiVersion === undefined || entry.apiVersions.includes(apiVersion) ? entry : undefined;
    },
    registry,
    adapters,
    ...(tools ? { tools } : {}),
  });
}

let defaultCatalog: WorkflowOperationCatalog | undefined;

/** Catalog over the bundled contracts and adapters, built once. */
export function defaultWorkflowOperationCatalog(): WorkflowOperationCatalog {
  if (!defaultCatalog) {
    const tools = getDefaultToolRegistry();
    const registry = createOperationRegistry({
      manifests: operationContractCatalogManifests(),
      adapters: adapterCatalog,
      tools: tools.contracts(),
    });
    defaultCatalog = createWorkflowOperationCatalog({ registry, adapters: adapterCatalog, tools });
  }
  return defaultCatalog;
}

function operationContractCatalogManifests() {
  return listAvailableModels();
}
