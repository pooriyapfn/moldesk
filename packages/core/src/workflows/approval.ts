import { getMoldeskPaths, type MoldeskPaths } from "@moldesk/runtime";
import { MoldeskError } from "../errors.js";
import { isNativeWorkflowPlan, type WorkflowNativePlan, type WorkflowPlan, type WorkflowPlanStepV3 } from "./compiler.js";
import { WorkflowStore, type WorkflowApprovalRecord } from "./store.js";

/** What a person reviews before a plan can run. */
export interface WorkflowApprovalSummary {
  planId: string;
  workflowSha256: string;
  backend: string;
  inputs: Array<{ name: string; value: string; format?: string; sizeBytes?: number }>;
  steps: Array<{ id: string; uses: string; needs: string[] }>;
  plan: WorkflowPlan;
  /** Shape-2 plans only. Additive; absent for legacy plans. */
  apiVersion?: string;
  /** Per-step resolved operation, fingerprints, typed collections, parameters and installation. */
  operations?: Array<{
    stepId: string;
    uses: string;
    mode: string;
    operationContractFingerprint: string;
    presetBindingFingerprint?: string;
    outputs: Array<{ name: string; semantic: string; formats?: string[]; minItems: number; maxItems?: number }>;
    parameters: {
      supplied: Record<string, string>;
      staticValues: Record<string, unknown>;
      /** Decided at execution preflight; no value is shown or approved here. */
      deferred: string[];
    };
    installation?: { name: string; modelVersion: string; adapterVersion: string; installationId: string; environmentFingerprint: string };
    /** Shape-3 tool steps: resolved integration, dependencies, effects, effective parameters and timeout. */
    tool?: {
      implementationVersion: string;
      definitionSha256: string;
      effects: { network: "none" | "public-read" };
      effectiveParameters: Record<string, string | number | boolean>;
      timeoutMs: number;
      dependencies: Array<{ id: string; kind: string; version: string; fingerprint: string; files: Array<{ path: string; sha256: string; sizeBytes: number }> }>;
      /** True for public-read tools: output bytes are obtained at execution, not approved here. */
      outputsKnownBeforeExecution: boolean;
    };
  }>;
  /** Full primary and companion file inventory with sizes and hashes. */
  files?: Array<{ stepId?: string; role: "primary" | "companion"; id: string; path: string; declaredSourcePath?: string; sizeBytes: number; sha256: string }>;
}

/**
 * Asks a human to approve the summary. It must resolve `true` only after an interactive
 * decision; a front end that cannot ask a person must not supply one.
 */
export type WorkflowApprovalConfirmer = (summary: WorkflowApprovalSummary) => boolean | Promise<boolean>;

export interface ApproveWorkflowPlanOptions {
  paths?: MoldeskPaths;
  confirm?: WorkflowApprovalConfirmer;
}

/** Pure summary of what a person reviews before approving `plan`. */
export function summarizeWorkflowApproval(plan: WorkflowPlan): WorkflowApprovalSummary {
  return summarize(plan);
}

function summarize(plan: WorkflowPlan): WorkflowApprovalSummary {
  if (isNativeWorkflowPlan(plan)) return summarizeV2(plan);
  const backends = [...new Set(plan.requirements.map((requirement) => requirement.backend))];
  return {
    planId: plan.planId,
    workflowSha256: plan.workflowSha256,
    backend: backends.length > 0 ? backends.join(", ") : "local",
    inputs: Object.entries(plan.inputs).map(([name, input]) => ({
      name,
      value: input.value,
      ...(input.format ? { format: input.format } : {}),
      ...(input.sizeBytes !== undefined ? { sizeBytes: input.sizeBytes } : {}),
    })),
    steps: plan.steps.map((step) => ({ id: step.id, uses: step.uses, needs: step.needs })),
    plan,
  };
}

function summarizeV2(plan: WorkflowNativePlan): WorkflowApprovalSummary {
  const backends = [...new Set(plan.requirements.map((requirement) => requirement.backend))];
  const files: NonNullable<WorkflowApprovalSummary["files"]> = [];
  for (const [name, input] of Object.entries(plan.inputs)) {
    if (input.descriptor.kind === "file") {
      files.push({ role: "primary", id: name, path: input.value, sizeBytes: input.sizeBytes, sha256: input.sha256 });
    }
  }
  for (const group of plan.companions) {
    for (const file of group.files) {
      files.push({
        stepId: group.stepId,
        role: "companion",
        id: file.id,
        path: file.sourcePath,
        declaredSourcePath: file.declaredSourcePath,
        sizeBytes: file.sizeBytes,
        sha256: file.sha256,
      });
    }
  }
  return {
    planId: plan.planId,
    workflowSha256: plan.workflowSha256,
    backend: backends.length > 0 ? backends.join(", ") : "local",
    apiVersion: plan.apiVersion,
    inputs: Object.entries(plan.inputs).map(([name, input]) => ({
      name,
      value: input.descriptor.kind === "file" ? input.value : `${input.descriptor.semantic} (${input.sizeBytes} bytes)`,
      ...(input.extension ? { format: input.extension } : {}),
      sizeBytes: input.sizeBytes,
    })),
    steps: plan.steps.map((step) => ({ id: step.id, uses: step.uses, needs: step.needs })),
    operations: (plan.steps as WorkflowPlanStepV3[]).map((step) => {
      const model = plan.requirements.find((requirement) => requirement.stepId === step.id)?.model;
      return {
        stepId: step.id,
        uses: step.uses,
        mode: step.mode,
        operationContractFingerprint: step.operationContractFingerprint,
        ...(step.preset ? { presetBindingFingerprint: step.preset.bindingFingerprint } : {}),
        outputs: step.outputs.map((output) => ({
          name: output.name,
          semantic: output.value.semantic,
          ...(output.value.kind === "file" ? { formats: [...output.value.formats] } : {}),
          minItems: output.minItems,
          ...(output.maxItems !== undefined ? { maxItems: output.maxItems } : {}),
        })),
        parameters: {
          supplied: { ...step.parameters.supplied },
          staticValues: { ...step.parameters.staticValues },
          deferred: [...step.parameters.deferred],
        },
        ...(step.tool
          ? {
              tool: {
                implementationVersion: step.tool.identity.implementationVersion,
                definitionSha256: step.tool.definitionSha256,
                effects: { network: step.tool.identity.effects.network },
                effectiveParameters: { ...step.tool.effectiveParameters },
                timeoutMs: step.tool.timeoutMs,
                dependencies: step.tool.identity.dependencies.map((dep) => ({
                  id: dep.id,
                  kind: dep.kind,
                  version: dep.version,
                  fingerprint: dep.fingerprint,
                  files: dep.files.map((file) => ({ ...file })),
                })),
                outputsKnownBeforeExecution: step.tool.identity.effects.network === "none",
              },
            }
          : {}),
        ...(model
          ? {
              installation: {
                name: model.name,
                modelVersion: model.modelVersion,
                adapterVersion: model.adapterVersion,
                installationId: model.installationId,
                environmentFingerprint: model.environmentFingerprint,
              },
            }
          : {}),
      };
    }),
    files,
    plan,
  };
}

/**
 * The single approval policy. A one-use approval is created only when the caller supplies an
 * interactive confirmer and it returns true. Transports (CLI terminal, a future UI) decide how
 * to ask; they never create approvals themselves.
 */
export async function approveWorkflowPlan(
  planId: string,
  options: ApproveWorkflowPlanOptions = {},
): Promise<{ approval: WorkflowApprovalRecord; summary: WorkflowApprovalSummary }> {
  const store = WorkflowStore.open(options.paths ?? getMoldeskPaths());
  try {
    const stored = store.getPlan(planId);
    if (!stored) {
      throw new MoldeskError({
        code: "WORKFLOW_PLAN_NOT_FOUND",
        message: `Unknown workflow plan "${planId}".`,
        remediation: "Plan the workflow again and approve the new plan ID.",
      });
    }
    const summary = summarize(stored.plan);
    if (typeof options.confirm !== "function") {
      throw new MoldeskError({
        code: "WORKFLOW_APPROVAL_REQUIRES_CONFIRMATION",
        message: "Workflow approval requires an interactive confirmation by a person.",
        remediation: "Run `moldesk workflow approve <plan-id>` from a terminal.",
      });
    }
    if ((await options.confirm(summary)) !== true) {
      throw new MoldeskError({
        code: "WORKFLOW_APPROVAL_DECLINED",
        message: "Workflow plan was not approved.",
        remediation: "Run the workflow only after reviewing and approving the plan.",
      });
    }
    return { approval: store.createApproval(planId), summary };
  } finally {
    store.close();
  }
}
