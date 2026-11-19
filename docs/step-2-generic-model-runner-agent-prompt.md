# Implementation prompt: generic workflow model runner, architecture step 2

You are implementing **architecture step 2** in MoleculeDesk: execute native model operations through one generic runner, use that runner behind the existing Boltz workflow operation, and put Boltz input preparation and output associations in the Boltz integration.

Repository: `/Users/pooriyakalantari/Desktop/project/MoleculeDesk`.

The architecture, interfaces, compatibility behavior, file ownership, and acceptance criteria below are fixed. Execute this checklist. Do not replace it with a proposal, select another architecture, widen the public workflow language, or independently implement later steps.

## 1. Working rules and baseline

1. Read applicable `AGENTS.md` instructions. Do not use the word `codex`, in any capitalization, in branch names, commit subjects/bodies, or PR titles/descriptions.
2. Inspect `git status --short`, the existing diff, and the current log. Step 1 was committed as `75d6460` (`Define shared operation contracts`). Treat its code as the baseline, preserving subsequent user work.
3. Two documentation deletions predated step 1 and were intentionally left uncommitted: `docs/workflows-studio-implementation-plan.md` and `docs/workflows-studio-test-plan.md`. Preserve those deletions without incorporating them into this task.
4. Implement this checklist in order. Do not ask for permission for routine edits or reversible verification. If changed source makes a prescribed requirement contradictory, report the exact file and contradiction, continue unaffected work, and do not silently invent a substitute behavior.
5. Add no runtime dependency, package, database migration, package/manifest version bump, remote execution backend, automatic retry, generic plugin loader, or new workflow syntax.
6. Do not create a commit, PR, release, or deployment unless the user separately requests it.
7. Never weaken existing tests or remove scientific, integrity, ownership, approval, cancellation, or confinement checks to make this refactor pass.

## 2. Outcome and exact scope

Deliver the following architecture:

```text
Existing workflow: moldesk/boltz@1
    -> resolve its adapter-owned compatibility preset
    -> verify the staged sequence
    -> adapter prepares protein.yaml
    -> generic runModelOperation(native operation ID, verified file, options)
        -> existing runModel(selected model, native file, options)
        -> verify the child record and every declared output collection
        -> optional adapter-owned output associations
    -> project exactly one structure to the existing workflow output
    -> publish through the existing workflow transaction

Native model callers and runner tests
    -> same runModelOperation
    -> all output collections, with no model-specific runner branch
```

Acceptance requires real `runModel` execution with a fake runtime provider for **Boltz and ProteinMPNN**. A synthetic model with an injected registry/runner must additionally prove that the generic implementation has no hard-coded model list. These are runner-level tests; do not claim a second model is available in workflow YAML yet.

Preserve these boundaries:

- The public workflow catalog remains exactly `moldesk/import-structure@1`, `moldesk/structure-analysis@1`, and `moldesk/boltz@1`.
- The shared metadata catalog remains nine contracts: seven native models and the existing two CPU tools.
- Native IDs such as `moldesk/model/boltz@1` remain rejected by workflow YAML. The native runner is a core API, not a new CLI or workflow entry point.
- `moldesk/boltz@1` still accepts one normalized standard-amino-acid sequence, maximum 4096 residues, prepares one chain `A` with empty MSA, fixes `diffusion_samples` to `"1"`, and exposes exactly one protein structure.
- Native `moldesk/model/boltz@1` retains its native file interface and complete output collections. Do not impose the legacy monomer restrictions on native Boltz jobs.
- Existing workflow source, reference grammar, output types, operation IDs, plan serialization/hashes, approvals, SQLite tables, stored attempts, artifact IDs/paths, retention, duplicate-submission handling, and successful-run summaries remain compatible.
- Use the shared policies inside the executor to replace its Boltz-specific cache/interruption checks. This is executor integration only. Do not rewrite planning, validation, discovery, or persisted schemas in this step.
- All scientific child outputs remain durably recorded by `runModel`. The native runner returns all verified collections in memory. The legacy workflow still publishes only its declared structure output; sidecars stay accessible through its child run. Persisting native collections as workflow ports/artifact rows belongs to step 3.

Do **not** modify production behavior in:

1. `packages/core/src/workflows/schema.ts`
2. `packages/core/src/workflows/compiler.ts`
3. `packages/core/src/workflows/store.ts`
4. `packages/core/src/workflows/approval.ts`
5. `packages/core/src/describe/describe.ts`
6. `packages/core/src/cloud/**`
7. `packages/runtime/src/**`
8. `apps/cli/src/**`
9. `models/*/manifest.yaml`
10. Model adapters other than Boltz, except the common adapter interface/catalog files specifically listed below.

Read existing tests for those modules and run their regression suites. Do not change their expected public behavior. Additional tests may import the unchanged modules.

This step does not implement a full Boltz job-schema validator, new protein–protein/protein–small-molecule workflows, binding-affinity support, multi-chain interface scoring, new companion discovery for Boltz, pMHC, tool execution registration, collection fan-out, cloud workflows, or model result caching.

## 3. Read before editing

1. `docs/step-1-shared-operation-contracts-agent-prompt.md` and `docs/operation-contracts.md`. The first prompt is historical context: its step-1-only prohibitions do not override the files/changes expressly authorized by this step-2 checklist.
2. `packages/adapters/src/index.ts`, `operation-contract.ts`, `catalog.ts`, and the seven `operation.ts` files.
3. All files in `packages/core/src/operations/`, including the immutable registry, validators, fingerprint helper, and tests.
4. `packages/core/src/run.ts` and `run-lifecycle.ts`: preflight rejection, allocation, snapshotting, `onRunCreated`, provider execution, cancellation, finalization, parameters, and output collection.
5. `packages/core/src/workflows/operations.ts`, `execute.ts`, `compiler.ts`, `store.ts`, `approval.ts`, and their tests.
6. `packages/adapters/src/boltz/index.ts`, `visualization.ts`, and their tests.
7. `packages/core/src/analysis/boltz-artifacts.ts`, `analysis/interface.ts`, `binders/campaign.ts`, `binders/prepare.ts`, and related tests. Existing `predictionRank` naming is a compatibility concern, not scientific evidence of confidence ranking.
8. `packages/runtime/src/filesystem/paths.ts`, `companion-inputs.ts`, and the runtime's existing checksum helpers.
9. `packages/core/src/testSupport/run-fixture.ts` and the fake Boltz installation/provider fixtures in `workflows/execute.test.ts`.
10. `scripts/pack-verify.mjs`, package entry points/build configuration, and `examples/workflows/boltz-analysis.yaml`.

## 4. Fixed ownership and interfaces

### 4.1 Keep descriptive contracts separate from executable integrations

`operation-contract.ts` and each model's `operation.ts` remain serializable metadata. Do not add callbacks, file contents, signals, runtime providers, or executable hooks to those objects. Step-1 contract IDs, public shapes, catalog size, policies, and descriptor fingerprints must remain unchanged for unchanged metadata.

Create `packages/adapters/src/operation-runtime.ts` for the following executable integration interfaces. Use type-only imports for existing types; adapters must never import core, workflow types, `RunRecord`, or installed-state modules.

```ts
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
```

Rules:

1. Add optional `readonly operationRuntime?: ModelOperationRuntime` to `ModelAdapterDefinition`. Preserve source compatibility for existing/injected adapters with no runtime hooks.
2. No hook is required for native execution. All seven native models run through the generic runner using their existing adapter implementations. Models without `describeOutputGroups` return an empty group list alongside their complete output collections.
3. A preset is an adapter-owned compatibility integration. It does not create a new shared descriptor or make an ID valid in workflow YAML.
4. For this version, preset inputs must be inline `kind: "value"` inputs. Native file inputs bypass preparation and go directly to the generic runner. Do not invent a generic file-to-job conversion facility.
5. Every projection selects **exactly one** item from its named native collection and requires that item's extension to equal `format`. Multiple candidates are an error, never an invitation to choose the first or highest-scoring item.
6. `prepareInput` returns bytes as a string and a safe basename; it performs no filesystem I/O, invokes no process, loads no installation, and never writes into the user's input directory. Core owns writing/verifying the prepared file.
7. A group associates exact previously collected outputs. It cannot add files, rewrite paths, generate bytes, assign hashes, or select arbitrary filesystem locations. Group keys are integration-defined identity labels, not a general-purpose join algorithm.
8. Export these runtime types and a pure `validateModelOperationRuntime(adapter: ModelAdapterDefinition): string[]` helper from the adapters package root. The validator must inspect declarations and function presence without invoking hooks.
9. Extend `validateAdapterCatalog` to call that validator when `operationRuntime` exists. Reject unknown runtime fields, malformed/duplicate preset IDs, missing `prepareInput`, invalid/duplicate input/projection names, non-string parameter values, parameters not declared by `adapter.params`, invalid projection formats/collection references, and formats absent from the referenced output metadata. Require nonempty projections and unique projection names within each preset. Preset IDs use `^[a-z][a-z0-9-]*(?:/[a-z0-9][a-z0-9_-]*)+@[1-9][0-9]*$` with a safe positive-integer version; names/formats use the existing shared safe-identifier/extension rules and dangerous-name exclusions. Do not resolve defaults or coerce parameter values here.
10. Validate serializable preset fields separately from their allowed hook functions using the existing plain-data helpers. Never pass a runtime object with functions to `validateOperationContract` or include it in contract fingerprinting.

### 4.2 Native core runner API

Create `packages/core/src/operations/run-model.ts` with these public interfaces:

```ts
export interface OperationFileIdentity {
  readonly path: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

export interface ModelOperationInput extends OperationFileIdentity {
  readonly root: string;
}

export interface ModelOperationArtifact extends OperationFileIdentity {
  readonly id: string;
  readonly format: string;
}

export interface ResolvedModelOutputGroup {
  readonly id: string;
  readonly key: Readonly<Record<string, string | number>>;
  readonly members: readonly {
    readonly role: string;
    readonly artifact: ModelOperationArtifact;
  }[];
}

export interface RunModelOperationOptions {
  paths?: MoldeskPaths;
  params?: Record<string, string>;
  expectedInstallation?: RunModelInstallationIdentity;
  signal?: AbortSignal;
  onLog?: (stream: "stdout" | "stderr", chunk: string) => void;
  runtimeProvider?: RuntimeProvider;
  onRunCreated?: (runId: string) => void;
}

export interface RunModelOperationDeps {
  registry?: OperationRegistry;
  runModel?: typeof runModel;
  getAdapter?: (modelName: string) => ModelAdapterDefinition | undefined;
}

export interface RunModelOperationResult {
  readonly contractId: string;
  readonly contractSha256: string;
  readonly childRunId: string;
  readonly record: RunRecord;
  readonly outputs: Readonly<Record<string, readonly ModelOperationArtifact[]>>;
  readonly groups: readonly ResolvedModelOutputGroup[];
}

export function runModelOperation(
  operationId: string,
  input: ModelOperationInput,
  options?: RunModelOperationOptions,
  deps?: RunModelOperationDeps,
): Promise<RunModelOperationResult>;
```

Import/re-export `OperationFileIdentity` from the new artifact helper module rather than defining it twice. `RunModelInstallationIdentity` is the additive `run.ts` type specified in section 6.4. `RunRecord`, the runner options, and dependency-injection interfaces belong to core; do not move them into adapters.

Production defaults use existing package-root adapter lookup, shared registry lookup, real `runModel`, and existing default paths. An explicitly injected registry is authoritative: an unknown ID in it must not fall back to the global registry. Use dependency injection only for tests/internal callers; do not add mutable global registration.

The runner selects the model from the native contract, never by parsing an ID or recognizing a model name. It runs any correctly registered model through the same code path. The runtime provider remains the execution test seam; the adapter remains responsible for commands and native scientific validation.

The native runner rejects on operation failure. It does **not** change `runModel`'s existing contract of resolving terminal child-run outcomes after allocation.

## 5. Required native-runner algorithm

Implement this sequence in `operations/run-model.ts`. Keep these steps generic:

1. Check cancellation before writing or launching anything. Resolve the selected contract by exact ID and validate it. Unknown IDs throw `UNKNOWN_OPERATION`; tool contracts throw `OPERATION_NOT_MODEL`.
2. Require a native model contract with exactly one file input named `input`, local `runModel` execution, and Python runtime. Do not support inline model inputs in this native API; compatibility presets handle those outside it.
3. Resolve the corresponding adapter and verify its name/metadata ID agree with the selected contract. A supplied registry and supplied adapter lookup must describe the same integration. Reject inconsistencies with `INVALID_OPERATION_CONTRACT` before execution.
4. Validate the supplied root/path, lowercase 64-hex SHA-256, and positive safe-integer size. Check the extension against the input descriptor. Reject malformed requests as `INVALID_OPERATION_INPUT`.
5. Re-verify that the input is a regular, nonempty, confined file with matching SHA-256/size using the artifact helper. A changed/missing input throws `OPERATION_INPUT_CHANGED`. Never read a sequence value as an arbitrary filename or trust a path solely because a caller calls it verified.
6. Capture a copy of supplied parameter strings/expectations. Validate their container/value types, but leave parameter coercion, bounds validation, dynamic/static default precedence, and random seed resolution to `runModel`/`prepareRunParams`. Do not call `resolveParamDefaults` yourself or resolve a random default twice.
7. Recheck cancellation, then call `runModel` **exactly once**, passing the model name from the contract, the verified input path, `runtime: "python"`, `compute: "local"`, supplied params, expected input identity, optional expected installation identity, paths, signal, logs, runtime provider, and the wrapped child-run callback. Fix `visualize: false`; do not pass `outputDir`, cloud options, installation commands, or an export destination.
8. Wrap `onRunCreated` so it validates and remembers the child ID and synchronously calls the caller before the provider starts. A duplicate callback for the same child does not notify twice. A different second ID is an invalid child record. Do not swallow callback exceptions; remember the thrown value with a separate boolean so even `throw undefined` can be propagated unchanged after child finalization.
9. If `runModel` rejects before allocating, preserve the original error/code. If a child callback failed, propagate that original error after `runModel` finalizes without starting inference. Owner-loss errors must reach the workflow executor unchanged.
10. If a returned terminal result has an ID but snapshot failure prevented its callback, notify the caller once from the returned record, including for failed/cancelled children. Never fabricate an ID for a preflight rejection. Validate IDs before using them in a path or callback.
11. Require top-level status and child record status to agree. Require matching model/modelVersion/adapterVersion, Python runtime, valid child ID, and agreement with any earlier callback ID. Reject a remote child result. Malformed identity/status yields `OPERATION_CHILD_RUN_INVALID` with child identity in details when available.
12. Map a returned cancelled child or a currently aborted signal to `OPERATION_CANCELLED`. Map a returned failed child to `OPERATION_MODEL_FAILED`, preserving its child error and ID in details and mentioning the child ID in the message. Do not treat a rejected preflight error as a returned model failure.
13. Derive the child directory using the existing runtime `runDir(record.id, { MOLDESK_HOME: paths.home })`, and derive `output/` and `input/` from it. Never trust `record.command.cwd`, a returned output path, or the current working directory to choose the managed output root.
14. For a successful child, verify its primary stored input is confined under that child input directory, has the expected SHA-256/size, and agrees with the submitted primary identity. Accept old implicit primary role (`role` omitted) as well as `role: "job"`; require exactly one primary. Recheck the stored file. Existing `RunRecord.input` entries contain a hash but no size field: compare their hash with the submitted identity, then compare the actual stored file's hash/size with that identity. Do not add a size field to the record schema for this purpose. If an installation expectation was supplied, verify the returned recorded manifest/runtime fingerprints also agree with it.
15. Validate every returned output entry's shape, declared collection ID, file extension, hash, size, confinement, and regular-file status. Re-hash every output, including optional sidecars. Reject unknown collection IDs and duplicate `(id, normalized path)` entries. A path may belong to multiple distinct declared collections only with consistent identities; never silently deduplicate a repeated entry within one collection.
16. Build an entry for **every** output collection in contract order, including `[]` for absent optional outputs. Enforce `minItems`/`maxItems`. Preserve all files; sort items within each collection by their managed relative path using the existing locale-independent comparator. Never truncate to the first file.
17. Normalize `format` to the lowercase dotted extension used by the shared descriptors. Do not replace `.cif` with workflow storage token `mmcif` here.
18. Only after all file verification succeeds, call the adapter's optional `describeOutputGroups` hook with the computed output root and exact verified collected refs. Supply isolated frozen context/refs, not mutable child records or normalized output collections. Recheck cancellation before/after the hook.
19. Validate the returned groups as plain data: unique nonempty IDs; safe role names with no duplicates inside one group; nonempty finite string/number key values; and exact `(id, normalized path)` membership in verified collections. Group identity must not add hashes, paths, or outputs that the child did not produce. A verified artifact may intentionally be referenced by multiple groups, such as record-level affinity shared across predictions.
20. Resolve group references to the verified artifact objects. Hook/group errors are `OPERATION_OUTPUT_INVALID`, with child ID/details. A missing hook yields `groups: []`, not inferred associations.
21. Recheck cancellation. Return the contract ID/fingerprint, child ID/record, all verified collections, and validated groups. Isolate/freeze the new normalized collections/groups; do not freeze or mutate caller input, adapters, contract sources, or the returned `RunRecord` object in place.
22. This function writes no workflow DB rows, starts no extra process, runs no tool, publishes no cache, installs nothing, and copies no outputs to an external export directory.

All post-child verification errors must retain the child ID in their details. Return no partial successful collection result. Scientific association belongs to adapters; path/hash checks belong to core.

## 6. File-by-file changes

### 6.1 `packages/adapters/src/operation-runtime.ts`, `index.ts`, `catalog.ts`

1. Create the executable interfaces and pure runtime-declaration validator from section 4.1 in `operation-runtime.ts`.
2. Add the optional `operationRuntime` property and public type/helper exports in `index.ts`; preserve every existing member/export.
3. Extend existing catalog validation for optional runtime declarations as prescribed. Keep the seven adapter registrations, available-model coverage, deterministic diagnostics, and build-time validation gate.
4. Do not add runtime hooks to serializable `operation` metadata, change contract schema versions, or make a hook mandatory for models with native file inputs.

### 6.2 `packages/adapters/src/protein-sequence.ts` — new; `packages/core/src/workflows/operations.ts` — compatibility re-exports

1. Move `MAX_PROTEIN_SEQUENCE_LENGTH`, the standard amino-acid alphabet, and `normalizeProteinSequence` into this new adapter-owned pure helper. Preserve the existing normalization, 4096-residue limit, error codes/messages, and remediation exactly.
2. Use `MoldeskError` from `@moldesk/registry` in adapters; do not import core.
3. Export the helper/constant through the adapters root.
4. In workflow `operations.ts`, replace those implementations with package-root re-exports. Preserve the old exports so the compiler, CLI, and external callers continue to work without source changes.
5. Do not modify the three-entry `WORKFLOW_OPERATIONS` map, its types, port declarations, order, summaries, requirements, or schema behavior. Do not apply this legacy sequence limit to arbitrary native jobs.

### 6.3 `packages/adapters/src/boltz/operation-runtime.ts` — new; Boltz `index.ts` and workflow `operations.ts`

1. Move `BoltzMonomerInput` and `buildBoltzMonomerInput` out of core workflow `operations.ts` into the Boltz integration. Reuse the new shared sequence helper; do not duplicate the alphabet or validation.
2. Preserve the exact prepared object: `{ version: 1, sequences: [{ protein: { id: "A", sequence, msa: "empty" } }] }`.
3. Export `boltzOperationRuntime: ModelOperationRuntime`. It contains exactly one preset:
   - ID `moldesk/boltz@1`.
   - Required input `sequence`, inline `protein_sequence`.
   - Fixed parameter strings `{ diffusion_samples: "1" }`.
   - One projection `{ name: "structure", collection: "structures", format: ".cif" }`.
   - `prepareInput` returns `fileName: "protein.yaml"` and `JSON.stringify(buildBoltzMonomerInput(values.sequence), null, 2) + "\n"`.
4. Keep the current JSON-as-YAML bytes and basename so the child input/output naming remains stable. Do not introduce an MSA server call, new YAML serialization differences, multiple chains, templates, ligands, or affinity requests.
5. Attach the optional Boltz output-group hook using the helpers in section 6.7.
6. In Boltz `index.ts`, import/attach `operationRuntime: boltzOperationRuntime`. Leave `operation: boltzOperation`, existing params, native validator, defaults, command, collector, installer, and visualization entry point intact.
7. Export the monomer helper/type and the public pure association helpers through the adapter package root. Workflow `operations.ts` re-exports the monomer helper/type from the adapters root to preserve its public API. Remove the old implementation, not its exported name.
8. No other model needs an `operationRuntime` object just to run natively.

### 6.4 `packages/core/src/run.ts` and `run-lifecycle.ts` — additive expectation guards and callback safety

Add these exported core types and optional `RunModelOptions` fields:

```ts
export interface RunInputIdentity {
  readonly sha256: string;
  readonly sizeBytes: number;
}

export interface RunModelInstallationIdentity {
  readonly installationId: string;
  readonly manifestSha256: string;
  readonly runtimeFingerprint: string;
  readonly environmentFingerprint: string;
}

// New optional fields on RunModelOptions:
expectedInput?: RunInputIdentity;
expectedInstallation?: RunModelInstallationIdentity;
```

Requirements:

1. Existing callers omitting these fields retain their parameter/default, execution, export, report, and record behavior.
2. For local execution, capture expectation primitive values before awaits and validate their shapes. `expectedInput` requires exactly a lowercase 64-hex SHA-256 and positive safe-integer byte size. Installation expectation IDs/fingerprints must be nonempty strings, and its manifest digest must be lowercase 64-hex. Invalid expectations reject before allocation with `INVALID_RUN_EXPECTATION`.
3. These guards are local-only in this step. If either expectation is supplied with cloud execution, reject as `RUN_EXPECTATION_UNSUPPORTED` before constructing cloud dependencies, provisioning anything, or validating expectation values. Do not silently drop it or modify cloud modules.
4. After selecting the manifest/ready local installation but before allocating a run, compare an installation expectation with the selected `installationId`, `digest(manifest)`, runtime fingerprint, and environment fingerprint. A mismatch rejects with `RUN_INSTALLATION_CHANGED` before command/provider execution.
5. Add `expectedInput` to the internal snapshot parameters. After copying/hashing the primary input and recording its actual identity, compare its actual SHA-256 **and size** against the expectation, before companion resolution and before command/provider execution. On mismatch, finalize the allocated child as failed with `RUN_INPUT_CHANGED`. This is a returned terminal result, not a pre-allocation rejection.
6. Do not trust only a hash of the source before copying. The check must protect the copied bytes that inference will actually consume. Preserve actual snapshot provenance on a failed child.
7. Leave companion discovery/staging in `createRunSnapshot` and existing runtime code. The new primary expectation does not claim to bind undeclared companion files to an approved workflow plan. Planning and snapshotting all companion dependencies before approval remain step 3.
8. Move the successful snapshot's `onRunCreated` invocation into the protected execution/finalization path, ahead of `adapter.command` and provider execution. If it throws, finalize the child as failed/cancelled using the existing error machinery; never leave its record `preparing` and never start the provider.
9. Do not change the callback type to async. Workflow journal linking is synchronous. The native operation runner remembers callback errors and rethrows the original to its caller after finalization.
10. Keep snapshot-failure results returned as they are; their native-runner wrapper links their returned ID as a fallback. Do not invent a callback before a record is durable.
11. Check cancellation after the callback and after awaited command preparation, before launching the provider. When aborted, finalize a cancelled child with `RUN_CANCELLED` without starting inference.
12. Preserve `runModel`'s rejection-versus-returned-result boundary, `schemaVersion: 1`, run-directory naming, supplied/effective parameter recording, default resolution count, command/log/report behavior, and the native output collection API. Do not rewrite default resolution or add contract-specific grouping inside `runModel`.

### 6.5 `packages/core/src/operations/artifacts.ts` — new shared artifact primitives

Define `OperationFileIdentity` here and implement these functions:

```ts
export interface OperationArtifactOptions {
  root?: string;
  maxBytes?: number;
  signal?: AbortSignal;
}

export function readOperationArtifact(
  file: string,
  options?: OperationArtifactOptions,
): Promise<OperationFileIdentity>;

export function verifyOperationArtifact(
  file: OperationFileIdentity,
  options?: OperationArtifactOptions,
): Promise<OperationFileIdentity>;

export function copyOperationArtifact(
  file: OperationFileIdentity,
  destination: string,
  options: {
    sourceRoot: string;
    destinationRoot: string;
    signal?: AbortSignal;
  },
): Promise<OperationFileIdentity>;
```

Requirements:

1. Read/hash regular nonempty files; enforce an optional maximum size and matching expected size/hash when verifying. Use streaming hashing, not whole-file loading for large scientific outputs.
2. Use `lstat` and reject symlinks in user-controlled path components, including intermediate directories. Preserve the current special handling for exact OS-owned `/tmp` and `/var` aliases on macOS; do not allow arbitrary symlinks or globally disable symlink checks.
3. When a root is supplied, enforce both normalized lexical and canonical containment using the existing `isWithinRoot` utility. Normalize permitted OS aliases consistently before comparison. Never use string prefix matching; a sibling such as `output-evil` is outside `output`.
4. Validate the configured/derived managed roots as well as descendant paths. A symlinked child-run/attempt/output directory must not silently become a new trusted root.
5. Check cancellation before/after asynchronous hashing/copying and before returning. Do not claim that Node hashing is interrupted instantly mid-chunk; ensure cancelled work cannot publish a successful result.
6. Fail filesystem/identity/confinement checks as `OPERATION_ARTIFACT_INVALID`. Cancellation uses `OPERATION_CANCELLED`. Callers translate to input/output/domain-specific errors as specified elsewhere.
7. Safe copying verifies the source, writes an exclusive temporary file inside the verified destination directory, checks the copied bytes against the expected identity, and re-verifies the source. Install the target using an exclusive same-directory hard link from that owned temporary file, then unlink the temporary name. `EEXIST` is a collision; do not replace an existing target. Do not use a plain rename after an existence check, because rename can overwrite a target created in that interval. If the filesystem cannot support the exclusive installation, fail explicitly rather than falling back to an overwriting operation. Check destination parent components for symlinks. Clean up owned temporary files on failure/cancellation; never remove or rewrite the source or an existing target.
8. Return the destination's actual path/hash/size. Never bless newly computed changed bytes as matching an old source record merely because copying succeeded.
9. A filesystem check cannot guarantee immunity to every hostile concurrent filesystem race. Preserve existing checks and narrow the verification-to-use window; do not advertise stronger atomicity than the implementation provides.

Use these helpers from the native runner and the workflow model bridge. Reuse them behind the existing Boltz analysis hash wrappers where specified below. Do not refactor unrelated CPU cache/import/report staging functions in this change.

### 6.6 `packages/core/src/operations/run-model.ts` — new

Implement the API and exact algorithm in sections 4.2–5. This file must contain no Boltz/ProteinMPNN-specific import, model-name test, filename pattern, job serialization, sequence normalization, scientific sidecar rule, or workflow database access.

Use the existing `operationContractFingerprint`, `validateOperationContract`, immutable registry, adapter lookup, and new artifact helpers. An injected adapter lookup must be used for group hooks as well as adapter identity validation. Do not independently recollect outputs after `runModel`; verify the returned, recorded collection instead.

### 6.7 `packages/adapters/src/boltz/artifacts.ts` — new pure association owner

Move ownership of Boltz filename parsing and structure/sidecar associations here. This module reads no files, calculates no hashes, imports no core types, and executes no process.

Export these interfaces/helpers:

```ts
export interface BoltzPredictionIdentity {
  readonly recordId: string;
  readonly predictionIndex: number;
  readonly stem: string;
  readonly directory: string;
}

export interface BoltzPredictionOutputGroup extends BoltzPredictionIdentity {
  readonly structure: CollectedOutput;
  readonly confidence?: CollectedOutput;
  readonly pae?: CollectedOutput;
  readonly plddt?: CollectedOutput;
  readonly affinity?: CollectedOutput;
}

export function parseBoltzPredictionPath(
  structurePath: string,
): BoltzPredictionIdentity | undefined;

export function boltzPredictionSidecarPath(
  identity: BoltzPredictionIdentity,
  role: "confidence" | "pae" | "plddt" | "affinity",
): string;

export function groupBoltzPredictionOutputs(
  outputs: readonly CollectedOutput[],
): readonly BoltzPredictionOutputGroup[];
```

Exact association rules:

1. Recognize structure basename `<recordId>_model_<index>.cif`. Parse from the end so record IDs containing underscores or `_model_` are handled correctly. Require a nonnegative safe-integer index; do not call it confidence rank.
2. Preserve the complete original stem string when locating sidecars, including any leading zeroes in a filename's numeric suffix. Never reconstruct a stem solely from a numeric conversion.
3. Match only exact collected `(id, path)` refs in the **same directory**:
   - `confidence`: `confidence_<stem>.json`
   - `pae`: `pae_<stem>.npz`
   - `plddt`: `plddt_<stem>.npz`
   - `affinity`: `affinity_<recordId>.json`
4. Affinity is record-level and may be referenced by several prediction groups. It is not `affinity_<stem>.json`.
5. Missing optional members are `undefined`; do not steal a file from another record/index/directory. The grouping helper itself does not require confidence so the existing tolerant visualization remains tolerant. Consumers such as interface scoring explicitly require it when needed.
6. Reject duplicate exact collected candidates for a sidecar instead of overwriting an entry in a map. Core separately rejects duplicate recorded output entries before calling the runtime grouping hook.
7. Ignore unrecognized structure filenames for grouping, preserving current visualization behavior. Keep all such files in the generic runner's complete collections; grouping is not output filtering.
8. Sort groups deterministically by normalized directory and then numeric prediction index, with a stable full-path tiebreaker. Do not zip sorted file lists together or infer confidence ranking.
9. The Boltz runtime hook maps these typed groups to generic `ModelOutputGroup` objects. Use each structure's output-root-relative path, normalized to `/`, as its unique group ID. Include `recordId` and `predictionIndex` in the key. Reference only members actually present, with the fixed roles `structure`, `confidence`, `pae`, `plddt`, and `affinity`.
10. Use `BOLTZ_ARTIFACT_MISMATCH` for malformed/duplicate Boltz associations. Core wraps grouping failures as `OPERATION_OUTPUT_INVALID`; public legacy scoring wrappers preserve their existing domain error code.

### 6.8 `packages/adapters/src/boltz/visualization.ts` — reuse associations

1. Replace private prediction parsing and confidence/affinity filename construction with `groupBoltzPredictionOutputs`.
2. Preserve the existing report title, scene/panel layout, per-record prediction numbering, optional confidence behavior, affinity once per record/directory, and lack of assigned ranks.
3. Continue to return `undefined` with no recognized predictions and ignore unrelated `.cif` files. Do not require PAE/PLDDT/confidence for visualization or add filesystem access.
4. Preserve existing resource references; group membership is an association, not permission to read a new file.

### 6.9 `packages/core/src/analysis/boltz-artifacts.ts` — compatibility wrapper

1. Keep its public exports and signatures: `HashedFile`, `BoltzPredictionArtifacts`, `artifactMismatch`, `hashArtifact`, `verifyArtifact`, and `resolveBoltzPredictionArtifacts`.
2. Keep the public field/selector name **`predictionRank`** for existing scoring/binder consumers. Document that it is the legacy name for a Boltz model index. Translate internally to/from adapter `predictionIndex`; do not rename persisted or public consumer data.
3. Replace filename/sidecar association logic with the package-root Boltz helpers. Continue to require a successful Boltz run, exactly one selected prediction, the existing record-directory identity check, matching optional selectors, exactly one confidence sidecar, and unambiguous collected references.
4. Retain selected-file hash/size verification. Missing optional PAE/PLDDT remain optional here; downstream interface scoring retains its stricter requirements. Do not turn a record-level affinity output into a required prediction artifact.
5. Implement `hashArtifact`/`verifyArtifact` as compatibility wrappers around the generic artifact helpers. Preserve existing default `maxBytes`, exported shapes, `BOLTZ_ARTIFACT_MISMATCH` error semantics, and remediation. Retain both existing size checks and symlink protection; do not weaken or bypass them.
6. No Boltz filename regex or sidecar-prefix construction remains in this core wrapper. No run-record parsing/filesystem hashing moves into adapters.

### 6.10 `packages/core/src/analysis/interface.ts` — association-only refactor

1. Replace its local `_model_<index>` parsing and exact sidecar filename construction with `parseBoltzPredictionPath`/`boltzPredictionSidecarPath` from the adapter root.
2. Preserve all direct-file and optional `runRecord` identity checks, sibling-directory checks, size limits, distinct target/binder requirements, two-chain scope, token/PAE mapping, confidence validation, snapshotting, cancellation, tool execution, scores, warnings, and result schema.
3. Keep the legacy selector name when calling `resolveBoltzPredictionArtifacts` by translating `predictionIndex` to `predictionRank`.
4. Do not change any scoring math, tool revision, numerical tolerances, cutoffs, chain support, generated artifacts, or binder campaign behavior. `binders/campaign.ts` and `binders/prepare.ts` should require no production edits.

### 6.11 `packages/core/src/workflows/model-step.ts` — new compatibility bridge

Implement the following internal workflow API, exported from this module for direct tests but not from the core package root:

```ts
export interface ExecuteWorkflowModelStepRequest {
  step: WorkflowPlanStep;
  requirement: WorkflowModelRequirement;
  runDir: string;
  attemptDir: string;
  bindings: Readonly<Record<string, WorkflowStageInput>>;
}

export interface WorkflowModelStepDeps extends RunModelOperationDeps {
  getWorkflowOperation?: (uses: string) => WorkflowOperation | undefined;
}

export function executeWorkflowModelStep(
  request: ExecuteWorkflowModelStepRequest,
  options: WorkflowExecutionOptions,
  onChildRunCreated: (runId: string) => void,
  deps?: WorkflowModelStepDeps,
): Promise<WorkflowAttemptOutputs>;

export function getWorkflowExecutionPolicies(uses: string): OperationPolicies;
```

Use type-only imports for workflow types from `execute.ts`/`compiler.ts`/`store.ts`; there must be no runtime import cycle back into `execute.ts`.

Required bridge behavior:

1. Resolve the existing workflow operation and its declared model requirement. Require agreement with `request.requirement.name`; do not infer a model from an `else` branch or trust a conflicting plan requirement.
2. Resolve the legacy declaration, adapter, and native contract using the supplied dependency lookups when present, otherwise production lookups. The internal `getWorkflowOperation` dependency lets direct bridge tests supply a synthetic declaration; it does not register a production workflow ID, change the public executor options, or belong in the native runner's dependencies. Find an exact `operationRuntime.presets` ID match. Missing/ambiguous bindings fail as `WORKFLOW_MODEL_BINDING_INVALID` before child execution. No model-specific imports, ID constants, filename rules, or parameter values belong in this bridge.
3. Check the preset inputs/projections match the legacy operation's required input/output names. For this version, translate only declared inline sequence/JSON values and file projections compatible with the unchanged legacy output type. Reject unsupported mappings explicitly; do not widen `WorkflowValueType` or accept collections as scalar values.
4. Re-verify every bound staged input under the workflow run root using its recorded hash/size. A sequence is the verified UTF-8 string and must agree with `binding.value` when present. A declared inline JSON input is parsed from its verified UTF-8 file into `OperationJsonValue` and checked with the existing plain-data validator; never pass unparsed JSON text as a structured JSON value. Neither path changes the workflow schema. Do not trust an unverified `binding.value` or read original external input paths on resume. Preserve existing errors for outside-root bindings (`WORKFLOW_ARTIFACT_OUTSIDE_RUN`), damaged bound files (`WORKFLOW_ARTIFACT_DAMAGED`), and conflicting staged scalar values (`WORKFLOW_INPUT_CHANGED`).
5. Validate the adapter-prepared `fileName` is a single safe basename with an accepted native input extension, no slashes/backslashes/NUL/drive prefix/dot traversal. Validate string contents and enforce the existing workflow byte/sequence limits where applicable. Do not use a user value as a filename.
6. Write the prepared bytes inside `<attemptDir>/job/<fileName>` using an exclusive safe write in the managed attempt directory. Verify no parent symlink/escape and hash/size the written file. Do not overwrite another attempt's input. The Boltz preset therefore still writes `job/protein.yaml`.
7. Call the generic native runner using the resolved native contract ID, prepared file identity/root, fixed preset parameter strings, paths/signal/logs/provider/callback, and an installation expectation translated from the existing plan requirement (`installationId`, `manifestSha256`, `runtime.fingerprint`, `environmentFingerprint`).
8. Do not resolve defaults here. Do not expose workflow parameter overrides before step 3. The preset's one-sample parameter is its compatibility behavior, not a generic-runner default.
9. For each declared projection, require exactly one verified collection item of the declared extension. Copy it to the existing `<attemptDir>/<outputName><extension>` using `copyOperationArtifact`, with the child output directory as source root and workflow run directory as destination root. Verify the destination against the child identity; never recompute a different hash and silently accept altered bytes.
10. Map `.cif`/`.mmcif` to legacy format `mmcif`, `.pdb`/`.ent` to `pdb`, and `.json` to `json` when constructing legacy file outputs. Validate this against the declared legacy output type; reject unsupported formats rather than guessing. Boltz's projection remains `structure.cif` with type `protein_structure` and format `mmcif`.
11. Return the unchanged `WorkflowAttemptOutputs` shape: singular `outputs`, `childRunId`, existing `installationFingerprint` and `manifestSha256` fingerprints, plus optional additive `operationContractSha256` inside the already existing string fingerprint map.
12. Publish nothing to SQLite here. Leave all attempt/artifact publication to the existing executor's owner-checked terminal transaction. Return no successful output after cancellation or a failed projection. Partial files in a failed attempt are unpublished, not successful artifacts.
13. Error translation is fixed:

| Native condition | Workflow behavior |
| --- | --- |
| `OPERATION_CANCELLED` | `WORKFLOW_RUN_CANCELLED` |
| `OPERATION_MODEL_FAILED` | `WORKFLOW_MODEL_FAILED`, child ID in message/details |
| `OPERATION_OUTPUT_INVALID`, `OPERATION_CHILD_RUN_INVALID`, projection/copy identity failure | `WORKFLOW_MODEL_OUTPUT_INVALID` |
| `OPERATION_INPUT_CHANGED` for the newly prepared job | `WORKFLOW_INPUT_CHANGED` |
| `RUN_INSTALLATION_CHANGED` | `WORKFLOW_MODEL_INSTALLATION_MISMATCH` |
| `WORKFLOW_OWNER_LOST` / caller child-link exception | Propagate original unchanged |
| Other preflight `MoldeskError` | Preserve original code/remediation/details |

14. The policy resolver selects a model's shared native contract through the legacy operation's declared model requirement; CPU operations use their existing shared tool descriptors. Missing/mismatched descriptors are explicit errors. No name-based fallback cache/recovery policy is allowed.

### 6.12 `packages/core/src/workflows/execute.ts` — wire the bridge

1. Delete `executeBoltz` and remove its direct `runModel`, `RunModelResult`, and Boltz job-builder imports. Remove model-specific job serialization, output selection, and model-name branches from this file.
2. Keep CPU import and analysis execution and their current cache materialization behavior unchanged. Tool execution unification is step 4.
3. Resolve the step's legacy declaration and shared execution policy before cache/interrupted-attempt handling. A model step is identified by its declared model requirement, never as “anything that is not one of the two CPU tools.” Reject unknown operations explicitly.
4. Replace `step.uses === "moldesk/boltz@1"` interruption logic with `policies.recovery.interruptedAttempt === "block"`. Preserve `WORKFLOW_MODEL_ATTEMPT_UNRESOLVED` and the existing refusal to relaunch unresolved child work. Restart permitted interrupted CPU attempts exactly as before.
5. Replace the Boltz cache exclusion with the shared cache policy. Keep existing CPU cache-key bytes, analysis report provenance rematerialization, cache publication transactions, and cache retention behavior unchanged. Do not use the new contract fingerprint to silently change existing cache keys or enable model caching.
6. Keep `verifyModelRequirement` before execution. Pass the exact existing step requirement into the bridge; the additive `runModel` expectation guards recheck the selected installation at its execution boundary.
7. Call `executeWorkflowModelStep` for declared model operations, passing the owner-checked `store.recordChildRun` callback. Keep early child-run visibility before provider start.
8. Keep the final cancellation checks, owner-loss propagation, skip/dependency behavior, transaction boundaries, attempt-number rules, successful-attempt reuse, summary generation, manifest writing, and retention code intact.
9. Old completed attempts without `operationContractSha256` still resume using their existing verified singular outputs. Do not require retroactive regrouping, new child records, new sidecars, or rerun completed model attempts.
10. Before publishing a newly computed model projection, its managed copy must match the verified child identity. Continue to verify all previously completed outputs on resume; damaged outputs remain an error rather than automatic recomputation.

### 6.13 Public entry points

1. `packages/adapters/src/index.ts`: export new runtime types/validator, sequence helper/constant, Boltz monomer helper/type, and Boltz path/group helpers/types. Do not export runtime implementation instances as generic core business logic.
2. `packages/core/src/operations/index.ts`: export `runModelOperation` and its public interfaces, including `OperationFileIdentity` through its single owning module. Keep all step-1 exports.
3. `packages/core/src/index.ts`: explicitly export the native runner/API types and additive `RunInputIdentity`/`RunModelInstallationIdentity`. Preserve all old workflow and Boltz analysis exports and compatibility re-exports.
   Existing sequence/monomer helpers already exported through workflow `operations.ts` must retain that route; do not add duplicate declarations of the same exported name to the core root barrel.
4. Keep artifact utility implementation functions internal to core operations for now; exporting the identity type does not require making filesystem primitives new public APIs.
5. Verify emitted declarations and installed package-root ESM imports. Add no package `exports` map, deep-import requirement, dependency, generated file, or new package.

## 7. Tests: exact files and required scenarios

Use existing Vitest conventions and fake runtime providers. No real GPU, scientific download, hosted model, cloud account, or live tool installation is required. Tests must exercise real control flow and durable files, not merely assert that a mock received a hard-coded model name.

### 7.1 New adapter tests

1. **`packages/adapters/src/operation-runtime.test.ts`**: native adapter without runtime hooks is valid; valid preset/group hook declarations; duplicate IDs/names; invalid projection collection/format; invalid parameter names/value types; missing preparation function; unknown fields; and validators never invoke runtime hooks.
2. **`packages/adapters/src/protein-sequence.test.ts`**: moved normalization behavior, accepted alphabet, whitespace/case, empty/invalid/non-string input, 4096 boundary, and preserved errors. Existing workflow schema tests remain green.
3. **`packages/adapters/src/boltz/operation-runtime.test.ts`**: exact legacy ID, ports, one-sample parameter, prepared basename/bytes, unchanged chain/MSA shape, invalid sequences, and no filesystem/execution side effects.
4. **`packages/adapters/src/boltz/artifacts.test.ts`**: shuffled output order; multiple records/indices/directories; record IDs with underscores; numeric sorting of 0/2/10; leading-zero stems; safe index parsing; exact sidecar membership; missing optional members; duplicate sidecars; record-level affinity shared correctly; ignored unrelated structures; and no cross-record/index/directory pairing.
5. Extend **`packages/adapters/src/boltz/visualization.test.ts`** with regression coverage for reuse of grouping and record-level affinity. Preserve current scenes/panels and missing-confidence tolerance.
6. Extend **`packages/adapters/src/catalog.test.ts`** for optional executable integrations and build-time validation. Keep serializable metadata validation and seven-model catalog coverage intact.

### 7.2 `packages/core/src/operations/artifacts.test.ts` — new

Cover matching/changing hash/size, missing/empty/directory inputs, maximum size, unsafe identities, root escape, sibling-prefix escape, leaf and intermediate symlinks, symlinked managed roots, permitted OS aliases, paths containing spaces, cancellation, exclusive destination collision, source mutation during copy, destination mismatch, and temporary-file cleanup. Do not write outside temporary test roots except symlink targets explicitly created by the test.

### 7.3 `packages/core/src/operations/run-model.test.ts` — new

1. **Boltz native integration:** real `runModel`, ready fake local installation, native job file, fake provider writing multiple prediction CIFs with confidence/PAE/PLDDT and optional affinity. Assert all collections/cardinalities, exact hashes/sizes/extensions, grouping, and durable child record.
2. **ProteinMPNN native integration:** reuse `testSupport/run-fixture.ts`'s genuine installation fixture and fake provider; produce multiple `.fa` files. Assert the same generic runner returns all sequence files without converting them into individual sequences. Do not add a ProteinMPNN-specific runner branch or runtime preset.
3. **Synthetic integration:** injected registry/adapter lookup/runner discovers an arbitrary valid native ID and output collection. Demonstrate no core code changes or hard-coded model lookup is needed. An absent ID in an injected registry never falls back globally.
4. Unknown/tool operation IDs; invalid/mismatched adapter; invalid primary identity/extension; pre-aborted signal; source mismatch; provider never starts on early failure.
5. Supplied params reach `runModel` as strings unchanged; real parameter validation rejects unknown/out-of-range values; dynamic defaults resolve once; omitted random defaults are not resolved by the wrapper. Use an instrumented injected adapter for call-count verification where real RFD4 execution is unnecessary.
6. Callback sees the child record before provider start; exactly-once behavior; snapshot-failure fallback; mismatched IDs; original callback exceptions including owner loss; and no provider launch after callback failure.
7. Returned failure versus preflight rejection; cancellation before/after command setup, while running, while verifying, and during grouping. Child IDs remain inspectable and no partial successful outputs return.
8. Invalid returned record identity/model/version/runtime/status; unsafe IDs; record `.command.cwd` manipulation cannot redirect the trusted output root.
9. Missing required collection; absent optional collections represented by empty arrays; unknown IDs; wrong extensions; duplicate entries; invalid size/hash; corrupted optional sidecar; output escapes; symlinks; and changed stored input.
10. Invalid/untrusted grouping refs, duplicate IDs/roles, malformed keys, and group hook failures. Shared affinity may be referenced in multiple groups; groups never grant access to an uncollected file.
11. Native successful results contain every collection, stable ordering, immutable normalized outputs/groups, the metadata-only contract fingerprint, and unchanged child record data.
12. Compare direct `runModel(..., { visualize: false })` and `runModelOperation` for both real model fixtures with identical input/params and deterministic fake-provider outputs. Effective parameters and output IDs/content hashes/sizes must match after normalizing their distinct child-root paths. This verifies API parity, not scientific determinism of an upstream model.

### 7.4 `packages/core/src/run.test.ts` and `run.dynamic-defaults.test.ts` — extend

1. Existing callers unchanged when guards are omitted.
2. Malformed expectation rejects before allocation; local-only guard rejection happens before any cloud dependency/provisioning.
3. Selected-installation mismatch rejects before allocation/provider execution; matching expectation succeeds.
4. Copied input mismatch after allocation returns a finalized failed child with `RUN_INPUT_CHANGED`, before command/provider/companion processing.
5. Mutate the source between preflight verification and snapshotting using a deterministic test seam; the stored-byte guard catches it. Do not use sleeps to manufacture a race.
6. Callback exception after durable initial record finalizes a failed child, never starts a provider, and does not leave a `preparing` record. Abort during callback/command preparation produces a finalized cancelled child.
7. Supplied/effective params, dynamic/random default precedence and call counts, reports, CLI-style export behavior, and existing local/cloud paths remain compatible.

### 7.5 `packages/core/src/workflows/model-step.test.ts` — new

1. Real Boltz preset resolution and verified staged sequence to prepared native file; exact legacy output path/type/format; one-sample params and expected installation passed through.
2. A synthetic adapter-owned inline preset using an injected registry/runner exercises the same bridge without any Boltz literal. This is an internal bridge test, not a new accepted workflow YAML operation.
3. Missing/ambiguous preset, mismatched model requirement, invalid prepared basename, changed staged input/value, unsupported projection, zero/multiple candidates, wrong extension, source tampering during copy, and destination collision all fail before publication.
4. Existing preflight error code propagation, model-failure/cancellation/output-invalid translation, callback owner-loss preservation, and optional additive fingerprint field.
5. No DB writes inside the bridge; no dependency on original external sequence files; no output truncation.

### 7.6 `packages/core/src/workflows/execute.test.ts` — preserve and extend

Keep all current 47 executor tests meaningful, including its real-`runModel` pass-through mock, fake Boltz installation, early child status, malformed returned outputs, independent branches, ownership races, cancellation, crash/recovery, resume, retention, and artifact publication.

Add:

- The old Boltz workflow really uses the generic native runner and adapter preset; its source file/ports/summary and `structure.cif` path remain unchanged.
- All recorded child outputs are verified before a new workflow projection publishes, including optional sidecars; a corrupt unselected sidecar does not silently enter a successful new operation.
- Failed snapshot still exposes its durable child ID; preflight rejection exposes none.
- Callback journal failure/owner loss starts no model process and reaches existing interruption handling.
- Reused old completed attempts without the new contract fingerprint remain valid; no rerun or regrouping is attempted.
- Unresolved in-flight model attempts stay blocked through the shared policy, even when their child might still be alive. CPU attempts remain restartable; model results remain uncached; CPU cache keys and current-run analysis provenance stay unchanged.
- An otherwise valid current workflow document is rejected when only its `uses` is changed to a native model ID. Use a valid fixture first; do not test rejection with a document already invalid for unrelated reasons.

Do not add a fake generic success branch that bypasses the production runner for existing workflow tests.

### 7.7 Analysis/scoring/binder regression tests

1. Add **`packages/core/src/analysis/boltz-artifacts.test.ts`** to directly test the compatibility wrapper: selectors, missing/duplicate confidence, same directory, corrupted artifacts, symlinks, optional PAE/PLDDT, legacy `predictionRank`, and ambiguity across directories.
2. Run and extend **`packages/core/src/analysis/interface.test.ts`** only as needed to verify the association-only refactor. Keep numerical outputs, schema, token mapping, snapshots, and tool-call expectations unchanged.
3. Run **`packages/core/src/binders/campaign.test.ts`** and **`binders/prepare.test.ts`**. Existing public selector names and campaign identity logic must remain compatible.
4. Preserve guarded parity/live tests and their existing environment gates. Do not claim they passed when skipped.

### 7.8 Step-1 and CLI regressions

Run all step-1 model-contract, registry, validator, and fingerprint tests. The same nine descriptors serialize identically and native IDs stay out of workflow YAML. Run existing core workflow schema/compiler/store/approval tests, core describe tests, all adapter suites, and CLI workflow/Studio suites. Do not modify production planner/store/schema/CLI code to satisfy the new runner tests.

## 8. Packaging changes: `scripts/pack-verify.mjs`

Extend the existing installed-tarball ESM smoke program additively:

1. Check `runModelOperation` and the new adapter pure preparation/grouping helpers are available from installed package roots. Existing nine-contract and legacy-three-operation checks remain intact.
2. Exercise installed sequence normalization/monomer preparation and shuffled Boltz grouping using synthetic collected refs, including record-level affinity.
3. Exercise the installed generic runner with an injected synthetic valid registry/adapter lookup and a scripted `runModel` dependency. Write the synthetic child's durable record/input/output files under the temporary `MOLDESK_HOME`; its record identities, callback, statuses, versions, input hash, and output hashes must be internally consistent and pass the same verification code as production.
4. Produce two files in one collection and an absent optional collection. Assert both files survive normalization, the optional entry is `[]`, the callback fires once, and the actual on-disk files are verified. This proves the packaged runtime implementation, not only exported names, is available.
5. Do not install a real scientific model, download weights, launch Python inference, modify the package list, or bypass the native runner's filesystem checks to make the packaging check cheaper.
6. Resolve imports from the unrelated temporary installed project, not this checkout. Keep all existing CLI/viewer/analysis/workflow/native SQLite packaging assertions.
7. New modules must ship through current TypeScript builds and existing `files` lists. Do not commit generated output or change package versions/manifests.

## 9. Documentation changes

1. **Create `docs/generic-model-runner.md`.** Document the exact native API, options/expectations, preflight-versus-returned-child failure behavior, typed result collections/groups, integrity checks, callback timing, cancellation, compatibility preset, error mapping, and local-only scope. Include a native runner example using a prehashed file and existing ready installation, and a clear explanation that native IDs still cannot appear in workflow YAML.
2. **Modify `docs/operation-contracts.md`.** Update the step-1 statement that nothing consumes policies: executor cache/interruption behavior now reads shared declarations. Describe executable integration hooks as separate from immutable metadata. Keep fingerprint meaning and catalog counts accurate; document the public `predictionRank` compatibility name and internal `predictionIndex` distinction.
3. **Modify `docs/architecture.md`.** Add the generic runner/native execution/adapter-preset ownership path and describe the remaining planning/schema/discovery/store migration.
4. **Modify `docs/adding-a-model.md`.** State that native models need their existing adapter+metadata, while optional presets and output associations belong to `operationRuntime`. A preset does not automatically expose a new workflow ID. Include runner and package validation in the model integration checklist.
5. Keep CLI/plugin instructions and workflow examples unchanged. Do not advertise full Boltz complex/affinity support, second-model YAML support, or generic tool execution based on this refactor.

## 10. Verification order and known environment constraints

1. Record the initial diff and baseline relevant checks before editing. Separate existing failures from new regressions.
2. Build dependencies first: `pnpm --filter @moldesk/core... build`.
3. Run focused new adapter/core tests during implementation. After code stabilizes, run:

   ```bash
   pnpm --filter @moldesk/adapters exec vitest run --maxWorkers=1
   pnpm --filter @moldesk/core exec vitest run --maxWorkers=1
   pnpm --filter @moldesk/cli exec vitest run --maxWorkers=1
   pnpm typecheck
   pnpm pack:verify
   git diff --check
   ```

4. Run these checks sequentially. Do not run registry-dependent tests concurrently with a build or `pack:verify`: the registry build replaces `dist/models`, and a simultaneous read can produce a false missing-manifest failure.
5. Some core/CLI tests require local loopback HTTP listeners, which a restricted sandbox may deny. `pack:verify`'s existing full-workspace build includes a website prebuild that fetches its existing competition source, followed by npm tarball installation. Use the environment's permitted escalation mechanism when needed; do not change source code or remove checks to hide a sandbox/network restriction.
6. Avoid parallel heavy package suites that cause unrelated default test timeouts. Do not weaken timeout/assertion settings to conceal failures.
7. Preserve existing environment gates on live, parity, Python, and scientific-tool tests. Report pass/fail/skipped counts and any exact blocked check.
8. Once checks pass, repeat only the checks justified by subsequent changes. Inspect the final diff: protected production files from section 2 remain unchanged, old exports remain available, the two pre-existing deleted documents stay outside this task, and no generated files or dependencies are added.

## 11. Completion criteria

- [ ] One generic native runner invokes existing `runModel` once for any registered native model, with no model-name switch.
- [ ] Boltz and ProteinMPNN execute through that runner using real `runModel` and fake runtime providers; a synthetic registration also works.
- [ ] Serializability/fingerprints of unchanged step-1 metadata and the nine-contract registry remain intact.
- [ ] Adapter executable hooks are separate from metadata and optional for native models.
- [ ] Boltz monomer preparation and prediction/sidecar naming associations have one integration-owned implementation reused by visualization and scoring wrappers.
- [ ] The public legacy monomer helpers and `predictionRank` fields remain compatible.
- [ ] Copied input identity and selected installation expectations are checked before inference; callback failures cannot launch unlinked work or leave a preparing child.
- [ ] All child output collections are preserved and verified, including optional sidecars; groups reference only collected, verified files.
- [ ] The old Boltz workflow uses the generic runner and still publishes exactly one verified structure under the old path/type.
- [ ] Early child IDs, errors, cancellation, resume, ownership, transaction publication, cache behavior, and retention remain correct.
- [ ] Existing completed attempts need no migration, new fingerprint, sidecar recovery, or rerun.
- [ ] Native IDs are still rejected in workflow YAML and there is no new CLI/schema/store/planner feature.
- [ ] Root package imports and installed runtime execution pass packaging checks.
- [ ] Documentation accurately distinguishes runner readiness from workflow-language integration and scientific feature support.
- [ ] Relevant checks pass, with any environment-gated skips/blockers reported honestly.

## 12. Required final response from the implementation agent

Return a concise implementation summary, the actual changed-file list grouped by ownership, review-relevant behavior changes, exact verification commands/results, and any concrete remaining blocker. Explain the intentional integrity tightening: newly executed model operations verify all recorded outputs before publication, while old completed workflow attempts keep their existing singular-output compatibility.

End with a factual handoff: **step 3 still owns shared-contract-driven workflow validation/planning/discovery, parameter and companion snapshots before approval, native collection persistence/ports, stored-run compatibility integration, and schema/compiler/store/describe changes; step 4 still owns broad end-to-end reuse/tool execution acceptance.** Do not claim those later steps were implemented.

Do not return only a plan. Execute this checklist.
