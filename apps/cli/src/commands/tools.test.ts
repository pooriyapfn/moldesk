import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { validateEnvelope } from "@moldesk/core";
import { registerToolsCommand, parsePairs } from "./tools.js";

const CRN = path.resolve(import.meta.dirname, "../../../../packages/visualizer/test/fixtures/1CRN.pdb");
let out: string[];
let err: string[];
let home: string;
let previousHome: string | undefined;

beforeEach(() => {
  out = [];
  err = [];
  vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a) => void err.push(a.join(" ")));
  process.exitCode = undefined;
  home = fs.mkdtempSync(path.join(os.tmpdir(), "moldesk-cli-tools-"));
  previousHome = process.env["MOLDESK_HOME"];
  process.env["MOLDESK_HOME"] = home;
});
afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  if (previousHome === undefined) delete process.env["MOLDESK_HOME"];
  else process.env["MOLDESK_HOME"] = previousHome;
  fs.rmSync(home, { recursive: true, force: true });
});

async function run(...args: string[]) {
  const program = new Command();
  program.exitOverride();
  registerToolsCommand(program);
  await program.parseAsync(["tools", ...args], { from: "user" });
}

describe("moldesk tools", () => {
  it("prints exactly one JSON document and exits nonzero for a malformed mmCIF", () => {
    const bad = path.join(home, "malformed.cif");
    fs.writeFileSync(bad, "not a molecule\n");
    const entry = path.resolve(import.meta.dirname, "../index.ts");
    const r = spawnSync(
      process.execPath,
      ["--import", "tsx", entry, "tools", "run", "moldesk/import-structure@1", "--output", path.join(home, "o"), "--json", "--input", `file=${bad}`],
      { encoding: "utf8", env: { ...process.env, MOLDESK_HOME: home }, cwd: path.resolve(import.meta.dirname, "../..") },
    );
    expect(r.status).not.toBe(0);
    const doc = JSON.parse(r.stdout) as { status: string; code: string; details: { causeCode: string } };
    expect(doc).toMatchObject({ status: "error", code: "TOOL_EXECUTION_FAILED" });
    expect(doc.details.causeCode).toBe("STRUCTURE_PARSE_FAILED");
  }, 60_000);

  it("lists all 22 tools as JSON without resolving any dependency", async () => {
    await run("list", "--json");
    const doc = JSON.parse(out[0]!) as { kind: string; tools: Array<{ id: string; dependencies: string[]; effects: { network: string } }> };
    expect(doc.kind).toBe("moldesk.tool-catalog");
    expect(doc.tools).toHaveLength(22);
    expect(doc.tools.find((t) => t.id === "moldesk/structure-png@1")!.dependencies).toEqual(["chromium", "viewer-bundle"]);
    expect(doc.tools.find((t) => t.id === "moldesk/fetch-pdb@1")!.effects.network).toBe("public-read");
  });

  it("describes one tool with its contract and report schema, and rejects unknown ones", async () => {
    await run("describe", "moldesk/metric-radius-of-gyration@1", "--json");
    const doc = JSON.parse(out[0]!) as { contract: { id: string }; reportDataSchema: unknown; implementationVersion: string };
    expect(doc.contract.id).toBe("moldesk/metric-radius-of-gyration@1");
    expect(doc.reportDataSchema).toBeDefined();
    out.length = 0;
    await run("describe", "moldesk/none@1", "--json");
    expect(JSON.parse(out[0]!)).toMatchObject({ status: "error", code: "UNKNOWN_TOOL_OPERATION" });
    expect(process.exitCode).toBe(2);
  });

  it("runs a tool and prints one valid moldesk.tool-run envelope", async () => {
    await run("run", "moldesk/metric-radius-of-gyration@1", "--input", `structure=${CRN}`, "--output", path.join(home, "run-a"), "--json");
    const envelope = validateEnvelope(JSON.parse(out[0]!), "moldesk.tool-run");
    expect((envelope.result as { outputs: Record<string, unknown[]> }).outputs["report"]).toHaveLength(1);
  });

  it("reports structured errors for bad pairs, unknown inputs and a missing external dependency", async () => {
    expect(() => parsePairs(["noequals"], "--input")).toThrow(/Invalid --input/);
    expect(() => parsePairs(["a=1", "a=2"], "--param")).toThrow(/more than once/);
    await run("run", "moldesk/metric-radius-of-gyration@1", "--input", `nope=${CRN}`, "--json");
    expect(JSON.parse(out[0]!)).toMatchObject({ status: "error", code: "INVALID_TOOL_INPUT" });
    out.length = 0;
    await run("run", "moldesk/structure-compare@1", "--input", `a=${CRN}`, "--input", `b=${CRN}`, "--json");
    expect(JSON.parse(out[0]!)).toMatchObject({ status: "error", code: "TOOL_DEPENDENCY_MISSING" });
  });
});
