import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getMoldeskPaths } from "@moldesk/runtime";
import { installFakeModel } from "../testSupport/operation-fixture.js";
import { planWorkflow, type WorkflowPlanV2 } from "./compiler.js";
import { createWorkflowOperationCatalog } from "./operations.js";
import { MOLSTAR_VERSION } from "../analysis/molstar-model.js";
import { VERSION } from "../version.js";
import {
  computeWorkflowPlanIdV2,
  parseStoredWorkflowPlan,
  verifyWorkflowPlanBindings,
  workflowPlanBindingDrift,
} from "./plan-compatibility.js";

const FIXTURES = path.join(import.meta.dirname, "fixtures");
const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");
const PDB = path.join(REPO_ROOT, "packages/visualizer/test/fixtures/1CRN.pdb");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function v2Plan(): Promise<WorkflowPlanV2> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "moldesk-compat-")));
  dirs.push(dir);
  const paths = getMoldeskPaths({ MOLDESK_HOME: dir });
  installFakeModel(paths, "proteinmpnn");
  const source = `apiVersion: moldesk.ai/v1alpha2
kind: Workflow
metadata:
  name: native
  version: "1"
spec:
  inputs:
    backbone:
      value:
        kind: file
        semantic: structure
        formats: [.pdb]
  execution:
    backend: local
  steps:
    - id: design
      uses: moldesk/model/proteinmpnn@1
      with:
        input: \${inputs.backbone}
`;
  const result = await planWorkflow(source, { inputs: { backbone: PDB }, paths });
  return result.plan as WorkflowPlanV2;
}

describe("stored plan compatibility", () => {
  it("reads the frozen shape-1 fixture unchanged, without recomputing its ID", () => {
    const text = fs.readFileSync(path.join(FIXTURES, "legacy-plan-v1.json"), "utf8");
    const plan = parseStoredWorkflowPlan(text);
    expect(plan.schemaVersion).toBe(1);
    expect(plan.planId).toBe("ac51015f43ee4949ea9e01583c54cd19c8226b2d985330803523ddd86ab1c283");
    expect(JSON.parse(JSON.stringify(plan))).toEqual(JSON.parse(text));
    expect(workflowPlanBindingDrift(plan)).toEqual([]);
  });

  it("keeps the frozen legacy attempt payload shape (no fingerprints required)", () => {
    const payload = JSON.parse(fs.readFileSync(path.join(FIXTURES, "legacy-attempt-outputs-v1.json"), "utf8"));
    expect(payload.fingerprints).toBeUndefined();
    expect(payload.outputs.structure.type).toBe("protein_structure");
  });

  it("rejects malformed and unsupported plans with stable codes", () => {
    expect(() => parseStoredWorkflowPlan("{")).toThrowError(expect.objectContaining({ code: "WORKFLOW_PLAN_INVALID" }));
    expect(() => parseStoredWorkflowPlan(JSON.stringify({ schemaVersion: 9 }))).toThrowError(
      expect.objectContaining({ code: "WORKFLOW_PLAN_VERSION_UNSUPPORTED" }),
    );
    const legacy = JSON.parse(fs.readFileSync(path.join(FIXTURES, "legacy-plan-v1.json"), "utf8"));
    legacy.steps[0].id = "../x";
    expect(() => parseStoredWorkflowPlan(JSON.stringify(legacy))).toThrowError(expect.objectContaining({ code: "WORKFLOW_PLAN_INVALID" }));
    const proto = JSON.stringify({ schemaVersion: 1 }).replace("}", ',"__proto__":{}}');
    expect(() => parseStoredWorkflowPlan(proto)).toThrow();
  });

  it("accepts an untouched shape-2 plan and rejects cross-field tampering", async () => {
    const plan = await v2Plan();
    expect(parseStoredWorkflowPlan(JSON.stringify(plan)).planId).toBe(plan.planId);
    const tamper = (edit: (p: WorkflowPlanV2) => void) => {
      const copy = JSON.parse(JSON.stringify(plan)) as WorkflowPlanV2;
      edit(copy);
      return () => parseStoredWorkflowPlan(JSON.stringify(copy));
    };
    const bad = expect.objectContaining({ code: "WORKFLOW_PLAN_INVALID" });
    expect(tamper((p) => (p.steps[0]!.operationContractFingerprint = "0".repeat(64)))).toThrowError(bad);
    expect(tamper((p) => ((p.steps[0]!.contract as { summary: string }).summary = "changed"))).toThrowError(bad);
    expect(tamper((p) => (p.inputs["backbone"]!.sha256 = "1".repeat(64)))).toThrowError(bad);
    expect(tamper((p) => (p.requirements[0]!.model!.name = "boltz"))).toThrowError(bad);
    expect(tamper((p) => delete p.requirements[0]!.model)).toThrowError(bad);
    expect(tamper((p) => (p.steps[0]!.parameters.supplied = { nope: "1" }))).toThrowError(bad);
    expect(tamper((p) => (p.companions[0]!.stepId = "ghost"))).toThrowError(bad);
    expect(tamper((p) => (p.planId = "2".repeat(64)))).toThrowError(bad);
  });

  it("detects contract, preset and implementation drift against the current catalog", async () => {
    const plan = await v2Plan();
    expect(workflowPlanBindingDrift(plan)).toEqual([]);
    expect(() => verifyWorkflowPlanBindings(plan)).not.toThrow();

    const changed = JSON.parse(JSON.stringify(plan)) as WorkflowPlanV2;
    changed.steps[0]!.operationContractFingerprint = "f".repeat(64);
    expect(() => verifyWorkflowPlanBindings(changed)).toThrowError(
      expect.objectContaining({ code: "WORKFLOW_OPERATION_CONTRACT_MISMATCH" }),
    );
    const older = JSON.parse(JSON.stringify(plan)) as WorkflowPlanV2;
    older.steps[0]!.implementation = { name: "moldesk-core", version: "0.0.0-old", analysis: MOLSTAR_VERSION };
    expect(workflowPlanBindingDrift(older)[0]?.reason).toContain("implementation");

    // A catalog that lacks the operation reports it rather than falling back to the bundled one.
    const empty = createWorkflowOperationCatalog({
      registry: { list: () => [], get: () => undefined, forModel: () => undefined },
      adapters: {},
    });
    expect(workflowPlanBindingDrift(plan, empty)[0]?.reason).toContain("no longer available");
  });

  it("compares the complete implementation identity", async () => {
    const plan = await v2Plan();
    expect(plan.steps[0]!.implementation).toEqual({ name: "moldesk-core", version: VERSION, analysis: MOLSTAR_VERSION });
    const drifted = (edit: (identity: { name: string; version: string; analysis: string }) => void) => {
      const copy = JSON.parse(JSON.stringify(plan)) as WorkflowPlanV2;
      edit(copy.steps[0]!.implementation as { name: string; version: string; analysis: string });
      return copy;
    };
    expect(workflowPlanBindingDrift(plan)).toEqual([]);
    expect(workflowPlanBindingDrift(drifted((i) => (i.version = "0.0.0-old")))[0]?.reason).toContain("core implementation version");
    expect(workflowPlanBindingDrift(drifted((i) => (i.analysis = "0.0.1")))[0]?.reason).toContain("Mol*");
    expect(workflowPlanBindingDrift(drifted((i) => (i.name = "other")))[0]?.reason).toContain("identity");
    expect(() => verifyWorkflowPlanBindings(drifted((i) => (i.analysis = "0.0.1"))))
      .toThrowError(expect.objectContaining({ code: "WORKFLOW_OPERATION_CONTRACT_MISMATCH" }));
  });

  it("requires a complete, well-formed implementation identity when reading a stored plan", async () => {
    const plan = await v2Plan();
    const bad = expect.objectContaining({ code: "WORKFLOW_PLAN_INVALID" });
    const read = (edit: (p: WorkflowPlanV2) => void) => () => {
      const copy = JSON.parse(JSON.stringify(plan)) as WorkflowPlanV2;
      edit(copy);
      rehash(copy);
      return parseStoredWorkflowPlan(JSON.stringify(copy));
    };
    expect(read(() => {})).not.toThrow();
    expect(read((p) => delete p.steps[0]!.implementation)).toThrowError(bad);
    expect(read((p) => delete (p.steps[0]!.implementation as { analysis?: string }).analysis)).toThrowError(bad);
    expect(read((p) => delete (p.steps[0]!.implementation as { name?: string }).name)).toThrowError(bad);
    expect(read((p) => ((p.steps[0]!.implementation as unknown as { version: number }).version = 3))).toThrowError(bad);
    expect(read((p) => ((p.steps[0] as unknown as { implementation: string }).implementation = "x"))).toThrowError(bad);
  });
});

/** Recompute the canonical plan ID so a hash mismatch cannot hide a missing semantic check. */
function rehash(plan: WorkflowPlanV2): void {
  const { planId: _planId, diagnostics: _diagnostics, ...body } = plan;
  plan.planId = computeWorkflowPlanIdV2(body);
}

/** A two-step plan whose second step is a clone of the first, so edits can break one rule at a time. */
async function twoStepPlan(): Promise<WorkflowPlanV2> {
  const plan = await v2Plan();
  const first = plan.steps[0]!;
  const second = JSON.parse(JSON.stringify(first)) as (typeof plan.steps)[number];
  second.id = "second";
  second.needs = [];
  plan.steps.push(second);
  plan.requirements.push({ ...JSON.parse(JSON.stringify(plan.requirements[0])), stepId: "second" });
  plan.companions.push({ ...JSON.parse(JSON.stringify(plan.companions[0])), stepId: "second" });
  rehash(plan);
  return plan;
}

describe("stored shape-2 semantic validation (plan ID recomputed after each edit)", () => {
  const bad = (fragment: string) => expect.objectContaining({ code: "WORKFLOW_PLAN_INVALID", message: expect.stringContaining(fragment) });
  const attempt = (plan: WorkflowPlanV2, edit: (p: WorkflowPlanV2) => void) => () => {
    const copy = JSON.parse(JSON.stringify(plan)) as WorkflowPlanV2;
    edit(copy);
    rehash(copy);
    return parseStoredWorkflowPlan(JSON.stringify(copy));
  };

  it("accepts the unmodified plans, even after a rehash", async () => {
    expect(attempt(await v2Plan(), () => {})).not.toThrow();
    expect(attempt(await twoStepPlan(), () => {})).not.toThrow();
  });

  it("rejects bindings that disagree with the contract", async () => {
    const plan = await v2Plan();
    expect(attempt(plan, (p) => (p.steps[0]!.bindings[0]!.input = "ghost"))).toThrowError(bad("undeclared input"));
    expect(attempt(plan, (p) => p.steps[0]!.bindings.splice(0, 1))).toThrowError(bad("required input"));
    expect(attempt(plan, (p) => p.steps[0]!.bindings.push(JSON.parse(JSON.stringify(p.steps[0]!.bindings[0]))))).toThrowError(bad("more than once"));
    expect(attempt(plan, (p) => ((p.steps[0]!.bindings[0]!.source as { kind: string }).kind = "banana"))).toThrowError(bad("source.kind"));
    expect(attempt(plan, (p) => ((p.steps[0]!.bindings[0]!.source as { name: string }).name = "nope"))).toThrowError(bad("unknown workflow input"));
    expect(attempt(plan, (p) => ((p.steps[0] as unknown as { bindings: unknown }).bindings = "x"))).toThrowError(bad("bindings must be an array"));
  });

  it("rejects deleted or altered outputs, ports, mode and operation version", async () => {
    const plan = await v2Plan();
    expect(attempt(plan, (p) => p.steps[0]!.outputs.splice(0, 1))).toThrowError(bad("outputs disagree"));
    expect(attempt(plan, (p) => (p.steps[0]!.outputs[0]!.minItems = 5))).toThrowError(bad("outputs disagree"));
    expect(attempt(plan, (p) => (p.steps[0]!.ports.inputs[0]!.required = false))).toThrowError(bad("ports disagree"));
    expect(attempt(plan, (p) => (p.steps[0]!.mode = "tool"))).toThrowError(bad("mode"));
    expect(attempt(plan, (p) => (p.steps[0]!.operationVersion = 2))).toThrowError(bad("operation version"));
  });

  it("rejects invalid, nonstring, unknown and inconsistent parameters", async () => {
    const plan = await v2Plan();
    expect(attempt(plan, (p) => (p.steps[0]!.parameters.supplied = { num_seq_per_target: "many" }))).toThrowError(bad("invalid parameters"));
    expect(attempt(plan, (p) => (p.steps[0]!.parameters.supplied = { num_seq_per_target: 3 as unknown as string }))).toThrowError(bad("invalid parameters"));
    expect(attempt(plan, (p) => (p.steps[0]!.parameters.supplied = { nope: "1" }))).toThrowError(bad("invalid parameters"));
    expect(attempt(plan, (p) => (p.steps[0]!.parameters.staticValues = { num_seq_per_target: 99 }))).toThrowError(bad("static parameter"));
    expect(attempt(plan, (p) => (p.steps[0]!.parameters.deferred = ["seed"]))).toThrowError(bad("deferred parameters"));
  });

  it("rejects incompatible producers and undeclared dependencies", async () => {
    const plan = await twoStepPlan();
    const wire = (p: WorkflowPlanV2, needs: string[]): void => {
      const second = p.steps[1]!;
      const producer = p.steps[0]!.outputs[0]!;
      second.bindings[0] = { input: "input", value: producer.value, source: { kind: "step", stepId: p.steps[0]!.id, output: producer.name } };
      second.needs = needs;
      p.edges = needs.map((from) => ({ from, to: second.id }));
    };
    expect(attempt(plan, (p) => wire(p, [p.steps[0]!.id]))).toThrowError(bad("not assignable"));
    expect(attempt(plan, (p) => wire(p, []))).toThrowError(bad("without listing it in needs"));
    expect(attempt(plan, (p) => {
      wire(p, [p.steps[0]!.id]);
      p.steps[1]!.bindings[0]!.source = { kind: "step", stepId: p.steps[0]!.id, output: "missing" };
    })).toThrowError(bad("unknown output"));
    expect(attempt(plan, (p) => {
      wire(p, [p.steps[0]!.id]);
      p.steps[1]!.bindings[0]!.value = { kind: "value", semantic: "protein_sequence" };
    })).toThrowError(bad("descriptor"));
  });

  it("rejects dependency, edge and ordering inconsistencies", async () => {
    const plan = await twoStepPlan();
    expect(attempt(plan, (p) => (p.steps[1]!.needs = ["ghost"]))).toThrowError(bad("unknown step"));
    expect(attempt(plan, (p) => (p.steps[1]!.needs = ["second"]))).toThrowError(bad("itself"));
    expect(attempt(plan, (p) => (p.steps[1]!.needs = [p.steps[0]!.id, p.steps[0]!.id]))).toThrowError(bad("more than once"));
    expect(attempt(plan, (p) => (p.steps[1]!.needs = [p.steps[0]!.id]))).toThrowError(bad("edges disagree"));
    expect(attempt(plan, (p) => {
      p.steps[1]!.needs = [p.steps[0]!.id];
      p.edges = [{ from: p.steps[0]!.id, to: "second" }, { from: p.steps[0]!.id, to: "second" }];
    })).toThrowError(bad("duplicated"));
    expect(attempt(plan, (p) => {
      p.steps[1]!.needs = [p.steps[0]!.id];
      p.steps[0]!.needs = ["second"];
      p.edges = [{ from: p.steps[0]!.id, to: "second" }, { from: "second", to: p.steps[0]!.id }];
    })).toThrowError(bad("ordered before"));
    expect(attempt(plan, (p) => {
      p.steps[0]!.needs = ["second"];
      p.edges = [{ from: "second", to: p.steps[0]!.id }];
    })).toThrowError(bad("ordered before"));
  });

  it("rejects inconsistent installation requirements", async () => {
    const plan = await twoStepPlan();
    expect(attempt(plan, (p) => (p.requirements[0]!.model!.name = "boltz"))).toThrowError(bad("disagrees with its contract"));
    expect(attempt(plan, (p) => (p.requirements[0]!.model!.modelVersion = "9.9.9"))).toThrowError(bad("disagrees with its contract"));
    expect(attempt(plan, (p) => delete p.requirements[0]!.model)).toThrowError(bad("model"));
    expect(attempt(plan, (p) => (p.requirements[0]!.operationVersion = 7))).toThrowError(bad("operation version"));
    expect(attempt(plan, (p) => (p.requirements[0]!.backend = "cloud" as "local"))).toThrowError(bad("backend"));
    expect(attempt(plan, (p) => p.requirements.push(JSON.parse(JSON.stringify(p.requirements[0]))))).toThrowError(bad("more than one requirement"));
    expect(attempt(plan, (p) => p.requirements.splice(1, 1))).toThrowError(bad("no requirement entry"));
  });

  it("rejects missing, duplicate and inconsistent companion inventories", async () => {
    const plan = await twoStepPlan();
    expect(attempt(plan, (p) => p.companions.splice(0, 1))).toThrowError(bad("missing its companion inventory"));
    expect(attempt(plan, (p) => p.companions.push(JSON.parse(JSON.stringify(p.companions[0]))))).toThrowError(bad("more than one companion inventory"));
    expect(attempt(plan, (p) => (p.companions[0]!.port = "other"))).toThrowError(bad("primary input"));
    expect(attempt(plan, (p) => (p.companions[0]!.discovery = "adapter-hook"))).toThrowError(bad("discovery disagrees"));
    expect(attempt(plan, (p) => p.companions[0]!.files.push({ id: "x", declaredSourcePath: "x", sourcePath: "/x", fileName: "x", sha256: "a".repeat(64), sizeBytes: 1 }))).toThrowError(bad("has none"));
  });
});
