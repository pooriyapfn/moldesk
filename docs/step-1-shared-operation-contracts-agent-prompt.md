# Implementation prompt: shared operation contracts, architecture step 1

You are implementing **step 1: define shared operation contracts** in MoleculeDesk. Execute the implementation checklist below. The architecture, scope, names, ownership, and acceptance criteria are prescribed. Do not substitute another design, write only a proposal, or expand into steps 2–4.

Repository: `/Users/pooriyakalantari/Desktop/project/MoleculeDesk`.

## 1. Working rules

1. Read applicable `AGENTS.md` instructions before editing. Do not use the word `codex`, in any capitalization, in branch names, commit subjects/bodies, or pull request titles/descriptions.
2. Inspect `git status --short` and the existing diff before editing. This working tree already contained changes in workflow execution, compilation, storage, core exports, CLI commands, Studio, and plugin references when this prompt was prepared. Preserve all existing work, including deletions. Do not reset, restore, overwrite, stage, or commit unrelated changes.
3. Complete the authorized implementation and verification. Do not stop after planning or ask for approval for routine implementation choices. Do not create a commit, PR, deployment, or release unless separately requested.
4. Follow this checklist in order. Treat its architecture, APIs, file ownership, data matrices, and compatibility decisions as fixed requirements. Do not replace them with your own plan, redesign the interfaces, change the specified operation IDs, or choose different compatibility behavior.
5. If the source has changed so materially that a prescribed change contradicts its actual behavior, identify the exact file and contradiction. Continue independent, compatible checklist items. Do not invent capabilities, weaken checks, or silently alter the design to hide the discrepancy.
6. Add no dependencies, workspace package, package version bump, manifest schema version, database migration, code generation framework, plugin loader, or network requirement.
7. This is **architecture step 1**, not a request to redo the repository's earlier implementation phases.

## 2. Deliverable and boundary

Deliver an additive, versioned, serializable contract layer that describes every currently compiled model adapter and the two existing CPU workflow tools. Core must assemble model contracts by combining each adapter's new semantic metadata with its existing parameter descriptors and registry manifest.

The result must describe:

- Typed input ports, including the distinction between inline values and files.
- Native model input formats and adapter-owned validation.
- Every output collection, its semantic type, extensions, source output ID/glob, and minimum/maximum item count.
- Existing parameter types, bounds, enums, integer constraints, static defaults, and random/default-provider metadata.
- Model/version requirements and the ready local Python installation requirement.
- Companion discovery and the requirement to snapshot/hash the primary input and declared companions.
- Explicit caching, interrupted-attempt, completed-output reuse, retry, cancellation, and artifact-verification policies.
- A stable fingerprint of the contract description for later planning integration.

These contracts are metadata. Do not implement an executor or expose newly executable workflow operations in this change.

**Do not change behavior in these files:**

- `packages/core/src/run.ts`
- `packages/core/src/run-lifecycle.ts`
- `packages/core/src/workflows/operations.ts`
- `packages/core/src/workflows/schema.ts`
- `packages/core/src/workflows/compiler.ts`
- `packages/core/src/workflows/execute.ts`
- `packages/core/src/workflows/store.ts`
- `packages/core/src/workflows/approval.ts`
- `packages/core/src/describe/describe.ts`
- `packages/core/src/analysis/interface.ts`
- `packages/core/src/analysis/boltz-artifacts.ts`
- `packages/core/src/cloud/**`
- `packages/runtime/src/**`
- `apps/cli/src/**`
- `models/*/manifest.yaml`

In particular:

1. Preserve the current three workflow IDs and their existing ports, accepted YAML, output types, defaults, schema, plan IDs, approval behavior, persisted records, resume semantics, and artifact handling.
2. Do not replace `WORKFLOW_OPERATIONS` or change `WorkflowOperationId` to `string`. Workflows switch to shared contracts in step 3.
3. Do not move `buildBoltzMonomerInput`, Boltz job preparation, or prediction/sidecar pairing in this step. That belongs to step 2.
4. Do not add a Boltz-complex workflow, multi-chain interface scoring, pMHC example, collection selection syntax, collection fan-out, parallel execution, cloud workflows, or automatic retries.
5. Do not register interface scoring as an executable operation. Tool execution through a shared interface is step 4. This step includes metadata for the two CPU operations that already exist and a contract type capable of representing later tool integrations.
6. Preserve `RunModelOptions.params: Record<string, string>` and the current `validateParams` and `prepareRunParams` behavior. Do not introduce a competing parameter validator or modify their default precedence.

## 3. Read these sources first

Read these as implementation context; reading is not authorization to refactor them:

1. `packages/adapters/src/index.ts`: `ParamDescriptor`, `RunContext`, `ModelAdapterDefinition`, dynamic defaults, and companion hooks.
2. `packages/adapters/src/catalog.ts`, `params.ts`, `outputs.ts`, and `scripts/validate-catalog.mjs`.
3. All seven adapter `index.ts` files and their corresponding manifests under `models/`.
4. `packages/registry/src/schema.ts`: `ModelManifestV1`, input formats, output specifications, runtime declarations, and safe output globs.
5. `packages/core/src/run.ts` and `run-lifecycle.ts`: native execution, snapshots, parameter defaults, child-run callbacks, collected output records, and pre-/post-allocation failure behavior.
6. `packages/runtime/src/filesystem/companion-inputs.ts`: discovery, confinement, and staging already exist here.
7. `packages/core/src/workflows/operations.ts`, `schema.ts`, `compiler.ts`, `execute.ts`, and `store.ts`.
8. `packages/core/src/describe/describe.ts`: discovery currently resolves platform defaults and suppresses random values. The new contract catalog must not call this discovery path.
9. `packages/core/src/analysis/structure-input.ts`, `analysis/analyze.ts`, `analysis/interface.ts`, and `analysis/boltz-artifacts.ts`.
10. `packages/adapters/src/boltz/visualization.ts` and `opendde/visualization.ts`: prediction associations are integration-specific; Boltz's model index is not a confidence rank.
11. `packages/core/src/index.ts`, package `package.json`/`tsconfig.json` files, root `tsconfig.json`, and `scripts/pack-verify.mjs`.
12. Existing adapter catalog/parameter/output tests and workflow schema/compiler/executor/store tests.

## 4. Fixed architecture

### 4.1 Ownership and dependency direction

- Put the shared structural TypeScript contracts and the adapter-metadata validator in `@moldesk/adapters`.
- Put metadata assembly, built-in CPU descriptors, the registry, assembled-contract validation, and contract fingerprinting in `@moldesk/core/src/operations/`.
- Each model owns its semantic metadata in `packages/adapters/src/<model>/operation.ts`.
- The manifest remains the source of truth for native input extensions, output IDs/globs/requiredness, upstream model version, and adapter version.
- `adapter.params` remains the source of truth for accepted parameter descriptors. The existing hooks remain the source of truth for actual default resolution, input validation, companion discovery, commands, and output collection.
- Adapters must not import `@moldesk/core`, core source paths, installed-model state, workflow types, or analysis modules. Existing type-only references to registry/runtime/visualizer contracts remain valid.
- Use relative `.js` imports in TypeScript, consistent with this repository's NodeNext configuration. Public cross-package imports must use package entry points.
- No source-tree scans, dynamic module-path discovery, mutable global registration, or hard-coded seven-model switch/map in core. Iterate the existing adapter catalog and match manifests by name.

### 4.2 IDs and compatibility

Use these new native model contract IDs:

```text
moldesk/model/bindcraft2@1
moldesk/model/boltz@1
moldesk/model/diffdock@1
moldesk/model/ligandmpnn@1
moldesk/model/opendde@1
moldesk/model/proteinmpnn@1
moldesk/model/rfd4-proteina@1
```

They describe native file inputs and complete output collections. They must not be accepted by workflow YAML yet.

Do not reuse `moldesk/boltz@1` for a native-job contract: that existing ID means inline single-chain protein sequence input and exactly one protein structure output. It remains exclusively in the legacy workflow catalog for this step.

The shared metadata registry also includes these existing CPU tool IDs with their current meanings:

```text
moldesk/import-structure@1
moldesk/structure-analysis@1
```

Thus the default shared registry contains **nine** contracts. The existing workflow catalog still contains **three** operations. These are intentionally separate catalogs until step 3; document this explicitly.

`schemaVersion: 1` versions the contract document shape. The positive integer after `@` versions an operation's public meaning. `modelVersion` and `adapterVersion` are manifest provenance. Do not conflate these versions or change any existing persisted schema version.

### 4.3 Exact shared types

Create and export the following types from `packages/adapters/src/operation-contract.ts`. Keep this as the only definition of these shared shapes. Import `ParamDescriptor` using a type-only import from `./index.js`; do not move or duplicate `ParamDescriptor` in this step.

```ts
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

export interface OperationParameterDefaults {
  readonly dynamic: readonly string[];
  readonly random: readonly string[];
  readonly resolution: "execution-preflight";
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

export interface ToolOperationContract extends OperationContractBase {
  readonly kind: "tool";
  readonly execution: {
    readonly backend: "local";
    readonly runner: "core-tool";
    readonly handler: string;
  };
  readonly requirements: { readonly installation: "none" };
}

export type OperationContract = ModelOperationContract | ToolOperationContract;
```

These types describe an operation; they do not hold live callbacks, `RunContext`, `AbortSignal`, commands, installation paths, file bytes, dates, or functions. The strings identifying runners/handlers are declarative identifiers, never shell commands, import paths, or a facility for evaluating code.

`OperationJsonValue` is a shared serializable value type for later integrations. Do not add an execution request/result ABI in this step.

TypeScript readonly is not sufficient runtime isolation. Clone descriptions when assembling them and recursively freeze the resulting contract objects, including descriptor enums and all nested arrays. Never freeze or mutate the adapters' existing `params`, `OUTPUTS`, hooks, or manifest objects themselves.

### 4.4 Cardinality and semantic rules

1. Every output is a named collection, including outputs with at most one file.
2. Derive `minItems` exclusively from the matching manifest output: `required: true` means `1`; otherwise `0`.
3. Metadata `cardinality: "one"` means `maxItems: 1`. `"many"` means omit `maxItems`; never use infinity in JSON.
4. This describes successful output cardinality; zero required files is a failed result, not a valid empty collection.
5. A `sequence` file with extension `.fa` is not an inline `protein_sequence`. It can contain multiple FASTA records. Do not claim one file equals one designed sequence or add automatic FASTA extraction.
6. Generic model structures are `structure` files. Do not call them validated single-chain `protein_structure` values or assert `containsProtein` unless the operation actually guarantees that constraint.
7. Do not infer semantic type, cardinality, scientific pairing, or default output selection from filename sorting, filename extension alone, the first collected result, or plural/singular output ID spelling.
8. Use lower-case filename extensions with a leading dot in descriptors, e.g. `.cif`, `.json`, `.npz`. These are extensions, not the existing workflow storage format tokens `mmcif`/`pdb`.
9. Preserve all scientific outputs, optional sidecars, generated metadata, and alternate formats. The new catalog must not select a single preferred model output or silently discard collections.
10. `artifacts.associations: "integration-owned"` is an ownership rule. It does not claim that a new grouping hook exists. Do not implement or advertise a generic zip/join/pairing algorithm.

### 4.5 Parameter/default rules

1. Copy the adapter's current parameter descriptors without losing any fields: `name`, `type`, `required`, `default`, `min`, `max`, `integer`, `enum`, `description`, and `randomDefault`.
2. Do not transcribe a second parameter list in any `operation.ts` or core file.
3. `parameterDefaults.dynamic` comes from `metadata.dynamicDefaultParameters`.
4. `parameterDefaults.random` comes from descriptors where `randomDefault === true`, in adapter parameter order. A random parameter must also appear in the dynamic list and requires `resolveParamDefaults`.
5. Do not call `resolveParamDefaults` during contract creation, listing, validation, fingerprinting, or package smoke tests. In particular, do not generate an RFD4 seed or probe a platform to describe a contract.
6. Do not invent static defaults for Boltz `accelerator`/`write_full_pae`, OpenDDE `device`, or RFD4 `seed`.
7. Do not add `integer: true`, bounds, enums, or required flags to existing descriptors as incidental cleanup. Adapter behavior and accepted CLI inputs remain unchanged.
8. Actual execution continues to use the existing default precedence: explicit supplied values, then adapter-resolved defaults, then static descriptor defaults, followed by `validateParams` as currently implemented. Recordkeeping stays unchanged.
9. Dynamic parameter names must be unique and must refer to declared descriptors. Declaring dynamic parameters without a `resolveParamDefaults` hook is an error. For current compiled integrations, a defaults hook must have a nonempty dynamic-name declaration.
10. Catalog metadata must preserve `randomDefault` and `integer` even though the current `describeModel` projection does not expose every descriptor field. Do not change that projection in this step.

### 4.6 Fixed policies

Export `MODEL_OPERATION_POLICIES` from the adapter contract module as a recursively frozen value typed with `as const satisfies OperationPolicies`. Freeze this newly authored constant when declaring it; do not freeze pre-existing adapter parameters or manifest data. All seven adapters reference this common policy value:

```ts
{
  cache: {
    mode: "disabled",
    reason: "Model result caching is not enabled by this contract version."
  },
  recovery: {
    interruptedAttempt: "block",
    completedOutputs: "verify-before-reuse",
    retry: "manual"
  },
  cancellation: "propagate-signal",
  artifacts: {
    confinement: "managed-output-directory",
    integrity: "sha256-and-size",
    associations: "integration-owned"
  }
}
```

Do not infer cache safety from a supplied seed, CPU/GPU selection, model name, or a `deterministic` flag. An unresolved model attempt may still have a live child process; its declared recovery policy blocks automatic rerun.

For both built-in CPU tool descriptors use:

```ts
{
  cache: {
    mode: "content-addressed",
    identity: ["contract", "inputs", "companion-inputs", "effective-parameters", "implementation"]
  },
  recovery: {
    interruptedAttempt: "restart",
    completedOutputs: "verify-before-reuse",
    retry: "manual"
  },
  cancellation: "propagate-signal",
  artifacts: {
    confinement: "managed-output-directory",
    integrity: "sha256-and-size",
    associations: "integration-owned"
  }
}
```

These are declarations for later executor integration. Do not alter existing cache keys, enable model caching, implement retries, or claim that the current executor already consumes these policies.

For later integration, `implementation` means the relevant application/tool dependency versions, and, for models, manifest/model/adapter identity, selected runtime/environment fingerprints, and assets. `inputs` and `companion-inputs` mean verified content identities; `effective-parameters` means validated, fully resolved values, including any chosen random seed. A contract fingerprint alone is not a result-cache key.

## 5. File-by-file implementation checklist

### 5.1 `packages/adapters/src/operation-contract.ts` — new

1. Add all shared types from section 4.3 and `MODEL_OPERATION_POLICIES` from section 4.6.
2. Add this exported pure metadata validator:

   ```ts
   export function validateModelOperationMetadata(
     metadata: unknown,
     context: {
       readonly modelName: string;
       readonly params: readonly ParamDescriptor[];
       readonly hasDefaultResolver: boolean;
     },
   ): string[];
   ```

3. Return deterministic, field-specific messages rather than throwing on malformed metadata. Include the model name and field path. Aggregate independent errors.
4. Validate the actual runtime shape, supported schema version, nonempty summary, exact native ID `moldesk/model/${context.modelName}@1`, one primary input named `input`, allowed input semantics, a nonempty output-metadata array, unique safe output IDs, allowed output semantics, nonempty unique lower-case extension lists, allowed cardinality, dynamic-name invariants from section 4.5, and the complete policy shape/enums.
5. Validate descriptor names are unique. Check numeric metadata is finite, bounds are coherent, defaults/enums have the descriptor's declared type, integer metadata applies only to numeric parameters, and random-default metadata has no static default. Preserve current descriptors and current validation behavior; this is catalog consistency validation, not run-parameter validation.
6. Treat optional descriptor fields as omitted when `undefined`; reject functions, symbols, bigint, cycles, nonfinite numbers, and nonplain objects in metadata/descriptors. Reject unknown fields in the new metadata/policy shapes so misspellings cannot silently disappear.
7. Use safe identifiers matching `^[a-z][a-z0-9_-]*$` for output IDs/ports. Parameter names are existing CLI names and may contain uppercase letters such as `numReplicates`; do not apply the port regex to parameter names. Reject empty or dangerous parameter names (`__proto__`, `prototype`, `constructor`) and duplicates.
8. Do not read files, load manifests, resolve defaults, invoke adapters, inspect hardware, or import core from this module.
9. Export `validateOperationParameterDescriptors(descriptors: unknown): string[]` for the descriptor-only checks in item 5. Both metadata validation and core assembled-contract validation must call this helper. Prefix its field diagnostics with model/operation identity at the caller; do not duplicate descriptor-checking logic or introduce a second run-value coercion path. Export this helper from the adapter package root so core needs no deep import.
10. A plain object for these validators has `Object.prototype` or `null` as its prototype. Arrays are handled separately; class instances, dates, maps, sets, and boxed primitives are not contract data. Do not execute getters while validating malformed external fixtures; reject accessor properties.

### 5.2 `packages/adapters/src/index.ts` — modify additively

1. Add a documented optional property to `ModelAdapterDefinition`:

   ```ts
   readonly operation?: import("./operation-contract.js").ModelOperationMetadata;
   ```

2. Explain that optionality preserves source compatibility with injected/test adapters, while every compiled catalog adapter is required to supply metadata by catalog validation.
3. Export the shared types, metadata validator, descriptor-only validator, and model policy constant from the package root.
4. Keep every existing interface member, hook, function signature, and export.

### 5.3 `packages/adapters/src/catalog.ts` — modify

1. Extend `validateAdapterCatalog` to require `operation` metadata for every actual entry in the supplied catalog, including beta adapters.
2. Invoke `validateModelOperationMetadata` using `adapter.modelName`, `adapter.params ?? []`, and the presence of `resolveParamDefaults`.
3. Preserve its existing public argument shape, optional injected catalog, error-returning behavior, available-manifest coverage check, manifest/name consistency checks, and existing diagnostics where the triggering condition is unchanged.
4. Sort returned diagnostics deterministically without depending on filesystem enumeration. Do not alter `getAdapter`, `hasAdapter`, adapter registration order, or runtime execution behavior.
5. `packages/adapters/scripts/validate-catalog.mjs` already calls this function after compilation. Keep that gate working; no new script or source-model directory scan is needed.

### 5.4 Seven new per-model `operation.ts` files and seven existing `index.ts` integrations

Create:

1. `packages/adapters/src/bindcraft2/operation.ts`
2. `packages/adapters/src/boltz/operation.ts`
3. `packages/adapters/src/diffdock/operation.ts`
4. `packages/adapters/src/ligandmpnn/operation.ts`
5. `packages/adapters/src/opendde/operation.ts`
6. `packages/adapters/src/proteinmpnn/operation.ts`
7. `packages/adapters/src/rfd4-proteina/operation.ts`

Each exports a named constant: `bindcraft2Operation`, `boltzOperation`, `diffdockOperation`, `ligandmpnnOperation`, `openddeOperation`, `proteinmpnnOperation`, or `rfd4ProteinaOperation`, respectively. Use `as const satisfies ModelOperationMetadata`, a type-only contract import, and the shared policy constant. The files contain declarative metadata only.

Modify each corresponding `packages/adapters/src/<model>/index.ts` to import its metadata constant and add `operation: <constant>` to the existing adapter definition. Do not rewrite any parameter list, output matcher, validator, command, verification, companion hook, visualization logic, or installation behavior.

The seven existing files to edit are:

- `packages/adapters/src/bindcraft2/index.ts`
- `packages/adapters/src/boltz/index.ts`
- `packages/adapters/src/diffdock/index.ts`
- `packages/adapters/src/ligandmpnn/index.ts`
- `packages/adapters/src/opendde/index.ts`
- `packages/adapters/src/proteinmpnn/index.ts`
- `packages/adapters/src/rfd4-proteina/index.ts`

Use this exact primary input and dynamic-default matrix:

| Model | Input semantic | Dynamic parameter names, in this order | Summary |
| --- | --- | --- | --- |
| bindcraft2 | `model_input` | `[]` | `Run BindCraft2 on its native campaign input.` |
| boltz | `model_input` | `["accelerator", "write_full_pae"]` | `Run Boltz on its native job or FASTA input.` |
| diffdock | `model_input` | `[]` | `Run DiffDock on its native docking job input.` |
| ligandmpnn | `structure` | `[]` | `Run LigandMPNN on a PDB structure.` |
| opendde | `model_input` | `["device"]` | `Run OpenDDE on its native job input.` |
| proteinmpnn | `structure` | `[]` | `Run ProteinMPNN on a PDB structure.` |
| rfd4-proteina | `model_input` | `["seed"]` | `Run RFD4-Proteina on its native generation specification.` |

Do not duplicate input extensions in these files; the assembler copies them from the manifest. Do not duplicate output globs/requiredness or parameter descriptors.

Use this exact output-semantic/cardinality matrix. The output metadata IDs must cover exactly the corresponding manifest's output IDs:

| Model | Output ID | Semantic | Formats | Cardinality |
| --- | --- | --- | --- | --- |
| bindcraft2 | campaign | json | `.json` | one |
| bindcraft2 | metadata | json | `.json` | one |
| bindcraft2 | trajectories | table | `.csv` | one |
| bindcraft2 | trajectory_structures | structure | `.cif` | many |
| bindcraft2 | refolded | table | `.csv` | one |
| bindcraft2 | refolded_structures | structure | `.cif` | many |
| bindcraft2 | ranked | table | `.csv` | one |
| bindcraft2 | accepted_structures | structure | `.cif` | many |
| bindcraft2 | upstream_summary | table | `.csv` | one |
| bindcraft2 | summary | json | `.json` | one |
| boltz | structures | structure | `.cif` | many |
| boltz | confidence | json | `.json` | many |
| boltz | affinity | json | `.json` | many |
| boltz | pae | array | `.npz` | many |
| boltz | plddt | array | `.npz` | many |
| diffdock | top_pose | ligand_structure | `.sdf` | many |
| diffdock | ranked_poses | ligand_structure | `.sdf` | many |
| diffdock | poses_summary | json | `.json` | one |
| ligandmpnn | sequences | sequence | `.fa` | many |
| opendde | structures | structure | `.cif` | many |
| opendde | confidence | json | `.json` | many |
| opendde | atom_confidence | json | `.json` | many |
| opendde | structures_pdb | structure | `.pdb` | many |
| opendde | pdb_export_errors | json | `.json` | one |
| opendde | resolved_job | json | `.json` | one |
| proteinmpnn | sequences | sequence | `.fa` | many |
| rfd4-proteina | resolved_spec | json | `.json` | one |
| rfd4-proteina | generated_structures | structure | `.cif` | many |
| rfd4-proteina | input_structures | structure | `.cif` | many |
| rfd4-proteina | summary | json | `.json` | one |

`top_pose` remains a collection: do not build a special singleton selection rule for a rank-1 filename. `accepted_structures` remains optional according to its manifest; a budget-exhausted BindCraft2 campaign may produce no accepted designs without contradicting this metadata.

### 5.5 `packages/core/src/operations/model-contracts.ts` — new

Implement:

```ts
export function createModelOperationContract(
  manifest: ModelManifestV1,
  adapter: ModelAdapterDefinition,
): ModelOperationContract;
```

Required behavior:

1. Require matching manifest and adapter names and valid adapter metadata. Missing or invalid metadata is an error, never a generic fallback contract.
2. Require the manifest to declare at least one Python runtime before emitting the fixed local-Python contract. Do not inspect installed state or select a platform/runtime entry here.
3. Use the new metadata ID/summary and `kind: "model"`.
4. Set `model.name`, `model.modelVersion`, and `model.adapterVersion` from the manifest.
5. Declare `execution: { backend: "local", runner: "runModel", runtime: "python" }` and `requirements: { installation: "ready" }`. This is a requirement, not a statement that the model is installed or compatible with the current machine.
6. Create exactly one input port named `input`, with `kind: "file"`, semantic from adapter metadata, formats copied from `manifest.input.formats` in manifest order, and requiredness copied from `manifest.input.required`.
7. Match outputs by ID using maps, never by array index. Reject duplicate manifest output IDs, duplicate metadata output IDs, missing semantic declarations, or undeclared extra output metadata.
8. Iterate manifest outputs in their existing order. Emit `name` equal to the manifest output ID; copy the source ID/glob, metadata semantic/formats, and derive cardinality exactly as section 4.4 specifies.
9. Validate current literal output suffixes against declared output formats, e.g. a `.npz` glob cannot be described solely as `.json`. Implement only this catalog-consistency check; do not add a glob engine, execute globs, or infer semantic types from suffixes.
10. Copy `adapter.params ?? []` preserving all descriptor data and order. Copy dynamic-name metadata and derive random-name metadata as specified.
11. Derive `companions.discovery` from the presence of `adapter.resolveCompanionInputs`: `adapter-hook` when present, otherwise `none`. Set the other companion fields to their fixed literals from section 4.3.
12. The current hook-bearing integrations are BindCraft2, DiffDock, OpenDDE, and RFD4-Proteina. Boltz currently has no companion hook. `none` means no companions are declared through the current integration; it must not be documented as a guarantee that arbitrary Boltz YAML is hermetic or that external referenced files are already workflow-snapshotted.
13. Copy policy declarations and validate the fully assembled contract before returning an isolated, recursively frozen result.
14. Use `MoldeskError` with code `INVALID_OPERATION_CONTRACT`, actionable remediation, and details containing model/operation identity plus validation diagnostics for invalid assembly.
15. Do not call `validateInput`, `resolveParamDefaults`, `resolveCompanionInputs`, `command`, `collectOutputs`, `verifyInstallation`, `runModel`, or runtime/system/install APIs.

### 5.6 `packages/core/src/operations/builtins.ts` — new

Export `BUILTIN_TOOL_OPERATION_CONTRACTS: readonly ToolOperationContract[]`, recursively frozen and in this order:

1. `moldesk/import-structure@1`
2. `moldesk/structure-analysis@1`

Use the summaries already present in `workflows/operations.ts`. Both descriptors have no parameters, empty dynamic/random defaults with resolution `execution-preflight`, no companion hook, fixed companion snapshot/identity metadata, installation `none`, local `core-tool` execution, and the CPU policies from section 4.6.

Exact ports:

| ID | Handler | Required input | Output |
| --- | --- | --- | --- |
| `moldesk/import-structure@1` | `import-structure` | `file`: file/structure, `formats: STRUCTURE_EXTENSIONS` | `structure`: file/structure, same formats, `containsProtein: true`, min/max 1 |
| `moldesk/structure-analysis@1` | `structure-analysis` | `structure`: file/structure, `formats: STRUCTURE_EXTENSIONS`, `containsProtein: true` | `report`: file/json, `[".json"]`, min/max 1 |

Every output source is `{ kind: "tool-result" }`. Import `STRUCTURE_EXTENSIONS` from `../analysis/structure-input.js`; do not copy its extension list. Do not import the analysis implementation, structure parser, or workflow executor or attach callable handlers.

The import operation checks for a protein chain during its existing execution; do not put `containsProtein` on its raw input descriptor, which is the object to validate. The analysis descriptor represents the existing workflow's protein-structure input constraint, not a restriction newly imposed on the standalone `analyzeStructureFile` API.

### 5.7 `packages/core/src/operations/validation.ts` — new

Implement this pure public function:

```ts
export function validateOperationContract(contract: unknown): string[];
```

Return deterministic, field-specific diagnostics without throwing for malformed input. Validate:

1. JSON-compatible plain data, no cycles, functions, symbols, bigint, nonfinite numbers, nonplain objects, or dangerous object keys. Treat optional object properties whose value is `undefined` as absent; undefined array elements are invalid.
2. Only specified fields in the new shapes, `schemaVersion: 1`, nonempty summary, and valid namespaced versioned IDs. Use `^[a-z][a-z0-9-]*(?:/[a-z0-9][a-z0-9_-]*)+@[1-9][0-9]*$`; reject whitespace, leading-zero versions, trailing junk, and unsupported schema versions. Require the parsed version to be a safe positive integer. Model names retain the registry's lowercase kebab-case grammar, including its allowance for a leading digit; do not invent a narrower model-name grammar.
3. Allowed value-kind/semantic combinations; nonempty unique safe extensions for file values; `containsProtein` only on file/structure descriptors; no file fields on inline descriptors.
4. Unique safe input names, booleans for requiredness, at least one output collection, unique safe output names, integer `minItems >= 0`, and optional integer `maxItems >= minItems`. Cardinalities must be safe integers. Output and input namespaces may overlap; duplicates within each namespace are invalid. Reject `__proto__`, `prototype`, and `constructor` as port/output identifiers as well as dangerous object keys.
5. Source variants and fields: model contracts have only `model-output` sources, each with matching collection name/ID and a nonempty safe relative glob; tool contracts have only `tool-result` sources. Mirror the existing registry's safe-relative-glob checks: reject absolute paths, drive prefixes, backslashes, and empty/dot/dot-dot segments. Additionally reject NUL in new contract globs. Do not describe that additional check as existing registry behavior, change the registry schema, implement new glob syntax, or treat `!_Trajectories.csv` as a negation pattern.
6. Full parameter descriptor integrity and dynamic/random consistency from section 4.5. Call `validateOperationParameterDescriptors` from `@moldesk/adapters` for descriptor checks. Do not duplicate run-value coercion or call `validateParams` to fabricate supplied values.
7. Complete companion and policy shape/enums. Cache identity components must be valid and unique. A content-addressed policy must contain all five currently required identity components; preserve array order in the serialized contract.
8. Model variant: valid model identity/version strings, exact native operation ID corresponding to `model.name`, fixed local `runModel`/Python execution, ready-installation requirement, and the specified model policies. Do not require the model to be installed.
9. Tool variant: fixed local `core-tool` execution, nonempty safe handler key matching `^[a-z][a-z0-9_-]*$`, no model fields, and installation `none`. Do not restrict all future tool contracts to the current two built-in IDs or automatically grant a tool handler executable behavior.
10. Never repair malformed contracts by dropping unknown fields, coercing types, changing IDs, filling missing declarations, or truncating collections.

No filesystem access, defaults resolution, installations, or subprocesses belong in this validator. Use ordinary TypeScript guards/helpers and existing dependencies; do not introduce another validation package or a new user-facing schema-discovery command.

### 5.8 `packages/core/src/operations/registry.ts` — new

Implement these APIs and export their option/interface types:

```ts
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

export function createOperationRegistry(
  options: CreateOperationRegistryOptions,
): OperationRegistry;

export function operationContractCatalog(): readonly OperationContract[];
export function getOperationContract(id: string): OperationContract | undefined;
export function getModelOperationContract(
  modelName: string,
): ModelOperationContract | undefined;
```

Required behavior:

1. `createOperationRegistry` is the explicit dependency-injection seam. It must not consult default manifests, global adapters, installed state, cwd, or user configuration. Omitted `tools` means the two built-ins; explicit `tools: []` means no tools.
2. Validate adapter-catalog coverage using `validateAdapterCatalog`; do not silently skip a registered adapter with missing metadata, a missing manifest, or a name mismatch. Preserve its existing rule that an `available` manifest must have an adapter. Unadapted planned/beta manifests do not become executable contracts.
3. Reject duplicate manifest names before building lookup maps. Build exactly one model contract for each supplied compiled adapter. Include beta adapters when they are supplied and valid.
4. Validate supplied tool contracts and reject duplicate operation IDs across all models/tools. Errors use `INVALID_OPERATION_CONTRACT`, useful identity/details, and deterministic aggregated diagnostics.
5. Store lookups in private `Map` objects. Do not use prototype-bearing object membership as a public lookup. `get("constructor")` and `forModel("__proto__")` must return `undefined`.
6. `list()` returns contracts sorted by ID with a locale-independent lexicographic comparator. Return isolated recursively frozen data; callers cannot mutate future lookups or the source metadata/manifest/parameter arrays. Do not expose mutable maps.
7. Unknown operation or model lookup returns `undefined`. Do not fall back to similarly named legacy operations.
8. The three convenience functions lazily construct one default registry from `listAvailableModels()`, the existing `adapterCatalog`, and the built-ins. No registry construction or manifest reads at module import time. Memoize only this default instance; injected registries are independent and must not mutate it.
9. Default discovery may read packaged registry manifests. It must not read workflow DBs, input/output files, installation records, secrets, hardware, or execute any adapter hook.
10. No hard-coded per-model imports or model names in this file. Adding a synthetic model through an injected adapter and manifest must work without changing core.

### 5.9 `packages/core/src/operations/fingerprint.ts` — new

Implement:

```ts
export function operationContractFingerprint(contract: OperationContract): string;
```

1. Validate the contract first. Invalid input throws `INVALID_OPERATION_CONTRACT` with diagnostics.
2. Return a lowercase SHA-256 hex digest of canonical UTF-8 JSON for the complete contract.
3. Canonicalize recursively by sorting plain-object keys with a locale-independent comparator, omitting optional undefined object properties, and preserving array order and primitive types. Do not sort arrays or mutate the input.
4. Do not include resolved defaults, random values, current time, paths, cwd, installation state, or hardware. Those belong to later run/planning identities.
5. Do not modify `packages/core/src/hash.ts`, whose existing `digest` hashes ordinary `JSON.stringify` output and is already used by stored plans/runs. Changing that global helper would change compatibility-sensitive hashes.
6. This fingerprint identifies a descriptor, not a model result, environment fingerprint, plan ID, approval signature, or workflow cache key.

### 5.10 `packages/core/src/operations/index.ts` and `packages/core/src/index.ts`

1. Add `operations/index.ts` as the core operations barrel. Export the shared public types by re-exporting them from `@moldesk/adapters`; do not redeclare them in core.
2. Export the registry API/types, model contract factory, built-in descriptor constant, assembled validator, and contract fingerprint function.
3. Add explicit exports for these APIs/types to the existing `packages/core/src/index.ts`. Preserve every existing export and all pre-existing uncommitted edits.
4. Keep both package root entry points functional for ESM JavaScript and emitted TypeScript declarations. Do not add an `exports` map or require consumers to deep-import `dist/operations`.
5. Do not re-export callable adapter internals or model-specific metadata constants through core. They are integration implementation details; public discovery uses contracts.

### 5.11 `scripts/pack-verify.mjs` — extend additively

Add an installed-package smoke check using the existing unrelated temporary install. Use a small child Node ESM program with dynamic package-root imports so resolution happens from the installed temporary project, not this checkout. Assert:

1. New core exports are callable from `@moldesk/core` and the shared adapter exports are available from `@moldesk/adapters`.
2. The installed default shared registry contains nine unique contracts: seven models and two tools, with the seven expected native model IDs.
3. Every installed compiled adapter has operation metadata and each model's assembled parameters/output collection names match its installed adapter/manifest declarations.
4. ProteinMPNN exposes a `.pdb` file input and a collection of `.fa` sequence files, not an inline sequence output.
5. Boltz exposes all five output groups with requiredness from the installed manifest; OpenDDE exposes all six; RFD4 seed remains a random/dynamic declaration with no generated static default.
6. Every contract is serializable, validates, and has a stable 64-character fingerprint across two reads.
7. `workflowOperationCatalog()` still exposes exactly the original three operations and no native model IDs.
8. The check requires no model/tool installation, GPU, inference, scientific download, or user credentials.

Retain every existing packaging assertion and the existing package list. Avoid shadowing its existing local variable names. Do not accidentally test workspace package imports rather than the tarball installation. The current package `files: ["dist"]`/core resource lists and TypeScript builds should already include new source modules after compilation; do not change package manifests or commit generated output.

### 5.12 Documentation — new and modified

1. **Create `docs/operation-contracts.md`.** Document the exact shape, ownership, IDs/version distinctions, metadata-versus-execution boundary, native file versus inline value types, output collections, dynamic/random defaults, companion limitations, conservative policies, fingerprint meaning, and public registry APIs. Include one Boltz descriptor example and one ProteinMPNN descriptor example generated from the implemented shape. Explain that nine shared descriptors coexist with three currently executable workflow operations.
2. **Modify `docs/adding-a-model.md`.** Replace the stale adapter step with the current procedure: add the adapter and its `operation.ts`, register only in the adapter catalog, reuse existing params/manifest declarations, declare all output semantics/cardinalities and dynamic names, run adapter/catalog/contract/packaging validation. State that this makes the native contract discoverable, while generic workflow execution is a later integration step.
3. **Modify `docs/architecture.md`.** Add a short section describing adapter-owned structural contracts/semantic metadata, core assembly/registry ownership, dependency direction, and the pending workflow migration. Keep the current architecture description otherwise intact.
4. Do not update CLI/plugin instructions to claim new workflow syntax or model execution support that this change does not implement.

## 6. Tests to add or extend

These are contract and compatibility tests; no real model execution or live network tests are needed. Use existing Vitest conventions and normal dependency-injection seams. Do not add a GPU requirement or assertions that simply duplicate every line of a constant.

### 6.1 `packages/adapters/src/operation-contract.test.ts` — new

Cover:

- Valid metadata, invalid/missing metadata shape, unknown version/fields, malformed/mismatched IDs, missing summary, unsafe/duplicate output IDs, unsupported semantics, duplicate/invalid extensions, and malformed cardinality/policy.
- Duplicate/dangerous parameter names; do not reject valid existing camelCase parameter names.
- Dynamic-name duplicates/unknown names, absent defaults resolver, a defaults resolver with no declared dynamic names, random defaults missing from dynamic names, and random descriptors with a static default.
- Descriptor metadata type consistency, finite numeric bounds/defaults, inverted bounds, and invalid integer metadata, without changing run-value coercion.
- Cycles/functions/nonplain values return diagnostics rather than crashing.
- Tests prove validating metadata never invokes a defaults resolver or any other hook.

### 6.2 `packages/adapters/src/catalog.test.ts` — extend

- Keep all existing source-manifest/catalog consistency tests.
- Assert every real compiled adapter supplies valid metadata and all seven native IDs are unique.
- Missing metadata and inconsistent dynamic metadata in injected catalog entries produce actionable diagnostics.
- Cover an injected beta adapter as well as available-model coverage.
- Build-time catalog validation continues to reject invalid registrations.

### 6.3 `packages/core/src/operations/model-contracts.test.ts` — new

- Assemble contracts for all seven real adapters using actual registry manifests; compare model identity, exact input formats/requiredness, descriptor equality, output IDs/source globs/minimums, and dynamic/random metadata against their existing sources of truth.
- Assert the concrete output/cardinality matrix above, especially optional outputs, multiple structures, DiffDock pose collections, OpenDDE alternate PDB/error outputs, and the FASTA-file distinction.
- Supply malformed fixtures for missing/extra/duplicate output metadata, duplicate manifest IDs, suffix/format mismatches, wrong model name, missing metadata, and a manifest without Python runtime support. Each fails with `INVALID_OPERATION_CONTRACT` before any execution.
- Use adapters whose hooks throw if invoked; creating/listing/fingerprinting valid contracts still succeeds.
- Verify deep source isolation: nested parameter enums/metadata/manifests are not frozen or mutated by assembly, and attempted mutation of an assembled nested array cannot alter the source or subsequent lookups.
- Boltz/OpenDDE platform defaults remain unresolved; RFD4 seed remains ungenerated; `integer` and `randomDefault` survive the projection.
- Companion discovery is derived correctly without calling the hook; no hook means declared-only scope, not a hermetic-job claim.

### 6.4 `packages/core/src/operations/registry.test.ts` — new

- Default catalog has exactly nine contracts, stable sorting, correct kind discriminants, unknown lookup behavior, and no `moldesk/boltz@1` native-job alias.
- Inject a synthetic eighth model using a valid synthetic manifest/adapter/metadata and `tools: []`. Verify discovery works with no edits to core or per-model switch. This is a metadata extensibility acceptance test, not the generic-runner acceptance test reserved for step 4.
- Explicit empty tools differ from omitted tools; independent registries do not leak state.
- Duplicate manifest names, missing adapter coverage, missing/mismatched manifests, and duplicate IDs, including model/tool collisions, fail rather than overwrite map entries.
- Defensive lookup of `constructor`, `prototype`, and `__proto__` never returns inherited values.
- Importing operations modules performs no manifest load or hook execution; invoking default convenience APIs loads once and never probes installed state/hardware.
- Built-in descriptor input/output meanings match the two corresponding legacy workflow definitions. Assert this by projecting the richer shared descriptor to the old port representation inside the test. Do not add a production compatibility adapter or change the legacy map yet.
- Existing workflow IDs, summaries, ports, schema, accepted documents, and rejection of native model IDs remain unchanged.

### 6.5 `packages/core/src/operations/validation.test.ts` — new

- Valid model/tool variants, invalid kind/execution/source combinations, unknown fields, invalid ID versions including unsafe integer overflow, duplicate names, invalid cardinality, malformed formats, and incompatible `containsProtein`.
- Safe-relative-glob rejection cases matching existing registry rules.
- Policy completeness/enums and missing/duplicate cache identity components.
- JSON-data rejection cases, including cycles, undefined array items, nonfinite numbers, and dangerous own keys. Optional undefined object properties remain valid omissions.
- Aggregated diagnostics are deterministic and identify the failing operation/field.
- A future synthetic tool handler key and inline value descriptor can be represented without changing the validator; this does not register executable code.

### 6.6 `packages/core/src/operations/fingerprint.test.ts` — new

- Same valid contract yields the same digest repeatedly, including an RFD4 contract with random-default metadata.
- Plain-object insertion-order changes do not affect the digest; significant array order is preserved.
- Changing input formats, output cardinality/source glob, a parameter bound/default, dynamic/random metadata, model/adapter version, or a policy changes the digest.
- Missing optional object fields and those explicitly set to undefined canonicalize identically.
- Invalid contracts are rejected; input objects are not mutated.
- cwd/time/installation state have no effect and no hooks run.

### 6.7 Existing suites — run, preserve, do not rewrite expectations to hide regressions

- Adapter parameter/output and all per-model suites.
- Core run/dynamic-default/visualization suites.
- Existing workflow schema/compiler/approval/executor/store suites.
- Core describe and existing analysis/scoring suites.
- CLI workflow/Studio and other CLI suites.
- Existing isolated package verification, including the new metadata smoke assertions.

If an additive compatibility assertion belongs in an existing test file, append it carefully without overwriting pre-existing work. Do not modify production workflow/runner code to make the new metadata tests pass.

## 7. Verification sequence

1. Before edits, record the working tree and run available baseline build/tests for the affected packages. Distinguish existing failures from failures introduced by this change. Do not repair unrelated failures as scope expansion.
2. During implementation run the new focused Vitest files, then the adapter/core suites.
3. Finish with these existing repository commands, in order:

   ```bash
   pnpm --filter @moldesk/core... build
   pnpm --filter @moldesk/adapters test
   pnpm --filter @moldesk/core test
   pnpm --filter @moldesk/cli test
   pnpm typecheck
   pnpm pack:verify
   git diff --check
   ```

4. `pack:verify` already builds the workspace and verifies the isolated tarballs. Do not add a redundant separate full build after it unless a subsequent code change requires it.
5. Some existing native/tool/live tests may have explicit environment guards. Preserve their guards. Report required checks that could not run and the exact blocker; do not claim they passed.
6. After checks, inspect the diff against the pre-edit baseline. Confirm protected production files from section 2 have no changes attributable to this task, existing dirty work survives, no generated `dist` files are added, and no new runtime dependencies appear.

## 8. Completion checklist

Do not report this step complete until all of the following are true:

- [ ] Shared contract types have one owner and no adapter-to-core dependency cycle.
- [ ] All seven compiled adapters supply valid, adjacent semantic metadata.
- [ ] Manifests/adapter parameter descriptors remain the single source of truth for existing executable details.
- [ ] Every declared output collection is represented with accurate semantic type and cardinality.
- [ ] Dynamic/default/random metadata is accurate and no discovery path invokes its resolver.
- [ ] Companion discovery/snapshot/hash obligations are described honestly using existing hooks.
- [ ] All model contracts declare local Python/ready-installation requirements and conservative cache/recovery policy.
- [ ] Two existing CPU tools have metadata-only descriptors using the same shared shape.
- [ ] The registry supports a synthetic model without core changes, detects collisions, and returns isolated immutable metadata.
- [ ] Contract validation and deterministic fingerprints work without execution or machine-state access.
- [ ] All public APIs/types work through installed package roots.
- [ ] The old three-operation workflow contract and persisted behavior are preserved.
- [ ] Documentation clearly distinguishes discoverable metadata from executable workflow support.
- [ ] Relevant checks pass, or pre-existing/environmental blockers are reported with evidence.
- [ ] Pre-existing edits/deletions are preserved and no unauthorized commit/release/deployment is created.

## 9. Final response required from the implementation agent

Return:

1. A concise description of what is now implemented.
2. A file list grouped into shared contracts, model metadata, core registry/validation, tests, and documentation/packaging.
3. Exact verification commands and pass/fail/skipped status, distinguishing pre-existing failures from new failures.
4. Any concrete limitation or blocker.
5. A factual handoff to step 2: the metadata is ready; the generic runner, Boltz preparation/pairing migration, planner/schema/store/describe integration, and executable second-model acceptance test remain later steps. Do not claim they were completed here.

Do not return only an architecture proposal or a list of intended edits. Implement this checklist.
