import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getMoldeskPaths } from "@moldesk/runtime";
import { runToolOperation } from "../run-tool.js";
import { tempDir, writeManaged } from "../tool-testkit.js";

const PDB = fs.readFileSync(path.resolve(import.meta.dirname, "../../../../visualizer/test/fixtures/1CRN.pdb"), "utf8");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function report(params: Record<string, string> = {}, scene?: unknown) {
  const root = tempDir();
  dirs.push(root);
  const inputs: Record<string, ReturnType<typeof writeManaged>> = { structure: writeManaged(path.join(root, "in"), "1CRN.pdb", PDB) };
  if (scene !== undefined) inputs["scene"] = writeManaged(path.join(root, "in"), "scene.json", JSON.stringify(scene));
  const result = await runToolOperation("moldesk/structure-report@1", inputs, { workspace: { root, directory: path.join(root, "w") }, paths: getMoldeskPaths(), params });
  return {
    html: fs.readFileSync(result.outputs["html"]![0]!.path, "utf8"),
    report: JSON.parse(fs.readFileSync(result.outputs["report"]![0]!.path, "utf8")) as { data: Record<string, unknown>; warnings: { code: string }[]; dependencies: { id: string }[] },
  };
}

describe("moldesk/structure-report@1", () => {
  it("writes an offline report with the verified viewer bundle", async () => {
    const { html, report: r } = await report();
    expect(html.toLowerCase().startsWith("<!doctype html>")).toBe(true);
    expect(r.dependencies.map((d) => d.id)).toEqual(["viewer-bundle"]);
    expect(r.data["colorBy"]).toBe("chain");
  });

  it("colors by pLDDT only from a declared source", async () => {
    await expect(report({ color_by: "plddt" })).rejects.toBeDefined();
    const ok = await report({ color_by: "plddt", bfactor_is_plddt: "true" });
    expect(ok.report.data["colorBy"]).toBe("plddt");
  });

  it("takes highlights from a declared scene, lets parameters win, and rejects scene structures", async () => {
    const withScene = await report({}, { colorBy: "plddt", components: [{ selector: "A:1-5", color: "#ff5500" }] });
    expect(withScene.report.data["sceneHighlights"]).toBe(1);
    expect(withScene.report.warnings.map((w) => w.code)).toContain("SCENE_GLOBAL_OVERRIDDEN");
    await expect(report({}, { structure: "other.pdb", components: [] })).rejects.toBeDefined();
    await expect(report({}, { components: [{ selector: "A:1", color: "red" }] })).rejects.toBeDefined();
    await expect(report({}, { components: [], extra: 1 })).rejects.toBeDefined();
  });
});
