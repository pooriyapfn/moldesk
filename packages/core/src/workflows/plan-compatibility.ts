import { isOperationPlainObject, validateOperationPlainData } from "@moldesk/adapters";
import { MoldeskError } from "../errors.js";
import { digest } from "../hash.js";
import { canonicalize } from "./canonical.js";
import { isNativeWorkflowPlan, type WorkflowPlan, type WorkflowPlanV2, type WorkflowPlanStepV3, type WorkflowPlanV3 } from "./compiler.js";
import { defaultWorkflowOperationCatalog, type WorkflowOperationCatalog } from "./operations.js";
import { currentWorkflowImplementationIdentity } from "./implementation-identity.js";
import { toolDefinitionSha256 } from "../operations/tool-identity.js";
import { validateStoredPlanV2, validateStoredPlanV3 } from "./stored-plan-v2.js";

const SHA256 = /^[0-9a-f]{64}$/;
const SAFE_ID = /^[a-z][a-z0-9_-]{0,63}$/;

function error(code: string, message: string, remediation: string): MoldeskError {
  return new MoldeskError({ code, message, remediation });
}

const invalid = (message: string): MoldeskError =>
  error("WORKFLOW_PLAN_INVALID", `Stored workflow plan is damaged: ${message}`, "Plan the workflow again.");

/** Canonical identity of a shape-2 plan: everything except the ID and the diagnostics echo. */
export function computeWorkflowPlanIdV2(plan: Omit<WorkflowPlanV2 | WorkflowPlanV3, "planId" | "diagnostics">): string {
  const { schemaVersion, apiVersion, execution, workflowSha256, inputs, steps, edges, requirements, companions } = plan;
  return digest(canonicalize({ schemaVersion, apiVersion, execution, workflowSha256, inputs, steps, edges, requirements, companions }));
}

/**
 * Strict reader for a stored plan (shape 1 or 2). Shape-1 plans are returned unchanged (their IDs
 * and bytes are never recomputed). Shape-2 plans are cross-checked: contract snapshots against their
 * fingerprints, requirements, companions, references and the canonical plan identity.
 */
export function parseStoredWorkflowPlan(json: string): WorkflowPlan {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw invalid("it is not valid JSON.");
  }
  const issues = validateOperationPlainData(value, "plan");
  if (issues.length > 0) throw invalid(issues[0]!);
  if (!isOperationPlainObject(value)) throw invalid("it is not an object.");
  const version = value["schemaVersion"];
  if (version !== 1 && version !== 2 && version !== 3) {
    throw error(
      "WORKFLOW_PLAN_VERSION_UNSUPPORTED",
      `Stored workflow plan uses unsupported plan schema ${String(version)}.`,
      "Upgrade MoleculeDesk or plan the workflow again.",
    );
  }
  for (const field of ["planId", "workflowSha256"] as const) {
    if (typeof value[field] !== "string" || !SHA256.test(value[field] as string)) throw invalid(`${field} is not a SHA-256.`);
  }
  for (const field of ["steps", "edges", "requirements"] as const) {
    if (!Array.isArray(value[field])) throw invalid(`${field} must be an array.`);
  }
  if (!isOperationPlainObject(value["inputs"])) throw invalid("inputs must be an object.");
  const stepIds = new Set<string>();
  for (const step of value["steps"] as unknown[]) {
    if (!isOperationPlainObject(step) || typeof step["id"] !== "string" || !SAFE_ID.test(step["id"])) throw invalid("a step has an unsafe id.");
    if (stepIds.has(step["id"])) throw invalid(`step "${step["id"]}" is duplicated.`);
    stepIds.add(step["id"]);
  }
  for (const edge of value["edges"] as unknown[]) {
    if (!isOperationPlainObject(edge) || !stepIds.has(edge["from"] as string) || !stepIds.has(edge["to"] as string)) {
      throw invalid("an edge references an unknown step.");
    }
  }
  for (const requirement of value["requirements"] as unknown[]) {
    if (!isOperationPlainObject(requirement) || !stepIds.has(requirement["stepId"] as string)) {
      throw invalid("a requirement references an unknown step.");
    }
  }
  if (version === 1) return value as unknown as WorkflowPlan;

  const plan = version === 3 ? validateStoredPlanV3(value) : validateStoredPlanV2(value);
  const { planId, diagnostics: _diagnostics, ...body } = plan;
  if (computeWorkflowPlanIdV2(body) !== planId) throw invalid("its plan ID does not match its contents.");
  return plan;
}

export interface WorkflowBindingDrift {
  stepId: string;
  reason: string;
}

/**
 * Compare a stored shape-2 plan with the current catalog before consuming an approval or running a
 * step. Pure: runs no adapter hook. Shape-1 plans have no bindings to verify.
 */
export function workflowPlanBindingDrift(
  plan: WorkflowPlan,
  catalog: WorkflowOperationCatalog = defaultWorkflowOperationCatalog(),
): WorkflowBindingDrift[] {
  if (!isNativeWorkflowPlan(plan)) return [];
  const drift: WorkflowBindingDrift[] = [];
  for (const step of plan.steps) {
    const current = catalog.resolve(step.uses, plan.apiVersion);
    if (!current) {
      drift.push({ stepId: step.id, reason: `operation "${step.uses}" is no longer available.` });
      continue;
    }
    if (current.operationContractFingerprint !== step.operationContractFingerprint) {
      drift.push({ stepId: step.id, reason: "the operation contract changed." });
    }
    if ((current.preset?.bindingFingerprint ?? null) !== (step.preset?.bindingFingerprint ?? null)) {
      drift.push({ stepId: step.id, reason: "the compatibility preset changed." });
    }
    const toolMeta = (step as WorkflowPlanStepV3).tool;
    if (toolMeta) {
      // Tool steps are versioned by their own definition identity, independent of the package version.
      const definition = catalog.tools?.get(step.uses);
      if (!definition) {
        drift.push({ stepId: step.id, reason: `no executable integration is registered for "${step.uses}".` });
      } else {
        const currentSha = toolDefinitionSha256({
          contract: definition.contract,
          implementationVersion: definition.implementationVersion,
          reportDataSchema: definition.reportDataSchema,
        });
        if (definition.implementationVersion !== toolMeta.identity.implementationVersion) {
          drift.push({ stepId: step.id, reason: "the tool implementation version changed." });
        } else if (currentSha !== toolMeta.definitionSha256) {
          drift.push({ stepId: step.id, reason: "the tool definition or report schema changed." });
        }
        if ((definition.contract.effects?.network ?? "none") !== toolMeta.identity.effects.network) {
          drift.push({ stepId: step.id, reason: "the tool's declared effects changed." });
        }
      }
      continue;
    }
    const now = currentWorkflowImplementationIdentity();
    const recorded = step.implementation;
    if (!recorded || recorded.name !== now.name) {
      drift.push({ stepId: step.id, reason: "the implementation identity changed." });
    } else {
      if (recorded.version !== now.version) drift.push({ stepId: step.id, reason: "the core implementation version changed." });
      if (recorded.analysis !== now.analysis) drift.push({ stepId: step.id, reason: "the analysis dependency (Mol*) version changed." });
    }
  }
  return drift;
}

/** Throws `WORKFLOW_OPERATION_CONTRACT_MISMATCH` when the current catalog no longer matches the plan. */
export function verifyWorkflowPlanBindings(plan: WorkflowPlan, catalog?: WorkflowOperationCatalog): void {
  const drift = workflowPlanBindingDrift(plan, catalog);
  if (drift.length === 0) return;
  throw error(
    "WORKFLOW_OPERATION_CONTRACT_MISMATCH",
    `The approved plan no longer matches the current operations: ${drift.map((d) => `${d.stepId}: ${d.reason}`).join(" ")}`,
    "Plan the workflow again and approve the new plan.",
  );
}
