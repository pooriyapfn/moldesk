/**
 * Confined workspace for one tool execution. Every operation validates each existing path
 * component (no user symlinks, no escapes) BEFORE it creates or writes anything, and installation
 * of files is exclusive so nothing is ever overwritten.
 */
import fs from "node:fs";
import path from "node:path";
import { isWithinRoot } from "@moldesk/runtime";
import { MoldeskError } from "../errors.js";
import {
  assertOperationDirectory,
  copyOperationArtifact,
  readOperationArtifact,
  type OperationFileIdentity,
} from "./artifacts.js";
import type { OperationJsonValue } from "@moldesk/adapters";

export interface ToolWorkspaceInput extends OperationFileIdentity {
  readonly root: string;
}

export interface ToolWorkspace {
  /** Absolute workspace directory. */
  readonly root: string;
  /** Absolute path of a workspace-relative path after validation (nothing is created). */
  resolve(relative: string): string;
  mkdir(relative: string): void;
  writeJson(relative: string, data: OperationJsonValue): Promise<void>;
  writeFile(relative: string, bytes: Uint8Array | string): Promise<void>;
  /** Copy a verified bound file input into the workspace. */
  copyInput(port: string, relative: string): Promise<void>;
}

function unsafe(message: string, details?: Record<string, unknown>): never {
  throw new MoldeskError({
    code: "OPERATION_ARTIFACT_INVALID",
    message,
    remediation: "Use a confined, regular directory inside the managed root.",
    details,
  });
}

/**
 * Create `target` under `root` one component at a time. Every existing component is validated
 * (no symlinks anywhere, including those that stay inside the root; /tmp and /var OS aliases are
 * tolerated) before anything is created beneath it.
 */
export function ensureToolDirectory(root: string, target: string): void {
  const base = path.resolve(root);
  const absolute = path.resolve(target);
  if (!isWithinRoot(base, absolute)) unsafe(`Directory is outside its root: ${absolute}`, { reason: "outside-root" });
  assertOperationDirectory(base, base);
  let current = base;
  for (const part of path.relative(base, absolute).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    let present = true;
    try {
      fs.lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      present = false;
    }
    if (!present) fs.mkdirSync(current, { mode: 0o700 });
    assertOperationDirectory(current, base);
  }
}

/** Validate a workspace-relative POSIX path. Rejects absolute, traversal, NUL, backslash and empty parts. */
export function assertSafeRelativePath(relative: unknown): asserts relative is string {
  if (typeof relative !== "string" || relative.length === 0 || relative.includes("\0") || relative.includes("\\")) {
    unsafe("Workspace path must be a nonempty relative POSIX path.");
  }
  if (relative.startsWith("/") || /^[A-Za-z]:/.test(relative)) unsafe(`Workspace path must be relative: ${relative}`);
  for (const part of relative.split("/")) {
    if (part === "" || part === "." || part === "..") unsafe(`Workspace path has an unsafe component: ${relative}`);
  }
}

export function createToolWorkspace(options: {
  root: string;
  inputs: ReadonlyMap<string, ToolWorkspaceInput>;
  signal?: AbortSignal;
}): ToolWorkspace {
  const root = path.resolve(options.root);
  const absoluteOf = (relative: string): string => {
    assertSafeRelativePath(relative);
    const absolute = path.resolve(root, ...relative.split("/"));
    if (!isWithinRoot(root, absolute) || absolute === root) unsafe(`Workspace path escapes the workspace: ${relative}`);
    return absolute;
  };
  const prepareParent = (absolute: string): void => ensureToolDirectory(root, path.dirname(absolute));

  return Object.freeze({
    root,
    resolve: absoluteOf,
    mkdir(relative: string): void {
      ensureToolDirectory(root, absoluteOf(relative));
    },
    async writeFile(relative: string, bytes: Uint8Array | string): Promise<void> {
      const absolute = absoluteOf(relative);
      prepareParent(absolute);
      let fd: number | undefined;
      try {
        // "wx" is O_CREAT|O_EXCL: it fails on any existing entry, including a symlink.
        fd = fs.openSync(absolute, "wx", 0o600);
        fs.writeSync(fd, typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") unsafe(`Workspace file already exists: ${relative}`);
        throw error;
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    },
    async writeJson(relative: string, data: OperationJsonValue): Promise<void> {
      await this.writeFile(relative, `${JSON.stringify(data, null, 2)}\n`);
    },
    async copyInput(port: string, relative: string): Promise<void> {
      const input = options.inputs.get(port);
      if (!input) unsafe(`No bound file input named "${port}".`);
      const absolute = absoluteOf(relative);
      prepareParent(absolute);
      await copyOperationArtifact(input, absolute, {
        sourceRoot: input.root,
        destinationRoot: root,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    },
  });
}

/** Re-read a file in the workspace and return its verified identity (exported for the runner). */
export async function readWorkspaceFile(
  root: string,
  relative: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<OperationFileIdentity> {
  assertSafeRelativePath(relative);
  return readOperationArtifact(path.resolve(root, ...relative.split("/")), {
    root,
    maxBytes,
    ...(signal ? { signal } : {}),
  });
}
