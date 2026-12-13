import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import type { OperationValueDescriptor } from "@moldesk/adapters";
import { getMoldeskPaths, type MoldeskPaths } from "@moldesk/runtime";
import { MoldeskError } from "../errors.js";
import { sha256Text } from "../hash.js";
import { canonicalSha256 } from "./canonical.js";
import { decodeWorkflowSource, isNativeWorkflowPlan, validateWorkflow, type WorkflowPlan, type WorkflowSource } from "./compiler.js";
import { parseStoredWorkflowPlan } from "./plan-compatibility.js";
import type { WorkflowOperationCatalog } from "./operations.js";
import { parseWorkflowDocument } from "./schema.js";
import type { WorkflowValueType } from "./operations.js";

/**
 * Workflow journal in `<state>/workflows.sqlite`. It records durable plans, one-use
 * approvals, run/step ownership and append-only events. Scientific files live in each
 * run directory; this database is the status source of truth.
 */

export type WorkflowRunStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "interrupted";

export type WorkflowStepStatus =
  | "pending"
  | "running"
  | "succeeded"
  | "cached"
  | "failed"
  | "cancelled"
  | "skipped";

export interface WorkflowErrorInfo {
  code: string;
  message: string;
}

export interface WorkflowRunRecord {
  runId: string;
  planId: string;
  status: WorkflowRunStatus;
  ownerId: string | null;
  ownerPid: number | null;
  ownerHost: string | null;
  cancelRequested: boolean;
  error: WorkflowErrorInfo | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface WorkflowStepOutput {
  type: WorkflowValueType;
  format?: string;
  relativePath: string;
  sha256: string;
  sizeBytes: number;
}

export interface WorkflowAttemptOutputs {
  outputs: Record<string, WorkflowStepOutput>;
  childRunId?: string;
  fingerprints?: Record<string, string>;
}

/** One verified file of a native output collection; the path is run-relative and managed. */
export interface WorkflowNativeItem {
  relativePath: string;
  sha256: string;
  sizeBytes: number;
  /** Lower-case dotted extension, e.g. `.cif`. */
  extension: string;
}

export interface WorkflowNativeCollection {
  value: OperationValueDescriptor;
  /** Deterministically ordered; an empty collection stays present with `items: []`. */
  items: WorkflowNativeItem[];
}

/** A durable reference to a collection item (never the child's original path). */
export interface WorkflowNativeGroupMember {
  role: string;
  collection: string;
  index: number;
}

export interface WorkflowNativeGroup {
  id: string;
  key: Record<string, string | number>;
  members: WorkflowNativeGroupMember[];
}

/** Native collection payload (`schemaVersion: 2`). Legacy-language executions keep `WorkflowAttemptOutputs`. */
export interface WorkflowNativeAttemptOutputs {
  schemaVersion: 2;
  outputs: Record<string, WorkflowNativeCollection>;
  groups: WorkflowNativeGroup[];
  childRunId?: string;
  fingerprints?: Record<string, string>;
  /** Actual supplied and effective parameters of the child run, when it is a model step. */
  parameters?: { supplied: Record<string, string>; effective: Record<string, unknown> };
  /** Shape-3 tool steps: actual execution provenance (additive, optional). */
  tool?: WorkflowToolProvenance;
}

/** Execution provenance of a registered tool step, kept apart from child model run IDs. */
export interface WorkflowToolProvenance {
  schemaVersion: 1;
  operationId: string;
  identity: import("../operations/tool-definition.js").ToolIntegrationIdentity;
  suppliedParameters: Record<string, string>;
  effectiveParameters: Record<string, string | number | boolean>;
  inputs: Record<string, { sha256: string; sizeBytes: number; format?: string }>;
  logs: { stdout?: string; stderr?: string };
  status: "succeeded";
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  fromCache?: true;
}

export type WorkflowStoredOutputs = WorkflowAttemptOutputs | WorkflowNativeAttemptOutputs;

export function isNativeAttemptOutputs(outputs: WorkflowStoredOutputs | null | undefined): outputs is WorkflowNativeAttemptOutputs {
  return outputs != null && (outputs as { schemaVersion?: unknown }).schemaVersion === 2;
}

export interface WorkflowAttemptRecord {
  attemptId: string;
  runId: string;
  stepId: string;
  attemptNumber: number;
  status: WorkflowStepStatus;
  ownerId: string | null;
  cacheKey: string | null;
  /** Child model run ID, written as soon as its record is durable and before the provider starts. */
  childRunId: string | null;
  error: WorkflowErrorInfo | null;
  outputs: WorkflowStoredOutputs | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface WorkflowArtifactRecord {
  id: string;
  runId: string;
  stepId: string;
  producerStepId: string;
  /** A legacy value token, or the shared file semantic of a native collection item. */
  type: WorkflowValueType | string;
  format: string;
  relativePath: string;
  sha256: string;
  sizeBytes: number;
  createdAt: string;
  /** Native items only: the output collection, the item's index in it and the shared descriptor. */
  outputName?: string;
  outputIndex?: number;
  valueDescriptor?: OperationValueDescriptor;
}

export interface WorkflowEventRecord {
  id: number;
  runId: string;
  runStatus: WorkflowRunStatus | null;
  stepId: string | null;
  attemptId: string | null;
  status: string | null;
  message: string | null;
  at: string;
}

export interface WorkflowPlanRecord {
  planId: string;
  schemaVersion: number;
  workflowSha256: string;
  source: string;
  plan: WorkflowPlan;
  cacheEnabled: boolean;
  createdAt: string;
}

export interface WorkflowApprovalRecord {
  approvalId: string;
  planId: string;
  runId: string | null;
  createdAt: string;
  consumedAt: string | null;
}

export interface WorkflowCacheFile {
  output: string;
  relativeName: string;
  type: WorkflowValueType | string;
  format: string;
  sha256: string;
  sizeBytes: number;
}

/** Versioned native cache payload: ordered collection membership (empty collections included) and groups. */
export interface WorkflowNativeCachePayload {
  schemaVersion: 2;
  collections: Record<string, { value: OperationValueDescriptor; items: Array<{ relativeName: string; extension: string; sha256: string; sizeBytes: number }> }>;
  groups: WorkflowNativeGroup[];
}

export interface WorkflowCacheRecord {
  cacheKey: string;
  generationId: string;
  files: WorkflowCacheFile[];
  /** Present on native entries only; legacy rows decode without it. */
  payload?: WorkflowNativeCachePayload;
  createdAt: string;
}

export interface NewWorkflowArtifact {
  id: string;
  runId: string;
  stepId: string;
  producerStepId: string;
  type: WorkflowValueType | string;
  format: string;
  relativePath: string;
  sha256: string;
  sizeBytes: number;
  outputName?: string;
  outputIndex?: number;
  valueDescriptor?: OperationValueDescriptor;
}

export interface RunOwner {
  id: string;
  pid: number;
  host: string;
}

export interface PrunableArtifact {
  artifactId: string;
  runId: string;
  stepId: string;
  relativePath: string;
  sha256: string;
  sizeBytes: number;
  finishedAt: string | null;
  /** `pending` entries are retried by the next explicit apply. */
  deletionState?: WorkflowDeletionState;
}

export interface PrunableCacheEntry {
  cacheKey: string;
  generationId: string;
  createdAt: string;
  /** `pending` entries are retried by the next explicit apply. */
  deletionState?: WorkflowDeletionState;
}

export type WorkflowDeletionState = "pending" | "completed" | "superseded";

export interface WorkflowPruneOutcome {
  kind: "artifact" | "cache";
  id: string;
  state: WorkflowDeletionState | "skipped";
  error?: WorkflowErrorInfo;
}

export interface WorkflowPruneError {
  kind: "artifact" | "cache";
  id: string;
  code: string;
  message: string;
}

export interface WorkflowPrunePlan {
  applied: boolean;
  cacheCutoff: string;
  artifactCutoff: string;
  cacheEntries: PrunableCacheEntry[];
  artifacts: PrunableArtifact[];
  outcomes: WorkflowPruneOutcome[];
  errors: WorkflowPruneError[];
  removedArtifacts: number;
  removedCacheEntries: number;
}

export const CPU_CACHE_RETENTION_DAYS = 30;
export const TERMINAL_ARTIFACT_RETENTION_DAYS = 90;

const DAY_MS = 24 * 60 * 60 * 1000;

const SCHEMA_VERSION = 4;

/** Loaded lazily so a platform without a better-sqlite3 binary only breaks workflow commands. */
function loadDatabase(): typeof Database {
  return createRequire(import.meta.url)("better-sqlite3") as typeof Database;
}

function nowIso(): string {
  return new Date().toISOString();
}

type Row = Record<string, unknown>;

function toPlan(row: Row): WorkflowPlanRecord {
  return {
    planId: row["plan_id"] as string,
    schemaVersion: row["schema_version"] as number,
    workflowSha256: row["workflow_sha256"] as string,
    source: row["source_yaml"] as string,
    plan: parseStoredWorkflowPlan(row["plan_json"] as string),
    cacheEnabled: row["cache_enabled"] === 1,
    createdAt: row["created_at"] as string,
  };
}

function toApproval(row: Row): WorkflowApprovalRecord {
  return {
    approvalId: row["approval_id"] as string,
    planId: row["plan_id"] as string,
    runId: (row["run_id"] as string | null) ?? null,
    createdAt: row["created_at"] as string,
    consumedAt: (row["consumed_at"] as string | null) ?? null,
  };
}

function toRun(row: Row): WorkflowRunRecord {
  return {
    runId: row["run_id"] as string,
    planId: row["plan_id"] as string,
    status: row["status"] as WorkflowRunStatus,
    ownerId: (row["owner_id"] as string | null) ?? null,
    ownerPid: (row["owner_pid"] as number | null) ?? null,
    ownerHost: (row["owner_host"] as string | null) ?? null,
    cancelRequested: row["cancel_requested"] === 1,
    error: row["error_code"]
      ? { code: row["error_code"] as string, message: row["error_message"] as string }
      : null,
    createdAt: row["created_at"] as string,
    updatedAt: row["updated_at"] as string,
    finishedAt: (row["finished_at"] as string | null) ?? null,
  };
}

function toAttempt(row: Row): WorkflowAttemptRecord {
  return {
    attemptId: row["attempt_id"] as string,
    runId: row["run_id"] as string,
    stepId: row["step_id"] as string,
    attemptNumber: row["attempt_number"] as number,
    status: row["status"] as WorkflowStepStatus,
    ownerId: (row["owner_id"] as string | null) ?? null,
    cacheKey: (row["cache_key"] as string | null) ?? null,
    childRunId: (row["child_run_id"] as string | null) ?? null,
    error: row["error_code"]
      ? { code: row["error_code"] as string, message: row["error_message"] as string }
      : null,
    outputs: row["output_json"] ? (JSON.parse(row["output_json"] as string) as WorkflowStoredOutputs) : null,
    startedAt: (row["started_at"] as string | null) ?? null,
    finishedAt: (row["finished_at"] as string | null) ?? null,
  };
}

function toArtifact(row: Row): WorkflowArtifactRecord {
  return {
    id: row["artifact_id"] as string,
    runId: row["run_id"] as string,
    stepId: row["step_id"] as string,
    producerStepId: row["producer_step_id"] as string,
    type: row["type"] as string,
    format: row["format"] as string,
    relativePath: row["relative_path"] as string,
    sha256: row["sha256"] as string,
    sizeBytes: row["size_bytes"] as number,
    createdAt: row["created_at"] as string,
    ...(row["output_name"] != null
      ? {
          outputName: row["output_name"] as string,
          outputIndex: row["output_index"] as number,
          ...(row["value_descriptor_json"] != null
            ? { valueDescriptor: JSON.parse(row["value_descriptor_json"] as string) as OperationValueDescriptor }
            : {}),
        }
      : {}),
  };
}

function missing(code: string, message: string, remediation: string): MoldeskError {
  return new MoldeskError({ code, message, remediation });
}

function deletionErrorInfo(error: unknown): WorkflowErrorInfo {
  if (error instanceof MoldeskError) return { code: error.code, message: error.message };
  const code = (error as { code?: unknown } | null)?.code;
  return {
    code: typeof code === "string" ? code : "WORKFLOW_PRUNE_REMOVAL_FAILED",
    message: error instanceof Error ? error.message : String(error),
  };
}

function toCache(row: Row | undefined): WorkflowCacheRecord | undefined {
  if (!row) return undefined;
  return {
    cacheKey: row["cache_key"] as string,
    generationId: row["generation_id"] as string,
    files: JSON.parse(row["files_json"] as string) as WorkflowCacheFile[],
    ...(row["payload_json"] != null ? { payload: JSON.parse(row["payload_json"] as string) as WorkflowNativeCachePayload } : {}),
    createdAt: row["created_at"] as string,
  };
}

export class WorkflowStore {
  private constructor(
    private readonly db: Database.Database,
    private readonly now: () => string,
    /** Catalog used to revalidate injected plans; `undefined` means the bundled one. */
    private readonly catalog?: WorkflowOperationCatalog,
  ) {}

  static open(paths: MoldeskPaths = getMoldeskPaths(), options: { now?: () => string; catalog?: WorkflowOperationCatalog } = {}): WorkflowStore {
    fs.mkdirSync(paths.state, { recursive: true });
    return WorkflowStore.openFile(path.join(paths.state, "workflows.sqlite"), options);
  }

  static openFile(file: string, options: { now?: () => string; catalog?: WorkflowOperationCatalog } = {}): WorkflowStore {
    const db = new (loadDatabase())(file);
    db.pragma("journal_mode = WAL");
    db.pragma("busy_timeout = 5000");
    db.pragma("foreign_keys = ON");
    WorkflowStore.migrate(db);
    return new WorkflowStore(db, options.now ?? nowIso, options.catalog);
  }

  private static migrate(db: Database.Database): void {
    const version = db.pragma("user_version", { simple: true }) as number;
    if (version > SCHEMA_VERSION) {
      throw new Error(
        `workflows.sqlite schema version ${version} is newer than this MoleculeDesk supports (${SCHEMA_VERSION}).`,
      );
    }
    if (version === SCHEMA_VERSION) return;
    db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS plans (
          plan_id TEXT PRIMARY KEY,
          schema_version INTEGER NOT NULL,
          workflow_sha256 TEXT NOT NULL,
          source_yaml TEXT NOT NULL,
          plan_json TEXT NOT NULL,
          cache_enabled INTEGER NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS approvals (
          approval_id TEXT PRIMARY KEY,
          plan_id TEXT NOT NULL REFERENCES plans(plan_id),
          run_id TEXT,
          created_at TEXT NOT NULL,
          consumed_at TEXT
        );
        CREATE TABLE IF NOT EXISTS runs (
          run_id TEXT PRIMARY KEY,
          plan_id TEXT NOT NULL REFERENCES plans(plan_id),
          status TEXT NOT NULL,
          owner_id TEXT,
          owner_pid INTEGER,
          owner_host TEXT,
          cancel_requested INTEGER NOT NULL DEFAULT 0,
          error_code TEXT,
          error_message TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          finished_at TEXT
        );
        CREATE INDEX IF NOT EXISTS runs_plan ON runs (plan_id);
        CREATE TABLE IF NOT EXISTS step_attempts (
          attempt_id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES runs(run_id),
          step_id TEXT NOT NULL,
          attempt_number INTEGER NOT NULL,
          status TEXT NOT NULL,
          owner_id TEXT,
          cache_key TEXT,
          child_run_id TEXT,
          error_code TEXT,
          error_message TEXT,
          output_json TEXT,
          started_at TEXT,
          finished_at TEXT,
          UNIQUE(run_id, step_id, attempt_number)
        );
        CREATE TABLE IF NOT EXISTS artifacts (
          artifact_id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES runs(run_id),
          step_id TEXT NOT NULL,
          producer_step_id TEXT NOT NULL,
          type TEXT NOT NULL,
          format TEXT NOT NULL,
          relative_path TEXT NOT NULL,
          sha256 TEXT NOT NULL,
          size_bytes INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          output_name TEXT,
          output_index INTEGER,
          value_descriptor_json TEXT
        );
        CREATE TABLE IF NOT EXISTS events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          run_id TEXT NOT NULL REFERENCES runs(run_id),
          run_status TEXT,
          step_id TEXT,
          attempt_id TEXT,
          status TEXT,
          message TEXT,
          at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS events_run ON events (run_id, id);
        CREATE TABLE IF NOT EXISTS cache_entries (
          cache_key TEXT PRIMARY KEY,
          files_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          generation_id TEXT
        );
        CREATE TABLE IF NOT EXISTS artifact_deletions (
          artifact_id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          relative_path TEXT NOT NULL,
          sha256 TEXT NOT NULL,
          size_bytes INTEGER NOT NULL,
          state TEXT NOT NULL,
          error_code TEXT,
          error_message TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS cache_deletions (
          cache_key TEXT PRIMARY KEY,
          generation_id TEXT NOT NULL,
          state TEXT NOT NULL,
          error_code TEXT,
          error_message TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS pruned_artifacts (
          artifact_id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          relative_path TEXT NOT NULL,
          sha256 TEXT NOT NULL,
          pruned_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS pruned_cache_entries (
          cache_key TEXT PRIMARY KEY,
          pruned_at TEXT NOT NULL
        );
      `);
      // Forward migration from schema 1: older databases predate the durable child run link.
      const attemptColumns = db.pragma("table_info(step_attempts)") as Array<{ name: string }>;
      if (!attemptColumns.some((column) => column.name === "child_run_id")) {
        db.exec("ALTER TABLE step_attempts ADD COLUMN child_run_id TEXT");
      }
      // Forward migration from schema 2: cache generations and resumable deletion records.
      const cacheColumns = db.pragma("table_info(cache_entries)") as Array<{ name: string }>;
      if (!cacheColumns.some((column) => column.name === "generation_id")) {
        db.exec("ALTER TABLE cache_entries ADD COLUMN generation_id TEXT");
      }
      // Forward migration from schema 3: native collection membership. The legacy table carried a
      // UNIQUE(run_id, step_id, type, format) constraint that a multi-file collection cannot satisfy,
      // so it is rebuilt (rows keep their order and values) and the constraint becomes a partial
      // index that applies to legacy rows only.
      const artifactColumns = db.pragma("table_info(artifacts)") as Array<{ name: string }>;
      if (!artifactColumns.some((column) => column.name === "output_name")) {
        db.exec(`
          ALTER TABLE artifacts RENAME TO artifacts_v3;
          CREATE TABLE artifacts (
            artifact_id TEXT PRIMARY KEY,
            run_id TEXT NOT NULL REFERENCES runs(run_id),
            step_id TEXT NOT NULL,
            producer_step_id TEXT NOT NULL,
            type TEXT NOT NULL,
            format TEXT NOT NULL,
            relative_path TEXT NOT NULL,
            sha256 TEXT NOT NULL,
            size_bytes INTEGER NOT NULL,
            created_at TEXT NOT NULL,
            output_name TEXT,
            output_index INTEGER,
            value_descriptor_json TEXT
          );
          INSERT INTO artifacts (artifact_id, run_id, step_id, producer_step_id, type, format, relative_path, sha256, size_bytes, created_at)
            SELECT artifact_id, run_id, step_id, producer_step_id, type, format, relative_path, sha256, size_bytes, created_at
            FROM artifacts_v3 ORDER BY rowid;
          DROP TABLE artifacts_v3;
        `);
      }
      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS artifacts_legacy_unique ON artifacts (run_id, step_id, type, format) WHERE output_name IS NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS artifacts_native_unique ON artifacts (run_id, step_id, output_name, output_index) WHERE output_name IS NOT NULL;
        CREATE INDEX IF NOT EXISTS artifacts_run ON artifacts (run_id);
      `);
      if (!(db.pragma("table_info(cache_entries)") as Array<{ name: string }>).some((column) => column.name === "payload_json")) {
        db.exec("ALTER TABLE cache_entries ADD COLUMN payload_json TEXT");
      }
      db.exec("UPDATE cache_entries SET generation_id = lower(hex(randomblob(16))) WHERE generation_id IS NULL");
      // Completed retention records from earlier versions remain completed, never pending.
      db.exec(`
        INSERT OR IGNORE INTO artifact_deletions
          (artifact_id, run_id, relative_path, sha256, size_bytes, state, created_at, updated_at)
        SELECT artifact_id, run_id, relative_path, sha256, 0, 'completed', pruned_at, pruned_at
        FROM pruned_artifacts;
        INSERT OR IGNORE INTO cache_deletions
          (cache_key, generation_id, state, created_at, updated_at)
        SELECT cache_key, lower(hex(randomblob(16))), 'completed', pruned_at, pruned_at
        FROM pruned_cache_entries;
      `);
      db.pragma(`user_version = ${SCHEMA_VERSION}`);
    })();
  }

  close(): void {
    this.db.close();
  }

  // --- plans and approvals ------------------------------------------------------------------

  recordPlan(source: WorkflowSource, plan: WorkflowPlan): WorkflowPlanRecord {
    const decoded = decodeWorkflowSource(source);
    if (decoded.malformedUtf8 || decoded.text === undefined) {
      throw missing(
        "WORKFLOW_INVALID_UTF8",
        "Cannot persist a workflow plan whose source is not valid UTF-8.",
        "Save the workflow as UTF-8 and plan it again.",
      );
    }
    const text = decoded.text;
    const sha256 =
      typeof source === "string" ? sha256Text(source) : createHash("sha256").update(source).digest("hex");
    if (sha256 !== plan.workflowSha256) {
      throw missing(
        "WORKFLOW_PLAN_SOURCE_MISMATCH",
        "The workflow source does not match the plan's byte hash.",
        "Plan the exact workflow bytes that will be stored and approved.",
      );
    }
    const parsed = parseWorkflowDocument(text, this.catalog ? { catalog: this.catalog } : {});
    if (!parsed.valid || !parsed.document) {
      throw missing("WORKFLOW_INVALID", "Cannot persist an invalid workflow plan.", "Validate the workflow first.");
    }
    if (isNativeWorkflowPlan(plan) && plan.apiVersion !== parsed.document.apiVersion) {
      throw missing("WORKFLOW_PLAN_SOURCE_MISMATCH", "The plan's API version does not match the workflow source.", "Plan the exact workflow bytes.");
    }
    if (isNativeWorkflowPlan(plan) && plan.execution.cache !== parsed.document.spec.execution.cache) {
      throw missing("WORKFLOW_PLAN_SOURCE_MISMATCH", "The plan's cache setting does not match the workflow source.", "Plan the exact workflow bytes.");
    }
    // Rejects an inconsistent shape-2 plan (snapshot/fingerprint/requirement/ID) before it is stored.
    parseStoredWorkflowPlan(JSON.stringify(plan));
    if (isNativeWorkflowPlan(plan)) {
      // The stored steps, dependencies, bindings and supplied parameters must be exactly what the source
      // compiles to (metadata only; no dependency hook runs here), not merely carry a valid plan hash.
      const compiled = validateWorkflow(text, this.catalog ? { catalog: this.catalog } : {});
      const project = (steps: ReadonlyArray<{ id: string; uses: string; needs: string[]; bindings: unknown; parameters: { supplied: unknown } }>): string =>
        canonicalSha256(steps.map((step) => ({ id: step.id, uses: step.uses, needs: step.needs, bindings: step.bindings, supplied: step.parameters.supplied })));
      if (!compiled.valid || !compiled.stepsV2 || project(compiled.stepsV2) !== project(plan.steps) || canonicalSha256(compiled.edges) !== canonicalSha256(plan.edges)) {
        throw missing("WORKFLOW_PLAN_SOURCE_MISMATCH", "The plan's steps do not match what the workflow source compiles to.", "Plan the exact workflow bytes.");
      }
    }
    this.db
      .prepare(
        `INSERT INTO plans (plan_id, schema_version, workflow_sha256, source_yaml, plan_json, cache_enabled, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(plan_id) DO NOTHING`,
      )
      .run(
        plan.planId,
        plan.schemaVersion,
        plan.workflowSha256,
        text,
        JSON.stringify(plan),
        parsed.document.spec.execution.cache ? 1 : 0,
        this.now(),
      );
    const record = this.getPlan(plan.planId);
    if (!record) throw missing("WORKFLOW_PLAN_NOT_FOUND", `Plan "${plan.planId}" was not stored.`, "Retry planning.");
    return record;
  }

  getPlan(planId: string): WorkflowPlanRecord | undefined {
    const row = this.db.prepare("SELECT * FROM plans WHERE plan_id = ?").get(planId) as Row | undefined;
    return row ? toPlan(row) : undefined;
  }

  createApproval(planId: string): WorkflowApprovalRecord {
    if (!this.getPlan(planId)) {
      throw missing(
        "WORKFLOW_PLAN_NOT_FOUND",
        `Unknown workflow plan "${planId}".`,
        "Plan the workflow again and approve the new plan ID.",
      );
    }
    const approvalId = randomUUID();
    this.db
      .prepare("INSERT INTO approvals (approval_id, plan_id, created_at) VALUES (?, ?, ?)")
      .run(approvalId, planId, this.now());
    return this.getApproval(approvalId)!;
  }

  getApproval(approvalId: string): WorkflowApprovalRecord | undefined {
    const row = this.db.prepare("SELECT * FROM approvals WHERE approval_id = ?").get(approvalId) as Row | undefined;
    return row ? toApproval(row) : undefined;
  }

  /** Atomically consumes an approval and claims one run. A second call returns the first run ID. */
  claimRun(
    approvalId: string,
    runId: string,
    stepIds: readonly string[],
    expectedPlanId?: string,
  ): { runId: string; created: boolean } {
    const claim = this.db.transaction((id: string, claimedRunId: string, steps: readonly string[]) => {
      const approval = this.getApproval(id);
      if (!approval) {
        throw missing(
          "WORKFLOW_APPROVAL_NOT_FOUND",
          `Unknown approval "${id}".`,
          "Approve the plan first with `moldesk workflow approve`.",
        );
      }
      if (expectedPlanId !== undefined && approval.planId !== expectedPlanId) {
        throw missing(
          "WORKFLOW_APPROVAL_PLAN_MISMATCH",
          `Approval "${id}" belongs to plan "${approval.planId}", not "${expectedPlanId}".`,
          "Approve the selected plan in a terminal and use the new approvalId.",
        );
      }
      if (approval.runId) return { runId: approval.runId, created: false };
      if (approval.consumedAt) {
        throw missing(
          "WORKFLOW_APPROVAL_USED",
          `Approval "${id}" was already used.`,
          "Create a new approval for another run.",
        );
      }
      const at = this.now();
      this.db
        .prepare(
          `INSERT INTO runs (run_id, plan_id, status, created_at, updated_at)
           VALUES (?, ?, 'queued', ?, ?)`,
        )
        .run(claimedRunId, approval.planId, at, at);
      const insertAttempt = this.db.prepare(
        `INSERT INTO step_attempts (attempt_id, run_id, step_id, attempt_number, status)
         VALUES (?, ?, ?, 1, 'pending')`,
      );
      for (const stepId of steps) insertAttempt.run(randomUUID(), claimedRunId, stepId);
      this.db
        .prepare("UPDATE approvals SET run_id = ?, consumed_at = ? WHERE approval_id = ?")
        .run(claimedRunId, at, id);
      this.insertEvent(claimedRunId, { runStatus: "queued", status: "queued" }, at);
      return { runId: claimedRunId, created: true };
    });
    return claim.immediate(approvalId, runId, stepIds);
  }

  // --- runs, attempts and events -------------------------------------------------------------

  getRun(runId: string): WorkflowRunRecord | undefined {
    const row = this.db.prepare("SELECT * FROM runs WHERE run_id = ?").get(runId) as Row | undefined;
    return row ? toRun(row) : undefined;
  }

  /**
   * Claims execution only when no live owner is running this run. A stale owner, the interrupted
   * transition and the new claim happen in one immediate transaction, so two processes racing to
   * resume cannot both win.
   */
  acquireRun(runId: string, owner: RunOwner): { acquired: boolean; run?: WorkflowRunRecord } {
    const claim = this.db.transaction((id: string, nextOwner: RunOwner) => {
      let run = this.getRun(id);
      if (!run) return { acquired: false };
      if (run.status === "succeeded" || run.status === "cancelled") return { acquired: false, run };
      if (run.status === "running") {
        if (this.isOwnerAlive(run)) return { acquired: false, run };
        const interruptedAt = this.now();
        this.db
          .prepare(
            `UPDATE runs SET status = 'interrupted', owner_id = NULL, owner_pid = NULL, owner_host = NULL,
               updated_at = ? WHERE run_id = ? AND status = 'running'`,
          )
          .run(interruptedAt, id);
        this.insertEvent(
          id,
          {
            runStatus: "interrupted",
            status: "interrupted",
            message: "The previous executor is no longer running.",
          },
          interruptedAt,
        );
        run = this.getRun(id)!;
      }
      const at = this.now();
      this.db
        .prepare(
          `UPDATE runs SET status = 'running', owner_id = ?, owner_pid = ?, owner_host = ?, updated_at = ?
           WHERE run_id = ?`,
        )
        .run(nextOwner.id, nextOwner.pid, nextOwner.host, at, id);
      this.insertEvent(id, { runStatus: "running", status: "running", message: "Executor claimed the run." }, at);
      return { acquired: true, run: this.getRun(id) };
    });
    return claim.immediate(runId, owner);
  }

  /** True when the recorded owner is on a different host: its liveness cannot be checked from here. */
  isOwnerOnForeignHost(run: WorkflowRunRecord): boolean {
    return Boolean(run.ownerId && run.ownerPid) && run.ownerHost !== os.hostname();
  }

  isOwnerAlive(run: WorkflowRunRecord): boolean {
    if (!run.ownerId || !run.ownerPid) return false;
    // A foreign-host owner cannot be probed; treat it as alive so it is never stolen.
    if (this.isOwnerOnForeignHost(run)) return true;
    try {
      process.kill(run.ownerPid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  }

  markInterrupted(runId: string, message = "The previous executor is no longer running."): void {
    const interrupt = this.db.transaction((id: string, text: string) => {
      const at = this.now();
      const result = this.db
        .prepare(
          `UPDATE runs SET status = 'interrupted', owner_id = NULL, owner_pid = NULL, owner_host = NULL, updated_at = ?
           WHERE run_id = ? AND status = 'running'`,
        )
        .run(at, id);
      if (result.changes > 0) this.insertEvent(id, { runStatus: "interrupted", status: "interrupted", message: text }, at);
    });
    interrupt.immediate(runId, message);
  }

  /** Throws WORKFLOW_OWNER_LOST unless `runs.owner_id` is still `ownerId`. Call inside a transaction. */
  private assertOwner(runId: string, ownerId: string): void {
    const row = this.db.prepare("SELECT owner_id FROM runs WHERE run_id = ?").get(runId) as
      | { owner_id: string | null }
      | undefined;
    if (!row || row.owner_id !== ownerId) {
      throw missing(
        "WORKFLOW_OWNER_LOST",
        `This executor no longer owns workflow run "${runId}".`,
        "Another process took over the run. Use `moldesk workflow status` to follow it.",
      );
    }
  }

  finishRun(runId: string, status: WorkflowRunStatus, error?: WorkflowErrorInfo, ownerId?: string): void {
    const finish = this.db.transaction((id: string, nextStatus: WorkflowRunStatus, nextError?: WorkflowErrorInfo) => {
      if (ownerId !== undefined) this.assertOwner(id, ownerId);
      const at = this.now();
      this.db
        .prepare(
          `UPDATE runs SET status = ?, error_code = ?, error_message = ?, owner_id = NULL, owner_pid = NULL,
             owner_host = NULL, updated_at = ?, finished_at = ? WHERE run_id = ?`,
        )
        .run(nextStatus, nextError?.code ?? null, nextError?.message ?? null, at, at, id);
      this.insertEvent(id, { runStatus: nextStatus, status: nextStatus, message: nextError?.message ?? null }, at);
    });
    finish.immediate(runId, status, error);
  }

  /**
   * Requests cancellation. A run with a live owner keeps a durable request flag the owner polls.
   * A run with no live owner (queued, interrupted, failed, or running under a dead owner) goes
   * straight to `cancelled`, and its pending/running attempts are closed, in one transaction.
   */
  requestCancel(runId: string): WorkflowRunRecord {
    const cancel = this.db.transaction((id: string) => {
      const run = this.getRun(id);
      if (!run) {
        throw missing("WORKFLOW_RUN_NOT_FOUND", `Unknown workflow run "${id}".`, "Check the run ID.");
      }
      if (run.status === "succeeded" || run.status === "cancelled") return run;
      const at = this.now();
      const liveOwner = run.status === "running" && this.isOwnerAlive(run);
      if (liveOwner) {
        this.db.prepare("UPDATE runs SET cancel_requested = 1, updated_at = ? WHERE run_id = ?").run(at, id);
        this.insertEvent(id, { status: "cancel_requested", message: "Cancellation requested." }, at);
        return this.getRun(id)!;
      }
      this.insertEvent(id, { status: "cancel_requested", message: "Cancellation requested." }, at);
      const open = this.db
        .prepare("SELECT * FROM step_attempts WHERE run_id = ? AND status IN ('pending', 'running') ORDER BY rowid")
        .all(id) as Row[];
      for (const row of open) {
        const attempt = toAttempt(row);
        if (attempt.status === "pending") {
          this.db
            .prepare("UPDATE step_attempts SET status = 'skipped', finished_at = ? WHERE attempt_id = ?")
            .run(at, attempt.attemptId);
          this.insertEvent(
            id,
            { stepId: attempt.stepId, attemptId: attempt.attemptId, status: "skipped", message: "The run was cancelled." },
            at,
          );
        } else {
          this.db
            .prepare(
              `UPDATE step_attempts SET status = 'cancelled', error_code = 'WORKFLOW_RUN_CANCELLED',
                 error_message = ?, finished_at = ? WHERE attempt_id = ?`,
            )
            .run("The run was cancelled.", at, attempt.attemptId);
          this.insertEvent(
            id,
            { stepId: attempt.stepId, attemptId: attempt.attemptId, status: "cancelled", message: "The run was cancelled." },
            at,
          );
        }
      }
      this.db
        .prepare(
          `UPDATE runs SET status = 'cancelled', cancel_requested = 1, owner_id = NULL, owner_pid = NULL,
             owner_host = NULL, updated_at = ?, finished_at = ? WHERE run_id = ?`,
        )
        .run(at, at, id);
      this.insertEvent(id, { runStatus: "cancelled", status: "cancelled", message: "Cancelled while no executor was running." }, at);
      return this.getRun(id)!;
    });
    return cancel.immediate(runId);
  }

  isCancelRequested(runId: string): boolean {
    const row = this.db.prepare("SELECT cancel_requested FROM runs WHERE run_id = ?").get(runId) as
      | { cancel_requested: number }
      | undefined;
    return row?.cancel_requested === 1;
  }

  listAttempts(runId: string): WorkflowAttemptRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM step_attempts WHERE run_id = ? ORDER BY rowid")
      .all(runId) as Row[];
    return rows.map(toAttempt);
  }

  latestAttempt(runId: string, stepId: string): WorkflowAttemptRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM step_attempts WHERE run_id = ? AND step_id = ? ORDER BY attempt_number DESC LIMIT 1")
      .get(runId, stepId) as Row | undefined;
    return row ? toAttempt(row) : undefined;
  }

  beginAttempt(attemptId: string, owner: RunOwner): WorkflowAttemptRecord {
    const begin = this.db.transaction((id: string) => {
      const existing = this.attemptById(id);
      if (!existing) throw missing("WORKFLOW_RUN_STATE_DAMAGED", `Unknown step attempt "${id}".`, "Start a new run.");
      this.assertOwner(existing.runId, owner.id);
      const at = this.now();
      this.db
        .prepare("UPDATE step_attempts SET status = 'running', owner_id = ?, started_at = ? WHERE attempt_id = ?")
        .run(owner.id, at, id);
      this.insertEvent(existing.runId, { stepId: existing.stepId, attemptId: id, status: "running" }, at);
      return this.attemptById(id)!;
    });
    return begin.immediate(attemptId);
  }

  createAttempt(
    runId: string,
    stepId: string,
    attemptNumber: number,
    owner: RunOwner,
  ): WorkflowAttemptRecord {
    const create = this.db.transaction(() => {
      this.assertOwner(runId, owner.id);
      const attemptId = randomUUID();
      const at = this.now();
      this.db
        .prepare(
          `INSERT INTO step_attempts (attempt_id, run_id, step_id, attempt_number, status, owner_id, started_at)
           VALUES (?, ?, ?, ?, 'running', ?, ?)`,
        )
        .run(attemptId, runId, stepId, attemptNumber, owner.id, at);
      this.insertEvent(runId, { stepId, attemptId, status: "running" }, at);
      return this.attemptById(attemptId)!;
    });
    return create.immediate();
  }

  /**
   * Links a child model run as soon as its record is durable. The update is owner-checked and
   * happens before the provider starts, so status and Studio logs can show the child run early.
   */
  recordChildRun(attemptId: string, childRunId: string, ownerId: string): WorkflowAttemptRecord {
    const record = this.db.transaction((id: string) => {
      const existing = this.attemptById(id);
      if (!existing) throw missing("WORKFLOW_RUN_STATE_DAMAGED", `Unknown step attempt "${id}".`, "Start a new run.");
      this.assertOwner(existing.runId, ownerId);
      this.db.prepare("UPDATE step_attempts SET child_run_id = ? WHERE attempt_id = ?").run(childRunId, id);
      return this.attemptById(id)!;
    });
    return record.immediate(attemptId);
  }

  /**
   * Writes an attempt's terminal status, its event and (for succeeded/cached) its artifact rows in
   * one transaction, so an attempt that never reached this call has no visible artifacts. If a
   * cancellation was requested before the transaction, the attempt becomes `cancelled` and
   * publishes nothing.
   */
  finishAttempt(
    attemptId: string,
    status: WorkflowStepStatus,
    options: {
      outputs?: WorkflowStoredOutputs;
      error?: WorkflowErrorInfo;
      cacheKey?: string;
      artifacts?: NewWorkflowArtifact[];
      ownerId?: string;
    } = {},
  ): WorkflowAttemptRecord {
    const finish = this.db.transaction((id: string) => {
      const existing = this.attemptById(id);
      if (!existing) throw missing("WORKFLOW_RUN_STATE_DAMAGED", `Unknown step attempt "${id}".`, "Start a new run.");
      if (options.ownerId !== undefined) this.assertOwner(existing.runId, options.ownerId);
      let nextStatus = status;
      let nextOutputs = options.outputs;
      let nextError = options.error;
      let artifacts = options.artifacts ?? [];
      if ((nextStatus === "succeeded" || nextStatus === "cached") && this.isCancelRequested(existing.runId)) {
        nextStatus = "cancelled";
        nextOutputs = undefined;
        artifacts = [];
        nextError = {
          code: "WORKFLOW_RUN_CANCELLED",
          message: "The run was cancelled before outputs were published.",
        };
      }
      if (nextStatus !== "succeeded" && nextStatus !== "cached") artifacts = [];
      const at = this.now();
      this.db
        .prepare(
          `UPDATE step_attempts SET status = ?, error_code = ?, error_message = ?, output_json = ?,
             cache_key = COALESCE(?, cache_key), child_run_id = COALESCE(?, child_run_id), finished_at = ?
           WHERE attempt_id = ?`,
        )
        .run(
          nextStatus,
          nextError?.code ?? null,
          nextError?.message ?? null,
          nextOutputs ? JSON.stringify(nextOutputs) : null,
          options.cacheKey ?? null,
          nextOutputs?.childRunId ?? null,
          at,
          id,
        );
      for (const artifact of artifacts) this.insertArtifact(artifact, at);
      const attempt = this.attemptById(id)!;
      this.insertEvent(
        attempt.runId,
        { stepId: attempt.stepId, attemptId: id, status: nextStatus, message: nextError?.message ?? null },
        at,
      );
      return attempt;
    });
    return finish.immediate(attemptId);
  }

  skipStep(runId: string, stepId: string, message: string, ownerId?: string): void {
    const skip = this.db.transaction(() => {
      if (ownerId !== undefined) this.assertOwner(runId, ownerId);
      const at = this.now();
      const latest = this.latestAttempt(runId, stepId);
      if (latest && (latest.status === "pending" || latest.status === "running")) {
        this.db
          .prepare("UPDATE step_attempts SET status = 'skipped', finished_at = ? WHERE attempt_id = ?")
          .run(at, latest.attemptId);
        this.insertEvent(runId, { stepId, attemptId: latest.attemptId, status: "skipped", message }, at);
      } else {
        this.insertEvent(runId, { stepId, status: "skipped", message }, at);
      }
    });
    skip.immediate();
  }

  listEvents(runId: string): WorkflowEventRecord[] {
    const rows = this.db.prepare("SELECT * FROM events WHERE run_id = ? ORDER BY id").all(runId) as Row[];
    return rows.map((row) => ({
      id: row["id"] as number,
      runId: row["run_id"] as string,
      runStatus: (row["run_status"] as WorkflowRunStatus | null) ?? null,
      stepId: (row["step_id"] as string | null) ?? null,
      attemptId: (row["attempt_id"] as string | null) ?? null,
      status: (row["status"] as string | null) ?? null,
      message: (row["message"] as string | null) ?? null,
      at: row["at"] as string,
    }));
  }

  private attemptById(attemptId: string): WorkflowAttemptRecord | undefined {
    const row = this.db.prepare("SELECT * FROM step_attempts WHERE attempt_id = ?").get(attemptId) as Row | undefined;
    return row ? toAttempt(row) : undefined;
  }

  private insertEvent(
    runId: string,
    event: { runStatus?: WorkflowRunStatus; stepId?: string; attemptId?: string; status?: string; message?: string | null },
    at = this.now(),
  ): void {
    this.db
      .prepare(
        "INSERT INTO events (run_id, run_status, step_id, attempt_id, status, message, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        runId,
        event.runStatus ?? null,
        event.stepId ?? null,
        event.attemptId ?? null,
        event.status ?? null,
        event.message ?? null,
        at,
      );
  }

  // --- artifacts and cache -------------------------------------------------------------------

  /** Inserts an artifact row. Only called from inside a `finishAttempt` transaction. */
  private insertArtifact(artifact: NewWorkflowArtifact, at: string): void {
    const native = artifact.outputName !== undefined;
    if (native && (artifact.outputIndex === undefined || !Number.isSafeInteger(artifact.outputIndex) || artifact.outputIndex < 0)) {
      throw missing("WORKFLOW_RUN_STATE_DAMAGED", `Artifact "${artifact.id}" has an invalid collection index.`, "Start a new run.");
    }
    const conflict = native
      ? "ON CONFLICT(run_id, step_id, output_name, output_index) WHERE output_name IS NOT NULL"
      : "ON CONFLICT(run_id, step_id, type, format) WHERE output_name IS NULL";
    this.db
      .prepare(
        `INSERT INTO artifacts (artifact_id, run_id, step_id, producer_step_id, type, format, relative_path, sha256, size_bytes, created_at,
                                output_name, output_index, value_descriptor_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ${conflict} DO UPDATE SET
           artifact_id = excluded.artifact_id, producer_step_id = excluded.producer_step_id,
           type = excluded.type, format = excluded.format,
           relative_path = excluded.relative_path, sha256 = excluded.sha256,
           size_bytes = excluded.size_bytes, created_at = excluded.created_at,
           value_descriptor_json = excluded.value_descriptor_json`,
      )
      .run(
        artifact.id,
        artifact.runId,
        artifact.stepId,
        artifact.producerStepId,
        artifact.type,
        artifact.format,
        artifact.relativePath,
        artifact.sha256,
        artifact.sizeBytes,
        at,
        artifact.outputName ?? null,
        artifact.outputIndex ?? null,
        artifact.valueDescriptor ? JSON.stringify(artifact.valueDescriptor) : null,
      );
  }

  listArtifacts(runId: string): WorkflowArtifactRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM artifacts WHERE run_id = ? ORDER BY rowid")
      .all(runId) as Row[];
    return rows.map(toArtifact);
  }

  getCache(cacheKey: string): WorkflowCacheRecord | undefined {
    return toCache(
      this.db.prepare("SELECT * FROM cache_entries WHERE cache_key = ?").get(cacheKey) as Row | undefined,
    );
  }

  /**
   * Publishes a cache entry and its files in one immediate transaction. A pending deletion for the
   * same key is superseded, so an older prune selection cannot delete this generation.
   */
  publishCache(
    cacheKey: string,
    files: WorkflowCacheFile[],
    writeFiles: (generationId: string) => void,
    payload?: WorkflowNativeCachePayload,
  ): WorkflowCacheRecord {
    const publish = this.db.transaction(() => {
      const at = this.now();
      const generationId = randomUUID();
      writeFiles(generationId);
      this.db
        .prepare(
          `INSERT INTO cache_entries (cache_key, files_json, created_at, generation_id, payload_json) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(cache_key) DO UPDATE SET
             files_json = excluded.files_json, created_at = excluded.created_at,
             generation_id = excluded.generation_id, payload_json = excluded.payload_json`,
        )
        .run(cacheKey, JSON.stringify(files), at, generationId, payload ? JSON.stringify(payload) : null);
      this.db
        .prepare(
          `UPDATE cache_deletions SET state = 'superseded', error_code = NULL, error_message = NULL,
             updated_at = ? WHERE cache_key = ? AND state = 'pending'`,
        )
        .run(at, cacheKey);
      return this.getCache(cacheKey)!;
    });
    return publish.immediate();
  }

  putCache(cacheKey: string, files: WorkflowCacheFile[]): void {
    this.publishCache(cacheKey, files, () => undefined);
  }

  /** True only after a completed retention deletion; pending and superseded work is not "pruned". */
  isArtifactPruned(artifactId: string): boolean {
    const row = this.db
      .prepare("SELECT state FROM artifact_deletions WHERE artifact_id = ?")
      .get(artifactId) as { state: string } | undefined;
    return row?.state === "completed";
  }

  /**
   * Computes what retention would remove, including pending work from an earlier failure or
   * interruption. CPU cache entries expire after 30 days and artifacts of succeeded/cancelled runs
   * after 90 days. Runs, plans, approvals and events are never candidates, and active or resumable
   * runs keep every artifact.
   */
  planPrune(now: string = this.now()): WorkflowPrunePlan {
    const nowMs = Date.parse(now);
    const cacheCutoff = new Date(nowMs - CPU_CACHE_RETENTION_DAYS * DAY_MS).toISOString();
    const artifactCutoff = new Date(nowMs - TERMINAL_ARTIFACT_RETENTION_DAYS * DAY_MS).toISOString();
    const artifactRows = this.db
      .prepare(
        `SELECT a.artifact_id, a.run_id, a.step_id, a.relative_path, a.sha256, a.size_bytes,
                r.finished_at, d.state AS deletion_state
         FROM artifacts a JOIN runs r ON r.run_id = a.run_id
         LEFT JOIN artifact_deletions d ON d.artifact_id = a.artifact_id
         WHERE r.status IN ('succeeded', 'cancelled')
           AND COALESCE(r.finished_at, r.updated_at) < ?
           AND (d.state IS NULL OR d.state = 'pending')
         ORDER BY a.rowid`,
      )
      .all(artifactCutoff) as Row[];

    const pendingCacheRows = this.db
      .prepare(
        `SELECT d.cache_key, COALESCE(c.created_at, d.created_at) AS created_at,
                d.generation_id, d.state AS deletion_state
         FROM cache_deletions d
         LEFT JOIN cache_entries c ON c.cache_key = d.cache_key
         WHERE d.state = 'pending'`,
      )
      .all() as Row[];
    const expiredCacheRows = this.db
      .prepare(
        `SELECT c.cache_key, c.created_at, c.generation_id, d.state AS deletion_state
         FROM cache_entries c
         LEFT JOIN cache_deletions d ON d.cache_key = c.cache_key
         WHERE c.created_at < ?
           AND (d.state IS NULL OR d.state IN ('completed', 'superseded'))`,
      )
      .all(cacheCutoff) as Row[];

    const cacheEntries = new Map<string, PrunableCacheEntry>();
    for (const row of [...pendingCacheRows, ...expiredCacheRows]) {
      const cacheKey = row["cache_key"] as string;
      const entry: PrunableCacheEntry = {
        cacheKey,
        generationId: row["generation_id"] as string,
        createdAt: row["created_at"] as string,
        ...(row["deletion_state"] ? { deletionState: row["deletion_state"] as WorkflowDeletionState } : {}),
      };
      const existing = cacheEntries.get(cacheKey);
      if (!existing || existing.deletionState !== "pending") cacheEntries.set(cacheKey, entry);
    }

    return {
      applied: false,
      cacheCutoff,
      artifactCutoff,
      cacheEntries: [...cacheEntries.values()].sort(
        (left, right) => left.createdAt.localeCompare(right.createdAt) || left.cacheKey.localeCompare(right.cacheKey),
      ),
      artifacts: artifactRows.map((row) => ({
        artifactId: row["artifact_id"] as string,
        runId: row["run_id"] as string,
        stepId: row["step_id"] as string,
        relativePath: row["relative_path"] as string,
        sha256: row["sha256"] as string,
        sizeBytes: row["size_bytes"] as number,
        finishedAt: (row["finished_at"] as string | null) ?? null,
        ...(row["deletion_state"] ? { deletionState: row["deletion_state"] as WorkflowDeletionState } : {}),
      })),
      outcomes: [],
      errors: [],
      removedArtifacts: 0,
      removedCacheEntries: 0,
    };
  }

  /** Persists every selected deletion as pending before the caller touches the filesystem. */
  beginPrune(plan: WorkflowPrunePlan, now: string = this.now()): void {
    const begin = this.db.transaction((next: WorkflowPrunePlan) => {
      const pendingArtifact = this.db.prepare(
        `INSERT INTO artifact_deletions
           (artifact_id, run_id, relative_path, sha256, size_bytes, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
         ON CONFLICT(artifact_id) DO NOTHING`,
      );
      for (const artifact of next.artifacts) {
        pendingArtifact.run(
          artifact.artifactId,
          artifact.runId,
          artifact.relativePath,
          artifact.sha256,
          artifact.sizeBytes,
          now,
          now,
        );
      }
      const pendingCache = this.db.prepare(
        `INSERT INTO cache_deletions
           (cache_key, generation_id, state, created_at, updated_at)
         VALUES (?, ?, 'pending', ?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET
           generation_id = excluded.generation_id, state = 'pending', error_code = NULL,
           error_message = NULL, updated_at = excluded.updated_at
         WHERE cache_deletions.generation_id != excluded.generation_id
            OR cache_deletions.state != 'pending'`,
      );
      for (const entry of next.cacheEntries) {
        pendingCache.run(entry.cacheKey, entry.generationId, now, now);
      }
    });
    begin.immediate(plan);
  }

  /** Applies one pending artifact deletion under a write transaction; errors leave the work pending. */
  applyArtifactDeletion(
    artifactId: string,
    remove: (artifact: PrunableArtifact) => void,
    now: string = this.now(),
  ): WorkflowPruneOutcome {
    const apply = this.db.transaction(() => {
      const row = this.db
        .prepare("SELECT * FROM artifact_deletions WHERE artifact_id = ?")
        .get(artifactId) as Row | undefined;
      if (!row) return { kind: "artifact" as const, id: artifactId, state: "skipped" as const };
      if (row["state"] !== "pending") {
        return { kind: "artifact" as const, id: artifactId, state: row["state"] as WorkflowDeletionState };
      }
      const artifact: PrunableArtifact = {
        artifactId,
        runId: row["run_id"] as string,
        stepId: "",
        relativePath: row["relative_path"] as string,
        sha256: row["sha256"] as string,
        sizeBytes: row["size_bytes"] as number,
        finishedAt: null,
      };
      try {
        remove(artifact);
      } catch (error) {
        const info = deletionErrorInfo(error);
        this.db
          .prepare(
            `UPDATE artifact_deletions SET state = 'pending', error_code = ?, error_message = ?,
               updated_at = ? WHERE artifact_id = ?`,
          )
          .run(info.code, info.message, now, artifactId);
        return { kind: "artifact" as const, id: artifactId, state: "pending" as const, error: info };
      }
      this.db
        .prepare(
          `UPDATE artifact_deletions SET state = 'completed', error_code = NULL, error_message = NULL,
             updated_at = ? WHERE artifact_id = ?`,
        )
        .run(now, artifactId);
      return { kind: "artifact" as const, id: artifactId, state: "completed" as const };
    });
    return apply.immediate();
  }

  /**
   * Applies one pending cache deletion while holding the write transaction through filesystem
   * removal and finalization. A refreshed generation or ineligible entry becomes `superseded`.
   */
  applyCacheDeletion(
    cacheKey: string,
    cacheCutoff: string,
    removeFiles: (entry: WorkflowCacheRecord | undefined, generationId: string) => void,
    now: string = this.now(),
  ): WorkflowPruneOutcome {
    const apply = this.db.transaction(() => {
      const deletion = this.db
        .prepare("SELECT * FROM cache_deletions WHERE cache_key = ?")
        .get(cacheKey) as Row | undefined;
      if (!deletion) return { kind: "cache" as const, id: cacheKey, state: "skipped" as const };
      if (deletion["state"] !== "pending") {
        return { kind: "cache" as const, id: cacheKey, state: deletion["state"] as WorkflowDeletionState };
      }
      const generationId = deletion["generation_id"] as string;
      const record = toCache(
        this.db.prepare("SELECT * FROM cache_entries WHERE cache_key = ?").get(cacheKey) as Row | undefined,
      );
      const supersede = (): WorkflowPruneOutcome => {
        this.db
          .prepare(
            `UPDATE cache_deletions SET state = 'superseded', error_code = NULL, error_message = NULL,
               updated_at = ? WHERE cache_key = ?`,
          )
          .run(now, cacheKey);
        return { kind: "cache" as const, id: cacheKey, state: "superseded" as const };
      };
      if (record && record.generationId !== generationId) return supersede();
      if (record && record.createdAt >= cacheCutoff) return supersede();
      try {
        removeFiles(record, generationId);
      } catch (error) {
        const info = deletionErrorInfo(error);
        this.db
          .prepare(
            `UPDATE cache_deletions SET state = 'pending', error_code = ?, error_message = ?,
               updated_at = ? WHERE cache_key = ?`,
          )
          .run(info.code, info.message, now, cacheKey);
        return { kind: "cache" as const, id: cacheKey, state: "pending" as const, error: info };
      }
      if (record) {
        this.db
          .prepare("DELETE FROM cache_entries WHERE cache_key = ? AND generation_id = ?")
          .run(cacheKey, generationId);
      }
      this.db
        .prepare(
          `UPDATE cache_deletions SET state = 'completed', error_code = NULL, error_message = NULL,
             updated_at = ? WHERE cache_key = ?`,
        )
        .run(now, cacheKey);
      return { kind: "cache" as const, id: cacheKey, state: "completed" as const };
    });
    return apply.immediate();
  }
}

/** Persists a validated plan so its ID can be approved and executed later. */
export function storeWorkflowPlan(
  source: WorkflowSource,
  plan: WorkflowPlan,
  options: { paths?: MoldeskPaths; catalog?: WorkflowOperationCatalog } = {},
): WorkflowPlanRecord {
  const store = WorkflowStore.open(options.paths ?? getMoldeskPaths(), options.catalog ? { catalog: options.catalog } : {});
  try {
    return store.recordPlan(source, plan);
  } finally {
    store.close();
  }
}

export function getWorkflowPlan(
  planId: string,
  options: { paths?: MoldeskPaths } = {},
): WorkflowPlanRecord | undefined {
  const store = WorkflowStore.open(options.paths ?? getMoldeskPaths());
  try {
    return store.getPlan(planId);
  } finally {
    store.close();
  }
}

export function createWorkflowApproval(
  planId: string,
  options: { paths?: MoldeskPaths } = {},
): WorkflowApprovalRecord {
  const store = WorkflowStore.open(options.paths ?? getMoldeskPaths());
  try {
    return store.createApproval(planId);
  } finally {
    store.close();
  }
}
