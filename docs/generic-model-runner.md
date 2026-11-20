# Generic native model runner

`runModelOperation` (exported from `@moldesk/core`) runs **any registered native model contract**
(`moldesk/model/<name>@1`) through the existing `runModel`, then verifies the child run record and
every declared output collection before returning them. It contains no model-specific code: it does
not parse IDs, recognize model names, serialize jobs or interpret scientific files.

> **This is a core API, not a CLI command.** Workflows reach it through the contract-native language
> version `moldesk.ai/v1alpha2`, where `uses` names an exact registry ID such as
> `moldesk/model/proteinmpnn@1`. Under the older `moldesk.ai/v1alpha1` language the native IDs are
> still rejected; it keeps its three operations (`moldesk/import-structure@1`,
> `moldesk/structure-analysis@1`, `moldesk/boltz@1`). See
> [workflow-contract-planning.md](workflow-contract-planning.md) for how a workflow plans, approves,
> stages companions for and executes a native step. Nothing here adds full Boltz complex or affinity
> support. Execution is local only (a ready Python installation); cloud runs are out of scope.

## API

```ts
runModelOperation(
  operationId: string,                 // "moldesk/model/<name>@1"
  input: { path; root; sha256; sizeBytes },   // a prehashed, confined native input file
  options?: RunModelOperationOptions,
  deps?: RunModelOperationDeps,        // tests/internal callers only
): Promise<RunModelOperationResult>
```

- **Input** is a file identity: an absolute `path` under an absolute `root`, a lowercase SHA-256 and
  a positive size. The extension must be one the contract's `input` port declares. The runner
  re-verifies the file (regular, nonempty, confined, no symlinked component, matching hash and size)
  and throws `OPERATION_INPUT_CHANGED` if it differs. A sequence value is never used as a filename.
- **Options**: `paths`, `params` (strings, exactly as the CLI's `--param` values), `signal`,
  `onLog`, `runtimeProvider` (the execution test seam), `onRunCreated`, and
  `expectedInstallation` (`installationId`, `manifestSha256`, `runtimeFingerprint`,
  `environmentFingerprint`). Parameter coercion, bounds, dynamic/static default precedence and random
  seed resolution stay in `runModel`; the wrapper never resolves a default itself.
- **Deps** (`registry`, `runModel`, `getAdapter`) exist for tests. An injected registry is
  authoritative: an ID missing from it is `UNKNOWN_OPERATION`, never a fallback to the global one.
  Production uses the shared registry, the real `runModel` and the compiled adapters.

```ts
import { runModelOperation } from "@moldesk/core";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const file = path.resolve("job/protein.yaml");
const bytes = fs.readFileSync(file);
const result = await runModelOperation(
  "moldesk/model/boltz@1",
  { path: file, root: path.dirname(file), sha256: createHash("sha256").update(bytes).digest("hex"), sizeBytes: bytes.length },
  { params: { diffusion_samples: "2" }, onRunCreated: (id) => console.log("child run", id) },
);
for (const structure of result.outputs["structures"]) console.log(structure.path, structure.sha256);
```

The model must already be installed (`moldesk install boltz`). The result contains **all** output
collections.

## What `runModel` does for it

The runner calls `runModel` exactly once with the model name from the contract, the verified path,
`runtime: "python"`, `compute: "local"`, the supplied params, `visualize: false`, and two additive
guards (below). It passes no `outputDir`, cloud options or export destination.

- `expectedInput` (`{ sha256, sizeBytes }`): compared against the **copied** primary input after the
  snapshot and before companions/command/provider. A mismatch finalizes the already-allocated child
  as `failed` with `RUN_INPUT_CHANGED`. It does not bind undeclared companion files.
- `expectedInstallation`: compared against the selected ready installation (including the catalog
  manifest digest) before a run directory is allocated; a mismatch **rejects** with
  `RUN_INSTALLATION_CHANGED`.
- Both are local-only. With cloud execution they reject as `RUN_EXPECTATION_UNSUPPORTED` before any
  cloud dependency is constructed; malformed values reject as `INVALID_RUN_EXPECTATION`.
- `onRunCreated` now runs inside the protected execution path, after the durable `preparing` record
  and before command preparation/provider start. If it throws, the child is finalized
  `failed` (or `cancelled` if the signal aborted) and the provider never starts. Cancellation is also
  checked after the callback and after command preparation.

## Preflight rejection versus returned child

`runModel` rejects only for problems found before a run directory exists (unknown/uninstalled model,
invalid input or params, a stale installation expectation). From allocation on, every outcome is a
returned, finalized record. `runModelOperation` preserves that boundary and always **rejects** on
failure:

| Situation | Result |
| --- | --- |
| Rejected before allocation | The original `MoldeskError` (code/remediation preserved); no child, no callback. |
| Returned `failed` child | `OPERATION_MODEL_FAILED`; `details.childRunId`/`childError`; message mentions the child ID. |
| Returned `cancelled` child, or an aborted signal | `OPERATION_CANCELLED` (with `childRunId` when one exists). |
| Returned child with bad identity/status/runtime | `OPERATION_CHILD_RUN_INVALID`. |
| Child output or group failure | `OPERATION_OUTPUT_INVALID` (child ID in `details`). |
| `onRunCreated` threw | The original thrown value, after the child finalized (even `throw undefined`). |

## Callback timing

`onRunCreated(childRunId)` is called synchronously, once, after the child record is durable and
before inference starts (so a workflow journal can link it early). A snapshot failure never reaches
the callback inside `runModel`; its returned, durable child is linked once from the returned record.
A preflight rejection invents no ID. A second, different child ID is invalid. IDs are validated as
managed run IDs before use in any path.

## Verification and results

After a successful child the runner derives the trusted roots from the child ID
(`runDir(id)/input|output`; it never trusts `record.command.cwd` or a returned path as a root), then:

- verifies the primary stored input is confined and matches the submitted hash and size, and (when an
  installation expectation was supplied) that the recorded manifest/runtime fingerprints agree;
- validates **every** recorded output entry (declared collection, extension, hash, size, confinement,
  regular file, no symlinks, no duplicates) and re-hashes each, including optional sidecars;
- builds an entry for **every** collection in contract order (`[]` when an optional one is absent),
  enforces `minItems`/`maxItems`, and sorts each collection by its managed relative path with a
  locale-independent comparator. Nothing is truncated to the first file.

`result` is `{ contractId, contractSha256, childRunId, record, outputs, groups }`. `outputs` maps
collection ID to frozen `{ id, path, sha256, sizeBytes, format }` (`format` is the lowercase dotted
extension, e.g. `.cif`). `contractSha256` is the metadata-only descriptor fingerprint. The returned
`record` is a clone; the child's own `run.json` stays the durable source.

### Groups

If the adapter supplies `operationRuntime.describeOutputGroups`, it is called after all files
verified with the output root and the exact verified `{ id, path }` references. It returns
`{ id, key, members: [{ role, output }] }` associations only. Core validates them (unique IDs, safe
roles, finite/nonempty key values, members that are exact verified references) and resolves them to
the verified artifacts; a group can never add files, paths or hashes, and a shared artifact (for
example a record-level Boltz affinity file) may appear in several groups. Without a hook,
`groups` is `[]`; nothing is inferred. A hook failure is `OPERATION_OUTPUT_INVALID`.
Boltz's hook groups each `<record>_model_<index>.cif` with its confidence/PAE/PLDDT and the
record-level affinity file. `<index>` is a model identifier, not a confidence rank.

## Compatibility preset (`moldesk/boltz@1`)

The legacy workflow operation is a thin bridge over this runner (`workflows/model-step.ts`), driven
by an adapter-owned **preset** (`operationRuntime.presets`):

1. The executor resolves the operation's declared model requirement and the adapter preset with the
   same ID (exactly one, with ports matching the legacy declaration).
2. The staged sequence is re-verified under the workflow run directory (never the original external
   file) and handed to `prepareInput`, which returns a safe basename and text (`protein.yaml`,
   unchanged JSON-as-YAML bytes). Core writes it exclusively to `<attempt>/job/` and hashes it.
3. `runModelOperation` runs the native operation with the preset's fixed parameters
   (`diffusion_samples: "1"`) and an installation expectation derived from the approved plan.
4. Each preset projection must select **exactly one** verified item of the right extension from its
   collection; it is copied (verified copy, exclusive target) to `<attempt>/structure.cif` and
   published as the existing `protein_structure`/`mmcif` output. Sidecars stay reachable through the
   child run.

| Native condition | Workflow code |
| --- | --- |
| `OPERATION_CANCELLED` | `WORKFLOW_RUN_CANCELLED` |
| `OPERATION_MODEL_FAILED` | `WORKFLOW_MODEL_FAILED` |
| `OPERATION_OUTPUT_INVALID`, `OPERATION_CHILD_RUN_INVALID`, projection/copy failures | `WORKFLOW_MODEL_OUTPUT_INVALID` |
| `OPERATION_INPUT_CHANGED` | `WORKFLOW_INPUT_CHANGED` |
| `RUN_INSTALLATION_CHANGED` | `WORKFLOW_MODEL_INSTALLATION_MISMATCH` |
| `WORKFLOW_OWNER_LOST` / a callback exception | propagated unchanged |
| other preflight errors | unchanged |

Newly executed model operations now verify **all** recorded outputs (including unselected sidecars)
before publication. Previously completed attempts keep their stored singular outputs and are reused
after the usual file verification; they need no new fingerprint, regrouping or rerun. Executor cache
and interrupted-attempt behavior now come from the shared contract policies: model results are not
cached and an unresolved model attempt is blocked, CPU steps are unchanged.

## Not in this step

Shared-contract-driven workflow validation/planning/discovery, parameter and companion snapshots
before approval, native collection persistence as workflow ports, stored-run compatibility
integration and schema/compiler/store/describe changes are **step 3**. Broad end-to-end reuse and
generic tool execution are **step 4**.

## Tools use a sibling runner

Registered CPU and local-process tools run through `runToolOperation`, which shares the model runner's
verification, confinement and cancellation principles but executes compiled tool integrations. See
[Generic tool integrations](generic-tool-integrations.md).
