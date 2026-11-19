import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { adapterCatalog, getAdapter } from "@moldesk/adapters";
import { listAvailableModels } from "@moldesk/registry";
import { getMoldeskPaths } from "@moldesk/runtime";
import { installFakeModel } from "../testSupport/operation-fixture.js";
import { createOperationRegistry } from "../operations/registry.js";
import { planWorkflow } from "./compiler.js";
import { createWorkflowOperationCatalog } from "./operations.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");
const PDB = path.join(REPO_ROOT, "packages/visualizer/test/fixtures/1CRN.pdb");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function temp(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "moldesk-plan2-")));
  dirs.push(dir);
  return dir;
}
function home() {
  const dir = temp();
  return getMoldeskPaths({ MOLDESK_HOME: dir });
}

const wf = (inputBlock: string, step: string) => `apiVersion: moldesk.ai/v1alpha2
kind: Workflow
metadata:
  name: native
  version: "1"
spec:
  inputs:
${inputBlock}
  execution:
    backend: local
    cache: true
    max_parallel: 1
  steps:
${step}
`;
const MPNN = wf(
  `    backbone:
      value:
        kind: file
        semantic: structure
        formats: [.pdb]
        containsProtein: true`,
  `    - id: design
      uses: moldesk/model/proteinmpnn@1
      with:
        input: \${inputs.backbone}
      parameters:
        num_seq_per_target: "2"`,
);

describe("planWorkflow for moldesk.ai/v1alpha2", () => {
  it("plans native ProteinMPNN with a contract snapshot, shape 2 and a stable plan ID", async () => {
    const paths = home();
    installFakeModel(paths, "proteinmpnn");
    const a = await planWorkflow(MPNN, { inputs: { backbone: PDB }, paths });
    expect(a.diagnostics).toEqual([]);
    const plan = a.plan!;
    expect(plan.schemaVersion).toBe(2);
    if (plan.schemaVersion !== 2) throw new Error("unreachable");
    expect(plan.apiVersion).toBe("moldesk.ai/v1alpha2");
    expect(plan.steps[0]!.operationContractFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(plan.steps[0]!.parameters.supplied).toEqual({ num_seq_per_target: "2" });
    expect(plan.requirements[0]!.model?.name).toBe("proteinmpnn");
    expect(plan.inputs["backbone"]).toMatchObject({ extension: ".pdb", fileName: "1CRN.pdb" });
    expect(plan.companions).toEqual([{ stepId: "design", port: "input", discovery: "none", files: [] }]);
    expect(JSON.parse(JSON.stringify(plan))).toEqual(plan);
    const b = await planWorkflow(MPNN, { inputs: { backbone: PDB }, paths });
    expect(b.plan!.planId).toBe(plan.planId);
    const changed = await planWorkflow(MPNN.replace('"2"', '"3"'), { inputs: { backbone: PDB }, paths });
    expect(changed.plan!.planId).not.toBe(plan.planId);
  });

  it("does not install, run hooks beyond validateInput, or resolve defaults while planning", async () => {
    const paths = home();
    installFakeModel(paths, "proteinmpnn");
    const adapter = getAdapter("proteinmpnn")!;
    const command = vi.spyOn(adapter, "command");
    const result = await planWorkflow(MPNN, { inputs: { backbone: PDB }, paths });
    expect(result.valid).toBe(true);
    expect(command).not.toHaveBeenCalled();
    command.mockRestore();
  });

  it("reports a missing installation and a wrong file extension", async () => {
    const paths = home();
    const missing = await planWorkflow(MPNN, { inputs: { backbone: PDB }, paths });
    expect(missing.diagnostics.map((d) => d.code)).toContain("WORKFLOW_MODEL_NOT_INSTALLED");
    installFakeModel(paths, "proteinmpnn");
    const dir = temp();
    const wrong = path.join(dir, "a.cif");
    fs.copyFileSync(PDB, wrong);
    const result = await planWorkflow(MPNN, { inputs: { backbone: wrong }, paths });
    expect(result.diagnostics.map((d) => d.code)).toContain("WORKFLOW_INPUT_FORMAT");
  });

  it("enforces the workspace boundary on the primary input", async () => {
    const paths = home();
    installFakeModel(paths, "proteinmpnn");
    const workspace = temp();
    const result = await planWorkflow(MPNN, { inputs: { backbone: PDB }, paths, workspaceRoot: workspace, cwd: workspace });
    expect(result.diagnostics.map((d) => d.code)).toContain("WORKFLOW_INPUT_OUTSIDE_WORKSPACE");
  });

  it("persists per-step DiffDock companions with hashes, sorted by ID", async () => {
    const paths = home();
    installFakeModel(paths, "diffdock");
    const dir = temp();
    fs.copyFileSync(PDB, path.join(dir, "protein.pdb"));
    fs.writeFileSync(path.join(dir, "ligand.sdf"), "ligand\n  MoleculeDesk\n\n  0  0  0  0  0  0  0  0  0  0999 V2000\nM  END\n$$$$\n");
    fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify({ proteinPath: "protein.pdb", ligand: { path: "ligand.sdf" } }));
    const text = wf(
      `    job:
      value:
        kind: file
        semantic: model_input
        formats: [.json]`,
      `    - id: dock
      uses: moldesk/model/diffdock@1
      with:
        input: \${inputs.job}`,
    );
    const result = await planWorkflow(text, { inputs: { job: path.join(dir, "job.json") }, paths, workspaceRoot: dir, cwd: dir });
    expect(result.diagnostics).toEqual([]);
    const plan = result.plan!;
    if (plan.schemaVersion !== 2) throw new Error("unreachable");
    const files = plan.companions[0]!.files;
    expect(files.map((f) => f.id)).toEqual(["ligand", "protein"]);
    expect(files[1]).toMatchObject({ declaredSourcePath: "protein.pdb", fileName: "protein.pdb" });
    expect(files[1]!.sha256).toMatch(/^[0-9a-f]{64}$/);
    // Changing companion bytes changes the plan identity.
    fs.appendFileSync(path.join(dir, "protein.pdb"), "REMARK changed\n");
    const changed = await planWorkflow(text, { inputs: { job: path.join(dir, "job.json") }, paths, workspaceRoot: dir, cwd: dir });
    expect(changed.plan!.planId).not.toBe(plan.planId);
  });

  describe("an injected catalog without the model's adapter", () => {
    const missingAdapterCatalog = () =>
      createWorkflowOperationCatalog({
        registry: createOperationRegistry({ manifests: listAvailableModels(), adapters: adapterCatalog }),
        adapters: {},
      });

    it("fails planning instead of skipping validation, for invalid and valid inputs alike", async () => {
      const paths = home();
      installFakeModel(paths, "proteinmpnn");
      const dir = temp();
      const notPdb = path.join(dir, "bad.pdb");
      fs.writeFileSync(notPdb, "not a pdb");
      const globalAdapter = getAdapter("proteinmpnn")!;
      const validate = vi.spyOn(globalAdapter, "validateInput");
      const catalog = missingAdapterCatalog();
      const noProtein = MPNN.replace("        containsProtein: true\n", "\n");
      for (const input of [notPdb, PDB]) {
        const result = await planWorkflow(noProtein, { inputs: { backbone: input }, paths, catalog });
        expect(result.valid).toBe(false);
        expect(result.plan).toBeUndefined();
        expect(result.diagnostics.map((d) => d.code)).toContain("WORKFLOW_OPERATION_ADAPTER_MISSING");
        expect(result.diagnostics.find((d) => d.code === "WORKFLOW_OPERATION_ADAPTER_MISSING")?.path).toBe("spec.steps[0].uses");
      }
      expect(validate).not.toHaveBeenCalled(); // never falls back to the global adapter
    });

    it("still plans when the real adapter is supplied explicitly", async () => {
      const paths = home();
      installFakeModel(paths, "proteinmpnn");
      const catalog = createWorkflowOperationCatalog({
        registry: createOperationRegistry({ manifests: listAvailableModels(), adapters: adapterCatalog }),
        adapters: adapterCatalog,
      });
      const result = await planWorkflow(MPNN, { inputs: { backbone: PDB }, paths, catalog });
      expect(result.diagnostics).toEqual([]);
      expect(result.valid).toBe(true);
    });
  });
});
