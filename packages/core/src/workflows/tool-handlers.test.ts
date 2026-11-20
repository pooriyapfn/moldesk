import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BUILTIN_TOOL_OPERATION_CONTRACTS } from "../operations/builtins.js";
import { getToolHandler, toolHandlerKeys } from "./tool-handlers.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");
const PDB = path.join(REPO_ROOT, "packages/visualizer/test/fixtures/1CRN.pdb");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const temp = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "moldesk-tool-handlers-"));
  dirs.push(dir);
  return dir;
};
const sha = (file: string): string => require("node:crypto").createHash("sha256").update(fs.readFileSync(file)).digest("hex");

describe("tool handler table", () => {
  it("is closed: exactly the two registered tools, and every built-in contract resolves", () => {
    expect(toolHandlerKeys()).toEqual(["import-structure", "structure-analysis"]);
    for (const contract of BUILTIN_TOOL_OPERATION_CONTRACTS) {
      expect(() => getToolHandler(contract.execution.handler)).not.toThrow();
    }
  });

  it("is only the legacy compatibility facade: the registry owns every handler key, and newer tools never appear here", async () => {
    const { getDefaultToolRegistry } = await import("../operations/tools/catalog.js");
    const registry = getDefaultToolRegistry();
    for (const key of toolHandlerKeys()) expect(registry.getByHandler(key), key).toBeDefined();
    const legacyContracts = BUILTIN_TOOL_OPERATION_CONTRACTS.map((c) => c.execution.handler);
    expect(toolHandlerKeys()).toEqual(legacyContracts);
    expect(registry.list().length).toBeGreaterThan(toolHandlerKeys().length);
  });

  it("is derived from the registry: it runs the registered definitions through the generic runner and re-implements nothing", async () => {
    const source = fs.readFileSync(path.join(import.meta.dirname, "tool-handlers.ts"), "utf8");
    expect(source).toMatch(/runToolOperation/);
    expect(source).toMatch(/getDefaultToolRegistry/);
    for (const kernel of [/analyzeStructureFile/, /parseStructure/, /readStructureInput/, /atomicWrite/]) expect(source).not.toMatch(kernel);

    const attemptDir = temp();
    const out = await getToolHandler("structure-analysis").run({
      stepId: "analyze",
      inputs: { structure: { path: PDB, sha256: sha(PDB) } },
      attemptDir,
      signal: new AbortController().signal,
    });
    // The runner's confined work directory holds the published file; the facade keeps the historical shape.
    expect(path.relative(attemptDir, out["report"]!.path).startsWith(`work${path.sep}`)).toBe(true);
    expect(Object.keys(out)).toEqual(["report"]);
  });

  it("keeps the historical error codes for a structure without a protein chain", async () => {
    const dir = temp();
    const file = path.join(dir, "ligand.pdb");
    fs.writeFileSync(file, "HETATM    1  O   HOH A   1       0.000   0.000   0.000  1.00  0.00           O\nEND\n");
    await expect(
      getToolHandler("import-structure").run({ stepId: "s", inputs: { file: { path: file, sha256: sha(file) } }, attemptDir: path.join(dir, "a"), signal: new AbortController().signal, runRoot: dir }),
    ).rejects.toMatchObject({ code: "WORKFLOW_STRUCTURE_NO_PROTEIN" });
  });

  it("rejects unknown, inherited and non-string keys without loading anything", () => {
    for (const key of ["nope", "__proto__", "constructor", "toString", "hasOwnProperty", "../x", "node:fs", "", undefined, 3, null]) {
      expect(() => getToolHandler(key), String(key)).toThrowError(expect.objectContaining({ code: "WORKFLOW_TOOL_HANDLER_UNSUPPORTED" }));
    }
  });

  it("never interprets a handler string as code, a module or a command", () => {
    const source = fs.readFileSync(path.join(import.meta.dirname, "tool-handlers.ts"), "utf8");
    for (const forbidden of [/\bimport\(/, /\brequire\(/, /\beval\(/, /new Function/, /child_process/, /\bspawn\(/, /\bexec\(/]) {
      expect(source).not.toMatch(forbidden);
    }
  });

  it("import-structure returns the verified input unchanged with its extension and legacy format", async () => {
    const out = await getToolHandler("import-structure").run({
      stepId: "import",
      inputs: { file: { path: PDB, sha256: sha(PDB) } },
      attemptDir: temp(),
      signal: new AbortController().signal,
    });
    // The generic runner publishes a verified copy in the attempt directory; bytes are unchanged.
    expect(out["structure"]).toMatchObject({ extension: ".pdb", legacyFormat: "pdb" });
    expect(sha(out["structure"]!.path)).toBe(sha(PDB));
  });

  it("import-structure rejects a changed hash and a cancelled run", async () => {
    const handler = getToolHandler("import-structure");
    await expect(
      handler.run({ stepId: "s", inputs: { file: { path: PDB, sha256: "0".repeat(64) } }, attemptDir: temp(), signal: new AbortController().signal }),
    ).rejects.toMatchObject({ code: "WORKFLOW_ARTIFACT_DAMAGED" });
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      handler.run({ stepId: "s", inputs: { file: { path: PDB, sha256: sha(PDB) } }, attemptDir: temp(), signal: aborted.signal }),
    ).rejects.toMatchObject({ code: "WORKFLOW_RUN_CANCELLED" });
  });

  it("structure-analysis writes a report and re-materializes a cache hit against the current input", async () => {
    const handler = getToolHandler("structure-analysis");
    const attemptDir = temp();
    const out = await handler.run({
      stepId: "analyze",
      inputs: { structure: { path: PDB, sha256: sha(PDB) } },
      attemptDir,
      signal: new AbortController().signal,
    });
    const report = out["report"]!;
    expect(report).toMatchObject({ extension: ".json", legacyFormat: "json" });
    expect(JSON.parse(fs.readFileSync(report.path, "utf8")).kind).toBe("moldesk.analysis");

    const other = path.join(temp(), "current.pdb");
    fs.copyFileSync(PDB, other);
    const materialized = await handler.rematerializeCacheHit!({
      stepId: "analyze",
      output: "report",
      cachedPath: report.path,
      inputs: { structure: { path: other, sha256: sha(other) } },
      attemptDir: temp(),
      extension: ".json",
    });
    expect(JSON.parse(fs.readFileSync(materialized, "utf8")).input.path).toBe(other);
    expect(getToolHandler("import-structure").rematerializeCacheHit).toBeUndefined();
  });
});
