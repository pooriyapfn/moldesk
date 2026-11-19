import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getMoldeskPaths } from "@moldesk/runtime";
import { approveWorkflowPlan, type WorkflowApprovalSummary } from "./approval.js";
import { planWorkflow } from "./compiler.js";
import { storeWorkflowPlan, WorkflowStore } from "./store.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");
const FIXTURE = path.join(REPO_ROOT, "packages/visualizer/test/fixtures/1CRN.pdb");
const temporaries: string[] = [];

afterEach(() => {
  for (const dir of temporaries.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function storedPlan() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "moldesk-workflow-approval-"));
  temporaries.push(home);
  const paths = getMoldeskPaths({ MOLDESK_HOME: home });
  const source = fs.readFileSync(path.join(REPO_ROOT, "examples/workflows/structure-analysis.yaml"), "utf8");
  const planned = await planWorkflow(source, { inputs: { structure: FIXTURE }, paths });
  expect(planned.valid).toBe(true);
  storeWorkflowPlan(source, planned.plan!, { paths });
  return { paths, plan: planned.plan! };
}

function approvalCount(paths: ReturnType<typeof getMoldeskPaths>, approvalId: string): boolean {
  const store = WorkflowStore.open(paths);
  try {
    return store.getApproval(approvalId) !== undefined;
  } finally {
    store.close();
  }
}

describe("approveWorkflowPlan", () => {
  it("refuses without an interactive confirmer and creates nothing", async () => {
    const { paths, plan } = await storedPlan();
    await expect(approveWorkflowPlan(plan.planId, { paths })).rejects.toMatchObject({
      code: "WORKFLOW_APPROVAL_REQUIRES_CONFIRMATION",
    });
  });

  it("refuses when the confirmer declines", async () => {
    const { paths, plan } = await storedPlan();
    const confirm = vi.fn(() => false);
    await expect(approveWorkflowPlan(plan.planId, { paths, confirm })).rejects.toMatchObject({
      code: "WORKFLOW_APPROVAL_DECLINED",
    });
    expect(confirm).toHaveBeenCalledOnce();
  });

  it("refuses an unknown plan before asking anyone", async () => {
    const { paths } = await storedPlan();
    const confirm = vi.fn(() => true);
    await expect(approveWorkflowPlan("0".repeat(64), { paths, confirm })).rejects.toMatchObject({
      code: "WORKFLOW_PLAN_NOT_FOUND",
    });
    expect(confirm).not.toHaveBeenCalled();
  });

  it("creates a one-use approval after the confirmer accepts and shows the summary", async () => {
    const { paths, plan } = await storedPlan();
    const confirm = vi.fn(async (_summary: WorkflowApprovalSummary) => true);
    const result = await approveWorkflowPlan(plan.planId, { paths, confirm });
    expect(result.approval.planId).toBe(plan.planId);
    expect(approvalCount(paths, result.approval.approvalId)).toBe(true);
    const summary = confirm.mock.calls[0]![0];
    expect(summary.planId).toBe(plan.planId);
    expect(summary.backend).toBe("local");
    expect(summary.steps.map((step) => step.id)).toEqual(["import", "analyze"]);
    expect(summary.inputs.map((input) => input.name)).toEqual(["structure"]);
  });
});

describe("approveWorkflowPlan for shape-2 plans", () => {
  it("shows the full inventory, defers dynamic defaults and creates one approval only after confirmation", async () => {
    const { installFakeModel } = await import("../testSupport/operation-fixture.js");
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "moldesk-approval2-")));
    temporaries.push(home);
    const paths = getMoldeskPaths({ MOLDESK_HOME: home });
    installFakeModel(paths, "boltz");
    const source = `apiVersion: moldesk.ai/v1alpha2
kind: Workflow
metadata:
  name: native-boltz
  version: "1"
spec:
  inputs:
    job:
      value:
        kind: file
        semantic: model_input
        formats: [.yaml]
  execution:
    backend: local
  steps:
    - id: fold
      uses: moldesk/model/boltz@1
      with:
        input: \${inputs.job}
      parameters:
        diffusion_samples: "2"
`;
    const jobDir = path.join(home, "work");
    fs.mkdirSync(jobDir);
    const job = path.join(jobDir, "job.yaml");
    fs.writeFileSync(job, "version: 1\nsequences:\n  - protein:\n      id: A\n      sequence: ACDEFGHIKLMNPQRSTVWY\n      msa: empty\n");
    const planned = await planWorkflow(source, { inputs: { job }, paths });
    expect(planned.diagnostics).toEqual([]);
    storeWorkflowPlan(source, planned.plan!, { paths });

    await expect(approveWorkflowPlan(planned.plan!.planId, { paths })).rejects.toMatchObject({
      code: "WORKFLOW_APPROVAL_REQUIRES_CONFIRMATION",
    });
    let seen: WorkflowApprovalSummary | undefined;
    const declined = vi.fn((summary: WorkflowApprovalSummary) => {
      seen = summary;
      return false;
    });
    await expect(approveWorkflowPlan(planned.plan!.planId, { paths, confirm: declined })).rejects.toBeDefined();
    expect(seen?.apiVersion).toBe("moldesk.ai/v1alpha2");
    const operation = seen!.operations![0]!;
    expect(operation.operationContractFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(operation.parameters.supplied).toEqual({ diffusion_samples: "2" });
    expect(operation.parameters.deferred).toEqual(["accelerator", "write_full_pae"]);
    expect(operation.parameters.staticValues).not.toHaveProperty("accelerator");
    expect(operation.outputs.map((o) => o.name)).toContain("structures");
    expect(operation.installation?.name).toBe("boltz");
    expect(seen!.files).toEqual([expect.objectContaining({ role: "primary", id: "job", sizeBytes: expect.any(Number) })]);
  });
});

describe("shape-2 approval summaries: complete inventory without executing hooks", () => {
  it("lists contract identities, parameters, installation identities, collection descriptors and the whole companion inventory, and runs no default hook or random draw", async () => {
    const { installFakeModel } = await import("../testSupport/operation-fixture.js");
    const { adapterCatalog } = await import("@moldesk/adapters");
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "moldesk-approval3-")));
    temporaries.push(home);
    const paths = getMoldeskPaths({ MOLDESK_HOME: home });
    const record = installFakeModel(paths, "diffdock");
    const work = path.join(home, "work");
    fs.mkdirSync(work);
    fs.copyFileSync(FIXTURE, path.join(work, "protein.pdb"));
    fs.writeFileSync(path.join(work, "ligand.sdf"), "ligand\n  MoleculeDesk\n\n  0  0  0  0  0  0  0  0  0  0999 V2000\nM  END\n$$$$\n");
    const job = path.join(work, "job.json");
    fs.writeFileSync(job, JSON.stringify({ proteinPath: "protein.pdb", ligand: { path: "ligand.sdf" } }));
    const source = `apiVersion: moldesk.ai/v1alpha2
kind: Workflow
metadata:
  name: dock
  version: "1"
spec:
  inputs:
    job:
      value:
        kind: file
        semantic: model_input
        formats: [.json]
  execution:
    backend: local
  steps:
    - id: dock
      uses: moldesk/model/diffdock@1
      with:
        input: \${inputs.job}
      parameters:
        samples_per_complex: "3"
`;
    const hooks = Object.values(adapterCatalog)
      .filter((adapter) => adapter.resolveParamDefaults)
      .map((adapter) => vi.spyOn(adapter as { resolveParamDefaults: (...a: unknown[]) => unknown }, "resolveParamDefaults"));
    const planned = await planWorkflow(source, { inputs: { job }, paths });
    expect(planned.diagnostics).toEqual([]);
    storeWorkflowPlan(source, planned.plan!, { paths });
    let seen: WorkflowApprovalSummary | undefined;
    await expect(
      approveWorkflowPlan(planned.plan!.planId, { paths, confirm: (summary) => ((seen = summary), false) }),
    ).rejects.toBeDefined();
    expect(hooks.length).toBeGreaterThan(0);
    for (const hook of hooks) expect(hook).not.toHaveBeenCalled();
    // The only random seed source is RFD4's default hook, which is among the spied hooks.

    const operation = seen!.operations![0]!;
    expect(operation).toMatchObject({ stepId: "dock", uses: "moldesk/model/diffdock@1", mode: "native-model" });
    expect(operation.operationContractFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(operation.parameters.supplied).toEqual({ samples_per_complex: "3" });
    expect(operation.parameters.staticValues).toMatchObject({ samples_per_complex: 3 });
    expect(operation.parameters.deferred).toEqual([]);
    expect(operation.installation).toMatchObject({
      name: "diffdock",
      modelVersion: record.modelVersion,
      adapterVersion: record.adapterVersion,
      installationId: record.installationId,
    });
    expect(operation.outputs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "top_pose", semantic: "ligand_structure", formats: [".sdf"], minItems: 1 }),
        expect.objectContaining({ name: "poses_summary", semantic: "json", formats: [".json"], minItems: 1, maxItems: 1 }),
      ]),
    );
    const files = seen!.files!;
    expect(files.filter((f) => f.role === "primary").map((f) => f.id)).toEqual(["job"]);
    const companions = files.filter((f) => f.role === "companion");
    expect(companions.map((f) => f.id)).toEqual(["ligand", "protein"]);
    for (const file of files) expect(file).toMatchObject({ sha256: expect.stringMatching(/^[0-9a-f]{64}$/), sizeBytes: expect.any(Number) });
    expect(companions[1]).toMatchObject({ declaredSourcePath: "protein.pdb", stepId: "dock" });
  });
});
