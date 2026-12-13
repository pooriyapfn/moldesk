# Generic tool integrations

A **tool** is an operation with a shared contract (`ToolOperationContract`, see
[Operation contracts](operation-contracts.md)) joined to compiled code. The contract is plain data;
the code lives in a `ToolDefinition`. Adding a tool needs no change to the workflow compiler, executor,
schema or generic runner.

## The pieces

- `ToolDefinition` (`packages/core/src/operations/tool-definition.ts`): `contract`,
  `implementationVersion`, an optional `reportDataSchema`, `execute(context)` and an optional
  `materializeCacheHit(context)`. `defineTool` validates it without calling any hook.
- `ToolRegistry` (`tool-registry.ts`): built by `createToolRegistry({ definitions, dependencies })`.
  Lists, looks up by operation ID or handler key, exposes detached contracts and plain-data
  descriptions, and selects dependency resolvers by ID. Construction is pure.
- `tools/catalog.ts`: the one ordered list of compiled definitions and dependency resolvers.
  `getDefaultToolRegistry()` composes it lazily.
- `ToolDependencyResolver` (`tool-dependencies.ts`): `resolve` and `verify` return a serializable
  identity (ID, kind, version, hashed files, fingerprint) plus an opaque handle that never leaves the
  resolver. Resolving is read-only: it hashes files and nothing else.
- `runToolOperation` (`run-tool.ts`): validates parameters, verifies inputs, resolves and compares
  dependencies, runs the integration in a confined workspace with a timeout and abort signal, verifies
  every output collection and returns provenance.

Handlers never come from YAML or JSON. A workflow names an operation ID; the compiled registry supplies
the code.

## Versions are separate things

| Version | Changes when |
|---|---|
| operation ID (`moldesk/x@N`) | the public contract changes incompatibly |
| `implementationVersion` | the integration's behavior changes (invalidates cached results) |
| dependency identity | the bound executable, bundle or browser bytes change |
| workflow plan shape (1, 2, 3) | the stored plan format changes; new plans are shape 3 |
| SQLite schema | the database layout changes (still version 4) |

A plan records the contract fingerprint, definition hash, implementation version, dependency identities,
effective parameters, timeout and effects for every tool step. Approval is bound to that plan. Execution
re-resolves each dependency before the step starts (even for a cache hit) and fails with
`TOOL_DEPENDENCY_CHANGED` if anything differs.

## Recipe: add an ordinary tool

1. Create `packages/core/src/operations/tools/<name>/contract.ts` with `toolContract({...})` from
   `../shared.js`: ID, inputs, outputs (all file collections), parameters with static defaults,
   `parameterRules`, `requirements`, `effects` and policies. Use `uncachedPolicies(reason)` when results
   should not be reused.
2. Write `handler.ts`: read inputs with `boundFile(context, "port")`, do the work inside
   `context.workspace` (`writeFile` is exclusive and refuses symlinks), honour `context.signal` and
   `context.deadline`, and write the report with `writeToolReport(context, schema, data, warnings)`.
   Put no absolute run paths or timestamps in report data.
3. Write `index.ts`: `defineTool({ contract, implementationVersion: "1.0.0", reportDataSchema, execute })`.
4. Add the definition to `COMPILED_TOOL_DEFINITIONS` in `tools/catalog.ts`.
5. Add tests: the real integration with controlled external boundaries, parameter rules, wrong or
   missing inputs, cancellation and dependency errors.

If the tool needs a new external dependency, add a resolver under `operations/dependencies/` and register
it in `COMPILED_TOOL_DEPENDENCY_RESOLVERS`. An existing resolver can be reused by declaring its ID.

Do not edit the compiler, executor, schema, `runToolOperation` or the registry constructors.
`workflows/synthetic-tool.test.ts` proves a tool registered only through `createToolRegistry` plans,
stores, is approved, executes, caches, detects dependency and version drift, and cancels.

## Confinement and cancellation

Workspace paths are relative, POSIX, and checked component by component; symlinks are rejected anywhere
in the path (the OS aliases `/tmp` and `/var` are tolerated). Files are created exclusively. An output
that is missing, a symlink, outside the workspace, the wrong size or the wrong type fails the step and
publishes nothing. Cancellation propagates through the signal into US-align, ipSAE and the PNG browser;
nothing is published afterwards. A step that ignores abort is abandoned after a 5-second grace.

## Plan shape 3

Shape 3 is shape 2 plus per-tool-step metadata. Historical shape-1 and shape-2 plans still validate,
approve and execute. A tool that is no longer registered does not block reading a historical run's
status or artifacts. Execution of a stored plan whose contract or implementation version no longer
matches the registry fails with `WORKFLOW_OPERATION_CONTRACT_MISMATCH`.

## Known limits

- Dependency identities are verified when a step is about to execute, not inside the synchronous
  approval-consumption step. Reuse of already-completed outputs on resume verifies output hashes, not
  dependencies.
- The historical handler table (`workflows/tool-handlers.ts`) remains for shape-1/2 plans and the two
  legacy tools; it is a compatibility facade, not a plugin mechanism.
- There are no dynamic plugins, shell-command operations or executable paths in YAML, and the workflow
  language has no collection selection, fan-out, reducers or branching.
