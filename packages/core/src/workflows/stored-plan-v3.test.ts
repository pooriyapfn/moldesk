import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../operations/tool-testkit.js";
import { planWorkflow, type WorkflowPlan } from "./compiler.js";
import { computeWorkflowPlanIdV2, parseStoredWorkflowPlan } from "./plan-compatibility.js";

const PDB = path.resolve(import.meta.dirname, "../../../visualizer/test/fixtures/1CRN.pdb");
const YAML = `apiVersion: moldesk.ai/v1alpha2
kind: Workflow
metadata:
  name: tools
  version: "1"
spec:
  inputs:
    structure:
      value:
        kind: file
        semantic: structure
        formats: [.pdb, .cif]
  execution:
    backend: local
  steps:
    - id: import
      uses: moldesk/import-structure@1
      with:
        file: \${inputs.structure}
`;

async function plan(): Promise<Record<string, any>> {
  const home = tempDir();
  const result = await planWorkflow(YAML, { inputs: { structure: PDB }, paths: { home } as never });
  fs.rmSync(home, { recursive: true, force: true });
  expect(result.valid, JSON.stringify(result.diagnostics)).toBe(true);
  return JSON.parse(JSON.stringify(result.plan)) as Record<string, any>;
}

/** Re-sign a tampered body so only semantic validation (never the hash) can reject it. */
function resign(body: Record<string, any>): string {
  const { planId: _p, diagnostics: _d, ...rest } = body;
  return JSON.stringify({ ...body, planId: computeWorkflowPlanIdV2(rest as never) });
}

describe("stored shape-3 plans", () => {
  it("round-trips a fresh plan", async () => {
    const body = await plan();
    expect(body["schemaVersion"]).toBe(3);
    expect((parseStoredWorkflowPlan(JSON.stringify(body)) as WorkflowPlan).schemaVersion).toBe(3);
    expect(body["steps"][0].tool.timeoutMs).toBe(120000);
  });

  it("rejects missing, extra or inconsistent tool metadata even with a valid plan hash", async () => {
    const mutations: Array<[string, (b: Record<string, any>) => void, RegExp]> = [
      ["missing tool", (b) => delete b["steps"][0].tool, /tool/],
      ["bad contract hash", (b) => (b["steps"][0].tool.identity.contractSha256 = "0".repeat(64)), /contract hash/],
      ["bad definition hash", (b) => (b["steps"][0].tool.definitionSha256 = "0".repeat(64)), /definition hash/],
      ["bad version", (b) => (b["steps"][0].tool.identity.implementationVersion = "1.0.1"), /definition hash/],
      ["effects", (b) => (b["steps"][0].tool.identity.effects.network = "public-read"), /effects/],
      ["params", (b) => (b["steps"][0].tool.effectiveParameters = { x: 1 }), /effective parameters/],
      ["timeout low", (b) => (b["steps"][0].tool.timeoutMs = 5), /timeout/],
      ["timeout high", (b) => (b["steps"][0].tool.timeoutMs = 3_600_001), /timeout/],
      ["unknown field", (b) => (b["steps"][0].tool.extra = 1), /unexpected field/],
      ["undeclared dependency", (b) => b["steps"][0].tool.identity.dependencies.push({ id: "x", kind: "bundle", version: "1", fingerprint: "0".repeat(64), files: [] }), /not a declared dependency/],
    ];
    for (const [name, mutate, expected] of mutations) {
      const body = await plan();
      mutate(body);
      expect(() => parseStoredWorkflowPlan(resign(body)), name).toThrowError(expected);
    }
  });

  it("rejects a plan whose hash no longer matches and shape-2 plans carrying tool metadata", async () => {
    const body = await plan();
    body["steps"][0].tool.timeoutMs = 90000;
    expect(() => parseStoredWorkflowPlan(JSON.stringify(body))).toThrowError(/plan ID/);
    const downgraded = await plan();
    downgraded["schemaVersion"] = 2;
    expect(() => parseStoredWorkflowPlan(resign(downgraded))).toThrowError(/tool metadata/);
  });
});
