# Adding a model

1. Create `models/<name>/manifest.yaml`:

   ```yaml
   schemaVersion: 1
   name: <name>              # lowercase kebab-case stable ID
   displayName: <Display Name>
   modelVersion: "1.0.0"    # upstream model/package version
   adapterVersion: "0.1.0"  # MoleculeDesk adapter contract version
   description: One-line description.
   category: sequence-design # | structure-prediction | docking | other
   status: planned           # use available only after install/run verification
   homepage: https://...
   license: MIT
   source:
     repository: https://...
     revision: <full-immutable-commit-digest>
   runtimes:
     - kind: python
       python: "3.11"
       installer: uv
       requirements:
         - name: <pkg>
   hardware:
     platforms: [darwin-arm64, linux-x64]
   input:
     formats: [.pdb]
     required: true
   outputs:
     - id: <output-id>
       glob: "*.fa"
       required: true
   ```

2. Confirm it shows up:

   ```bash
   pnpm --filter @moldesk/cli dev -- list
   ```

3. Add a thin adapter under `packages/adapters/src/<name>/`:

   - `index.ts` implements the adapter (translation/verification only). Its `params` stay the single
     list of accepted parameter descriptors, and its hooks stay the source of truth for default
     resolution, input validation, companion discovery, commands and output collection.
   - `operation.ts` exports `<name>Operation` (`as const satisfies ModelOperationMetadata`) with the
     semantic metadata only: the exact ID `moldesk/model/<name>@1`, a one-line summary, the primary
     input semantic (`model_input` or `structure`), the semantic type, extensions and cardinality
     (`one`/`many`) of **every** manifest output, the names of dynamically defaulted parameters (the
     keys `resolveParamDefaults` may supply, including any `randomDefault` parameter), and the shared
     `MODEL_OPERATION_POLICIES`. Do not repeat input extensions, output globs/requiredness or
     parameter descriptors; core copies those from the manifest and `adapter.params`.
   - Set `operation: <name>Operation` on the adapter and register it **only** in
     `packages/adapters/src/catalog.ts`.

   A native model needs only its existing adapter and this metadata: the generic runner
   (`runModelOperation`) executes it with every output collection and no extra code. Optional
   executable integrations go in `operationRuntime` on the adapter, never in `operation`:
   a compatibility **preset** (inline inputs, fixed string parameters, projections and a pure
   `prepareInput`) and/or `describeOutputGroups` for scientific associations over exact collected
   outputs. A preset does not automatically expose a new workflow ID; workflow YAML integration is a
   later step.

   Then validate:

   ```bash
   pnpm --filter @moldesk/adapters test         # adapter, catalog and operation-metadata tests
   pnpm --filter @moldesk/core... build         # also runs the adapter catalog validation gate
   pnpm --filter @moldesk/core test             # contract assembly/registry/fingerprint tests
   pnpm pack:verify                             # installed-package contract and generic-runner smoke check
   ```

   This makes the model's native contract discoverable through `operationContractCatalog()` (see
   [operation-contracts.md](operation-contracts.md)) and runnable from core through
   `runModelOperation` (see [generic-model-runner.md](generic-model-runner.md)); add a runner test
   with a fake runtime provider when the model's outputs need special handling. Workflow YAML
   execution of it is a later integration step. Document evidence in `models/<name>/README.md` (see
   `models/proteinmpnn/README.md`).

4. Add a `models/<name>/README.md` describing status and any setup notes.

5. Open a PR — see [CONTRIBUTING.md](../CONTRIBUTING.md).
