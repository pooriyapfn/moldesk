import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createToolRegistry } from "./tool-registry.js";
import { runToolOperation, type RunToolOperationOptions } from "./run-tool.js";
import { syntheticKit, tempDir, writeManaged, SYNTHETIC_ID } from "./tool-testkit.js";
import { getMoldeskPaths } from "@moldesk/runtime";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function setup(state = {}) {
  const kit = syntheticKit(state);
  const registry = createToolRegistry({ definitions: [kit.definition], dependencies: [kit.resolver] });
  const root = tempDir();
  dirs.push(root);
  const inputRoot = path.join(root, "inputs");
  const data = writeManaged(inputRoot, "data.json", '{"a":1}');
  const options = (attempt = "attempt-1", extra: Partial<RunToolOperationOptions> = {}): RunToolOperationOptions => ({
    workspace: { root, directory: path.join(root, "runs", attempt) },
    paths: getMoldeskPaths(),
    ...extra,
  });
  return { kit, registry, root, data, options };
}

describe("runToolOperation with a synthetic registered tool", () => {
  it("executes with defaults, verifies every collection and resolves groups", async () => {
    const { registry, data, options, kit } = setup();
    const result = await runToolOperation(SYNTHETIC_ID, { data, options: { value: { k: [1, 2] } } }, options(), { registry });
    expect(result.effectiveParameters).toEqual({ label: "x", count: 2 });
    expect(result.suppliedParameters).toEqual({});
    expect(result.outputs["pair"]!.map((f) => f.relativePath)).toEqual(["out/a.txt", "out/b.txt"]);
    expect(result.outputs["extras"]).toEqual([]);
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]!.members.map((m) => [m.role, m.artifact.relativePath])).toEqual([
      ["first", "out/a.txt"],
      ["second", "out/b.txt"],
    ]);
    expect(result.identity.dependencies[0]!.id).toBe("synthetic-dep");
    expect(result.inputs["data"]!.sha256).toBe(data.sha256);
    expect(Object.isFrozen(result.outputs)).toBe(true);
    expect(kit.state.executed).toBe(1);
  });

  it("coerces supplied parameters and rejects invalid ones before executing", async () => {
    const { registry, data, options, kit } = setup();
    const ok = await runToolOperation(SYNTHETIC_ID, { data }, options("a", { params: { count: "3", label: "y" } }), { registry });
    expect(ok.effectiveParameters).toEqual({ label: "y", count: 3 });
    await expect(runToolOperation(SYNTHETIC_ID, { data }, options("b", { params: { count: "9" } }), { registry })).rejects.toMatchObject({ code: "INVALID_TOOL_PARAMS" });
    await expect(runToolOperation(SYNTHETIC_ID, { data }, options("c", { params: { nope: "1" } }), { registry })).rejects.toMatchObject({ code: "INVALID_TOOL_PARAMS" });
    expect(kit.state.executed).toBe(1);
  });

  it("rejects unknown operations, models, missing/unknown/wrong inputs and changed bytes", async () => {
    const { registry, data, options } = setup();
    await expect(runToolOperation("moldesk/model/boltz@1", {}, options(), { registry })).rejects.toMatchObject({ code: "UNKNOWN_TOOL_OPERATION" });
    await expect(runToolOperation(SYNTHETIC_ID, {}, options("a"), { registry })).rejects.toMatchObject({ code: "INVALID_TOOL_INPUT" });
    await expect(runToolOperation(SYNTHETIC_ID, { data, extra: data }, options("b"), { registry })).rejects.toMatchObject({ code: "INVALID_TOOL_INPUT" });
    await expect(runToolOperation(SYNTHETIC_ID, { data: { value: "x" } }, options("c"), { registry })).rejects.toMatchObject({ code: "INVALID_TOOL_INPUT" });
    await expect(runToolOperation(SYNTHETIC_ID, { data, options: data }, options("d"), { registry })).rejects.toMatchObject({ code: "INVALID_TOOL_INPUT" });
    const wrongExt = writeManaged(data.root, "data.txt", "{}");
    await expect(runToolOperation(SYNTHETIC_ID, { data: wrongExt }, options("e"), { registry })).rejects.toMatchObject({ code: "INVALID_TOOL_INPUT" });
    fs.writeFileSync(data.path, '{"a":2}');
    await expect(runToolOperation(SYNTHETIC_ID, { data }, options("f"), { registry })).rejects.toMatchObject({ code: "INVALID_TOOL_INPUT" });
  });

  it("detects dependency and implementation drift against an expected identity", async () => {
    const { registry, data, options, kit } = setup();
    const first = await runToolOperation(SYNTHETIC_ID, { data }, options("a"), { registry });
    const again = await runToolOperation(SYNTHETIC_ID, { data }, options("b", { expectedIdentity: first.identity }), { registry });
    expect(again.identity).toEqual(first.identity);
    kit.state.version = "2.0.0";
    await expect(runToolOperation(SYNTHETIC_ID, { data }, options("c", { expectedIdentity: first.identity }), { registry })).rejects.toMatchObject({ code: "TOOL_DEPENDENCY_CHANGED" });
    kit.state.version = "1.0.0";
    const bumped = { ...first.identity, implementationVersion: "9.9.9" };
    await expect(runToolOperation(SYNTHETIC_ID, { data }, options("d", { expectedIdentity: bumped }), { registry })).rejects.toMatchObject({ code: "TOOL_IMPLEMENTATION_CHANGED" });
  });

  it("rejects invalid outputs: undeclared, external, wrong cardinality, symlink, empty, wrong extension, bad group", async () => {
    const cases: Array<[string, (context: Parameters<ReturnType<typeof syntheticKit>["state"]["behavior"]>[0]) => Promise<{ outputs: Record<string, { path: string }[]>; groups?: never[] }>]> = [
      ["undeclared", async () => ({ outputs: { nope: [] } })],
      ["too few", async (c) => (await c.workspace.writeFile("a.txt", "a"), { outputs: { pair: [{ path: "a.txt" }] } })],
      ["external", async () => ({ outputs: { pair: [{ path: "/etc/hosts" }, { path: "../x.txt" }] } })],
      ["empty file", async (c) => (await c.workspace.writeFile("a.txt", ""), await c.workspace.writeFile("b.txt", "b"), { outputs: { pair: [{ path: "a.txt" }, { path: "b.txt" }] } })],
      ["extension", async (c) => (await c.workspace.writeFile("a.dat", "a"), await c.workspace.writeFile("b.txt", "b"), { outputs: { pair: [{ path: "a.dat" }, { path: "b.txt" }] } })],
      ["duplicate", async (c) => (await c.workspace.writeFile("a.txt", "a"), { outputs: { pair: [{ path: "a.txt" }, { path: "a.txt" }] } })],
      ["symlink", async (c) => {
        await c.workspace.writeFile("b.txt", "b");
        fs.writeFileSync(path.join(path.dirname(c.workspace.root), "outside.txt"), "x");
        fs.symlinkSync(path.join(path.dirname(c.workspace.root), "outside.txt"), path.join(c.workspace.root, "a.txt"));
        return { outputs: { pair: [{ path: "a.txt" }, { path: "b.txt" }] } };
      }],
    ];
    for (const [name, behavior] of cases) {
      const { registry, data, options } = setup({ behavior });
      await expect(runToolOperation(SYNTHETIC_ID, { data }, options(), { registry }), name).rejects.toMatchObject({ code: "TOOL_OUTPUT_INVALID" });
    }
    const { registry, data, options } = setup({
      behavior: async (c: { workspace: { writeFile(p: string, b: string): Promise<void> } }) => {
        await c.workspace.writeFile("a.txt", "a");
        await c.workspace.writeFile("b.txt", "b");
        return { outputs: { pair: [{ path: "a.txt" }, { path: "b.txt" }] }, groups: [{ id: "g", key: {}, members: [{ role: "r", output: { name: "pair", path: "missing.txt" } }] }] };
      },
    });
    await expect(runToolOperation(SYNTHETIC_ID, { data }, options(), { registry })).rejects.toMatchObject({ code: "TOOL_OUTPUT_INVALID" });
  });

  it("refuses workspace writes through symlinks, traversal and collisions", async () => {
    const attempts: Array<(c: { workspace: { writeFile(p: string, b: string): Promise<void>; root: string } }) => Promise<void>> = [
      async (c) => c.workspace.writeFile("../escape.txt", "x"),
      async (c) => c.workspace.writeFile("/abs.txt", "x"),
      async (c) => c.workspace.writeFile("a\0b.txt", "x"),
      async (c) => (await c.workspace.writeFile("dup.txt", "1"), c.workspace.writeFile("dup.txt", "2")),
      async (c) => {
        const outside = path.join(path.dirname(c.workspace.root), "outside-dir");
        fs.mkdirSync(outside);
        fs.symlinkSync(outside, path.join(c.workspace.root, "link"));
        await c.workspace.writeFile("link/file.txt", "x");
      },
    ];
    for (const attempt of attempts) {
      const { registry, data, options, root } = setup({ behavior: async (c: never) => (await attempt(c), { outputs: {} }) });
      await expect(runToolOperation(SYNTHETIC_ID, { data }, options(), { registry })).rejects.toMatchObject({ code: "TOOL_EXECUTION_FAILED" });
      expect(fs.existsSync(path.join(root, "runs", "outside-dir", "file.txt"))).toBe(false);
      expect(fs.existsSync(path.join(root, "runs", "escape.txt"))).toBe(false);
    }
  });

  it("cancels before and during execution and publishes nothing", async () => {
    const { registry, data, options } = setup();
    const pre = new AbortController();
    pre.abort();
    await expect(runToolOperation(SYNTHETIC_ID, { data }, options("a", { signal: pre.signal }), { registry })).rejects.toMatchObject({ code: "TOOL_CANCELLED" });
    const controller = new AbortController();
    const slow = setup({
      behavior: (context: { signal: AbortSignal }) =>
        new Promise((_, reject) => {
          context.signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
          setTimeout(() => controller.abort(), 20);
        }),
    });
    await expect(runToolOperation(SYNTHETIC_ID, { data: slow.data }, slow.options("b", { signal: controller.signal }), { registry: slow.registry })).rejects.toMatchObject({ code: "TOOL_CANCELLED" });
  });

  it("times out, aborts the running work and reports TOOL_TIMED_OUT", async () => {
    let sawAbort = false;
    const { registry, data, options } = setup({
      behavior: (context: { signal: AbortSignal }) =>
        new Promise((_, reject) => {
          context.signal.addEventListener("abort", () => {
            sawAbort = true;
            reject(new Error("stopped"));
          });
        }),
    });
    await expect(runToolOperation(SYNTHETIC_ID, { data }, options("a", { timeoutMs: 1000 }), { registry })).rejects.toMatchObject({ code: "TOOL_TIMED_OUT" });
    expect(sawAbort).toBe(true);
    await expect(runToolOperation(SYNTHETIC_ID, { data }, options("b", { timeoutMs: 5 }), { registry })).rejects.toMatchObject({ code: "INVALID_TOOL_PARAMS" });
  }, 10_000);

  it("preserves logs on failure and structures execution errors", async () => {
    const { registry, data, options } = setup({
      behavior: async (c: { log(s: "stderr", t: string): void }) => {
        c.log("stderr", "boom\n");
        throw new Error("exploded");
      },
    });
    const error = await runToolOperation(SYNTHETIC_ID, { data }, options(), { registry }).then(
      () => {
        throw new Error("expected failure");
      },
      (e: unknown) => e as { code: string; details: { logs: { stderr?: string }; operationId: string; phase: string } },
    );
    expect(error.code).toBe("TOOL_EXECUTION_FAILED");
    expect(error.details.operationId).toBe(SYNTHETIC_ID);
    expect(error.details.phase).toBe("execute");
    const logFile = path.join(options().workspace.directory, "logs", "stderr.log");
    expect(error.details.logs.stderr).toBe(logFile);
    expect(fs.readFileSync(logFile, "utf8")).toBe("boom\n");
  });
});
