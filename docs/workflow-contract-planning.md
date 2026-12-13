# Workflow planning on shared operation contracts

Architecture step 3 connects workflow planning, approval and discovery to the shared operation
contracts (see [operation-contracts.md](operation-contracts.md) and
[generic-model-runner.md](generic-model-runner.md)).

## Four distinct versions

| Version | Where | Meaning |
| --- | --- | --- |
| `apiVersion: moldesk.ai/v1alpha1` / `v1alpha2` | workflow YAML | The language. |
| `schemaVersion` of a **plan** (1 or 2) | stored plan JSON | The plan shape. Shape 1 is the historical shape; shape 2 carries resolved descriptors, contract snapshots and companions. |
| `@N` in `uses` | operation ID | The operation's own version. |
| SQLite `user_version` (now 4) | `workflows.sqlite` | Storage layout. |

`v1alpha1` is unchanged: three operations, typed `inputs`, explicit `outputs`, bare string
references. `v1alpha2` is the contract-native language.

## The `v1alpha2` shape

```yaml
apiVersion: moldesk.ai/v1alpha2
kind: Workflow
metadata: { name: design, version: 0.1.0 }
spec:
  inputs:
    backbone:
      value: { kind: file, semantic: structure, formats: [.pdb] }
  execution: { backend: local, cache: true, max_parallel: 1 }
  steps:
    - id: design
      uses: moldesk/model/proteinmpnn@1      # exact registry ID
      with:
        input: ${inputs.backbone}
      parameters:                             # strings only; quote numbers and booleans
        num_seq_per_target: "4"
```

- `inputs.<name>.value` is a shared value descriptor: a `file` (semantic + dotted formats, optionally
  `containsProtein`) or an inline `value` (`protein_sequence` or `json`).
- There is no `outputs:` field: the outputs are the contract's collections.
- Parameters are validated with the same rules as `moldesk run --param`; required parameters with a
  static or declared dynamic default need not be supplied.
- The legacy preset alias `moldesk/boltz@1` is only valid in `v1alpha1`.

## Assignability and cardinality

A binding is accepted only when: same kind (file vs inline value) and semantic; the consumer's
`containsProtein` requirement is guaranteed by the producer; **every** format the producer may emit is
accepted by the consumer; and the scalar consumer input is fed by a producer proven to yield exactly
one item (`minItems === 1 && maxItems === 1`). A many-valued collection never binds to a scalar input
(collection selection is outside this step), so e.g. ProteinMPNN's FASTA `sequences` collection is not
chained into an inline-sequence input, and Boltz's `structures` collection is not chained into the
single-structure analysis tool. See `examples/workflows/proteinmpnn-native.yaml` and
`boltz-native.yaml`.

## Async planning

```ts
const result = await planWorkflow(source, { inputs, workspaceRoot, catalog? }); // Promise<WorkflowPlanResult>
```

Planning is asynchronous because native planning calls the adapter's input validation and companion
discovery. It reads files and the installation record only: it never runs a model, starts a provider,
resolves a dynamic or random default, or creates an approval or run. An injected `catalog` is
authoritative: a missing adapter is `WORKFLOW_OPERATION_ADAPTER_MISSING`, never a silent skip or a
fallback to the global adapters.

## What a shape-2 plan records

- the resolved external inputs with descriptors, sizes and SHA-256 (canonical absolute paths for files);
- per step: the contract snapshot and its **fingerprint**, ports, bindings, output collections, the
  supplied/static/**deferred** parameters and the implementation identity
  (`moldesk-core` version + Mol* analysis version);
- the installation requirement of each model step;
- a **per-step companion inventory** (ID, declared path, resolved path, size, SHA-256), including an
  explicit empty inventory where the contract declares none;
- a canonical plan ID over all of the above. Changing a contract, a parameter, companion bytes, the
  installation or the implementation changes the plan.

Dynamic and random defaults (for example Boltz's accelerator or an RFD4 seed) are listed by name only.
They are resolved when the run starts and are not approved as values.

## Companions

An adapter that declares `adapter-hook` companion discovery (for example DiffDock jobs) lists the
extra files its job references. They are discovered at planning time per consuming step, hashed, shown in
the approval, copied into the run's private input package at submit, and passed to the runner as a
frozen set. The runner refuses to start if the job's declared set or any byte differs. A companion
discovered from a producer step's output cannot be bound before execution and is rejected at planning
(`WORKFLOW_COMPANION_INPUT_UNRESOLVED`). Studio re-enforces workspace confinement on every companion.

## Stored-plan validation and drift

Plans are read through a strict reader. Shape 1 is returned unchanged (historical IDs are never
recomputed). Shape 2 is cross-checked semantically (ports, bindings, assignability, parameters,
requirements, companions, dependency graph and order) before its canonical ID is verified. Before an
approval is consumed, and again before executing or resuming a run, the plan is compared with the
current catalog: a changed contract, preset binding or implementation identity fails with
`WORKFLOW_OPERATION_CONTRACT_MISMATCH` and the workflow must be planned and approved again.

## Execution and storage

- Submit stages each external input of each step into `inputs/<stepId>/<port>/`, with companions under
  `companions/<id>/<fileName>`. Original paths are provenance only; moving the originals after submit
  does not break a resume.
- `tool` steps run through a closed handler table keyed by the contract's `execution.handler`;
  `native-model` steps run through `runModelOperation` with the contract ID, string parameters,
  installation expectation and the frozen companion set.
- Every output collection is copied to `outputs/<collection>/<index><ext>` with its descriptor. Empty
  collections stay present. Verified groups are stored as `{collection, index}` references.
- SQLite 4 adds per-item artifact membership (`output_name`, `output_index`, `value_descriptor_json`) and a
  versioned cache payload. Artifact IDs are `<runId>:<stepId>.<collection>.<index>`. Legacy
  (`v1alpha1`) runs keep their singular payloads and IDs and resume without rewriting.
- Model steps are never cached. CPU steps use a new cache namespace whose key covers the contract
  fingerprint, bound hashes/sizes/formats, companions, parameters and implementation identity.
- A model attempt left running by a dead process stays blocked until a person inspects its child run;
  a restartable CPU attempt is closed and retried.

## Compatibility decisions (recorded deliberately)

- **Artifact IDs.** Native artifact IDs are `<runId>:<stepId>.<collection>.<index>`. The run ID is part
  of the ID because `artifacts.artifact_id` is globally unique across runs; the
  `<stepId>.<collection>.<index>` suffix is the stable per-run identity. Legacy IDs
  (`<runId>:<stepId>:<output>`) are unchanged.
- **Two plan shapes.** `moldesk.ai/v1alpha1` keeps producing shape-1 plans; `moldesk.ai/v1alpha2`
  produces shape-2 plans. **This is a deliberate change from the original step-3 prompt**, which asked
  for shape-2 planning for both languages. It was kept so that historical plans, outputs, approvals and
  database rows are never rewritten and legacy runs resume exactly as before. Legacy plans are not
  migrated merely to remove the deviation.
- **Historical data is never rewritten.** Old plans, attempt payloads, artifact IDs, cache rows and
  approvals stay attached to their original plan IDs; the v4 migration is additive.

### Two orchestration paths, one set of guarantees

| | Shape 1 (`v1alpha1`) | Shape 2 (`v1alpha2`) |
| --- | --- | --- |
| Planning | `planWorkflow` (`compiler.ts`) | `planWorkflowV2` (`planning-native.ts`), reached from `planWorkflow` |
| Stored-plan reader | `parseStoredWorkflowPlan` (`plan-compatibility.ts`), returned unchanged | same function plus `validateStoredPlanV2` (`stored-plan-v2.ts`) |
| Staging and execution | `stageRunDirectory`, `executeWorkflowRun` loop (`execute.ts`), preset model bridge (`model-step.ts`) | `stageNativeRunDirectory`, `runNativePlan` (`native-run.ts`), `executeNativeModelStep` (`model-step.ts`) |
| Outputs | singular `WorkflowAttemptOutputs` | `WorkflowNativeAttemptOutputs` collections and groups |

Shared guarantees, implemented once: the closed tool-handler table (`tool-handlers.ts`); managed-file
verification including symlink rejection and run-root confinement (`managed-files.ts`); the one-use
approval policy and interactive confirmer (`approval.ts`); installation re-verification before work;
policy-driven recovery, caching and cancellation from the shared operation contract; atomic
`finishAttempt` publication with owner checks (`store.ts`); and the generic runner for model steps.

## Known limits

- See the compatibility decisions above for why `v1alpha1` stays on shape 1.
- Collection selection, fan-out and cloud execution are out of scope.

## Plan shape 3 and registered tools

New `v1alpha2` plans are shape 3: shape 2 plus, for each tool step, the integration identity (contract
fingerprint, definition hash, implementation version), the resolved dependency identities (planning
resolves them read-only and starts nothing), the effective typed parameters, the timeout and the
declared effects. Approval summaries show all of it, including whether output bytes are only known
after execution (public-read fetch tools). Stored plans are validated against the registry and against
each other: a recomputed but inconsistent plan is rejected. See
[Generic tool integrations](generic-tool-integrations.md) and [Tool catalog](tool-catalog.md).

## Submission and start are asynchronous

```ts
const submitted = await submitWorkflowRun(approvalId, { paths?, planId?, workspaceRoot?, catalog?, signal? }); // Promise<SubmittedWorkflowRun>
const started = await startWorkflowRun(approvalId, { ...executionOptions }); // Promise<StartedWorkflowRun>
```

`submitWorkflowRun` and `startWorkflowRun` return promises because shape-3 submission re-resolves each
tool step's recorded dependencies (read-only) before the one-use approval is consumed. Order of
checks: approval and plan lookup (a duplicate returns the first run immediately), contract and
implementation bindings, dependency identities, then the `signal`. A drifted or missing dependency
(`TOOL_DEPENDENCY_CHANGED` / `TOOL_DEPENDENCY_MISSING`) or an aborted `signal` (`WORKFLOW_RUN_CANCELLED`)
leaves the approval unconsumed and creates no run directory or run record, so the same approval can be
submitted again. `startWorkflowRun` forwards its `signal` to submission; `moldesk workflow run` and
Studio pass theirs, and Studio's shutdown aborts a submission still in preflight and drains admitted runs.
