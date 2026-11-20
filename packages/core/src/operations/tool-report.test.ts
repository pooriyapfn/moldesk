import { describe, expect, it } from "vitest";
import { compileReportDataSchema, createToolReport, serializeToolReport, validateReportDataSchema, validateToolReport } from "./tool-report.js";

const sha = "a".repeat(64);
function report(data: unknown = { n: 1 }) {
  return createToolReport({
    operationId: "acme/t@1",
    implementationVersion: "1.0.0",
    inputs: { structure: { sha256: sha, sizeBytes: 3, format: "pdb" } },
    parameters: { b: 2, a: "x" },
    dependencies: [],
    data: data as never,
    warnings: [],
  });
}

describe("tool report", () => {
  it("serializes deterministically with canonical key order", () => {
    const text = serializeToolReport(report());
    expect(serializeToolReport(report())).toBe(text);
    expect(text.indexOf('"a"')).toBeLessThan(text.indexOf('"b"'));
    expect(JSON.parse(text).kind).toBe("moldesk.tool-report");
  });

  it("rejects envelope violations", () => {
    expect(validateToolReport({ ...report(), kind: "other" }).length).toBeGreaterThan(0);
    expect(validateToolReport({ ...report(), inputs: { s: { sha256: "bad", sizeBytes: 1 } } }).length).toBeGreaterThan(0);
  });

  it("validates tool data against the tool schema", () => {
    const schema = { type: "object", required: ["n"], properties: { n: { type: "integer" } }, additionalProperties: false };
    expect(validateToolReport(report(), schema)).toEqual([]);
    expect(validateToolReport(report({ n: "x" }), schema).length).toBeGreaterThan(0);
    expect(() => serializeToolReport(report({ extra: 1 }), schema)).toThrow(/invalid/i);
    expect(compileReportDataSchema(schema)({ n: 1 })).toEqual([]);
  });

  it("flags schemas that do not compile", () => {
    expect(validateReportDataSchema({ type: "bogus" }).length).toBeGreaterThan(0);
    expect(validateReportDataSchema([])).toHaveLength(1);
    expect(validateReportDataSchema({ type: "object" })).toEqual([]);
  });
});
