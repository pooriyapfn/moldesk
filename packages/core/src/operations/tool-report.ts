/**
 * Stable `moldesk.tool-report` shape written by new tool integrations. A report holds no absolute
 * run paths, generated IDs, timestamps or scratch/installation paths, so pure reports can be
 * reused byte-identically across runs. Execution timestamps and log paths live in provenance.
 */
import Ajv from "ajv";
import type { OperationJsonValue } from "@moldesk/adapters";
import { MoldeskError } from "../errors.js";
import { canonicalToolData } from "./tool-identity.js";

export interface ToolReportInput {
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly format?: string;
}

export interface ToolReportWarning {
  readonly code: string;
  readonly message: string;
}

export interface ToolReport {
  readonly schemaVersion: 1;
  readonly kind: "moldesk.tool-report";
  readonly operationId: string;
  readonly implementationVersion: string;
  readonly inputs: Readonly<Record<string, ToolReportInput>>;
  readonly parameters: Readonly<Record<string, string | number | boolean>>;
  readonly dependencies: readonly { readonly id: string; readonly version: string; readonly fingerprint: string }[];
  readonly data: OperationJsonValue;
  readonly warnings: readonly ToolReportWarning[];
}

const SHA = "^[0-9a-f]{64}$";

/** JSON Schema of the report envelope. `data` is validated separately by each tool's schema. */
export const TOOL_REPORT_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["schemaVersion", "kind", "operationId", "implementationVersion", "inputs", "parameters", "dependencies", "data", "warnings"],
  properties: {
    schemaVersion: { const: 1 },
    kind: { const: "moldesk.tool-report" },
    operationId: { type: "string" },
    implementationVersion: { type: "string" },
    inputs: {
      type: "object",
      additionalProperties: {
        type: "object",
        additionalProperties: false,
        required: ["sha256", "sizeBytes"],
        properties: { sha256: { type: "string", pattern: SHA }, sizeBytes: { type: "integer", minimum: 0 }, format: { type: "string" } },
      },
    },
    parameters: { type: "object", additionalProperties: { type: ["string", "number", "boolean"] } },
    dependencies: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "version", "fingerprint"],
        properties: { id: { type: "string" }, version: { type: "string" }, fingerprint: { type: "string", pattern: SHA } },
      },
    },
    data: {},
    warnings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["code", "message"],
        properties: { code: { type: "string" }, message: { type: "string" } },
      },
    },
  },
};

const ajv = new Ajv({ allErrors: true, jsonPointers: true });
const validateEnvelope = ajv.compile(TOOL_REPORT_SCHEMA);

function reportError(message: string, details?: Record<string, unknown>): MoldeskError {
  return new MoldeskError({
    code: "TOOL_OUTPUT_INVALID",
    message,
    remediation: "The tool produced a report that does not match its declared schema.",
    details,
  });
}

/** Compile a tool's `reportDataSchema` once; throws INVALID_TOOL_DEFINITION-style diagnostics via the caller. */
export function compileReportDataSchema(schema: Record<string, unknown>): (data: unknown) => string[] {
  const validate = ajv.compile(schema);
  return (data) => {
    if (validate(data)) return [];
    return (validate.errors ?? []).map((error) => `${error.dataPath || "data"} ${error.message ?? "is invalid"}`);
  };
}

/** Return diagnostics for a schema; empty when it compiles. Never executes it as code. */
export function validateReportDataSchema(schema: unknown): string[] {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return ["reportDataSchema must be an object."];
  try {
    ajv.compile(schema as Record<string, unknown>);
    return [];
  } catch (error) {
    return [`reportDataSchema is not a valid JSON Schema: ${error instanceof Error ? error.message : String(error)}`];
  }
}

export function validateToolReport(report: unknown, dataSchema?: Record<string, unknown>): string[] {
  const issues: string[] = [];
  if (!validateEnvelope(report)) {
    for (const error of validateEnvelope.errors ?? []) issues.push(`${error.dataPath || "report"} ${error.message ?? "is invalid"}`);
    return issues;
  }
  if (dataSchema) {
    issues.push(...compileReportDataSchema(dataSchema)((report as ToolReport).data));
  }
  return issues;
}

/** Build a report. Keys are canonicalized so identical content serializes to identical bytes. */
export function createToolReport(input: Omit<ToolReport, "schemaVersion" | "kind">): ToolReport {
  return canonicalToolData({ schemaVersion: 1, kind: "moldesk.tool-report", ...input }) as ToolReport;
}

export function serializeToolReport(report: ToolReport, dataSchema?: Record<string, unknown>): string {
  const issues = validateToolReport(report, dataSchema);
  if (issues.length > 0) throw reportError(`Tool report is invalid: ${issues[0]}`, { issues });
  return `${JSON.stringify(canonicalToolData(report), null, 2)}\n`;
}
