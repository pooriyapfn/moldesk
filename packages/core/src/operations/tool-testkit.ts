/** Test-only helpers for synthetic tools. Not exported from the package index. */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ToolOperationContract } from "@moldesk/adapters";
import { toolContract } from "./tools/shared.js";
import { defineTool, type ToolDefinition, type ToolExecutionContext, type ToolProducedResult } from "./tool-definition.js";
import { createToolDependencyResolver, makeToolDependencyIdentity, type ToolDependencyResolver } from "./tool-dependencies.js";

export function tempDir(prefix = "moldesk-tool-"): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

export function writeManaged(root: string, name: string, text: string): { path: string; root: string; sha256: string; sizeBytes: number } {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return { path: file, root, sha256: createHash("sha256").update(text).digest("hex"), sizeBytes: Buffer.byteLength(text) };
}

export const SYNTHETIC_ID = "acme/synthetic@1";

export function syntheticContract(overrides: Partial<{ cache: boolean }> = {}): ToolOperationContract {
  return toolContract({
    id: SYNTHETIC_ID,
    summary: "Synthetic tool used to prove the generic architecture.",
    handler: "synthetic",
    inputs: [
      { name: "data", value: { kind: "file", semantic: "json", formats: [".json"] }, required: true },
      { name: "options", value: { kind: "value", semantic: "json" }, required: false },
    ],
    outputs: [
      { name: "pair", value: { kind: "file", semantic: "artifact", formats: [".txt"] }, minItems: 2, maxItems: 2, source: { kind: "tool-result" } },
      { name: "extras", value: { kind: "file", semantic: "artifact", formats: [".txt"] }, minItems: 0, source: { kind: "tool-result" } },
    ],
    parameters: [
      { name: "label", type: "string", default: "x" },
      { name: "count", type: "number", integer: true, default: 2, min: 1, max: 5 },
    ],
    requirements: { installation: "tool-dependencies", dependencies: [{ id: "synthetic-dep" }] },
    effects: { network: "none" },
    ...(overrides.cache === false
      ? { policies: { ...toolContract({ id: "a/b@1", summary: "s", handler: "h", inputs: [], outputs: [] }).policies, cache: { mode: "disabled" as const, reason: "test" } } }
      : {}),
  });
}

export interface SyntheticState {
  version: string;
  executed: number;
  behavior: (context: ToolExecutionContext) => Promise<ToolProducedResult>;
  /** Test seam: awaited at the start of every dependency resolution (e.g. to hold a submission preflight open). */
  beforeResolve?: () => Promise<void>;
}

export function syntheticKit(state: Partial<SyntheticState> = {}): { definition: ToolDefinition; resolver: ToolDependencyResolver; state: SyntheticState; resolveCalls: { n: number } } {
  const full: SyntheticState = {
    version: "1.0.0",
    executed: 0,
    behavior: async (context) => {
      await context.workspace.writeFile("out/a.txt", `a:${String(context.parameters["label"])}`);
      await context.workspace.writeFile("out/b.txt", `b:${String(context.parameters["count"])}`);
      return {
        outputs: { pair: [{ path: "out/b.txt" }, { path: "out/a.txt" }], extras: [] },
        groups: [
          {
            id: "pair-1",
            key: { index: 0 },
            members: [
              { role: "first", output: { name: "pair", path: "out/a.txt" } },
              { role: "second", output: { name: "pair", path: "out/b.txt" } },
            ],
          },
        ],
      };
    },
    ...state,
  };
  const resolveCalls = { n: 0 };
  const resolver = createToolDependencyResolver("synthetic-dep", async () => {
    resolveCalls.n += 1;
    await full.beforeResolve?.();
    return {
      identity: makeToolDependencyIdentity({
        id: "synthetic-dep",
        kind: "managed-tool",
        version: full.version,
        files: [{ path: "bin/synthetic", sha256: createHash("sha256").update(full.version).digest("hex"), sizeBytes: 1 }],
      }),
      handle: { version: full.version },
    };
  });
  const definition = defineTool({
    contract: syntheticContract(),
    implementationVersion: "1.0.0",
    execute: async (context) => {
      full.executed += 1;
      return full.behavior(context);
    },
  });
  return { definition, resolver, state: full, resolveCalls };
}
