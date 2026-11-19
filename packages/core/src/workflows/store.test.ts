import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { getMoldeskPaths } from "@moldesk/runtime";
import { MoldeskError } from "../errors.js";
import { installFakeModel } from "../testSupport/operation-fixture.js";
import { planWorkflow, type WorkflowPlanV2 } from "./compiler.js";
import { computeWorkflowPlanIdV2 } from "./plan-compatibility.js";
import { WorkflowStore } from "./store.js";

const require = createRequire(import.meta.url);

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");
const EXAMPLES = path.join(REPO_ROOT, "examples/workflows");
const FIXTURE = path.join(REPO_ROOT, "packages/visualizer/test/fixtures/1CRN.pdb");

const temporaries: string[] = [];

function tempPaths() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "moldesk-workflow-store-"));
  temporaries.push(home);
  return getMoldeskPaths({ MOLDESK_HOME: home });
}

afterEach(() => {
  for (const dir of temporaries.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function examplePlan(paths: ReturnType<typeof tempPaths>) {
  const source = fs.readFileSync(path.join(EXAMPLES, "structure-analysis.yaml"), "utf8");
  const result = await planWorkflow(source, { inputs: { structure: FIXTURE }, paths });
  expect(result.valid, JSON.stringify(result.diagnostics)).toBe(true);
  return { source, plan: result.plan! };
}

describe("WorkflowStore", () => {
  it("persists plans, consumes one approval exactly once and appends ordered events", async () => {
    const paths = tempPaths();
    const { source, plan } = await examplePlan(paths);
    const approvalId = (() => {
      const store = WorkflowStore.open(paths);
      try {
        const stored = store.recordPlan(source, plan);
        expect(stored.planId).toBe(plan.planId);
        expect(stored.cacheEnabled).toBe(true);
        expect(store.recordPlan(source, plan).planId).toBe(plan.planId);

        const approval = store.createApproval(plan.planId);
        expect(store.getApproval(approval.approvalId)?.consumedAt).toBeNull();

        const first = store.claimRun(approval.approvalId, "2026-01-01T00-00-00-000Z-run", ["import", "analyze"]);
        expect(first).toEqual({ runId: "2026-01-01T00-00-00-000Z-run", created: true });
        const second = store.claimRun(approval.approvalId, "2026-01-01T00-00-00-000Z-other", ["import", "analyze"]);
        expect(second).toEqual({ runId: first.runId, created: false });

        expect(store.getRun(first.runId)?.status).toBe("queued");
        expect(store.listAttempts(first.runId).map((attempt) => attempt.status)).toEqual(["pending", "pending"]);
        expect(store.listEvents(first.runId).map((event) => event.status)).toEqual(["queued"]);

        // No executor owns a queued run, so cancellation is immediate and closes pending attempts.
        expect(store.requestCancel(first.runId).status).toBe("cancelled");
        expect(store.isCancelRequested(first.runId)).toBe(true);
        expect(store.listAttempts(first.runId).map((attempt) => attempt.status)).toEqual(["skipped", "skipped"]);
        expect(store.listEvents(first.runId).map((event) => event.status)).toEqual([
          "queued",
          "cancel_requested",
          "skipped",
          "skipped",
          "cancelled",
        ]);
        return approval.approvalId;
      } finally {
        store.close();
      }
    })();

    const reopened = WorkflowStore.open(paths);
    try {
      expect(reopened.getPlan(plan.planId)?.workflowSha256).toBe(plan.workflowSha256);
      expect(reopened.getApproval(approvalId)?.runId).toBe("2026-01-01T00-00-00-000Z-run");
    } finally {
      reopened.close();
    }
  });

  it("stores the exact accepted workflow bytes for later approval and execution", async () => {
    const paths = tempPaths();
    const suffix = Buffer.from("\n# café ☃\n", "utf8");
    const source = Buffer.concat([fs.readFileSync(path.join(EXAMPLES, "structure-analysis.yaml")), suffix]);
    const planned = await planWorkflow(source, { inputs: { structure: FIXTURE }, paths });
    expect(planned.valid, JSON.stringify(planned.diagnostics)).toBe(true);
    const store = WorkflowStore.open(paths);
    try {
      const stored = store.recordPlan(source, planned.plan!);
      expect(Buffer.from(stored.source, "utf8").equals(source)).toBe(true);
      expect(stored.workflowSha256).toBe(planned.plan!.workflowSha256);
    } finally {
      store.close();
    }
  });

  it("refuses an approval claimed for a different expected plan", async () => {
    const paths = tempPaths();
    const { source, plan } = await examplePlan(paths);
    const store = WorkflowStore.open(paths);
    try {
      store.recordPlan(source, plan);
      const approval = store.createApproval(plan.planId);
      expect(() => store.claimRun(approval.approvalId, "run-wrong-plan", ["import", "analyze"], "f".repeat(64))).toThrow(
        expect.objectContaining({ code: "WORKFLOW_APPROVAL_PLAN_MISMATCH" }),
      );
      expect(store.getApproval(approval.approvalId)).toMatchObject({ runId: null, consumedAt: null });
      expect(store.getRun("run-wrong-plan")).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it("forward-migrates a schema-1 database by adding the child run column", () => {
    const paths = tempPaths();
    fs.mkdirSync(paths.state, { recursive: true });
    const file = path.join(paths.state, "workflows.sqlite");
    const Database = require("better-sqlite3") as typeof import("better-sqlite3");
    const old = new Database(file);
    old.exec(`
      CREATE TABLE step_attempts (
        attempt_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        step_id TEXT NOT NULL,
        attempt_number INTEGER NOT NULL,
        status TEXT NOT NULL,
        owner_id TEXT,
        cache_key TEXT,
        error_code TEXT,
        error_message TEXT,
        output_json TEXT,
        started_at TEXT,
        finished_at TEXT,
        UNIQUE(run_id, step_id, attempt_number)
      );
      PRAGMA user_version = 1;
    `);
    old.close();

    WorkflowStore.openFile(file).close();
    const check = new Database(file);
    try {
      const columns = check.pragma("table_info(step_attempts)") as Array<{ name: string }>;
      expect(columns.map((column) => column.name)).toContain("child_run_id");
      expect(check.pragma("user_version", { simple: true })).toBe(4);
    } finally {
      check.close();
    }
  });

  it("forward-migrates a schema-2 database and preserves completed retention and cache reads", () => {
    const paths = tempPaths();
    fs.mkdirSync(paths.state, { recursive: true });
    const file = path.join(paths.state, "workflows.sqlite");
    const Database = require("better-sqlite3") as typeof import("better-sqlite3");
    const old = new Database(file);
    old.exec(`
      CREATE TABLE cache_entries (
        cache_key TEXT PRIMARY KEY,
        files_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      INSERT INTO cache_entries VALUES ('legacy-cache', '[]', '2025-01-01T00:00:00.000Z');
      CREATE TABLE pruned_artifacts (
        artifact_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        relative_path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        pruned_at TEXT NOT NULL
      );
      INSERT INTO pruned_artifacts VALUES ('legacy-artifact', 'legacy-run', 'steps/a/file.pdb', '${"c".repeat(64)}', '2025-01-01T00:00:00.000Z');
      CREATE TABLE pruned_cache_entries (cache_key TEXT PRIMARY KEY, pruned_at TEXT NOT NULL);
      INSERT INTO pruned_cache_entries VALUES ('legacy-pruned-cache', '2025-01-01T00:00:00.000Z');
      PRAGMA user_version = 2;
    `);
    old.close();

    const store = WorkflowStore.openFile(file);
    try {
      expect(store.isArtifactPruned("legacy-artifact")).toBe(true);
      const legacyCache = store.getCache("legacy-cache");
      expect(legacyCache?.cacheKey).toBe("legacy-cache");
      expect(legacyCache?.generationId).toMatch(/^[a-f0-9]{32}$/);
    } finally {
      store.close();
    }
    const check = new Database(file);
    try {
      expect(check.pragma("user_version", { simple: true })).toBe(4);
      expect(
        (check.prepare("SELECT state FROM artifact_deletions WHERE artifact_id = 'legacy-artifact'").get() as { state: string })
          .state,
      ).toBe("completed");
      expect(
        (check.prepare("SELECT state FROM cache_deletions WHERE cache_key = 'legacy-pruned-cache'").get() as { state: string })
          .state,
      ).toBe("completed");
      expect(
        (check.prepare("SELECT generation_id FROM cache_entries WHERE cache_key = 'legacy-cache'").get() as {
          generation_id: string;
        }).generation_id,
      ).toMatch(/^[a-f0-9]{32}$/);
    } finally {
      check.close();
    }
  });

  it("forward-migrates a schema-3 database: keeps artifact rows and order, nulls native columns, and allows many items per collection", async () => {
    const paths = tempPaths();
    const { source, plan } = await examplePlan(paths);
    const first = WorkflowStore.open(paths);
    first.recordPlan(source, plan);
    const approval = first.createApproval(plan.planId);
    const { runId } = first.claimRun(approval.approvalId, "run-1", ["import", "analyze"]);
    first.close();

    // Rebuild the pre-4 shapes by hand: UNIQUE(run_id, step_id, type, format), no payload column.
    const file = path.join(paths.state, "workflows.sqlite");
    const Database = require("better-sqlite3") as typeof import("better-sqlite3");
    const old = new Database(file);
    old.exec(`
      DROP INDEX artifacts_legacy_unique; DROP INDEX artifacts_native_unique; DROP INDEX artifacts_run;
      DROP TABLE artifacts;
      CREATE TABLE artifacts (
        artifact_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(run_id), step_id TEXT NOT NULL,
        producer_step_id TEXT NOT NULL, type TEXT NOT NULL, format TEXT NOT NULL, relative_path TEXT NOT NULL,
        sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL, created_at TEXT NOT NULL,
        UNIQUE(run_id, step_id, type, format)
      );
      INSERT INTO artifacts VALUES ('${runId}:import:structure', '${runId}', 'import', 'import', 'protein_structure', 'pdb', 'steps/import/attempt-1/structure.pdb', '${"a".repeat(64)}', 5, '2025-01-01T00:00:00.000Z');
      INSERT INTO artifacts VALUES ('${runId}:analyze:report', '${runId}', 'analyze', 'analyze', 'json', 'json', 'steps/analyze/attempt-1/report.json', '${"b".repeat(64)}', 7, '2025-01-01T00:00:01.000Z');
      ALTER TABLE cache_entries DROP COLUMN payload_json;
      PRAGMA user_version = 3;
    `);
    old.close();

    const store = WorkflowStore.openFile(file);
    try {
      const rows = store.listArtifacts(runId);
      expect(rows.map((row) => row.id)).toEqual([`${runId}:import:structure`, `${runId}:analyze:report`]);
      expect(rows.every((row) => row.outputName === undefined && row.outputIndex === undefined && row.valueDescriptor === undefined)).toBe(true);
      expect(rows[0]).toMatchObject({ type: "protein_structure", format: "pdb", sizeBytes: 5 });

      // A native collection may now hold several files with the same semantic and extension.
      const owner = { id: "owner-a", pid: process.pid, host: os.hostname() };
      store.acquireRun(runId, owner);
      const attempt = store.createAttempt(runId, "analyze", 2, owner);
      const descriptor = { kind: "file" as const, semantic: "sequence" as const, formats: [".fa"] };
      const item = (index: number) => ({
        id: `${runId}:analyze.sequences.${index}`,
        runId,
        stepId: "analyze",
        producerStepId: "analyze",
        type: "sequence",
        format: ".fa",
        relativePath: `steps/analyze/attempt-2/outputs/sequences/${index}.fa`,
        sha256: String(index).repeat(64),
        sizeBytes: 3,
        outputName: "sequences",
        outputIndex: index,
        valueDescriptor: descriptor,
      });
      store.finishAttempt(attempt.attemptId, "succeeded", {
        outputs: { schemaVersion: 2, outputs: { sequences: { value: descriptor, items: [0, 1].map((i) => ({ relativePath: item(i).relativePath, sha256: item(i).sha256, sizeBytes: 3, extension: ".fa" })) }, empty: { value: descriptor, items: [] } }, groups: [] },
        artifacts: [item(0), item(1)],
        ownerId: owner.id,
      });
      const native = store.listArtifacts(runId).filter((row) => row.outputName === "sequences");
      expect(native.map((row) => [row.id, row.outputIndex])).toEqual([
        [`${runId}:analyze.sequences.0`, 0],
        [`${runId}:analyze.sequences.1`, 1],
      ]);
      expect(native[0]!.valueDescriptor).toEqual(descriptor);
      const outputs = store.latestAttempt(runId, "analyze")!.outputs as { outputs: Record<string, { items: unknown[] }> };
      expect(outputs.outputs["empty"]!.items).toEqual([]); // empty collections survive the round trip
    } finally {
      store.close();
    }
    const check = new Database(file);
    try {
      expect(check.pragma("user_version", { simple: true })).toBe(4);
      expect((check.pragma("table_info(cache_entries)") as Array<{ name: string }>).map((c) => c.name)).toContain("payload_json");
    } finally {
      check.close();
    }
    WorkflowStore.openFile(file).close(); // re-opening an already-migrated database is a no-op
  });

  it("publishes a whole native collection or nothing, even when a later item is invalid", async () => {
    const paths = tempPaths();
    const { source, plan } = await examplePlan(paths);
    const store = WorkflowStore.open(paths);
    try {
      store.recordPlan(source, plan);
      const approval = store.createApproval(plan.planId);
      const { runId } = store.claimRun(approval.approvalId, "run-1", ["import", "analyze"]);
      const owner = { id: "owner-a", pid: process.pid, host: os.hostname() };
      store.acquireRun(runId, owner);
      const attempt = store.beginAttempt(store.latestAttempt(runId, "import")!.attemptId, owner);
      const good = {
        id: `${runId}:import.sequences.0`, runId, stepId: "import", producerStepId: "import", type: "sequence", format: ".fa",
        relativePath: "a/0.fa", sha256: "a".repeat(64), sizeBytes: 1, outputName: "sequences", outputIndex: 0,
      };
      const bad = { ...good, id: `${runId}:import.sequences.1`, outputIndex: -1 };
      expect(() => store.finishAttempt(attempt.attemptId, "succeeded", { artifacts: [good, bad], ownerId: owner.id })).toThrow();
      expect(store.listArtifacts(runId)).toEqual([]);
      expect(store.latestAttempt(runId, "import")!.status).toBe("running");
    } finally {
      store.close();
    }
  });

  describe("transactions and ownership", () => {
    const live = () => ({ id: "owner-a", pid: process.pid, host: os.hostname() });

    async function queuedRun(paths: ReturnType<typeof tempPaths>) {
      const { source, plan } = await examplePlan(paths);
      const store = WorkflowStore.open(paths);
      store.recordPlan(source, plan);
      const approval = store.createApproval(plan.planId);
      const { runId } = store.claimRun(approval.approvalId, "run-1", ["import", "analyze"]);
      return { store, runId };
    }

    const artifact = (runId: string) => ({
      id: `${runId}:import:structure`,
      runId,
      stepId: "import",
      producerStepId: "import",
      type: "protein_structure" as const,
      format: "pdb",
      relativePath: "steps/import/attempt-1/structure.pdb",
      sha256: "a".repeat(64),
      sizeBytes: 1,
    });

    it("keeps a durable request flag for a running run with a live owner", async () => {
      const { store, runId } = await queuedRun(tempPaths());
      try {
        store.acquireRun(runId, live());
        const run = store.requestCancel(runId);
        expect(run).toMatchObject({ status: "running", cancelRequested: true, ownerId: "owner-a" });
        expect(store.listEvents(runId).at(-1)?.status).toBe("cancel_requested");
      } finally {
        store.close();
      }
    });

    it("cancels an interrupted or dead-owner run directly and closes its open attempts", async () => {
      const { store, runId } = await queuedRun(tempPaths());
      try {
        const owner = { id: "dead", pid: 2147483646, host: os.hostname() };
        store.acquireRun(runId, owner);
        const attempt = store.beginAttempt(store.latestAttempt(runId, "import")!.attemptId, owner);
        expect(store.isOwnerAlive(store.getRun(runId)!)).toBe(false);

        expect(store.requestCancel(runId)).toMatchObject({ status: "cancelled", ownerId: null });
        expect(store.listAttempts(runId).map((item) => [item.stepId, item.status])).toEqual([
          ["import", "cancelled"],
          ["analyze", "skipped"],
        ]);
        expect(store.listAttempts(runId)[0]!.attemptId).toBe(attempt.attemptId);
      } finally {
        store.close();
      }
    });

    it("never steals an owner on another host", async () => {
      const { store, runId } = await queuedRun(tempPaths());
      try {
        store.acquireRun(runId, { id: "remote", pid: 1, host: "another-host.invalid" });
        const run = store.getRun(runId)!;
        expect(store.isOwnerAlive(run)).toBe(true);
        expect(store.isOwnerOnForeignHost(run)).toBe(true);
        expect(store.acquireRun(runId, live()).acquired).toBe(false);
        expect(store.requestCancel(runId).status).toBe("running");
      } finally {
        store.close();
      }
    });

    it("records an interrupted event only when the update changed a row", async () => {
      const { store, runId } = await queuedRun(tempPaths());
      try {
        const before = store.listEvents(runId).length;
        store.markInterrupted(runId);
        expect(store.listEvents(runId)).toHaveLength(before);
        expect(store.getRun(runId)?.status).toBe("queued");

        store.acquireRun(runId, live());
        store.markInterrupted(runId);
        store.markInterrupted(runId);
        expect(store.listEvents(runId).filter((event) => event.status === "interrupted")).toHaveLength(1);
      } finally {
        store.close();
      }
    });

    it("transitions a stale owner to interrupted and claims in one transaction", async () => {
      const { store, runId } = await queuedRun(tempPaths());
      try {
        const dead = { id: "dead", pid: 2147483646, host: os.hostname() };
        expect(store.acquireRun(runId, dead).acquired).toBe(true);
        expect(store.isOwnerAlive(store.getRun(runId)!)).toBe(false);

        expect(store.acquireRun(runId, live()).acquired).toBe(true);
        expect(store.getRun(runId)).toMatchObject({ status: "running", ownerId: "owner-a" });
        const statuses = store.listEvents(runId).map((event) => event.status);
        expect(statuses.filter((status) => status === "interrupted")).toHaveLength(1);
        expect(statuses.at(-1)).toBe("running");
      } finally {
        store.close();
      }
    });

    it("records a child run ID early with an owner check and reads older attempts without one", async () => {
      const { store, runId } = await queuedRun(tempPaths());
      try {
        const owner = live();
        store.acquireRun(runId, owner);
        const attempt = store.beginAttempt(store.latestAttempt(runId, "import")!.attemptId, owner);
        expect(attempt.childRunId).toBeNull();

        expect(() => store.recordChildRun(attempt.attemptId, "child-early", "stranger")).toThrow(/no longer owns/);
        expect(store.recordChildRun(attempt.attemptId, "child-early", owner.id).childRunId).toBe("child-early");

        store.finishAttempt(attempt.attemptId, "succeeded", { outputs: { outputs: {} }, ownerId: owner.id });
        expect(store.latestAttempt(runId, "import")).toMatchObject({ childRunId: "child-early", status: "succeeded" });

        const plain = store.beginAttempt(store.latestAttempt(runId, "analyze")!.attemptId, owner);
        store.finishAttempt(plain.attemptId, "succeeded", { outputs: { outputs: {} }, ownerId: owner.id });
        expect(store.latestAttempt(runId, "analyze")?.childRunId).toBeNull();
      } finally {
        store.close();
      }
    });

    it("rejects executor writes from an owner that no longer holds the run", async () => {
      const { store, runId } = await queuedRun(tempPaths());
      try {
        const owner = live();
        store.acquireRun(runId, owner);
        const pending = store.latestAttempt(runId, "import")!;
        const stranger = { ...owner, id: "stranger" };
        const events = store.listEvents(runId).length;

        expect(() => store.beginAttempt(pending.attemptId, stranger)).toThrow(/no longer owns/);
        expect(() => store.createAttempt(runId, "import", 2, stranger)).toThrow(/no longer owns/);
        expect(() => store.finishAttempt(pending.attemptId, "succeeded", { artifacts: [artifact(runId)], ownerId: "stranger" })).toThrow(
          expect.objectContaining({ code: "WORKFLOW_OWNER_LOST" }),
        );
        expect(() => store.finishRun(runId, "failed", undefined, "stranger")).toThrow(expect.objectContaining({ code: "WORKFLOW_OWNER_LOST" }));
        expect(() => store.skipStep(runId, "analyze", "x", "stranger")).toThrow(/no longer owns/);

        expect(store.getRun(runId)?.status).toBe("running");
        expect(store.latestAttempt(runId, "import")?.status).toBe("pending");
        expect(store.listArtifacts(runId)).toEqual([]);
        expect(store.listEvents(runId)).toHaveLength(events);
      } finally {
        store.close();
      }
    });

    it("commits the terminal status, event and artifacts together", async () => {
      const { store, runId } = await queuedRun(tempPaths());
      try {
        const owner = live();
        store.acquireRun(runId, owner);
        const attempt = store.beginAttempt(store.latestAttempt(runId, "import")!.attemptId, owner);
        expect(store.listArtifacts(runId)).toEqual([]);

        store.finishAttempt(attempt.attemptId, "succeeded", { artifacts: [artifact(runId)], ownerId: owner.id });
        expect(store.listArtifacts(runId).map((item) => item.id)).toEqual([`${runId}:import:structure`]);
        expect(store.listEvents(runId).at(-1)).toMatchObject({ attemptId: attempt.attemptId, status: "succeeded" });
      } finally {
        store.close();
      }
    });

    it("turns a success into a cancellation, publishing no artifact, when cancel was requested first", async () => {
      const { store, runId } = await queuedRun(tempPaths());
      try {
        const owner = live();
        store.acquireRun(runId, owner);
        const attempt = store.beginAttempt(store.latestAttempt(runId, "import")!.attemptId, owner);
        store.requestCancel(runId);

        const finished = store.finishAttempt(attempt.attemptId, "succeeded", {
          outputs: { outputs: {} },
          artifacts: [artifact(runId)],
          ownerId: owner.id,
        });
        expect(finished).toMatchObject({ status: "cancelled", outputs: null, error: { code: "WORKFLOW_RUN_CANCELLED" } });
        expect(store.listArtifacts(runId)).toEqual([]);
      } finally {
        store.close();
      }
    });
  });

  describe("retention", () => {
    const OLD = "2026-01-01T00:00:00.000Z";
    const LATER = "2026-06-01T00:00:00.000Z";
    const owner = { id: "retention-owner", pid: process.pid, host: os.hostname() };
    const artifactFor = (runId: string) => ({
      id: `${runId}:import:structure`,
      runId,
      stepId: "import",
      producerStepId: "import",
      type: "protein_structure" as const,
      format: "pdb",
      relativePath: "steps/import/attempt-1/structure.pdb",
      sha256: "b".repeat(64),
      sizeBytes: 10,
    });

    async function seedOldData(paths: ReturnType<typeof tempPaths>) {
      const { source, plan } = await examplePlan(paths);
      const store = WorkflowStore.open(paths, { now: () => OLD });
      store.recordPlan(source, plan);
      const approval = store.createApproval(plan.planId);
      const { runId } = store.claimRun(approval.approvalId, "old-run", ["import", "analyze"]);
      store.acquireRun(runId, owner);
      const attempt = store.beginAttempt(store.latestAttempt(runId, "import")!.attemptId, owner);
      const artifact = artifactFor(runId);
      store.finishAttempt(attempt.attemptId, "succeeded", {
        outputs: { outputs: {} },
        artifacts: [artifact],
        ownerId: owner.id,
      });
      store.finishRun(runId, "succeeded", undefined, owner.id);
      store.putCache("old-cache", []);
      store.close();
      return { approvalId: approval.approvalId, runId, artifact };
    }

    it("reports and applies CPU cache and terminal artifact retention while preserving history", async () => {
      const paths = tempPaths();
      const seeded = await seedOldData(paths);
      const later = WorkflowStore.open(paths, { now: () => LATER });
      try {
        later.putCache("new-cache", []);
        const planned = later.planPrune(LATER);
        expect(planned.applied).toBe(false);
        expect(planned.outcomes).toEqual([]);
        expect(planned.errors).toEqual([]);
        expect(planned.cacheEntries.map((entry) => entry.cacheKey)).toEqual(["old-cache"]);
        expect(planned.artifacts.map((entry) => entry.artifactId)).toEqual([seeded.artifact.id]);
        expect(later.getCache("old-cache")).toBeDefined();

        later.beginPrune(planned, LATER);
        expect(later.applyArtifactDeletion(seeded.artifact.id, () => undefined, LATER).state).toBe("completed");
        expect(
          later.applyCacheDeletion("old-cache", planned.cacheCutoff, () => undefined, LATER).state,
        ).toBe("completed");
        expect(later.isArtifactPruned(seeded.artifact.id)).toBe(true);
        expect(later.getCache("old-cache")).toBeUndefined();
        expect(later.getCache("new-cache")).toBeDefined();
        expect(later.listArtifacts(seeded.runId)).toHaveLength(1);
        expect(later.getRun(seeded.runId)?.status).toBe("succeeded");
        expect(later.getApproval(seeded.approvalId)?.consumedAt).toBe(OLD);
        expect(later.planPrune(LATER).artifacts).toEqual([]);
        later.putCache("old-cache", []);
        expect(later.getCache("old-cache")).toBeDefined();
      } finally {
        later.close();
      }
    });

    it("leaves files and deletion states intact on a dry run", async () => {
      const paths = tempPaths();
      const seeded = await seedOldData(paths);
      const later = WorkflowStore.open(paths, { now: () => LATER });
      try {
        const first = later.planPrune(LATER);
        expect(first.artifacts).toHaveLength(1);
        expect(first.cacheEntries).toHaveLength(1);
        const second = later.planPrune(LATER);
        expect(second.artifacts).toEqual(first.artifacts);
        expect(second.cacheEntries).toEqual(first.cacheEntries);
        expect(later.isArtifactPruned(seeded.artifact.id)).toBe(false);
        expect(later.getCache("old-cache")).toBeDefined();
      } finally {
        later.close();
      }
    });

    it("keeps pending work after an error and finishes it on the next apply", async () => {
      const paths = tempPaths();
      const seeded = await seedOldData(paths);
      const later = WorkflowStore.open(paths, { now: () => LATER });
      try {
        const planned = later.planPrune(LATER);
        later.beginPrune(planned, LATER);
        const failure = new MoldeskError({
          code: "EACCES",
          message: "permission denied",
          remediation: "fix permissions",
        });
        expect(later.applyArtifactDeletion(seeded.artifact.id, () => { throw failure; }, LATER)).toMatchObject({
          state: "pending",
          error: { code: "EACCES" },
        });
        expect(later.applyCacheDeletion("old-cache", planned.cacheCutoff, () => { throw failure; }, LATER)).toMatchObject({
          state: "pending",
          error: { code: "EACCES" },
        });
        expect(later.isArtifactPruned(seeded.artifact.id)).toBe(false);
        expect(later.getCache("old-cache")).toBeDefined();
        expect(later.planPrune(LATER).artifacts[0]?.deletionState).toBe("pending");
      } finally {
        later.close();
      }

      const retried = WorkflowStore.open(paths, { now: () => LATER });
      try {
        const planned = retried.planPrune(LATER);
        expect(planned.artifacts).toHaveLength(1);
        expect(planned.cacheEntries).toHaveLength(1);
        retried.beginPrune(planned, LATER);
        expect(retried.applyArtifactDeletion(seeded.artifact.id, () => undefined, LATER).state).toBe("completed");
        expect(retried.applyCacheDeletion("old-cache", planned.cacheCutoff, () => undefined, LATER).state).toBe(
          "completed",
        );
        expect(retried.isArtifactPruned(seeded.artifact.id)).toBe(true);
        expect(retried.getCache("old-cache")).toBeUndefined();
      } finally {
        retried.close();
      }
    });

    it("retries a pending deletion after interruption and recovers from an already absent target", async () => {
      const paths = tempPaths();
      const seeded = await seedOldData(paths);
      const store = WorkflowStore.open(paths, { now: () => LATER });
      try {
        const planned = store.planPrune(LATER);
        store.beginPrune(planned, LATER);
      } finally {
        store.close();
      }
      const reopened = WorkflowStore.open(paths, { now: () => LATER });
      try {
        const planned = reopened.planPrune(LATER);
        expect(planned.artifacts[0]?.deletionState).toBe("pending");
        reopened.beginPrune(planned, LATER);
        // The interruption happened after filesystem removal but before completion.
        expect(reopened.applyArtifactDeletion(seeded.artifact.id, () => undefined, LATER).state).toBe("completed");
        expect(
          reopened.applyCacheDeletion("old-cache", planned.cacheCutoff, () => undefined, LATER).state,
        ).toBe("completed");
        expect(reopened.isArtifactPruned(seeded.artifact.id)).toBe(true);
      } finally {
        reopened.close();
      }
    });

    it("supersedes an old cache selection when another connection publishes a new generation", async () => {
      const paths = tempPaths();
      await seedOldData(paths);
      const pruner = WorkflowStore.open(paths, { now: () => LATER });
      const publisher = WorkflowStore.open(paths, { now: () => LATER });
      try {
        const planned = pruner.planPrune(LATER);
        pruner.beginPrune(planned, LATER);
        const oldEntry = pruner.getCache("old-cache")!;
        const published = publisher.publishCache("old-cache", oldEntry.files, () => undefined);
        expect(published.generationId).not.toBe(oldEntry.generationId);

        let called = false;
        const outcome = pruner.applyCacheDeletion(
          "old-cache",
          planned.cacheCutoff,
          () => {
            called = true;
          },
          LATER,
        );
        expect(outcome.state).toBe("superseded");
        expect(called).toBe(false);
        expect(pruner.getCache("old-cache")?.generationId).toBe(published.generationId);
      } finally {
        publisher.close();
        pruner.close();
      }
    });

    it("supersedes a pending old generation after an interrupted apply", async () => {
      const paths = tempPaths();
      await seedOldData(paths);
      const first = WorkflowStore.open(paths, { now: () => LATER });
      const planned = first.planPrune(LATER);
      first.beginPrune(planned, LATER);
      first.close();

      const pruner = WorkflowStore.open(paths, { now: () => LATER });
      const publisher = WorkflowStore.open(paths, { now: () => LATER });
      try {
        const pending = pruner.getCache("old-cache")!;
        const published = publisher.publishCache("old-cache", pending.files, () => undefined);
        const retryPlan = pruner.planPrune(LATER);
        const outcome = pruner.applyCacheDeletion(
          "old-cache",
          retryPlan.cacheCutoff,
          () => {
            throw new Error("must not delete a refreshed generation");
          },
          LATER,
        );
        expect(outcome.state).toBe("superseded");
        expect(pruner.getCache("old-cache")?.generationId).toBe(published.generationId);
      } finally {
        publisher.close();
        pruner.close();
      }
    });

    it("coordinates a two-process publication race with pruning deterministically", async () => {
      const paths = tempPaths();
      await seedOldData(paths);
      const parent = WorkflowStore.open(paths, { now: () => LATER });
      const planned = parent.planPrune(LATER);
      const selected = planned.cacheEntries[0]!;
      parent.close();

      const barrier = fs.mkdtempSync(path.join(os.tmpdir(), "moldesk-cache-race-"));
      temporaries.push(barrier);
      const ready = path.join(barrier, "publisher-ready");
      const started = path.join(barrier, "pruner-started");
      const release = path.join(barrier, "release");
      const moduleUrl = pathToFileURL(path.resolve(import.meta.dirname, "store.ts")).href;
      const publisherScript = path.join(barrier, "publisher.mjs");
      const prunerScript = path.join(barrier, "pruner.mjs");
      fs.writeFileSync(
        publisherScript,
        `import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { WorkflowStore } from ${JSON.stringify(moduleUrl)};
const [pathsJson, later, key] = process.argv.slice(2);
const store = WorkflowStore.open(JSON.parse(pathsJson), { now: () => later });
const entry = store.getCache(key);
const published = store.publishCache(key, entry ? entry.files : [], () => {
  fs.writeFileSync(process.env.BARRIER_READY, "1");
  execFileSync("sh", ["-c", 'while [ ! -f "$BARRIER_RELEASE" ]; do sleep 0.02; done']);
});
console.log(JSON.stringify({ generationId: published.generationId }));
`,
      );
      fs.writeFileSync(
        prunerScript,
        `import fs from "node:fs";
import { WorkflowStore } from ${JSON.stringify(moduleUrl)};
const [pathsJson, later, key] = process.argv.slice(2);
const store = WorkflowStore.open(JSON.parse(pathsJson), { now: () => later });
fs.writeFileSync(process.env.BARRIER_STARTED, "1");
const plan = store.planPrune(later);
store.beginPrune(plan, later);
let called = false;
const outcome = store.applyCacheDeletion(key, plan.cacheCutoff, () => { called = true; }, later);
console.log(JSON.stringify({ outcome, called, generationId: store.getCache(key)?.generationId ?? null }));
`,
      );

      const waitFor = async (file: string): Promise<void> => {
        const deadline = Date.now() + 15000;
        while (!fs.existsSync(file)) {
          if (Date.now() > deadline) throw new Error(`timed out waiting for ${file}`);
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      };
      const run = (script: string, env: NodeJS.ProcessEnv) =>
        new Promise<{ code: number | null; out: string }>((resolve, reject) => {
          const child = spawn(process.execPath, ["--import", "tsx", script, JSON.stringify(paths), LATER, selected.cacheKey], {
            cwd: REPO_ROOT,
            env: { ...process.env, ...env },
            stdio: ["ignore", "pipe", "pipe"],
          });
          let out = "";
          child.stdout.on("data", (chunk) => (out += String(chunk)));
          child.stderr.on("data", () => undefined);
          child.on("error", reject);
          child.on("close", (code) => resolve({ code, out }));
        });

      const publisher = run(publisherScript, { BARRIER_READY: ready, BARRIER_RELEASE: release });
      await waitFor(ready);
      const pruner = run(prunerScript, { BARRIER_STARTED: started });
      await waitFor(started);
      fs.writeFileSync(release, "1");
      const [published, pruned] = await Promise.all([publisher, pruner]);
      expect(published.code).toBe(0);
      expect(pruned.code).toBe(0);
      const publishedResult = JSON.parse(published.out.trim().split("\n").at(-1)!) as { generationId: string };
      const prunedResult = JSON.parse(pruned.out.trim().split("\n").at(-1)!) as {
        outcome: { state: string };
        called: boolean;
        generationId: string | null;
      };
      expect(prunedResult.outcome.state).toBe("superseded");
      expect(prunedResult.called).toBe(false);
      expect(prunedResult.generationId).toBe(publishedResult.generationId);

      const check = WorkflowStore.open(paths, { now: () => LATER });
      try {
        expect(check.getCache(selected.cacheKey)?.generationId).toBe(publishedResult.generationId);
      } finally {
        check.close();
      }
    }, 30000);

    it("keeps artifacts of active, failed, and interrupted runs", async () => {
      const paths = tempPaths();
      const { source, plan } = await examplePlan(paths);
      const store = WorkflowStore.open(paths, { now: () => OLD });
      try {
        store.recordPlan(source, plan);
        for (const [runId, finish] of [
          ["active-run", false],
          ["failed-run", true],
        ] as const) {
          const approval = store.createApproval(plan.planId);
          const claimed = store.claimRun(approval.approvalId, runId, ["import", "analyze"]);
          store.acquireRun(claimed.runId, owner);
          const attempt = store.beginAttempt(store.latestAttempt(claimed.runId, "import")!.attemptId, owner);
          store.finishAttempt(attempt.attemptId, "succeeded", {
            outputs: { outputs: {} },
            artifacts: [artifactFor(claimed.runId)],
            ownerId: owner.id,
          });
          if (finish) store.finishRun(claimed.runId, "failed", { code: "WORKFLOW_STEP_FAILED", message: "boom" }, owner.id);
        }
        expect(store.planPrune(LATER).artifacts).toEqual([]);
      } finally {
        store.close();
      }
    });
  });

  it("refuses to persist an inconsistent shape-2 plan even when its plan ID is recomputed", async () => {
    const paths = tempPaths();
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
    const planned = await planWorkflow(source, { inputs: { backbone: FIXTURE }, paths });
    expect(planned.valid, JSON.stringify(planned.diagnostics)).toBe(true);
    const good = planned.plan as WorkflowPlanV2;
    const broken = JSON.parse(JSON.stringify(good)) as WorkflowPlanV2;
    broken.steps[0]!.outputs.splice(0, 1);
    broken.steps[0]!.bindings.push({ input: "ghost", value: broken.steps[0]!.bindings[0]!.value, source: broken.steps[0]!.bindings[0]!.source });
    const { planId: _id, diagnostics: _d, ...body } = broken;
    broken.planId = computeWorkflowPlanIdV2(body);
    const store = WorkflowStore.open(paths);
    try {
      expect(() => store.recordPlan(source, broken)).toThrowError(expect.objectContaining({ code: "WORKFLOW_PLAN_INVALID" }));
      expect(store.getPlan(broken.planId)).toBeUndefined();
      expect(store.recordPlan(source, good).planId).toBe(good.planId);
    } finally {
      store.close();
    }
  });
});
