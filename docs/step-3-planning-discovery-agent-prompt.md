# Implementation prompt: workflow planning and discovery, architecture step 3

You are implementing **architecture step 3: connect workflow planning and discovery to the shared operation contracts** in MoleculeDesk. Architecture steps 1 and 2 have already been applied. Execute the numbered file checklist and acceptance criteria below. Deliver working code and verification, not another design or implementation plan.

Repository: `/Users/pooriyakalantari/Desktop/project/MoleculeDesk`.

The architecture, public-language boundaries, names, compatibility behavior, and scope in this prompt are prescribed. Do not choose an alternative design, expand the feature set, silently omit a checklist item, or weaken a check to make a test pass. Use implementation judgment for local code mechanics only. If an instruction contradicts changed source, report the exact contradiction and complete independent checklist items; do not conceal it with a fallback.

## 1. Working rules and scope

1. Read applicable `AGENTS.md` instructions. Do not use the word `codex`, in any capitalization, in branch names, commit subjects/bodies, or PR titles/descriptions.
2. Inspect `git status --short` and the existing diff first. At prompt preparation, `docs/workflows-studio-implementation-plan.md` and `docs/workflows-studio-test-plan.md` were deleted in the working tree. Preserve those deletions and all unrelated work. Do not reset, restore, overwrite, stage, or commit it.
3. Complete implementation and the required checks without requesting approval for routine edits. Do not create a commit, branch, PR, deployment, release, or model installation unless separately requested.
4. Add no dependency, workspace package, package version bump, manifest version bump, network requirement, runtime plugin loader, code generator, or model-specific executor branch.
5. Keep execution local, sequential, and Python-based for models. Preserve one-use interactive approvals, ownership checks, append-only events, transactional artifact publication, cancellation, and retention behavior.
6. Do not implement a new Boltz-complex operation, pMHC example, multi-chain scoring, interface-scoring operation, generic third-party tool plugin system, fan-out, collection indexing/selection, reducers, implicit format conversion, cloud workflows, parallel workflow execution, automatic retries, or model result caching. These are outside this step.
7. Do not redo the generic runner. Extend its existing guards and integrate it with planning. All native model executions must still pass through `runModelOperation` and then exactly one `runModel` call.
8. No real inference, model downloads, GPU dependency, or network access is required for tests. Use real manifests/adapters with fake ready installations and injected runners/providers.

## 2. Existing implementation you must build on

Read these files before changing their callers:

- `packages/adapters/src/operation-contract.ts`: serializable contract types, policies, semantic types, and pure validators.
- `packages/adapters/src/operation-runtime.ts`: executable presets and output associations, separate from descriptors.
- `packages/adapters/src/index.ts`, `catalog.ts`, and `params.ts`.
- `packages/adapters/src/boltz/operation-runtime.ts`: the existing single-chain compatibility preset and output grouping.
- All seven `packages/adapters/src/<model>/operation.ts` files and corresponding `models/<model>/manifest.yaml` files.
- `packages/core/src/operations/{registry,model-contracts,builtins,fingerprint,validation,data,artifacts,run-model}.ts`.
- `packages/core/src/workflows/{operations,schema,compiler,store,approval,model-step,execute}.ts` and their tests.
- `packages/core/src/run.ts`, `run-lifecycle.ts`, `install-state.ts`, `describe/describe.ts`, and `schemas/results.ts`.
- `packages/runtime/src/filesystem/companion-inputs.ts`.
- `apps/cli/src/commands/{workflow,describe,schema}.ts`, `apps/cli/src/studio/{server,page}.ts`, and `scripts/pack-verify.mjs`.
- `docs/operation-contracts.md`, `docs/generic-model-runner.md`, `examples/workflows/structure-analysis.yaml`, and `examples/workflows/boltz-analysis.yaml`.

The current shared registry contains seven native model contracts and two tool contracts. The workflow language still has a separate three-operation catalog. `workflows/model-step.ts` is a generic adapter-preset bridge, but only for the old singular workflow ports. `operations/run-model.ts` already returns all native collections and verified groups. `runModel` guards the primary copied input and installation, but does not yet bind companion bytes to a workflow approval. The SQLite journal is at database version 3. Workflow plans are currently shape version 1. Treat these as distinct version domains.

## 3. Fixed compatibility and language decisions

### 3.1 Preserve the existing language; add a version for native contracts

1. Preserve `moldesk.ai/v1alpha1` exactly: the three current operation IDs, input type tokens, required `with`/`outputs`, reference grammar, explicit `needs`, defaults, single-chain Boltz meaning, and singular result shape.
2. Add **`moldesk.ai/v1alpha2`** for shared-contract-native steps. Do not reinterpret old YAML as the new language.
3. In `v1alpha1`, continue accepting only:
   - `moldesk/import-structure@1`
   - `moldesk/structure-analysis@1`
   - `moldesk/boltz@1`
4. In `v1alpha2`, accept exact IDs from the supplied shared operation registry: the two tools and all registered native model contracts. Do not accept the compatibility alias `moldesk/boltz@1` in this version. Unknown IDs, including IDs absent from an injected registry, fail explicitly.
5. The same executor handles both languages. Dispatch by a resolved execution descriptor, never by parsing a model name from `uses`, comparing a known model name, or adding another model switch.
6. Preserve the existing exported `WORKFLOW_API_VERSION` value for old callers. Add `WORKFLOW_API_VERSIONS` and a separate constant for `v1alpha2`. Preserve the old document/step types as exported legacy types; introduce explicit unions/new types rather than changing the meaning of a legacy type silently.

### 3.2 Exact new YAML surface

Use this shape for `v1alpha2`:

```yaml
apiVersion: moldesk.ai/v1alpha2
kind: Workflow
metadata:
  name: native-proteinmpnn
  version: "1"
spec:
  inputs:
    backbone:
      value:
        kind: file
        semantic: structure
        formats: [.pdb]
      required: true
  execution:
    backend: local
    cache: true
    max_parallel: 1
  steps:
    - id: design
      uses: moldesk/model/proteinmpnn@1
      with:
        input: ${inputs.backbone}
      parameters:
        num_seq_per_target: "2"
      needs: []
```

`num_seq_per_target` is the current ProteinMPNN descriptor name. Use it exactly; do not rename it or add a parameter to accommodate this example.

For this version:

1. External declarations are `{ value: OperationValueDescriptor, required?: true }`; omitted `required` normalizes to `true`. Optional external inputs remain unsupported.
2. Step fields are exactly `id`, `uses`, `with`, optional `parameters`, and optional `needs`. `outputs` is **not** a YAML field in this version: all output ports and collections are derived from the resolved contract. Reject a supplied `outputs` field as unknown.
3. `with` values remain whole reference strings. Keep exactly `${inputs.<id>}` and `${steps.<id>.outputs.<port>}`. No interpolation, expressions, arbitrary literal paths, output indexes, or selector syntax.
4. `parameters` is a plain map of **strings**, matching `RunModelOptions.params`. Numeric/boolean values must be quoted in YAML. Default it to `{}`. Reject nonstrings, unknown names, unsafe keys, and parameter references/expressions. Retain literal ordinary strings; do not evaluate them.
5. Derive accepted ports, required ports, parameter names, and output names from the contract. Do not maintain parallel native operation lists or model parameter schemas.
6. Keep `backend: local`, `max_parallel: 1`, the existing workflow size limit, ID limits, and all current YAML hardening.

### 3.3 Type and cardinality rules

Implement one reusable assignability function over shared descriptors and collection cardinality:

1. Inline values bind only to the same inline semantic (`protein_sequence` or `json`).
2. Files bind only to compatible file semantics. Require equal semantics; `containsProtein: true` is an additional guarantee, not a synonym for a different semantic.
3. If the consumer requires `containsProtein: true`, the producer/declaration must guarantee it. Do not infer it from an extension or from the model name. External inputs making this assertion must be parsed and checked for a protein chain during planning.
4. Every format the producer can emit must be accepted by the consumer. Use set inclusion, not nonempty intersection. At runtime also check each actual dotted extension. For an external declaration, check the real file extension against its declared set; do not widen the set while normalizing.
5. A scalar input can consume a collection reference only if the producer contract proves `minItems === 1 && maxItems === 1`. At runtime require exactly one item again. Reject optional-singleton and many-valued collections as scalar bindings, even when a parameter happens to request one prediction. Do not select the first artifact.
6. All declared output collections remain present in native results, including optional empty `[]` collections and collections with multiple files.
7. A FASTA file is a file with semantic `sequence`; it is not an inline `protein_sequence`. A JSON file is not an inline JSON value. A generic `structure` file does not automatically guarantee protein content.
8. Preserve the historical `structure_file`/`protein_structure` tokens in the old language through explicit legacy projections. Do not apply new nominal typing rules retroactively to persisted old plans.

## 4. Prescribed file-by-file implementation checklist

Execute the following groups in dependency order. Each bullet is required work in the named file, including updates to its tests and exports where listed later.

### 4.1 `packages/core/src/workflows/operations.ts`

1. Replace the fixed map as the authoritative resolver with a **workflow catalog built from an `OperationRegistry` plus explicit legacy compatibility projections**.
2. Add `createWorkflowOperationCatalog({ registry, adapters })`. The injected registry/adapters are authoritative: no fallback to global contracts/adapters when an injected lookup misses.
3. Add a serializable `WorkflowResolvedOperation` descriptor containing `uses`, supported API version(s), `mode` (`tool`, `native-model`, or `preset`), the underlying shared contract, its `operationContractFingerprint`, and the version-specific ports. Preset descriptors additionally contain only serializable preset identity, fixed parameters, and projections. Never put functions into a descriptor, plan, JSON schema, or fingerprint.
4. Derive native model identity, backend, installation requirements, parameters, companions, policies, input descriptors, and output collections directly from the shared contract.
5. Project the two old CPU operations from their existing shared tool contracts. Project old Boltz ports from its adapter preset and native contract. Verify exact preset ID uniqueness, input agreement, projection collection/format existence, and legacy shape agreement. Fail on disagreement instead of maintaining an independent authoritative copy.
6. Keep existing exported legacy types, the three `WORKFLOW_OPERATIONS` entries, `WORKFLOW_OPERATION_IDS`, and `getWorkflowOperation` as compatibility facades generated from these projections. Keep their old public fields and order. Internal generic planning/execution must use the new resolver.
7. `workflowOperationCatalog()` must expose the complete workflow discovery catalog: the three historical entries first in their existing order, then native IDs sorted with a locale-independent comparator. Include supported API versions and the underlying shared descriptor additively. Expose exactly one entry per `uses`; the two CPU tools support both versions.
8. Do not globally register every adapter preset as a new executable workflow ID. Only the existing compatibility alias is enabled in `v1alpha1`; native model discovery comes from shared contracts.
9. Preserve the existing adapter-owned sequence/Boltz re-exports.

### 4.2 New `packages/core/src/workflows/typing.ts`

1. Implement the exact descriptor/format/cardinality assignability rules in section 3.3. Return structured mismatch reasons suitable for field diagnostics.
2. Add legacy-to-shared port projection helpers here. Keep `.cif`/`.mmcif` extensions separate from the old storage token `mmcif`; `.pdb`/`.ent` separate from `pdb`.
3. Export helpers internally to schema/compiler/execution; do not reproduce compatibility logic in each consumer.

### 4.3 `packages/core/src/workflows/schema.ts`

1. Build separate draft-07 schemas for both API versions from the same supplied catalog. Generate `uses` enums, `with` required fields/allowed fields, and parameter-name restrictions per operation.
2. Keep `workflowJsonSchema()` with no arguments returning the old-version schema for source compatibility. Add an options argument accepting `apiVersion` and the injected catalog. Return a detached data copy.
3. Add the new external declaration/step shapes exactly as specified. Use `additionalProperties: false` at every closed YAML boundary. Reuse the shared safe semantic/identifier/extension rules and descriptor validation.
4. Allow only declared string parameters. Use the existing parameter validator for value semantics after structural validation; do not build a competing coercion engine in JSON Schema.
5. Let `parseWorkflowDocument` accept optional catalog dependencies and select the schema from the literal `apiVersion`. Reject unsupported versions with a useful source-positioned diagnostic. Do not normalize either version into the other's public YAML shape.
6. Avoid a global Ajv validator compiled once from the default registry: injected catalogs must not use stale default enums. Cache only by the actual immutable catalog/version identity, or compile per catalog.
7. Preserve strict UTF-8 handling in the compiler, the 256 KiB limit, single document, unique mapping keys, forbidden keys at every depth, alias/merge/custom-tag rejection, literal-reference grammar, exact source positions, nearest-ancestor fallback, and unknown-field diagnostics. Do not enable Ajv coercion/removal of unknown fields.

### 4.4 New `packages/core/src/operations/parameters.ts`

1. Add `validateProvidedOperationParameters(contract, supplied)` as a pure helper. Accept exactly a plain string map. Reject unsafe keys before merging it.
2. Reuse `validateParams` and contract parameter descriptors. Validate supplied values, unknown names, bounds, integer constraints, and enum constraints with existing CLI semantics. Do not call `resolveParamDefaults` in validation, schema construction, catalog discovery, or planning.
3. Required parameters must be supplied unless a static default or a declared dynamic default can provide them. Defer only declared dynamic defaults; do not suppress a missing ordinary required parameter.
4. Return copied supplied values, known static effective values, and sorted unresolved dynamic/random parameter names. Do not pretend these are the final effective parameters.
5. Final resolution remains `prepareRunParams` inside `runModel`, once per attempt. Preserve supplied > adapter dynamic default > static default precedence. Do not generate a random seed while planning or approving. Persist actual effective parameters from the child record after execution.
6. CPU tools with empty parameter descriptors reject every parameter. Preset fixed values remain fixed and are not user-overridable through old YAML.

### 4.5 `packages/core/src/workflows/compiler.ts`

1. Add optional injected catalog/registry/adapter dependencies to validation and planning. Use the same dependency set for parse, type checking, requirement resolution, and the resulting descriptors. Never mix an injected contract with a default adapter.
2. Preserve synchronous, metadata-only `validateWorkflow`. It must not read supplied input files/installations, invoke adapter hooks, launch commands, allocate runs, resolve defaults, write snapshots, or create approvals. Loading bundled contract metadata is allowed.
3. Make **`planWorkflow` asynchronous**, returning `Promise<WorkflowPlanResult>`, because adapter validation and companion discovery are async. Update every in-repository caller and test; do not block on async hooks or cast a Promise to a result. `submitWorkflowRun` and `startWorkflowRun` stay synchronous; their staging consumes the already-resolved plan and does not rediscover companions.
4. Preserve duplicate-ID, dependency, self-dependency, unknown-reference, explicit-needs, cycle, stable declaration-order topological sorting, and source-position diagnostics for both versions. Skip absent optional operation ports instead of reporting an invalid empty reference.
5. Derive outputs from contracts for the new language. Validate old explicit outputs through the compatibility projection. Use the single typing helper for binding checks, including cardinality.
6. Validate parameters with the pure helper during compilation. Associate errors with `spec.steps[i].parameters.<name>` and retain line/column.
7. Add explicit `WorkflowPlanV1`/`WorkflowPlanV2` types and make the public plan type a discriminated union. New plans for **either** YAML version have `schemaVersion: 2`; persisted shape-1 plans remain shape 1. Do not conflate plan schema version with YAML API version, operation `@1`, shared contract `schemaVersion: 1`, or SQLite version.
8. Every shape-2 step stores a serializable resolved execution descriptor, operation ID/version, underlying contract snapshot and fingerprint, any preset binding fingerprint, typed ports, cardinalities, supplied parameters, known static values, deferred default names, bindings, and explicit needs. Include a core/tool implementation identity based on `VERSION` and the relevant existing analysis dependency version.
9. A preset binding fingerprint must cover its ID, declared input ports, fixed parameters, and projections, in addition to the native contract fingerprint. Do not hash a callback's source text. Adapter/model/implementation version provenance covers executable implementation changes.
10. Store the workflow API version and normalized execution settings in the new plan. Keep exact raw workflow bytes hashed as before. Do not serialize diagnostic position callbacks or any executable dependency.
11. Resolve native external files generically with `readOperationArtifact` and the contract/declaration extension constraints, rather than passing every file through `readStructureInput`. Preserve structure parsing/limits for structure semantics and protein assertions. Binary declared formats are legal files; reject missing, empty, nonregular, oversized, unsafe, or changed inputs.
12. Use `REPORT_LIMITS.maxResourceBytes` as the per-file planning bound for generic primary and companion files, matching existing resource limits; hash via the streaming artifact helper. Keep the existing sequence limit and add a 1 MiB bound for inline JSON. Canonicalize parsed inline JSON after strict UTF-8/plain-data validation. Treat external CLI/Studio input strings as paths only for file descriptors.
13. For new native inputs, persist canonical absolute source path, original basename/extension, complete descriptor, hash, and size. Do not flatten arbitrary job files into `.txt` or normalize away their native extension.
14. Invoke `adapter.validateInput` for an externally bound native primary input during planning. Invoke its companion discovery hook if the contract declares it, then use `resolveCompanionInputSources` to enforce the existing job-directory confinement and safe/unique IDs. Hash every resolved companion and persist `{ id, declaredSourcePath, sourcePath, fileName, sha256, sizeBytes }`, sorted by ID.
15. Enforce the Studio workspace boundary on primary **and every companion**, lexically and canonically, including ancestors. The adapter/runtime's narrower job-directory boundary also remains in force. Never scan/copy an input directory or infer undeclared companions.
16. If one external job input is used by different model contracts, store discoveries per consuming step and input port; do not merge by file path and accidentally apply one adapter's companion set to another adapter. It is acceptable to stage separate per-step packages with identical primary bytes.
17. For models declaring `companions.discovery: adapter-hook`, require the native primary binding to be an external input in this step. Reject a producer-step job binding with `WORKFLOW_COMPANION_INPUT_UNRESOLVED`: its companion set cannot be bound before execution. Do not silently discover new external files at runtime. For `discovery: none`, persist an explicit empty companion set without claiming the native job is otherwise hermetic.
18. Inputs produced by upstream steps receive adapter validation immediately before execution, once their managed artifact exists. Do not fabricate a planning-time file or installation validation for an output that has not been produced.
19. Derive installation requirements from `kind`, `execution`, and `requirements.installation`; obtain the model name from the contract. Preserve ready Python installation, manifest/adapter version, receipt, environment, source, runtime, and asset provenance checks. Add no known-model branches. Never install/repair a model from planning.
20. Hash shape-2 plans canonically, covering exact source hash, API/execution settings, normalized inputs, every primary/companion identity, resolved descriptors/fingerprints, supplied/static/deferred parameter metadata, DAG, implementation identities, and installation requirements. Exclude timestamps, random values, generated run IDs, functions, and error objects. Keep the existing absolute-path contribution explicit in documentation. Identical inputs/installation must produce the same plan ID regardless of supplied map key order or hook-return order.
21. Do not alter `hash.ts`'s existing digest semantics. Add/reuse a local canonical-data helper. Do not use a contract fingerprint alone as a plan/cache identity.

### 4.6 New `packages/core/src/workflows/plan-compatibility.ts`

1. Add a strict stored-plan reader/validator for shape versions 1 and 2. Validate plain data, safe keys, IDs, references, descriptor shapes, hashes, sizes, collection bounds, and version consistency before using paths or dispatch fields. On shape-2 reads, recompute the canonical plan identity and cross-check requirements, model identity, parameters, ports, needs, and referenced source inventories against the stored execution descriptors. Do not trust a valid-looking fingerprint on an inconsistent plan. Reject unsupported versions as `WORKFLOW_PLAN_VERSION_UNSUPPORTED` and damaged plans as `WORKFLOW_PLAN_INVALID`.
2. Retain a frozen legacy interpretation for shape-1 plans; do not rewrite their JSON, plan IDs, source hashes, approval IDs, cache rows, attempt JSON, or existing run manifests on read.
3. Shape-1 completed attempts remain reusable after their existing artifact hash/size checks, even without `operationContractSha256`. Do not rerun, regroup, fill fingerprints, or require a current adapter just to display/reuse completed legacy outputs.
4. For pending legacy steps, adapt the three historical operation IDs to the generic dispatch contract using the preserved legacy projection. Keep fixed preset parameters and existing in-flight-model blocking behavior. Do not accept native IDs inside shape-1 legacy plans.
5. For shape-2 execution, verify that the stored snapshot's fingerprint matches its stored contract and the current registered contract/binding before new work or reuse. Use stored policies for the approved meaning; require equality with current supported execution descriptors. A mismatch requires a fresh plan/approval; do not silently substitute the current contract.
6. Export an internal `verifyWorkflowPlanBindings` helper used before consuming an approval at submission and before each executable step on execution/resume. Return `WORKFLOW_OPERATION_CONTRACT_MISMATCH` for contract/preset/implementation drift. Do not call runtime hooks during this check.
7. Finished-run status/artifact inspection must remain available when a current contract is removed or changed. Strict execution-time binding checks must not block historical read-only inspection.

### 4.7 `packages/adapters/src/index.ts` and companion-aware adapter validation

This additive change is necessary: current validators read companion paths from the original job text. A copied job can contain absolute original paths or relative paths that no longer exist. A workflow must validate/use its frozen copies without reopening the originals.

1. Add exported `InputValidationContext` with optional `companionInputs: readonly { id: string; path: string }[]` and change the interface to `validateInput(inputPath: string, context?: InputValidationContext): Promise<void>`.
2. Existing one-argument adapters/callers remain source-compatible. An omitted context preserves the current CLI/cloud behavior. An explicit empty array is distinct from omission.
3. Update exactly these validators to honor the supplied ID-to-file overlay:
   - `packages/adapters/src/diffdock/index.ts`
   - `packages/adapters/src/opendde/index.ts`
   - `packages/adapters/src/bindcraft2/index.ts`
   - `packages/adapters/src/rfd4-proteina/index.ts`
4. Continue parsing/validating the full original job grammar, declared reference IDs, allowed logical formats, structure/ligand content checks, and required inputs. With an overlay, perform file reads/type/content checks against the mapped managed files, require an exact declared ID set, and never resolve/read an original absolute or relative companion location. Core validates path confinement and byte identity; adapters retain scientific/format validation.
5. Do not rewrite job bytes in core, add a generic JSON/YAML reference parser, skip adapter validation, or interpret adapter fields in the workflow executor. Existing adapter `command` methods already rewrite jobs using `RunContext.companionInputs`; retain that ownership.
6. Document that `resolveCompanionInputs` extracts reference declarations from the supplied primary bytes. It must not load companion bytes itself. Preserve omitted-hook behavior and existing source-tree confinement for ordinary runs.

### 4.8 `packages/core/src/run.ts` and `packages/core/src/run-lifecycle.ts`

1. Add a local-only `RunModelOptions.expectedCompanionInputs` guard. Its entries contain `{ id, declaredSourcePath, path, root, sha256, sizeBytes }`. `undefined` retains existing discovery/staging. `[]` explicitly binds the operation to an empty declared companion set.
2. Extend `captureExpectations` to validate/copy the complete expectation before work: plain data, exact allowed fields, no dangerous names, safe unique IDs, absolute NUL-free paths/roots, lowercase SHA-256, positive safe size, and string declaration paths. Reject malformed expectations as `INVALID_RUN_EXPECTATION`. Do not retain caller-mutable arrays/objects.
3. Reject this guard on cloud compute as `RUN_EXPECTATION_UNSUPPORTED` before constructing cloud dependencies, exactly like the existing primary/installation guards. Ordinary cloud behavior stays unchanged.
4. In guarded local preflight, discover declarations from the verified primary bytes and compare IDs **and declared source strings** against the frozen set. A guard cannot suppress/add a required companion. Verify every supplied managed file against its root/hash/size before adapter validation, and pass the overlay into `adapter.validateInput`.
5. Capture primary bytes/expectations consistently: verify `expectedInput` again at the existing copied-input boundary; a changed primary cannot introduce a new unapproved declaration between preflight and snapshot.
6. In `createRunSnapshot`, stage guarded companions from the verified managed paths using the existing runtime staging primitive and explicit permitted source root. Never rediscover a source path that points back into the original workspace. Check the **copied** companion bytes and sizes against expectations before command preparation, the child callback, or provider start. Revalidate the declaration set from the copied primary as necessary to close the preflight/copy race.
7. Keep primary `input/` snapshots byte-identical, with the original native basename. Record companion roles/paths/hashes exactly as native runs already do. Preserve durable failed-snapshot child records and the pre-allocation rejection versus returned-child boundary.
8. Use `RUN_COMPANION_INPUT_CHANGED` for an expected declaration/set/content mismatch. Preserve normal existing errors without guards. Do not launch a provider or publish a workflow result after any guard failure.
9. `prepareRunParams`, ordinary CLI parameter provenance, child callback timing, expected installation behavior, cancellation checks, output collection, and report behavior remain unchanged.

### 4.9 `packages/core/src/operations/run-model.ts`

1. Add an optional `companionInputs` expectation to `RunModelOperationOptions` with the same frozen entry shape. Keep omission compatible with existing direct callers. Workflow calls must always pass a concrete set, including `[]`.
2. Validate each companion identity/root before invoking `runModel`; require managed companion roots/paths to be confined to the input package's declared root. Verify exact ID/set consistency with adapter declarations. Do not let an injected registry fall back to the global one.
3. Forward the guard to the single `runModel` call. Reverify successful child companion records under the trusted child `input/` root against the expected set, hashes, sizes, roles, and regular-file confinement before accepting any outputs or groups.
4. Map companion guard/snapshot mismatches to `OPERATION_INPUT_CHANGED` with child ID when available. Preserve the existing callback-error identity, durable child linking on snapshot failures, installation/input/output checks, output ordering, all-collection verification, and integration-owned groups.
5. Continue returning the child's actual `parameters.supplied/effective`. Do not resolve defaults in this wrapper.

### 4.10 `packages/core/src/workflows/store.ts`

1. Bump SQLite `SCHEMA_VERSION` from 3 to **4** with an idempotent, transactional additive migration. Preserve migrations from versions 1 and 2; support upgrading any of 1/2/3 directly. Continue rejecting a newer database.
2. Keep old attempt-output JSON intact. Add a discriminated **native collection attempt payload** with `schemaVersion: 2`, `outputs` mapping every collection name to `{ value: OperationValueDescriptor, items: WorkflowStepOutput[] }`, verified `groups`, optional child ID, fingerprints, and actual supplied/effective parameters. Keep the old payload shape for all legacy-language executions, including newly planned ones.
3. A native output item stores a run-relative managed path, SHA-256, byte size, and dotted extension. Its collection carries the shared value descriptor. Broaden internal artifact typing additively for native files/values; preserve old public tokens/fields on old records. Do not use `unknown as` to masquerade a native file as a legacy `protein_structure`.
4. Groups reference durable collection/item identities, not original child paths. Use `{ collection, index }` references after deterministic verified item ordering. Preserve group IDs/keys/roles and shared-member associations; no filename matching or recomputation in the store.
5. Add nullable `output_name`, `output_index`, and `value_descriptor_json` columns to artifact rows. Keep old rows null. Extend readers/new-record types and retention queries without changing their identity or deletion history. New native artifact IDs are `${stepId}.${collectionName}.${index}`; old artifact IDs remain unchanged.
6. Add nullable `payload_json` to `cache_entries` and use a versioned native cache payload containing collection descriptors/ordered item membership, empty collections, and groups; keep `files_json` for the existing file inventory and old cache records. Extend `WorkflowCacheRecord`/cache-file types with optional membership/descriptor/payload data. Preserve old cache record decoding. Verify payload/file-list consistency before reuse rather than pretending a list of files alone represents an empty collection.
7. Read plans through the stored-plan validator. `recordPlan` verifies exact source bytes, API/version compatibility, shape-2 canonical plan ID and contract snapshots, and cache settings from the normalized plan. It must use the same catalog when revalidating an injected plan; no hidden default-catalog reparse. Add optional catalog dependencies to the relevant record/store helper without changing ordinary call semantics.
8. Do not recompile or mutate old stored plans on reads. Do not require a current catalog for read-only historical inspection. Keep old approvals attached to their original plan IDs.
9. Extend `finishAttempt` so status, child association, complete collection/group payload, all per-item artifacts, and the event become durable in the existing transaction. A cancellation or ownership loss before commit publishes no artifacts. Never publish a partial collection.
10. Preserve approval claim/idempotency, live-owner/foreign-host checks, early `recordChildRun`, monotonic event IDs, cache generation checks, resumable retention deletion records, and pruned-versus-damaged distinctions.

### 4.11 `packages/core/src/workflows/model-step.ts`

1. Resolve the planned descriptor: `preset` uses the existing adapter-owned preparation/projection path; `native-model` consumes the verified managed primary directly and calls `runModelOperation` with contract ID, supplied string parameters, installation expectation, frozen companion set, signal, logger, provider, and synchronous durable child callback.
2. Native execution must not require `operationRuntime.presets`. ProteinMPNN, with no preset, must work through this path. Do not synthesize a preset for it or another native model.
3. Preserve the old preset's fixed parameter values, safe exclusive job write, normalization, exact-one projection, output names/types/formats, and error translation. Keep the existing Boltz job preparation and associations in its adapter.
4. Copy **all** verified native artifacts into the attempt directory with `copyOperationArtifact`, exclusive destinations, trusted child output root, and final hash/size verification. Use deterministic paths `outputs/<collection>/<index><extension>`; verify the directory chain before any write. Preserve `.cif` as `.cif` in native metadata.
5. Remap verified groups to durable copied item references. Reject unknown references instead of guessing. Retain optional `[]` collections. Publish only after all copies and association checks succeed and cancellation has been rechecked.
6. Return the new collection payload for native steps and the unchanged singular payload for old steps. Preserve the child ID on failures/cancellation. This file still writes no database rows.
7. `getWorkflowExecutionPolicies` resolves through the same catalog/plan descriptor and shared contract. Remove reliance on legacy `requirements.model` for native IDs. Keep explicit missing-contract errors; add no name-based fallback.

### 4.12 New `packages/core/src/workflows/tool-handlers.ts`

1. Move the two existing CPU implementations and analysis cache-provenance rematerialization out of operation-ID conditionals in `execute.ts` into a closed handler table keyed by the shared contract's `execution.handler` (`import-structure`, `structure-analysis`).
2. Keep the current analysis/import APIs and scientific behavior. Adapt their results to singleton native collections for `v1alpha2` and to unchanged singular outputs for `v1alpha1`.
3. Handler entries provide execution and, where needed, cache-hit materialization. Preserve the report's current-run input path on an analysis cache hit. Keep byte-copy integrity checking for unchanged cached artifacts.
4. Validate unsupported/missing handler keys before claiming/running a plan. Never interpret a handler string as an import path, shell command, module name, or evaluated code.
5. This is a dispatch adapter for the **two existing tools only**. Do not implement new tool/scoring registration or a general plugin mechanism in this step.

### 4.13 `packages/core/src/workflows/execute.ts`

1. Add descriptor-based dispatch for `tool`, `preset`, and `native-model`. Remove operation-ID branches for CPU execution/cache materialization and legacy-requirements-based model routing. Executor control flow must not mention Boltz or another model name.
2. Keep `submitWorkflowRun` synchronous. It receives resolved plan source paths/identities. Before consuming approval, verify plan bindings/contracts/implementation and installation requirements, then stage the primary and every per-step declared companion into a fresh private package under `inputs/<stepId>/<port>/`. Preserve the primary basename and stage companions under `companions/<id>/<fileName>`.
3. Use exclusive destinations and verify source confinement, regular-file/symlink rules, destination confinement, copied hashes, and copied sizes. Do not weaken managed-file checks for a symlinked directory with an apparently correct leaf file. Re-enforce Studio workspace confinement on all original sources at submission.
4. Keep legacy input relative paths/load behavior for existing shape-1 runs. Shape-2 staging metadata records its layout explicitly. Do not reconstruct native paths using the old `extensionFor` fallback. Persist enough trusted information to reconstruct expected snapshots from the stored plan, rather than trusting `inputs.json` as an authority.
5. If staging fails, remove the newly allocated private run directory safely and leave approval unconsumed. If another submit wins the claim, preserve duplicate semantics and remove only this submission's private directory. Never clean up another run's files.
6. Execution/resume must consume only managed primary/companion snapshots. Original source paths are provenance, never reopened. An original directory can be moved/deleted after submission without breaking a valid resume.
7. Resolve bindings from both attempt payload versions. Verify every consumed artifact; enforce descriptor, exact actual format, and cardinality at runtime. Preserve an explicit collection in state even when empty. Do not infer a missing collection from an absent map key or flatten a many-valued port.
8. Verify shape-2 current bindings/fingerprints before completed-output reuse as well as before new execution. Preserve the separate shape-1 legacy completed-attempt rule. Reuse only verified outputs; do not silently recompute damaged completed artifacts.
9. Recovery, cache eligibility, completed-output verification, retry, and cancellation behavior come from the planned/verified shared policies. An unresolved `block` attempt remains blocked; `restart` closes the interrupted attempt and creates a fresh one. Do not automatically retry failed model attempts or attach to a possibly live child.
10. Update the cache identity to a new namespace/version, including the resolved contract/binding fingerprint, primary hashes/sizes/formats/descriptors, all companion IDs/hashes/sizes, actual effective parameters when known, output descriptors/cardinalities, implementation/dependency identity, and existing operation provenance. Never cache a model with disabled caching or cache an unresolved effective parameter set. Old cache rows remain inspectable/prunable but cannot collide with the new identity.
11. Cache hits verify all files and metadata before committing the entire result. Corrupt caches recompute as before. Cache rematerialization runs through the tool handler. Preserve current-run analysis provenance, cross-run isolation, atomic cache writes/generations, and nonfatal cache publication failures.
12. Extend summaries, status, manifest writing, artifact listing, and pruning to enumerate collection items without truncation and preserve descriptors/groups. Keep old summary/output shapes for old runs. `getWorkflowArtifacts` emits every file item with stable ID, membership/index, verification, and pruned state.
13. Preserve the durable child callback before provider start, owner-loss exception identity, independent-branch execution after a sibling failure, skipped dependent behavior, cancellation-before-publication, and transaction ownership checks. Existing read-only operations must not run adapters or regroup old scientific outputs.

### 4.14 `packages/core/src/workflows/approval.ts`

1. Extend the approval summary additively with API version, resolved operation/contract fingerprints, typed collection outputs, supplied/static/deferred parameter information, installation identities, and the full primary/companion inventory including IDs, paths, sizes, and hashes.
2. Make unresolved dynamic/random defaults explicit; do not show fabricated effective values. Actual defaults resolve only at execution preflight.
3. Preserve the single existing interactive confirmer policy and one-use approval creation. Do not add auto-approval, an approval flag, a Studio approval endpoint, or an agent bypass.
4. Preserve old summaries/approvals as readable. Do not rewrite an existing approval into a new plan.

### 4.15 Discovery metadata: adapter contracts and `describe/describe.ts`

Update the following files together:

- `packages/adapters/src/operation-contract.ts`
- `packages/adapters/src/boltz/operation.ts`
- `packages/adapters/src/opendde/operation.ts`
- `packages/core/src/operations/model-contracts.ts`
- `packages/core/src/operations/validation.ts`
- `packages/core/src/describe/describe.ts`
- `packages/core/src/schemas/results.ts`

Required changes:

1. Add optional serializable `parameterDefaultsByPlatform` to `ModelOperationMetadata`, shaped as a platform-keyed map of parameter-name to string/number/boolean. Assemble it additively as optional `OperationParameterDefaults.byPlatform`. Omit the property entirely when absent; do not change fingerprints of contracts with no new metadata by inserting empty objects.
2. Declare existing Boltz defaults: `darwin-arm64` → `accelerator: mps`, `write_full_pae: true`; `linux-x64` → `accelerator: gpu`, `write_full_pae: false`. Declare existing OpenDDE defaults: Darwin `device: mps`, Linux `device: cuda`. These are descriptions of existing hook behavior; keep the runtime hooks authoritative and unchanged.
3. Pure validators reject unknown platforms, unknown parameter names, random-default parameters in this table, invalid value types/bounds/enums, dangerous keys, accessors, and nonplain data. Validate using existing parameter semantics. Values in the table must be declared dynamic parameters. Include this metadata in the normal contract fingerprint.
4. `describeModel` obtains operation parameters/input/output semantics from the assembled contract, including integer and random/default-resolution metadata. Preserve existing manifest-derived fields, compatibility/hardware/cloud verdicts, legacy parameter names, static defaults, and `defaultsByPlatform` values.
5. Remove `describeParameters`' calls to executable `resolveParamDefaults`. Build `defaultsByPlatform` from contract metadata. Discovery must not draw RFD4 seeds or execute any default/command/companion/preset hook. Add tests comparing the declarative tables with real deterministic hook results separately.
6. Add `operation` and `workflowApiVersions` to `ModelDescription` for compiled integrations, carrying the actual detached serializable contract and its supported workflow API versions. Keep planned/no-adapter model descriptions working with these fields omitted. Build a custom-manifest description from the manifest actually selected by `options.modelsDir`, not a mismatched global contract.
7. Extend `ModelParameter` with optional `integer`, `randomDefault`, and default-resolution metadata without removing existing fields. Random parameters must show no fixed or platform default.
8. Extend the `moldesk.model` result JSON Schema with typed definitions for the newly exposed descriptor/default metadata, parameters, and workflow versions. Do not change the envelope kind/version or misrepresent arbitrary operation data as an unconstrained `{}`.

### 4.16 Public exports

Update `packages/core/src/operations/index.ts`, `packages/core/src/index.ts`, and `packages/adapters/src/index.ts`:

1. Export the new parameter-validation API, catalog/types, API version constants, plan unions, collection/group/result types, and guarded-companion/input-validation types needed by public callers.
2. Preserve old exported functions/types and the existing adapter-owned Boltz helpers. Document the async planning return type.
3. Keep adapters independent of core and workflow packages. No core imports from adapter source paths. Keep `.js` extensions on relative TypeScript imports and package entry-point imports between packages.
4. Export no executable hook through serialized descriptors and no private SQLite handle/test-only global mutator.

### 4.17 CLI transport

Update `apps/cli/src/commands/workflow.ts`:

1. Make the plan action async and await the new planner before persistence. Preserve exact raw source bytes and JSON stdout behavior.
2. Add `workflow schema --api-version <version>`. With no flag, keep the old `schema` field's schema version; additionally return a `schemas` map for both supported versions and the complete `operations` discovery catalog. With a flag, set `schema` to the requested version. Invalid versions return the normal machine-readable error.
3. Human plan/approval output must show every declared companion, operation contract/binding identity, supplied parameters, unresolved defaults, and collection cardinality. Do not display an array as `[object Object]` or claim a random value was approved.
4. Native run/status/artifact JSON includes complete collections/groups and membership. Human rendering enumerates every produced file, while old singular output displays remain intact. Preserve exit codes and Ctrl-C cancellation.

Update `apps/cli/src/commands/describe.ts`:

5. Render integer constraints and random/default-resolution information from the new description. Keep accepted `--param` spelling and existing default-by-platform output. JSON prints the complete shared contract supplied by core.

Update `apps/cli/src/commands/schema.ts` only for changed core types/schema descriptions; preserve its current envelope-schema command behavior and existing kinds.

### 4.18 Studio transport and display

Update `apps/cli/src/studio/server.ts` and `apps/cli/src/studio/page.ts`:

1. Await async planning; use the same core catalog/schema/type information for either workflow version. The validate response exposes the appropriate descriptor for new inputs and retains the old `type` field for old inputs.
2. Input controls distinguish file paths, protein sequences, and inline JSON. Plan details show descriptors, collection bounds, parameter/deferred-default summaries, and all companion identities. Keep display fields meaningful to a user; do not expose callback or internal module details.
3. Render native collection artifacts without assuming `output.type` is an old token or a map value is a singular file. Preserve group membership and all artifact rows. Fix download suffix handling for dotted native extensions.
4. Preview only verified structure files using the semantic descriptor/allowed structure formats; retain offline sandbox/CSP behavior. Do not make arbitrary JSON/HTML artifacts executable or previewable as HTML.
5. Preserve draft-revision invalidation, explicit plan/approval matching, shutdown/admitted-request draining, event replay, loopback/Host/Origin/session protections, workspace confinement, and the rule that Studio never creates approvals. Generic native inputs must not bypass these boundaries.

### 4.19 Examples and documentation

1. Leave `examples/workflows/structure-analysis.yaml` and `examples/workflows/boltz-analysis.yaml` valid and semantically unchanged.
2. Add `examples/workflows/proteinmpnn-native.yaml` with the new version, native PDB input, actual existing parameter spelling, and contract-derived collections. Do not add an invalid FASTA-to-inline-sequence edge.
3. Add `examples/workflows/boltz-native.yaml` with a native job file input and supplied string params. Keep all native collections. Do not chain a many-valued structure collection into a scalar analysis input; explicitly document why collection selection is outside this step.
4. Update `docs/operation-contracts.md` and `docs/generic-model-runner.md` to remove obsolete claims that native IDs are always rejected in workflow YAML. Explain version-specific acceptance, shared ownership, parameter/default timing, companion approval/snapshots/guards, collections, and legacy resume behavior.
5. Add `docs/workflow-contract-planning.md` with both language shapes, assignability/cardinality rules, async planning API, plan/database version distinctions, fingerprints, drift diagnostics, approval inventory, and per-step companion restrictions. Update existing README workflow examples/discovery references where they make now-false three-operation-only claims.
6. Preserve old implementation prompt documents as historical records. Do not edit this task prompt to redefine acceptance criteria, and do not restore the two already-deleted Studio documents.

## 5. Required tests, by file

Extend the existing test files and add the new files named below. Test behavior/boundaries, not private implementation text. Preserve all unrelated tests.

1. **`packages/core/src/workflows/operations.test.ts` (new)**: default catalog exposes the three compatibility entries plus seven native entries; CPU entries support both versions; native entries require the new version; metadata comes from the registry; exact lookup/duplicate and preset projection failures; injected registry/adapter misses never fall back; no hook runs during discovery.
2. **`packages/core/src/workflows/typing.test.ts` (new)**: file/value distinction, semantic mismatch, protein guarantee, full format-set inclusion, singleton/many/optional cardinalities, FASTA versus inline sequence, extension versus legacy token.
3. **`packages/core/src/workflows/schema.test.ts`**: unchanged old examples; new native documents; contract-derived required ports/parameters; new-version explicit outputs rejected; old-version native IDs rejected; wrong-version preset alias rejected; unknown ID/port/parameter; typed parameter scalar rejection; malformed refs; all existing hostile YAML cases also nested under new declarations/parameters; detached schema results; different injected catalogs do not share stale Ajv validation.
4. **`packages/core/src/operations/parameters.test.ts` (new)**: existing CLI coercion/ranges/enums/integer semantics; missing required values; declared dynamic deferral only; unknown/unsafe/nonstring parameters; static versus unresolved reporting; zero default-hook/random calls in planning metadata validation.
5. **`packages/core/src/workflows/compiler.test.ts`**: async planning; old DAG/diagnostic/byte-hash tests retained; native ProteinMPNN and Boltz requirements; externally bound native validation; per-consumer companions and deterministic hook order; no install/provider/command/approval/run writes; missing/stale installation; format/protein/cardinality errors; workspace escape through primary/companion leaf or ancestor; planning bounds; complete plan identity changes for contract, preset parameter/projection, supplied param, companion bytes, installation, or implementation change; unchanged plan identity under map ordering; random defaults remain unresolved and deterministic.
6. **`packages/core/src/workflows/plan-compatibility.test.ts` (new)**: real shape-1 fixtures read unchanged; malformed/unsupported shape rejection; shape-2 hash/snapshot consistency and cross-field tampering rejection; contract/preset/implementation drift rejection; historical read access without a current adapter; shape-1 completed output reuse without fingerprint backfill. Add frozen fixture files at `packages/core/src/workflows/fixtures/legacy-plan-v1.json` and `legacy-attempt-outputs-v1.json`, captured from the pre-migration implementation; never regenerate their IDs using the new planner. Construct old-version SQLite fixtures in temporary directories using the existing migration-test pattern rather than checking in a native database binary.
7. **`packages/core/src/workflows/store.test.ts`**: v1/v2/v3 database → v4 migration preserves plans/approvals/events/old outputs/cache/retention; nullable membership on old rows; native multiple/empty collections and groups round-trip; new per-item IDs/metadata; all-or-nothing publication; cancellation/owner loss; source/plan hash rejection and authoritative injected-catalog storage; newer-database rejection.
8. **`packages/core/src/workflows/approval.test.ts`**: full companion/parameter/fingerprint/collection inventory; no random/default-hook invocation; interactive requirement unchanged; decline creates nothing; legacy approval remains attached to original ID.
9. **`packages/adapters/src/{diffdock,opendde,bindcraft2,rfd4-proteina}/index.test.ts`**: mapped companion validation succeeds after originals are removed, including jobs containing absolute original references; missing/extra/duplicate overlay IDs fail; scientific/file-format validation still runs; omitted overlay preserves ordinary behavior.
10. **`packages/adapters/src/operation-contract.test.ts`**, **`packages/core/src/operations/{model-contracts,validation,fingerprint}.test.ts`**: declarative platform defaults validated/cloned/frozen/fingerprinted; random/unknown keys/platforms/types/bounds rejected; metadata creation never runs a hook; missing optional metadata does not add empty data.
11. **`packages/core/src/run.test.ts`** and **`run.dynamic-defaults.test.ts`**: malformed/local-only companion guards; exact reference-set mismatch; preflight and copied-byte companion mutation; zero provider starts on mismatch; ordinary omitted-guard behavior; guarded `[]`; successful expected primary/companion snapshots; durable child on snapshot failure; callback timing/error preserved; defaults still resolve once per actual attempt.
12. **`packages/core/src/operations/run-model.test.ts`**: guard forwarding and successful child companion re-verification; outside-root/unknown-role/missing/extra/tampered companion record rejection; no required-file suppression with `[]`; preflight failure versus returned failed child and child-link behavior; all existing output/group/cancellation tests retained.
13. **`packages/core/src/workflows/model-step.test.ts`**: native ProteinMPNN without a preset and native Boltz through the same code; string params and exact installation/companion guards; every collection copied, empty collection preserved, multiple files retained, groups remapped; sidecar corruption publishes nothing; collision/symlink/cancellation/owner-loss checks; old Boltz singular projection unchanged.
14. **`packages/core/src/workflows/tool-handlers.test.ts` (new)**: the two existing handlers under both result versions, unknown handler rejected, current-run analysis cache provenance preserved, no dynamic code loading.
15. **`packages/core/src/workflows/execute.test.ts`**: old CPU/Boltz behavior and old shape-1 fixture resume; new native model end-to-end plan → persisted plan → approval → submit → execute → status → artifact enumeration; multi/empty collections; complete groups; companions altered before submit fail without consuming approval; originals removed after submit still work; staged companions tampered before/during copy fail before provider; contract drift before submit and before resume; no fallback to current policies on mismatch; model cache disabled/CPU cache works; cache identity includes companion/contract/parameter changes; interrupted model blocked; restartable tool recovered; corruption/owner-loss/cancellation/independent-branch behavior and retention preserved.
16. **`packages/core/src/testSupport/operation-fixture.ts`**: generalize fake installation creation to any supplied real manifest/adapter, retaining `installFakeBoltz` as a wrapper; support scripted child companion records and supplied/effective parameter records. Do not add production model special cases for tests.
17. **`packages/core/src/describe/describe.test.ts`**, **`packages/core/src/schemas/{schemas,outputs}.test.ts`**: model description includes correct contract/constraints and validates against its schema; legacy fields remain; no executable discovery hook calls or random seed draws; declared platform maps match existing runtime defaults; planned/custom-manifest behavior; schema rejects malformed added operation fields.
18. **`apps/cli/src/commands/{workflow,workflow.e2e,describe,schema}.test.ts`**: async plan handling, both schema versions/discovery, new native documents, params/deferred defaults/companion review, full result JSON and stable error/exit behavior. Retain TTY approval requirements.
19. **`apps/cli/src/studio/server.test.ts`**: new input descriptors and async plan response; companion workspace boundary; valid collection artifact listing/download/structure preview; old workflow flow; all existing security, approval, event, revision, cancellation, shutdown, and draining behavior. Add focused page-rendering assertions where this suite already inspects served HTML.
20. **`scripts/pack-verify.mjs`**: replace the exact-three-operation assertion with version-aware expectations (three legacy-compatible IDs and seven additional native IDs). In the installed package from an unrelated cwd, verify both workflow schemas, shared descriptor exports, no executable hook in discovery, async CPU planning/persistence, a new-version native document validation, describe/schema output agreement, and inclusion of new helper modules. Do not run real inference or download models in the package smoke test.

The required second-model proof is **ProteinMPNN** through a real new-version workflow using its current contract/adapter and the unchanged generic model runner. Use native Boltz for collection/group behavior and DiffDock for a real companion-job path. This is focused integration coverage for step 3; do not turn it into a new all-model scientific-validation project.

## 6. Verification commands and completion gate

1. Run the affected focused tests while implementing, then build package dependencies in dependency order as required by their existing scripts.
2. Run the repository's checks:

```sh
pnpm typecheck
pnpm test
pnpm build
pnpm pack:verify
git diff --check
```

3. Inspect every result. If a command is blocked by the local native SQLite binary/toolchain, report the exact failure and fix an environment-independent problem where possible; do not delete SQLite coverage, mock away package verification, or report an unrun command as passing.
4. Search every `planWorkflow(` call in source/tests/scripts and confirm callers await the result. Search executor code for operation/model-name routing and remove remaining name-based routing; ordinary ID fixtures, compatibility projections, documentation, and closed tool handler registrations are allowed.
5. Confirm JSON serialization of schemas/catalogs/plans/results contains no functions, callbacks, `AbortSignal`, runtime objects, `undefined` array entries, absolute child-output references masquerading as workflow artifacts, or random planning values.
6. Confirm existing old-language examples still validate/run with their historical output contracts; old database fixtures remain readable/resumable without rewriting identifiers; new native workflows retain all verified artifacts and enforce companion snapshots.
7. Inspect the final diff for unrelated changes and verify the pre-existing deletions remain untouched.

Completion requires all listed implementation groups and focused acceptance cases, successful applicable checks, and a concise final report listing changed files, resulting behavior, verification results, and any concrete unresolved blocker. Do not claim completion merely because the new schemas list native IDs: planning, persistence, approval review, managed companion consumption, generic dispatch, artifact enumeration, and old-run compatibility must all work together.
