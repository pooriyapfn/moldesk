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
    expect(out["structure"]).toEqual({ path: PDB, extension: ".pdb", legacyFormat: "pdb" });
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
    const materialized = handler.rematerializeCacheHit!({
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
