import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunOptions } from "@moldesk/runtime";
import { getMoldeskPaths } from "@moldesk/runtime";
import { createToolDependencyResolver, makeToolDependencyIdentity } from "../tool-dependencies.js";
import { createToolRegistry } from "../tool-registry.js";
import { runToolOperation } from "../run-tool.js";
import { validateProvidedOperationParameters } from "../parameters.js";
import { tempDir, writeManaged } from "../tool-testkit.js";
import { IPSAE_TABLE, npz, proteinCif } from "../../testSupport/interface.js";
import { createInterfaceScoreTool } from "./interface-score/index.js";
import { getDefaultToolRegistry } from "./catalog.js";

const HANDLE = { executable: "/tool/python", dir: "/tool", revision: "a".repeat(40), sourceSha256: "b".repeat(64) };
vi.mock("../../tools/ipsae.js", () => ({
  requireIpsae: vi.fn(async () => ({ dir: "/tool", executable: "/tool/python", receipt: { revision: "a".repeat(40), sourceSha256: "b".repeat(64) } })),
}));

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const runner = async (_c: string, args: string[], options: RunOptions) => {
  if (args.includes("/tool/ipsae.py")) fs.writeFileSync(path.join(options.cwd!, "prediction_15_15.txt"), IPSAE_TABLE);
  return { code: 0, stdout: "ok\n", stderr: "" };
};
const resolver = createToolDependencyResolver("ipsae", async () => ({
  identity: makeToolDependencyIdentity({ id: "ipsae", kind: "managed-tool", version: "rev", files: [{ path: "x", sha256: "c".repeat(64), sizeBytes: 1 }] }),
  handle: HANDLE,
}));

describe("moldesk/interface-score@1", () => {
  it("scores explicitly named files (0.cif / 0.npz) and publishes only scientific artifacts", async () => {
    const root = tempDir();
    dirs.push(root);
    const inputs = {
      structure: writeManaged(path.join(root, "in"), "0.cif", proteinCif()),
      pae: writeManaged(path.join(root, "in"), "0.npz", npz().toString("latin1")),
      confidence: writeManaged(path.join(root, "in"), "c.json", JSON.stringify({ pair_chains_iptm: { "0": { "0": 1, "1": 0.8 }, "1": { "0": 0.8, "1": 1 } } })),
    };
    const registry = createToolRegistry({ definitions: [createInterfaceScoreTool({ runner })], dependencies: [resolver] });
    const result = await runToolOperation(
      "moldesk/interface-score@1",
      inputs,
      { workspace: { root, directory: path.join(root, "w") }, paths: getMoldeskPaths(), params: { target_chain: "A", binder_chain: "B" } },
      { registry },
    );
    const report = JSON.parse(fs.readFileSync(result.outputs["report"]![0]!.path, "utf8")) as {
      data: { association: string; scores: { ipsaeMax: number } };
      warnings: { code: string }[];
    };
    expect(report.data.association).toBe("explicit-inputs");
    expect(report.data.scores.ipsaeMax).toBe(0.5);
    expect(report.warnings.map((w) => w.code)).toContain("MODELED_INTERFACE");
    const names = result.outputs["artifacts"]!.map((a) => path.basename(a.path));
    expect(names).toContain("prediction_15_15.txt");
    expect(names.some((n) => n.endsWith(".log"))).toBe(false);
  });

  it("validates roles as metadata before any dependency resolution", () => {
    const contract = getDefaultToolRegistry().get("moldesk/interface-score@1")!.contract;
    expect(validateProvidedOperationParameters(contract, { target_chain: "A", binder_chain: "A" }).errors.length).toBeGreaterThan(0);
    expect(validateProvidedOperationParameters(contract, { target_chain: "", binder_chain: "B" }).errors.length).toBeGreaterThan(0);
    expect(validateProvidedOperationParameters(contract, { target_chain: "A", binder_chain: "B", pae_cutoff: "0" }).errors.length).toBeGreaterThan(0);
    expect(validateProvidedOperationParameters(contract, { target_chain: "A", binder_chain: "B" }).errors).toEqual([]);
  });
});
