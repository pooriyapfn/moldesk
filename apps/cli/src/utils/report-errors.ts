import { asMoldeskError } from "@moldesk/core";

/** Exit codes for report commands: 2 = usage/invalid report or input, 8 = cancelled, 10 = internal. */
const EXIT_CODES: Record<string, number> = {
  INVALID_VIEW_INPUT: 2,
  INVALID_REPORT: 2,
  OUTPUT_EXISTS: 2,
  UNSUPPORTED_REPORT: 2,
  REPORT_CONFLICT: 2,
  INVALID_SELECTOR: 2,
  INVALID_ENVELOPE: 2,
  UNKNOWN_SCHEMA_KIND: 2,
  INVALID_ANALYZE_ARGS: 2,
  INVALID_INSPECT_ARGS: 2,
  SELECTOR_NO_MATCH: 2,
  INVALID_SCENE: 2,
  PLDDT_UNAVAILABLE: 2,
  SCENE_TOO_LARGE: 2,
  INPUT_NOT_FOUND: 2,
  INPUT_EMPTY: 2,
  INPUT_TOO_LARGE: 2,
  INPUT_BINARY: 2,
  UNSUPPORTED_STRUCTURE_FORMAT: 2,
  STRUCTURE_PARSE_FAILED: 2,
  INVALID_FASTA: 2,
  INVALID_INTERFACE_ARGS: 2,
  INVALID_PAE: 2,
  PAE_STRUCTURE_MISMATCH: 2,
  BOLTZ_ARTIFACT_MISMATCH: 2,
  UNSUPPORTED_INTERFACE_INPUT: 2,
  IPSAE_NOT_INSTALLED: 2,
  IPSAE_DAMAGED: 2,
  IPSAE_NO_RESULT: 2,
  IPSAE_EXECUTION_FAILED: 10,
  IPSAE_PLATFORM_UNSUPPORTED: 2,
  INTERFACE_CANCELLED: 8,
  INVALID_COMPARE_ARGS: 2,
  INVALID_FETCH_SPEC: 2,
  INVALID_DESCRIBE_ARGS: 2,
  UNKNOWN_MODEL: 3,
  INVALID_FETCH_ARGS: 2,
  FETCH_NOT_FOUND: 2,
  FETCH_CANCELLED: 8,
  INPUT_CHANGED: 2,
  CHAIN_NOT_FOUND: 2,
  NO_ALIGNABLE_RESIDUES: 2,
  USALIGN_NO_RESULT: 2,
  USALIGN_NOT_INSTALLED: 2,
  USALIGN_DAMAGED: 2,
  COMPILER_NOT_FOUND: 2,
  NO_POLYMER_CHAINS: 2,
  VIEW_CANCELLED: 8,
  INVALID_WORKFLOW_INPUT: 2,
  WORKFLOW_INVALID: 2,
  WORKFLOW_INVALID_UTF8: 2,
  WORKFLOW_PLAN_FAILED: 2,
  WORKFLOW_PLAN_NOT_FOUND: 2,
  WORKFLOW_PLAN_SOURCE_MISMATCH: 2,
  WORKFLOW_PRUNE_FAILED: 10,
  WORKFLOW_APPROVAL_NOT_FOUND: 2,
  WORKFLOW_APPROVAL_USED: 2,
  WORKFLOW_APPROVAL_PLAN_MISMATCH: 2,
  WORKFLOW_APPROVAL_DECLINED: 2,
  WORKFLOW_APPROVAL_REQUIRES_TTY: 2,
  WORKFLOW_RUN_NOT_FOUND: 2,
  WORKFLOW_OWNER_BUSY: 2,
  WORKFLOW_OWNER_LOST: 2,
  WORKFLOW_ATTEMPT_INTERRUPTED: 10,
  WORKFLOW_INPUT_CHANGED: 2,
  WORKFLOW_ARTIFACT_DAMAGED: 2,
  WORKFLOW_ARTIFACT_OUTSIDE_RUN: 2,
  WORKFLOW_RUN_STATE_DAMAGED: 2,
  WORKFLOW_MODEL_ATTEMPT_UNRESOLVED: 2,
  WORKFLOW_MODEL_INSTALLATION_MISMATCH: 2,
  WORKFLOW_STRUCTURE_NO_PROTEIN: 2,
  WORKFLOW_MISSING_OUTPUT: 2,
  WORKFLOW_MODEL_FAILED: 10,
  WORKFLOW_MODEL_OUTPUT_INVALID: 10,
  WORKFLOW_STEP_FAILED: 10,
  WORKFLOW_RUN_CANCELLED: 8,
  INVALID_TOOL_INPUT: 2,
  INVALID_TOOL_PARAMS: 2,
  UNKNOWN_TOOL_OPERATION: 2,
  TOOL_DEPENDENCY_MISSING: 2,
  TOOL_DEPENDENCY_CHANGED: 2,
  TOOL_IMPLEMENTATION_CHANGED: 2,
  TOOL_CANCELLED: 8,
  TOOL_TIMED_OUT: 10,
  TOOL_EXECUTION_FAILED: 10,
  TOOL_OUTPUT_INVALID: 10,
  OUTPUT_PARENT_MISSING: 2,
  INVALID_PNG_ARGS: 2,
  PNG_CANCELLED: 8,
  COMPARE_CANCELLED: 8,
};

/** Prints an error as JSON (stdout, one object) or text (stderr) and sets the exit code. */
export function reportFailure(error: unknown, json: boolean | undefined): void {
  const err = asMoldeskError(error);
  if (json) {
    console.log(JSON.stringify({ status: "error", code: err.code, message: err.message, remediation: err.remediation, ...(err.details ? { details: err.details } : {}) }, null, 2));
  } else {
    console.error(err.message);
    if (err.remediation) console.error(err.remediation);
  }
  process.exitCode = EXIT_CODES[err.code] ?? 10;
}

/**
 * Exit code for a workflow run that finished (or was reported) with `status`. Succeeded and
 * still-active runs exit 0; cancelled exits 8; failed/interrupted use the run error's mapping, else 10.
 */
export function exitCodeForWorkflowRun(status: string, error?: { code: string }): number {
  if (status === "cancelled") return 8;
  if (status === "failed" || status === "interrupted") return (error && EXIT_CODES[error.code]) || 10;
  return 0;
}
