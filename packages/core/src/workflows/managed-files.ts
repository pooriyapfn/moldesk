import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isWithinRoot, type MoldeskPaths } from "@moldesk/runtime";
import { MoldeskError } from "../errors.js";
import { ensureToolDirectory } from "../operations/tool-workspace.js";
import { sha256File } from "../hash.js";
import { resolveWorkflowModelRequirement, type WorkflowModelRequirement } from "./compiler.js";
import type { WorkflowErrorInfo } from "./store.js";

export function workflowError(code: string, message: string, remediation: string, details?: Record<string, unknown>): MoldeskError {
  return new MoldeskError({ code, message, remediation, details });
}

export function errorInfo(error: unknown, fallbackCode: string): WorkflowErrorInfo {
  if (error instanceof MoldeskError) return { code: error.code, message: error.message };
  return { code: fallbackCode, message: error instanceof Error ? error.message : String(error) };
}

export function atomicWrite(file: string, contents: string): void {
  const temporary = `${file}.tmp-${process.pid}-${randomUUID()}`;
  fs.writeFileSync(temporary, contents, { mode: 0o600 });
  fs.renameSync(temporary, file);
}

export function canonicalWorkspaceSource(value: string, workspaceRoot: string, name: string): string {
  const root = path.resolve(workspaceRoot);
  let rootReal: string;
  try {
    if (!fs.statSync(root).isDirectory()) throw new Error("not a directory");
    rootReal = fs.realpathSync(root);
  } catch {
    throw workflowError(
      "WORKFLOW_WORKSPACE_NOT_FOUND",
      `Workspace root not found: ${root}.`,
      "Restart Studio against an existing workspace directory.",
    );
  }
  const absolute = path.resolve(value);
  if (!isWithinRoot(root, absolute) && !isWithinRoot(rootReal, absolute)) {
    throw workflowError(
      "WORKFLOW_INPUT_OUTSIDE_WORKSPACE",
      `Workflow input "${name}" resolves outside the workspace: ${absolute}.`,
      "Choose an input inside the configured Studio workspace.",
    );
  }
  let real: string;
  try {
    real = fs.realpathSync(absolute);
  } catch {
    throw workflowError(
      "INPUT_NOT_FOUND",
      `Workflow input "${name}" is missing: ${absolute}.`,
      "Restore the input file and plan the workflow again.",
    );
  }
  if (!isWithinRoot(rootReal, real)) {
    throw workflowError(
      "WORKFLOW_INPUT_OUTSIDE_WORKSPACE",
      `Workflow input "${name}" escapes the workspace through a symlink: ${real}.`,
      "Choose an input inside the configured Studio workspace.",
    );
  }
  return real;
}

export function sha256FileSync(file: string): string {
  // Staging is bounded by the planner's input limits; a sync hash keeps staging atomic and simple.
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

export async function verifyManagedFile(
  runDir: string,
  relativePath: string,
  expected: { sha256: string; sizeBytes: number },
): Promise<string> {
  const root = path.resolve(runDir);
  const absolute = path.resolve(root, relativePath);
  const outside = (): MoldeskError =>
    workflowError(
      "WORKFLOW_ARTIFACT_OUTSIDE_RUN",
      `Artifact escapes the run directory: ${relativePath}.`,
      "Start a new run from a fresh approval; do not reuse this run directory.",
    );
  if (!isWithinRoot(root, absolute)) throw outside();
  const damaged = (what: string): MoldeskError =>
    workflowError(
      "WORKFLOW_ARTIFACT_DAMAGED",
      `Artifact ${what}: ${relativePath}.`,
      "Start a new run from a fresh approval; this run's outputs can no longer be trusted.",
    );
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(absolute);
  } catch {
    throw damaged("is missing");
  }
  if (stat.isSymbolicLink() || !stat.isFile()) throw damaged("is not a regular file");
  // A symlinked directory with an apparently correct leaf is not a managed file either.
  let probe = root;
  for (const part of path.relative(root, path.dirname(absolute)).split(path.sep).filter(Boolean)) {
    probe = path.join(probe, part);
    let parentStat: fs.Stats;
    try {
      parentStat = fs.lstatSync(probe);
    } catch {
      throw damaged("is missing");
    }
    if (parentStat.isSymbolicLink()) {
      let target: string | undefined;
      try {
        target = fs.realpathSync(probe);
      } catch {
        target = undefined;
      }
      if (target !== undefined && !isWithinRoot(fs.realpathSync(root), target)) throw outside();
      throw damaged("is under a symlinked directory");
    }
    if (!parentStat.isDirectory()) throw damaged("is under a non-directory path");
  }
  let realRoot: string;
  let realFile: string;
  try {
    realRoot = fs.realpathSync(root);
    realFile = fs.realpathSync(absolute);
  } catch {
    throw damaged("is missing");
  }
  if (!isWithinRoot(realRoot, realFile)) throw outside();
  if (stat.size !== expected.sizeBytes) throw damaged("size changed");
  const sha256 = await sha256File(absolute);
  if (sha256 !== expected.sha256) throw damaged("hash changed");
  return absolute;
}

export function cacheDirectory(paths: MoldeskPaths, cacheKey: string): string {
  return path.join(paths.cache, "workflows", cacheKey);
}


/** Rechecks the installed model binding against the plan before any paid/slow work starts. */
export function verifyModelRequirement(planned: WorkflowModelRequirement, paths: MoldeskPaths): void {
  const resolution = resolveWorkflowModelRequirement(planned.name, paths);
  const current = resolution.requirement;
  if (!current || resolution.diagnostics.length > 0) {
    throw workflowError(
      "WORKFLOW_MODEL_INSTALLATION_MISMATCH",
      resolution.diagnostics[0]?.message ?? `${planned.name} is no longer available.`,
      "Reinstall the matching model, then plan and approve the workflow again.",
      { diagnostics: resolution.diagnostics },
    );
  }
  if (
    current.installationId !== planned.installationId ||
    current.manifestSha256 !== planned.manifestSha256 ||
    current.runtime.fingerprint !== planned.runtime.fingerprint ||
    current.environmentFingerprint !== planned.environmentFingerprint
  ) {
    throw workflowError(
      "WORKFLOW_MODEL_INSTALLATION_MISMATCH",
      `The installed ${planned.name} environment changed after planning.`,
      "Plan and approve the workflow again against the current installation.",
    );
  }
}

/**
 * Workflow-facing wrapper around the shared confined directory creation in
 * `operations/tool-workspace.ts`. Translates its artifact errors into workflow errors.
 */
export function ensureManagedDirectory(root: string, target: string): void {
  const absolute = path.resolve(target);
  try {
    ensureToolDirectory(root, target);
  } catch (error) {
    if (error instanceof MoldeskError && error.code === "OPERATION_ARTIFACT_INVALID") {
      throw workflowError(
        "WORKFLOW_ARTIFACT_OUTSIDE_RUN",
        `Managed directory is not a confined regular directory: ${absolute} (${error.message}).`,
        "Start a new run from a fresh approval; do not reuse this run directory.",
      );
    }
    throw error;
  }
}
