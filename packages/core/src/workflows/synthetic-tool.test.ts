/**
 * Proves the architecture: a tool registered ONLY through the public registry constructor plans,
 * stores, is approved, executes, caches and detects drift with no compiler/executor edit for its name.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { adapterCatalog } from "@moldesk/adapters";
import { listAvailableModels } from "@moldesk/registry";
import { getMoldeskPaths } from "@moldesk/runtime";
import { createOperationRegistry } from "../operations/registry.js";
import { syntheticContract, syntheticKit, tempDir } from "../operations/tool-testkit.js";
import { createToolRegistry } from "../operations/tool-registry.js";
import { COMPILED_TOOL_DEFINITIONS, COMPILED_TOOL_DEPENDENCY_RESOLVERS } from "../operations/tools/catalog.js";
import { MoldeskError } from "../errors.js";
import { planWorkflow } from "./compiler.js";
import { cancelWorkflowRun, executeWorkflowRun, getWorkflowArtifacts, submitWorkflowRun } from "./execute.js";
import { createWorkflowOperationCatalog } from "./operations.js";
import { createWorkflowApproval, storeWorkflowPlan, WorkflowStore } from "./store.js";
import { summarizeWorkflowApproval } from "./approval.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const YAML = (cache: boolean): string => `apiVersion: moldesk.ai/v1alpha2
kind: Workflow
metadata:
  name: synthetic
  version: "1"
spec:
  inputs:
    data:
      value:
        kind: file
        semantic: json
        formats: [.json]
    opts:
      value:
        kind: value
        semantic: json
  execution:
    backend: local
    cache: ${cache}
  steps:
    - id: make
      uses: acme/synthetic@1
      with:
        data: \${inputs.data}
        options: \${inputs.opts}
      parameters:
        label: "hello"
        count: "3"
`;

function setup(state = {}) {
  const kit = syntheticKit(state);
  const tools = createToolRegistry({
    definitions: [...COMPILED_TOOL_DEFINITIONS, kit.definition],
    dependencies: [...COMPILED_TOOL_DEPENDENCY_RESOLVERS, kit.resolver],
  });
  const registry = createOperationRegistry({ manifests: listAvailableModels(), adapters: adapterCatalog, tools: tools.contracts() });
  const catalog = createWorkflowOperationCatalog({ registry, adapters: adapterCatalog, tools });
  const home = tempDir("moldesk-synth-");
  dirs.push(home);
  const paths = getMoldeskPaths({ MOLDESK_HOME: home });
  const dataFile = path.join(home, "data.json");
  fs.writeFileSync(dataFile, '{"x":1}');
  return { kit, catalog, paths, dataFile };
}

async function submit(env: ReturnType<typeof setup>, cache: boolean) {
  const source = YAML(cache);
  const planned = await planWorkflow(source, { inputs: { data: env.dataFile, opts: '{"k":[1,2]}' }, paths: env.paths, catalog: env.catalog });
  expect(planned.valid, JSON.stringify(planned.diagnostics)).toBe(true);
  storeWorkflowPlan(source, planned.plan!, { paths: env.paths, catalog: env.catalog });
  const approval = createWorkflowApproval(planned.plan!.planId, { paths: env.paths });
  const submitted = await submitWorkflowRun(approval.approvalId, { paths: env.paths, catalog: env.catalog });
  return { planned: planned.plan!, submitted };
}

describe("failed cache materialization", () => {
  function withHook(env: ReturnType<typeof setup>, materializeCacheHit: NonNullable<(typeof env.kit.definition)["materializeCacheHit"]>) {
    const tools = createToolRegistry({
      definitions: [...COMPILED_TOOL_DEFINITIONS, { ...env.kit.definition, materializeCacheHit }],
      dependencies: [...COMPILED_TOOL_DEPENDENCY_RESOLVERS, env.kit.resolver],
    });
    const registry = createOperationRegistry({ manifests: listAvailableModels(), adapters: adapterCatalog, tools: tools.contracts() });
    return createWorkflowOperationCatalog({ registry, adapters: adapterCatalog, tools });
  }
  async function submitWith(env: ReturnType<typeof setup>, catalog: ReturnType<typeof withHook>) {
    const source = YAML(true);
    const planned = await planWorkflow(source, { inputs: { data: env.dataFile, opts: '{"k":[1,2]}' }, paths: env.paths, catalog });
    storeWorkflowPlan(source, planned.plan!, { paths: env.paths, catalog });
    const approval = createWorkflowApproval(planned.plan!.planId, { paths: env.paths });
    return submitWorkflowRun(approval.approvalId, { paths: env.paths, catalog });
  }

  it("removes a hook's partial files so fresh execution succeeds instead of colliding with them", async () => {
    const env = setup();
    const first = await submit(env, true);
    expect((await executeWorkflowRun(first.submitted.runId, { paths: env.paths, catalog: env.catalog })).status).toBe("succeeded");
    expect(env.kit.state.executed).toBe(1);

    const catalog = withHook(env, async (context) => {
      await context.workspace.writeFile("out/a.txt", "partial");
      await context.workspace.writeFile("out/leftover.txt", "partial");
      throw new Error("materialization failed after writing");
    });
    const second = await submitWith(env, catalog);
    const summary = await executeWorkflowRun(second.runId, { paths: env.paths, catalog });
    expect(summary.status, JSON.stringify(summary.error ?? summary.steps)).toBe("succeeded");
    expect(summary.steps[0]!.status).toBe("succeeded"); // recomputed, not cached
    expect(env.kit.state.executed).toBe(2);
    const artifacts = await getWorkflowArtifacts(second.runId, { paths: env.paths });
    expect(artifacts.map((a) => fs.readFileSync(a.path, "utf8")).sort()).toEqual(["a:hello", "b:3"]);
    const leftovers = artifacts.filter((a) => a.path.includes("leftover"));
    expect(leftovers).toEqual([]);
  });

  it("propagates cancellation requested during materialization without recomputing", async () => {
    const env = setup();
    const first = await submit(env, true);
    await executeWorkflowRun(first.submitted.runId, { paths: env.paths, catalog: env.catalog });
    let runId = "";
    const catalog = withHook(env, async (context) => {
      await context.workspace.writeFile("out/a.txt", "partial");
      cancelWorkflowRun(runId, { paths: env.paths });
      throw new Error("failed while cancelling");
    });
    const second = await submitWith(env, catalog);
    runId = second.runId;
    const summary = await executeWorkflowRun(second.runId, { paths: env.paths, catalog });
    expect(summary.status).toBe("cancelled");
    expect(env.kit.state.executed).toBe(1);
  });

  it("propagates owner loss without recomputing", async () => {
    const env = setup();
    const first = await submit(env, true);
    await executeWorkflowRun(first.submitted.runId, { paths: env.paths, catalog: env.catalog });
    const catalog = withHook(env, async () => {
      throw new MoldeskError({ code: "WORKFLOW_OWNER_LOST", message: "owner lost", remediation: "resume" });
    });
    const second = await submitWith(env, catalog);
    await expect(executeWorkflowRun(second.runId, { paths: env.paths, catalog })).rejects.toMatchObject({ code: "WORKFLOW_OWNER_LOST" });
    expect(env.kit.state.executed).toBe(1);
  });
});

describe("a synthetic registered tool", () => {
  it("is discoverable, plans as shape 3 with dependency identity, and shows effects at approval", async () => {
    const env = setup();
    expect(env.catalog.resolve("acme/synthetic@1", "moldesk.ai/v1alpha2")?.mode).toBe("tool");
    expect(env.catalog.resolve("acme/synthetic@1", "moldesk.ai/v1alpha1")).toBeUndefined();
    const { planned } = await submit(env, true);
    if (planned.schemaVersion !== 3) throw new Error("expected shape 3");
    const step = planned.steps.find((s) => s.id === "make")!;
    expect(step.tool!.effectiveParameters).toEqual({ label: "hello", count: 3 });
    expect(step.tool!.identity.dependencies.map((d) => d.id)).toEqual(["synthetic-dep"]);
    expect(env.kit.state.executed).toBe(0);
    const summary = summarizeWorkflowApproval(planned);
    expect(summary.operations!.find((o) => o.stepId === "make")!.tool).toMatchObject({ timeoutMs: 120000, effects: { network: "none" }, outputsKnownBeforeExecution: true });
  });

  it("executes, publishes two files, an empty collection and a group, then reuses the cache", async () => {
    const env = setup();
    const first = await submit(env, true);
    const one = await executeWorkflowRun(first.submitted.runId, { paths: env.paths, catalog: env.catalog });
    expect(one.status, JSON.stringify(one.error ?? one.steps)).toBe("succeeded");
    const step = one.steps[0]!;
    expect(step.collections!["pair"]!.items).toHaveLength(2);
    expect(step.collections!["extras"]!.items).toEqual([]);
    expect(step.groups).toEqual([{ id: "pair-1", key: { index: 0 }, members: [{ role: "first", collection: "pair", index: 0 }, { role: "second", collection: "pair", index: 1 }] }]);
    const artifacts = await getWorkflowArtifacts(first.submitted.runId, { paths: env.paths });
    expect(artifacts.map((a) => a.id)).toEqual([`${first.submitted.runId}:make.pair.0`, `${first.submitted.runId}:make.pair.1`]);
    expect(env.kit.state.executed).toBe(1);

    const second = await submit(env, true);
    const two = await executeWorkflowRun(second.submitted.runId, { paths: env.paths, catalog: env.catalog });
    expect(two.steps[0]!.status).toBe("cached");
    expect(env.kit.state.executed).toBe(1);
  });

  it("fails a step with TOOL_DEPENDENCY_CHANGED when the dependency drifts after approval, even for a cache hit", async () => {
    const env = setup();
    const first = await submit(env, true);
    await executeWorkflowRun(first.submitted.runId, { paths: env.paths, catalog: env.catalog });
    const second = await submit(env, true);
    env.kit.state.version = "9.9.9";
    const summary = await executeWorkflowRun(second.submitted.runId, { paths: env.paths, catalog: env.catalog });
    expect(summary.status).toBe("failed");
    expect(summary.steps[0]!.error?.code).toBe("TOOL_DEPENDENCY_CHANGED");
    expect(env.kit.state.executed).toBe(1);
  });

  it("refuses a drifted dependency before submission and leaves the one-use approval unconsumed", async () => {
    const env = setup();
    const source = YAML(true);
    const planned = await planWorkflow(source, { inputs: { data: env.dataFile, opts: '{"k":[1,2]}' }, paths: env.paths, catalog: env.catalog });
    expect(planned.valid, JSON.stringify(planned.diagnostics)).toBe(true);
    storeWorkflowPlan(source, planned.plan!, { paths: env.paths, catalog: env.catalog });
    const approval = createWorkflowApproval(planned.plan!.planId, { paths: env.paths });
    const approvalRun = (): string | null | undefined => {
      const store = WorkflowStore.open(env.paths);
      try {
        return store.getApproval(approval.approvalId)?.runId;
      } finally {
        store.close();
      }
    };

    env.kit.state.version = "9.9.9";
    await expect(submitWorkflowRun(approval.approvalId, { paths: env.paths, catalog: env.catalog })).rejects.toMatchObject({ code: "TOOL_DEPENDENCY_CHANGED" });
    expect(approvalRun()).toBeNull();

    // Once the dependency matches again the same approval is still usable, then a duplicate returns the first run.
    env.kit.state.version = "1.0.0";
    const submitted = await submitWorkflowRun(approval.approvalId, { paths: env.paths, catalog: env.catalog });
    expect(submitted.duplicate).toBe(false);
    env.kit.state.version = "9.9.9";
    expect(await submitWorkflowRun(approval.approvalId, { paths: env.paths, catalog: env.catalog })).toMatchObject({ runId: submitted.runId, duplicate: true });
    expect(env.kit.state.executed).toBe(0);
  });

  it("honors cancellation observed after async preflight: no run is created and the approval stays usable", async () => {
    const env = setup();
    const source = YAML(true);
    const planned = await planWorkflow(source, { inputs: { data: env.dataFile, opts: '{"k":[1,2]}' }, paths: env.paths, catalog: env.catalog });
    storeWorkflowPlan(source, planned.plan!, { paths: env.paths, catalog: env.catalog });
    const approval = createWorkflowApproval(planned.plan!.planId, { paths: env.paths });
    const runsDir = path.join(env.paths.runs, "workflows");
    const runDirectories = (): string[] => (fs.existsSync(runsDir) ? fs.readdirSync(runsDir) : []);
    const before = runDirectories();

    // Hold the dependency preflight open, abort while it is pending, then let it finish successfully.
    let reached!: () => void;
    const preflightReached = new Promise<void>((resolve) => (reached = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    env.kit.state.beforeResolve = async () => {
      reached();
      await gate;
    };
    const controller = new AbortController();
    const submission = submitWorkflowRun(approval.approvalId, { paths: env.paths, catalog: env.catalog, signal: controller.signal });
    const settled = submission.then(
      () => undefined,
      (error: unknown) => error,
    );
    await preflightReached;
    controller.abort();
    release();
    expect(await settled).toMatchObject({ code: "WORKFLOW_RUN_CANCELLED" });

    const store = WorkflowStore.open(env.paths);
    try {
      expect(store.getApproval(approval.approvalId)).toMatchObject({ runId: null, consumedAt: null });
    } finally {
      store.close();
    }
    expect(runDirectories()).toEqual(before);

    // The same approval then submits normally, and a duplicate still returns that first run.
    env.kit.state.beforeResolve = undefined;
    const submitted = await submitWorkflowRun(approval.approvalId, { paths: env.paths, catalog: env.catalog });
    expect(submitted.duplicate).toBe(false);
    expect(await submitWorkflowRun(approval.approvalId, { paths: env.paths, catalog: env.catalog })).toMatchObject({ runId: submitted.runId, duplicate: true });
    expect(env.kit.state.executed).toBe(0);
  });

  it("refuses to reuse completed outputs on resume when the dependency drifted", async () => {
    const env = setup();
    const { submitted } = await submit(env, true);
    const first = await executeWorkflowRun(submitted.runId, { paths: env.paths, catalog: env.catalog });
    expect(first.status).toBe("succeeded");
    expect(env.kit.state.executed).toBe(1);
    const store = WorkflowStore.open(env.paths);
    try {
      store.finishRun(submitted.runId, "failed", { code: "TEST_INTERRUPTED", message: "forced for resume" });
    } finally {
      store.close();
    }
    env.kit.state.version = "9.9.9";
    await expect(executeWorkflowRun(submitted.runId, { paths: env.paths, catalog: env.catalog })).rejects.toMatchObject({ code: "TOOL_DEPENDENCY_CHANGED" });
    expect(env.kit.state.executed).toBe(1);
    // Historical status and artifacts stay readable without any dependency.
    expect((await getWorkflowArtifacts(submitted.runId, { paths: env.paths })).length).toBe(2);

    env.kit.state.version = "1.0.0";
    const resumed = await executeWorkflowRun(submitted.runId, { paths: env.paths, catalog: env.catalog });
    expect(resumed.status).toBe("succeeded");
    expect(env.kit.state.executed).toBe(1);
  });

  it("refuses a registry whose implementation version changed since approval", async () => {
    const env = setup();
    const { submitted, planned } = await submit(env, false);
    const bumped = syntheticKit();
    const tools = createToolRegistry({
      definitions: [...COMPILED_TOOL_DEFINITIONS, { ...bumped.definition, implementationVersion: "1.1.0" }],
      dependencies: [...COMPILED_TOOL_DEPENDENCY_RESOLVERS, bumped.resolver],
    });
    const registry = createOperationRegistry({ manifests: listAvailableModels(), adapters: adapterCatalog, tools: tools.contracts() });
    const catalog = createWorkflowOperationCatalog({ registry, adapters: adapterCatalog, tools });
    void planned;
    await expect(executeWorkflowRun(submitted.runId, { paths: env.paths, catalog })).rejects.toMatchObject({ code: "WORKFLOW_OPERATION_CONTRACT_MISMATCH" });
  });

  it("cancels a running tool step and publishes nothing", async () => {
    let started!: () => void;
    const ready = new Promise<void>((resolve) => (started = resolve));
    const env = setup({
      behavior: (context: { signal: AbortSignal }) =>
        new Promise((_, reject) => {
          started();
          context.signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
        }),
    });
    const { submitted } = await submit(env, false);
    const running = executeWorkflowRun(submitted.runId, { paths: env.paths, catalog: env.catalog });
    await ready;
    cancelWorkflowRun(submitted.runId, { paths: env.paths });
    const summary = await running;
    expect(summary.status).toBe("cancelled");
    expect(await getWorkflowArtifacts(submitted.runId, { paths: env.paths })).toEqual([]);
  });

  void syntheticContract;
});
