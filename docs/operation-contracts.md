# Operation contracts

Operation contracts are **versioned, serializable metadata** that describe what an operation takes
and produces. They are the shared description that later workflow planning, a generic runner and
tool integrations will consume.

> **Metadata, not execution.** The descriptors contain no executor. Nine shared descriptors exist
> today. The generic native runner (`runModelOperation`, see
> [generic-model-runner.md](generic-model-runner.md)) can run any native model contract from core, and
> the workflow executor now reads each operation's shared **policies** (cache mode and interrupted
> attempt handling). Workflow YAML accepts these contracts by version: `moldesk.ai/v1alpha2` takes
> every registered contract ID (the two CPU tools plus the seven native model IDs below)
> and derives ports, parameters and output collections from the contract; `moldesk.ai/v1alpha1`
> keeps its historical three operations (`moldesk/import-structure@1`,
> `moldesk/structure-analysis@1`, `moldesk/boltz@1`) and still rejects native model IDs. The contract
> registry owns the shared metadata for both; see
> [workflow-contract-planning.md](workflow-contract-planning.md).

## IDs and versions

| Thing | Meaning |
| --- | --- |
| `schemaVersion: 1` | Version of the contract *document shape*. |
| `@1` in an ID | Version of the operation's *public meaning*. |
| `modelVersion`, `adapterVersion` | Manifest provenance only. |

Native model contracts (file inputs, complete output collections):

```text
moldesk/model/bindcraft2@1      moldesk/model/ligandmpnn@1     moldesk/model/rfd4-proteina@1
moldesk/model/boltz@1           moldesk/model/opendde@1
moldesk/model/diffdock@1        moldesk/model/proteinmpnn@1
```

CPU tool contracts (existing meanings): `moldesk/import-structure@1`, `moldesk/structure-analysis@1`.

`moldesk/boltz@1` is **not** reused: it means one inline protein sequence in and exactly one protein
structure out, and stays exclusively in the legacy workflow catalog.

## Ownership

- `@moldesk/adapters` owns the structural types (`src/operation-contract.ts`) and the pure
  metadata validators.
- Each adapter owns its *semantic* metadata in `src/<model>/operation.ts`: output semantic types,
  formats, cardinality and the names of dynamically defaulted parameters.
- The **manifest** stays the source of truth for input extensions, output IDs/globs/requiredness and
  model/adapter versions. **`adapter.params`** stays the source of truth for parameter descriptors.
  The adapter hooks stay the source of truth for default resolution, validation, companion discovery,
  commands and output collection.
- `@moldesk/core` (`src/operations/`) assembles contracts, validates them, keeps the registry and
  computes fingerprints. Adapters never import core.

## Shape

See `packages/adapters/src/operation-contract.ts`. A contract is a `ModelOperationContract`
(`kind: "model"`, local `runModel` runner, Python runtime, `installation: "ready"`) or a
`ToolOperationContract` (`kind: "tool"`, local `core-tool` handler key, `installation: "none"`).
`runner`/`handler` strings are declarative identifiers, never commands or import paths.

- **Inputs** are typed ports. A value is either a `file` (semantic + lowercase dotted extensions such
  as `.cif`) or an inline `value` (`protein_sequence` / `json`). Extensions are not the workflow
  storage tokens `mmcif`/`pdb`.
- **Outputs** are always named **collections** with `minItems` (1 if the manifest output is required,
  else 0), an optional `maxItems` (1 for cardinality `one`; omitted for `many`, never infinity), and a
  `source` (`model-output` id + glob, or `tool-result`). A `.fa` output is a *sequence file* that can
  hold many FASTA records, not an inline `protein_sequence`. Generic structures are `structure`
  files; `containsProtein` is asserted only where an operation guarantees it. Nothing is inferred from
  filename sorting, extension alone, the first collected file or plural spelling, and no output is
  silently selected or dropped.
- **Parameters** copy `adapter.params` verbatim (`type`, bounds, `integer`, `enum`, `default`,
  `randomDefault`, …). `parameterDefaults.dynamic` names parameters whose real default comes from
  `resolveParamDefaults` at execution preflight; `random` lists `randomDefault` parameters (a subset
  of `dynamic`). Contract creation never calls `resolveParamDefaults`, so Boltz `accelerator`/
  `write_full_pae`, OpenDDE `device` and the RFD4 `seed` carry **no** invented static default.
  Execution precedence is unchanged: supplied value, adapter-resolved default, static default,
  then `validateParams`.
- **Companions**: `discovery` is `adapter-hook` when the adapter has `resolveCompanionInputs`
  (BindCraft2, DiffDock, OpenDDE, RFD4-Proteina) and `none` otherwise (Boltz, LigandMPNN,
  ProteinMPNN). `scope` is always `declared-only`; `none` does *not* claim an arbitrary Boltz YAML is
  hermetic or that files it references are already snapshotted. Later integrations must snapshot and
  SHA-256 the primary input and every declared companion.
- **Policies** are declarations. The workflow executor now consumes the cache mode and the
  interrupted-attempt behavior for its steps (model steps resolve their model's native contract, CPU
  steps their tool descriptor, with no name-based fallback); planning, validation and discovery do
  not read them yet. Models:
  caching disabled, interrupted attempts `block` (an unresolved attempt may still have a live child),
  completed outputs `verify-before-reuse`, manual retry, signal-propagating cancellation,
  managed-output-directory confinement, `sha256-and-size` integrity, integration-owned
  associations (no generic pairing algorithm exists). The two CPU tools are content-addressed with
  restartable interrupted attempts.

## Executable integrations are separate from metadata

Descriptors never hold callbacks. Executable, adapter-owned hooks live in an optional
`ModelAdapterDefinition.operationRuntime` (`packages/adapters/src/operation-runtime.ts`), which
`validateAdapterCatalog` checks without invoking anything and which is never part of a contract or
its fingerprint:

- `presets`: compatibility integrations such as the legacy workflow operation `moldesk/boltz@1`
  (inline inputs, fixed string parameters, one projection per workflow output, and a pure
  `prepareInput` that returns a basename and text). A preset does **not** create a shared descriptor;
  it is a `moldesk.ai/v1alpha1` compatibility projection and its alias is not valid in `v1alpha2`.
- `describeOutputGroups`: adapter-owned scientific associations over exact collected references
  (for Boltz, structure ↔ confidence/PAE/PLDDT and record-level affinity).

Native execution needs neither: a model with no `operationRuntime` still runs through the generic
runner with all its collections and no groups.

Boltz's `<recordId>_model_<index>.cif` index is a model identifier, not a confidence rank. The
association code names it `predictionIndex`; the long-standing public analysis/binder selector name
`predictionRank` is kept for compatibility and means the same index.

## Immutability

Assembled contracts are cloned from their sources and recursively frozen. Adapter `params`,
manifests and hooks are never frozen or mutated.

## Fingerprint

`operationContractFingerprint(contract)` is the lowercase SHA-256 of canonical JSON (object keys
sorted locale-independently, `undefined` optionals omitted, array order preserved) of the whole
validated contract. It identifies a **descriptor** only. It is not a result-cache key, plan ID,
approval signature or environment fingerprint, and excludes resolved defaults, random values, time,
paths and machine state. (`hash.ts`'s `digest` is untouched.)

## Public API (`@moldesk/core`)

| API | Purpose |
| --- | --- |
| `operationContractCatalog()` | All contracts, sorted by ID (lazily built default registry). |
| `getOperationContract(id)` / `getModelOperationContract(name)` | Lookup; unknown → `undefined`. |
| `createOperationRegistry({ manifests, adapters, tools? })` | Explicit dependency-injected registry. Omitted `tools` = the two built-ins; `[]` = none. |
| `createModelOperationContract(manifest, adapter)` | Assemble one model contract. |
| `validateOperationContract(value)` | Pure diagnostics for any untrusted contract. |
| `operationContractFingerprint(contract)` | Descriptor fingerprint. |
| `BUILTIN_TOOL_OPERATION_CONTRACTS` | The two CPU tool descriptors. |

Invalid assembly throws `MoldeskError` with code `INVALID_OPERATION_CONTRACT`. Types and validators
(`validateModelOperationMetadata`, `validateOperationParameterDescriptors`) are exported from
`@moldesk/adapters`.

## Examples (abridged: parameters and policy blocks shortened)

ProteinMPNN: a `.pdb` structure file in, a collection of FASTA files out.

```json
{
  "schemaVersion": 1,
  "id": "moldesk/model/proteinmpnn@1",
  "kind": "model",
  "model": { "name": "proteinmpnn", "modelVersion": "v_48_020", "adapterVersion": "0.1.0" },
  "execution": { "backend": "local", "runner": "runModel", "runtime": "python" },
  "requirements": { "installation": "ready" },
  "inputs": [
    { "name": "input", "value": { "kind": "file", "semantic": "structure", "formats": [".pdb"] }, "required": true }
  ],
  "outputs": [
    {
      "name": "sequences",
      "value": { "kind": "file", "semantic": "sequence", "formats": [".fa"] },
      "minItems": 1,
      "source": { "kind": "model-output", "id": "sequences", "glob": "seqs/*.fa" }
    }
  ],
  "parameters": ["…copied from adapter.params…"],
  "parameterDefaults": { "dynamic": [], "random": [], "resolution": "execution-preflight" },
  "companions": { "discovery": "none", "scope": "declared-only", "snapshot": "primary-and-declared-companions", "identity": "primary-and-declared-companion-sha256" }
}
```

Boltz: native job/FASTA input, five output groups, unresolved platform defaults.

```json
{
  "id": "moldesk/model/boltz@1",
  "kind": "model",
  "inputs": [
    { "name": "input", "value": { "kind": "file", "semantic": "model_input", "formats": [".yaml", ".yml", ".fasta"] }, "required": true }
  ],
  "outputs": [
    { "name": "structures", "value": { "kind": "file", "semantic": "structure", "formats": [".cif"] }, "minItems": 1, "source": { "kind": "model-output", "id": "structures", "glob": "boltz_results_*/predictions/*/*.cif" } },
    { "name": "confidence", "value": { "kind": "file", "semantic": "json", "formats": [".json"] }, "minItems": 1, "source": { "kind": "model-output", "id": "confidence", "glob": "boltz_results_*/predictions/*/confidence_*.json" } },
    { "name": "affinity", "minItems": 0, "…": "json, optional" },
    { "name": "pae", "minItems": 0, "…": "array (.npz), optional" },
    { "name": "plddt", "minItems": 0, "…": "array (.npz), optional" }
  ],
  "parameterDefaults": { "dynamic": ["accelerator", "write_full_pae"], "random": [], "resolution": "execution-preflight" },
  "companions": { "discovery": "none", "scope": "declared-only", "…": "…" }
}
```

## Tool contracts, requirements and effects

Tool contracts (`kind: "tool"`) extend the shared shape additively; the two historical tools'
fingerprints are unchanged. A tool contract may declare:

- `requirements`: `{ installation: "none" }`, or `{ installation: "tool-dependencies", dependencies:
  [{ id }] }` naming dependency resolvers (IDs only, never paths).
- `effects`: `{ network: "none" | "public-read" }`. Public-read tools must disable workflow result
  caching.
- `parameterRules`: closed, serializable cross-parameter constraints (`nonempty`, `distinct`,
  `exclusive-minimum`, `forbids-when`), evaluated by the shared validator before any dependency is
  resolved.

The full catalog is in [Tool catalog](tool-catalog.md) and the integration recipe in
[Generic tool integrations](generic-tool-integrations.md). The default operation registry now holds 28
contracts: seven native models and 22 tools.
