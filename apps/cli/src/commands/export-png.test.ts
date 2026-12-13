import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { registerExportCommand } from "./export-png.js";

const CRN = path.resolve(import.meta.dirname, "../../../../packages/visualizer/test/fixtures/1CRN.pdb");
const BROWSER = [process.env["MOLDESK_CHROMIUM_PATH"], "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"]
  .filter((c): c is string => typeof c === "string" && path.isAbsolute(c))
  .find((c) => fs.existsSync(c));

let out: string[];
let dir: string;
beforeEach(() => {
  out = [];
  vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  process.exitCode = undefined;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "moldesk-cli-png-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

async function run(...args: string[]) {
  const program = new Command();
  program.exitOverride();
  registerExportCommand(program);
  await program.parseAsync(["export", "png", ...args], { from: "user" });
}

describe("moldesk export png", () => {
  it("rejects invalid sizes and representations with INVALID_PNG_ARGS before launching anything", async () => {
    const previous = process.env["MOLDESK_CHROMIUM_PATH"];
    process.env["MOLDESK_CHROMIUM_PATH"] = process.execPath; // an existing absolute executable; never launched for bad args
    try {
      await run(CRN, "--output", path.join(dir, "a.png"), "--width", "10", "--json");
      expect(JSON.parse(out[0]!)).toMatchObject({ status: "error", code: "INVALID_PNG_ARGS" });
      out.length = 0;
      await run(CRN, "--output", path.join(dir, "a.png"), "--representation", "blob", "--json");
      expect(JSON.parse(out[0]!)).toMatchObject({ status: "error", code: "INVALID_PNG_ARGS" });
      expect(fs.existsSync(path.join(dir, "a.png"))).toBe(false);
    } finally {
      if (previous === undefined) delete process.env["MOLDESK_CHROMIUM_PATH"];
      else process.env["MOLDESK_CHROMIUM_PATH"] = previous;
    }
  });

  it("reports a structured missing-browser error and writes nothing", async () => {
    const previous = process.env["MOLDESK_CHROMIUM_PATH"];
    process.env["MOLDESK_CHROMIUM_PATH"] = path.join(dir, "no-browser");
    try {
      await run(CRN, "--output", path.join(dir, "b.png"), "--json");
      expect(JSON.parse(out[0]!)).toMatchObject({ status: "error", code: "TOOL_DEPENDENCY_MISSING" });
      expect(fs.existsSync(path.join(dir, "b.png"))).toBe(false);
    } finally {
      if (previous === undefined) delete process.env["MOLDESK_CHROMIUM_PATH"];
      else process.env["MOLDESK_CHROMIUM_PATH"] = previous;
    }
  });

  it.skipIf(BROWSER === undefined)("renders a real PNG with a local browser and refuses to overwrite it", async () => {
    const file = path.join(dir, "c.png");
    await run(CRN, "--output", file, "--width", "256", "--height", "192", "--json");
    const doc = JSON.parse(out[0]!) as { output: { width: number; height: number; sha256: string }; renderer: { browserVersion: string } };
    expect([doc.output.width, doc.output.height]).toEqual([256, 192]);
    expect(fs.readFileSync(file).readUInt32BE(16)).toBe(256);
    out.length = 0;
    await run(CRN, "--output", file, "--json");
    expect(JSON.parse(out[0]!)).toMatchObject({ status: "error", code: "OUTPUT_EXISTS" });
  }, 240_000);
});
