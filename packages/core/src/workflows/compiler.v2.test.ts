import { describe, expect, it } from "vitest";
import { validateWorkflow } from "./compiler.js";

const header = `apiVersion: moldesk.ai/v1alpha2
kind: Workflow
metadata:
  name: native
  version: "1"
spec:
  execution:
    backend: local
    cache: true
    max_parallel: 1
`;
const pdbInput = `  inputs:
    backbone:
      value:
        kind: file
        semantic: structure
        formats: [.pdb]
`;

const codes = (text: string) => validateWorkflow(text).diagnostics.map((d) => d.code);

describe("validateWorkflow (moldesk.ai/v1alpha2)", () => {
  it("validates a native ProteinMPNN step and derives outputs from the contract", () => {
    const result = validateWorkflow(`${header}${pdbInput}  steps:
    - id: design
      uses: moldesk/model/proteinmpnn@1
      with:
        input: \${inputs.backbone}
      parameters:
        num_seq_per_target: "2"
`);
    expect(result.diagnostics).toEqual([]);
    expect(result.valid).toBe(true);
    const step = result.stepsV2![0]!;
    expect(step.mode).toBe("native-model");
    expect(step.parameters.supplied).toEqual({ num_seq_per_target: "2" });
    expect(step.parameters.staticValues.num_seq_per_target).toBe(2);
    expect(step.outputs.length).toBeGreaterThan(0);
    expect(step.operationContractFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.parse(JSON.stringify(step))).toEqual(step);
  });

  it("reports parameter diagnostics at spec.steps[i].parameters.<name> with a position", () => {
    const result = validateWorkflow(`${header}${pdbInput}  steps:
    - id: design
      uses: moldesk/model/proteinmpnn@1
      with:
        input: \${inputs.backbone}
      parameters:
        num_seq_per_target: "abc"
`);
    const diagnostic = result.diagnostics.find((d) => d.code === "WORKFLOW_INVALID_PARAMETER");
    expect(diagnostic?.path).toBe("spec.steps[0].parameters.num_seq_per_target");
    expect(diagnostic?.line).toBeGreaterThan(0);
  });

  it("rejects a many-valued collection bound to a scalar input and a wrong external format", () => {
    const chain = `${header}  inputs:
    job:
      value:
        kind: file
        semantic: model_input
        formats: [.yaml]
  steps:
    - id: fold
      uses: moldesk/model/boltz@1
      with:
        input: \${inputs.job}
    - id: report
      uses: moldesk/structure-analysis@1
      needs: [fold]
      with:
        structure: \${steps.fold.outputs.structures}
`;
    expect(codes(chain)).toContain("WORKFLOW_TYPE_MISMATCH");
    const wrongFormat = `${header}${pdbInput.replace("[.pdb]", "[.pdb, .cif]")}  steps:
    - id: design
      uses: moldesk/model/proteinmpnn@1
      with:
        input: \${inputs.backbone}
`;
    expect(codes(wrongFormat)).toContain("WORKFLOW_TYPE_MISMATCH");
  });

  it("reports unknown producer outputs and undeclared dependencies, and skips nothing silently", () => {
    const text = `${header}${pdbInput}  steps:
    - id: first
      uses: moldesk/import-structure@1
      with:
        file: \${inputs.backbone}
    - id: second
      uses: moldesk/structure-analysis@1
      with:
        structure: \${steps.first.outputs.nope}
`;
    const result = codes(text);
    expect(result).toContain("WORKFLOW_UNKNOWN_OUTPUT");
    expect(result).toContain("WORKFLOW_UNDECLARED_DEPENDENCY");
  });

  it("accepts a singleton tool output into a scalar tool input and keeps declaration order", () => {
    const result = validateWorkflow(`${header}${pdbInput}  steps:
    - id: import
      uses: moldesk/import-structure@1
      with:
        file: \${inputs.backbone}
    - id: analyze
      uses: moldesk/structure-analysis@1
      needs: [import]
      with:
        structure: \${steps.import.outputs.structure}
`);
    expect(result.diagnostics).toEqual([]);
    expect(result.stepsV2!.map((s) => s.id)).toEqual(["import", "analyze"]);
    expect(result.edges).toEqual([{ from: "import", to: "analyze" }]);
  });
});
