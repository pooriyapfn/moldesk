import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { validateProvidedOperationParameters } from "../parameters.js";
import { runToolOperation } from "../run-tool.js";
import { createToolRegistry } from "../tool-registry.js";
import { tempDir, writeManaged } from "../tool-testkit.js";
import { checkDeviationThreshold } from "../../analysis/compare-report.js";
import { usalignHome, captured } from "../../testSupport/usalign.js";
import { usalignDependency } from "../dependencies/usalign.js";
import { viewerBundleDependency } from "../dependencies/viewer-bundle.js";
import { getDefaultToolRegistry } from "./catalog.js";
import { createStructureCompareTool } from "./structure-compare/index.js";
import { createComparisonReportTool } from "./comparison-report/index.js";

const PDB = fs.readFileSync(path.resolve(import.meta.dirname, "../../../../visualizer/test/fixtures/1CRN.pdb"), "utf8");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const runner = async (_c: string, _a: string[], _o: unknown) => ({ code: 0, stdout: captured("crn-self.txt"), stderr: "" });

function setup() {
  const root = tempDir();
  dirs.push(root);
  const paths = usalignHome(root, { installed: true });
  const a = writeManaged(path.join(root, "in"), "a.pdb", PDB);
  const b = writeManaged(path.join(root, "in"), "b.pdb", PDB);
  const registry = createToolRegistry({
    definitions: [createStructureCompareTool({ runner }), createComparisonReportTool({ runner })],
    dependencies: [usalignDependency, viewerBundleDependency],
  });
  return { root, paths, a, b, registry };
}

describe("US-align tools", () => {
  it("declare their dependencies and disable caching", () => {
    const registry = getDefaultToolRegistry();
    expect(registry.get("moldesk/structure-compare@1")!.contract.requirements).toEqual({ installation: "tool-dependencies", dependencies: [{ id: "usalign" }] });
    expect(registry.get("moldesk/comparison-report@1")!.contract.requirements).toEqual({
      installation: "tool-dependencies",
      dependencies: [{ id: "usalign" }, { id: "viewer-bundle" }],
    });
    expect(registry.get("moldesk/structure-compare@1")!.contract.policies.cache.mode).toBe("disabled");
  });

  it("reject invalid parameter combinations before dependency resolution", () => {
    const contract = getDefaultToolRegistry().get("moldesk/structure-compare@1")!.contract;
    expect(validateProvidedOperationParameters(contract, { multimer: "true", chain_a: "A" }).errors.length).toBeGreaterThan(0);
    expect(validateProvidedOperationParameters(contract, { chain_a: "" }).errors.length).toBeGreaterThan(0);
    expect(validateProvidedOperationParameters(contract, { chain_a: "A", chain_b: "A" }).errors).toEqual([]);
    const report = getDefaultToolRegistry().get("moldesk/comparison-report@1")!.contract;
    expect(validateProvidedOperationParameters(report, { deviation_threshold: "-1" }).errors.length).toBeGreaterThan(0);
  });

  it("comparison-report metadata validation and execution agree at the deviation_threshold boundaries", async () => {
    const report = getDefaultToolRegistry().get("moldesk/comparison-report@1")!.contract;
    // The versioned contract is exactly "number, default 2, inclusive minimum 0": no upper bound.
    for (const bad of ["-1", "-0.001", "abc", "Infinity", "NaN"]) {
      expect(validateProvidedOperationParameters(report, { deviation_threshold: bad }).errors.length, bad).toBeGreaterThan(0);
    }
    for (const good of ["0", "0.001", "100", "101", "1000000"]) {
      expect(validateProvidedOperationParameters(report, { deviation_threshold: good }).errors, good).toEqual([]);
    }
    // Every value metadata accepts also executes (101 used to be rejected only by the kernel).
    const { root, paths, a, b, registry } = setup();
    for (const [index, value] of ["0", "101", "1000000"].entries()) {
      const result = await runToolOperation(
        "moldesk/comparison-report@1",
        { a, b },
        { workspace: { root, directory: path.join(root, `boundary-${index}`) }, paths, params: { deviation_threshold: value } },
        { registry },
      );
      const data = (JSON.parse(fs.readFileSync(result.outputs["report"]![0]!.path, "utf8")) as { data: { deviationThreshold: number; residuesAboveThreshold: number } }).data;
      expect(data.deviationThreshold).toBe(Number(value));
      expect(data.residuesAboveThreshold).toBe(value === "0" ? data.residuesAboveThreshold : 0);
    }
  });

  it("the legacy report kernel keeps its historical limit of 100 angstrom", () => {
    expect(checkDeviationThreshold(100)).toBe(100);
    expect(() => checkDeviationThreshold(101)).toThrowError(expect.objectContaining({ code: "INVALID_COMPARE_ARGS" }));
    expect(() => checkDeviationThreshold(0)).toThrowError(expect.objectContaining({ code: "INVALID_COMPARE_ARGS" }));
    expect(checkDeviationThreshold(0, Number.POSITIVE_INFINITY, true)).toBe(0);
    expect(() => checkDeviationThreshold(-1, Number.POSITIVE_INFINITY, true)).toThrowError(expect.objectContaining({ code: "INVALID_COMPARE_ARGS" }));
  });

  it("structure-compare reports the scientific result with path-free inputs", async () => {
    const { root, paths, a, b, registry } = setup();
    const result = await runToolOperation("moldesk/structure-compare@1", { a, b }, { workspace: { root, directory: path.join(root, "w1") }, paths }, { registry });
    const text = fs.readFileSync(result.outputs["report"]![0]!.path, "utf8");
    const report = JSON.parse(text) as { data: { rmsd: number; inputs: { a: Record<string, unknown> }; mapping: unknown[] }; dependencies: { id: string }[] };
    expect(report.data.rmsd).toBe(0);
    expect(report.data.mapping).toHaveLength(46);
    expect(report.data.inputs.a).not.toHaveProperty("path");
    expect(report.dependencies.map((d) => d.id)).toEqual(["usalign"]);
    expect(text).not.toContain(root);
  });

  it("comparison-report writes an offline HTML and a report with the threshold", async () => {
    const { root, paths, a, b, registry } = setup();
    const result = await runToolOperation(
      "moldesk/comparison-report@1",
      { a, b },
      { workspace: { root, directory: path.join(root, "w2") }, paths, params: { deviation_threshold: "1.5" } },
      { registry },
    );
    const html = fs.readFileSync(result.outputs["html"]![0]!.path, "utf8");
    expect(html.startsWith("<!doctype html>") || html.startsWith("<!DOCTYPE html>")).toBe(true);
    const report = JSON.parse(fs.readFileSync(result.outputs["report"]![0]!.path, "utf8")) as { data: { deviationThreshold: number; residuesAboveThreshold: number } };
    expect(report.data.deviationThreshold).toBe(1.5);
    expect(report.data.residuesAboveThreshold).toBe(0);
  });

  it("fails with a structured error when US-align is not installed", async () => {
    const { root, a, b, registry } = setup();
    const empty = usalignHome(path.join(root, "none"), { installed: false });
    await expect(
      runToolOperation("moldesk/structure-compare@1", { a, b }, { workspace: { root, directory: path.join(root, "w3") }, paths: empty }, { registry }),
    ).rejects.toMatchObject({ code: "TOOL_DEPENDENCY_MISSING" });
  });
});
