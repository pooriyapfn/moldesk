import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getMoldeskPaths } from "@moldesk/runtime";
import { createToolReport, serializeToolReport } from "./tool-report.js";
import { defineTool, type ToolExecutionContext } from "./tool-definition.js";
import { createToolRegistry } from "./tool-registry.js";
import { runToolOperation } from "./run-tool.js";
import { tempDir, writeManaged } from "./tool-testkit.js";
import { REPORT_OUTPUT, toolContract } from "./tools/shared.js";

const ID = "acme/reporting@1";
const DATA_SCHEMA = { type: "object", additionalProperties: false, required: ["value"], properties: { value: { type: "number" } } };
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const contract = toolContract({
  id: ID,
  summary: "Writes only a report.",
  handler: "reporting",
  inputs: [{ name: "data", value: { kind: "file", semantic: "json", formats: [".json"] }, required: true }],
  outputs: [REPORT_OUTPUT],
});

function validReport(data: unknown = { value: 1 }): Record<string, unknown> {
  return createToolReport({
    operationId: ID,
    implementationVersion: "1.0.0",
    inputs: {},
    parameters: {},
    dependencies: [],
    data: data as never,
    warnings: [],
  }) as unknown as Record<string, unknown>;
}

async function run(report: (context: ToolExecutionContext) => string, withSchema = true) {
  const definition = defineTool({
    contract,
    implementationVersion: "1.0.0",
    ...(withSchema ? { reportDataSchema: DATA_SCHEMA } : {}),
    execute: async (context) => {
      await context.workspace.writeFile("report.json", report(context));
      return { outputs: { report: [{ path: "report.json" }] } };
    },
  });
  const registry = createToolRegistry({ definitions: [definition], dependencies: [] });
  const root = tempDir();
  dirs.push(root);
  const data = writeManaged(path.join(root, "inputs"), "data.json", "{}");
  return runToolOperation(ID, { data }, { workspace: { root, directory: path.join(root, "run") }, paths: getMoldeskPaths() }, { registry });
}

describe("runToolOperation enforces the full ToolReport envelope for tools declaring a report schema", () => {
  it("accepts a complete envelope with valid data", async () => {
    const result = await run(() => serializeToolReport(validReport() as never, DATA_SCHEMA));
    expect(result.outputs["report"]).toHaveLength(1);
  });

  it.each([
    ["a missing kind", () => { const r = validReport(); delete r["kind"]; return r; }],
    ["an incorrect kind", () => ({ ...validReport(), kind: "moldesk.something-else" })],
    ["a malformed envelope (missing fields)", () => ({ kind: "moldesk.tool-report", data: { value: 1 } })],
    ["a malformed envelope (extra field)", () => ({ ...validReport(), surprise: true })],
    ["a malformed envelope (bad input hash)", () => ({ ...validReport(), inputs: { data: { sha256: "xyz", sizeBytes: 1 } } })],
    ["invalid data", () => validReport({ value: "not a number" })],
    ["extra data fields", () => validReport({ value: 1, extra: 2 })],
  ])("rejects %s with TOOL_OUTPUT_INVALID", async (_name, make) => {
    await expect(run(() => JSON.stringify(make()))).rejects.toMatchObject({ code: "TOOL_OUTPUT_INVALID" });
  });

  it("rejects a report that is not an object or not JSON", async () => {
    await expect(run(() => "[]")).rejects.toMatchObject({ code: "TOOL_OUTPUT_INVALID" });
    await expect(run(() => "not json")).rejects.toMatchObject({ code: "TOOL_OUTPUT_INVALID" });
  });

  it("keeps the historical format for a definition without a report schema (legacy)", async () => {
    const result = await run(() => JSON.stringify({ legacy: true, anything: ["goes"] }), false);
    expect(result.outputs["report"]).toHaveLength(1);
  });
});
