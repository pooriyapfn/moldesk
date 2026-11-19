# Architecture

```text
CLI / Desktop
      |
    Core
      |
   Runtime
      |
Model Registry
      |
Boltz / AlphaFold / Chai / ...
```

- **`apps/cli`** parses commands and delegates to `@moldesk/core`. It contains
  no business logic of its own — this keeps the future desktop app (`apps/desktop`)
  able to reuse the exact same engine.
- **`packages/core`** is the shared engine: it composes runtime, adapters, and
  registry operations; owns atomic installation transactions and installed-model
  state; and exposes `doctor`, `list`, `install`, and future `run` workflows.
- **`packages/runtime`** handles everything that touches the host machine:
  hardware detection, Python/Docker discovery, subprocess execution, isolated
  uv environments, pinned Docker images, and checksum-verified asset caching.
- **`packages/registry`** validates and loads model manifests from
  `models/*/manifest.yaml`; it contains no mutable per-user state.
- **`packages/adapters`** contains thin, typed model-specific installation and
  execution translations.
- **`models/<name>`** contains registry metadata and provenance: a validated
  manifest plus model documentation.

## Operation contracts

Operations are described by versioned, serializable **contracts** (see
[operation-contracts.md](operation-contracts.md)). Structural types and the pure metadata
validators live in `@moldesk/adapters`; each adapter owns its semantic metadata in
`src/<model>/operation.ts`. `@moldesk/core` (`src/operations/`) assembles each model contract from that
metadata plus the adapter's existing parameter descriptors and the registry manifest, validates it,
holds the registry and computes fingerprints. Dependencies run one way: adapters never import core.

The contracts are metadata only. Executable integrations are separate: an optional
`operationRuntime` on the adapter holds compatibility presets and output-group hooks.

## Native execution

`runModelOperation` in `@moldesk/core` (`src/operations/run-model.ts`, see
[generic-model-runner.md](generic-model-runner.md)) is the one generic path for running a native model
contract: it calls the existing `runModel` once, then verifies the child record and every declared
output collection (path confinement, SHA-256, size) before returning them, plus any adapter-supplied
associations. The legacy workflow operation `moldesk/boltz@1` is a compatibility preset on top of it:
the adapter prepares `protein.yaml`, the runner executes and verifies, and the workflow bridge
(`workflows/model-step.ts`) projects exactly one structure into the existing workflow output.
Ownership: adapters own job preparation and scientific associations; core owns every file write,
hash, confinement check and the child-run lifecycle.

Still ahead: shared-contract-driven workflow validation, planning and discovery, parameter and
companion snapshots before approval, native collection persistence as workflow ports and the
schema/compiler/store migration (step 3), then broad reuse and generic tool execution (step 4). Native
model IDs remain rejected in workflow YAML until then.
