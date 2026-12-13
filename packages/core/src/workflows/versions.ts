/** Workflow YAML API versions. Distinct from plan shape versions, operation `@N` and SQLite versions. */
export const WORKFLOW_API_VERSION_V1ALPHA1 = "moldesk.ai/v1alpha1";
export const WORKFLOW_API_VERSION_V1ALPHA2 = "moldesk.ai/v1alpha2";
export const WORKFLOW_API_VERSIONS = Object.freeze([
  WORKFLOW_API_VERSION_V1ALPHA1,
  WORKFLOW_API_VERSION_V1ALPHA2,
] as const);
export type WorkflowApiVersion = (typeof WORKFLOW_API_VERSIONS)[number];

/** The `@N` suffix of an operation ID (1 when absent). */
export function operationVersion(uses: string): number {
  const match = /@(\d+)$/.exec(uses);
  return match ? Number(match[1]) : 1;
}
