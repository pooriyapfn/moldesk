/**
 * Shared artifact primitives for operation execution: streaming identity, confinement and safe
 * copies. Everything fails as `OPERATION_ARTIFACT_INVALID` (or `OPERATION_CANCELLED`) so callers can
 * translate to input-, output- or workflow-specific errors.
 *
 * Filesystem checks narrow, but cannot eliminate, the window between verification and use on a
 * hostile concurrent filesystem; this module does not claim stronger guarantees than that.
 */
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isWithinRoot } from "@moldesk/runtime";
import { MoldeskError } from "../errors.js";

export interface OperationFileIdentity {
  readonly path: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

export interface OperationArtifactOptions {
  root?: string;
  maxBytes?: number;
  signal?: AbortSignal;
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
/** OS-owned aliases (macOS `/tmp` and `/var` are symlinks into `/private`). Nothing else may be a symlink. */
const OS_ALIASES = ["/tmp", "/var"];

function invalid(message: string, details?: Record<string, unknown>): never {
  throw new MoldeskError({
    code: "OPERATION_ARTIFACT_INVALID",
    message,
    remediation: "Use an unchanged regular file inside its managed directory.",
    details,
  });
}

function outside(message: string): never {
  invalid(message, { reason: "outside-root" });
}

function cancelled(): never {
  throw new MoldeskError({
    code: "OPERATION_CANCELLED",
    message: "The operation was cancelled.",
    remediation: "Retry when ready.",
  });
}

function checkSignal(signal: AbortSignal | undefined): void {
  if (signal?.aborted) cancelled();
}

function checkIdentity(file: OperationFileIdentity): void {
  if (
    typeof file !== "object" ||
    file === null ||
    typeof file.path !== "string" ||
    file.path.length === 0 ||
    file.path.includes("\0") ||
    typeof file.sha256 !== "string" ||
    !SHA256_PATTERN.test(file.sha256) ||
    typeof file.sizeBytes !== "number" ||
    !Number.isSafeInteger(file.sizeBytes) ||
    file.sizeBytes <= 0
  ) {
    invalid("Artifact identity must have a path, a lowercase SHA-256 and a positive safe-integer size.");
  }
}

/** Map a permitted OS alias (`/tmp`, `/var`) to its real location so lexical comparisons agree. */
function normalizeAlias(absolute: string): string {
  for (const alias of OS_ALIASES) {
    if (absolute === alias || absolute.startsWith(`${alias}${path.sep}`)) {
      try {
        if (fs.lstatSync(alias).isSymbolicLink()) return path.join(fs.realpathSync(alias), absolute.slice(alias.length));
      } catch {
        return absolute;
      }
    }
  }
  return absolute;
}

/** Reject a symlink in any component, including intermediate directories; require every component to exist. */
function assertNoSymlinks(absolute: string): void {
  let current = path.parse(absolute).root;
  for (const part of absolute.slice(current.length).split(path.sep)) {
    if (part === "") continue;
    current = path.join(current, part);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch {
      invalid(`Path component does not exist: ${current}`);
    }
    if (stat.isSymbolicLink() && !OS_ALIASES.includes(current)) invalid(`Symlink in artifact path: ${current}`);
  }
}

/** Validate a managed root directory itself: a real directory with no symlinked component. */
function validateRoot(root: string): { lexical: string; real: string } {
  if (typeof root !== "string" || root.length === 0 || root.includes("\0")) invalid("Invalid managed root.");
  const lexical = normalizeAlias(path.resolve(root));
  assertNoSymlinks(lexical);
  let real: string;
  try {
    if (!fs.lstatSync(lexical).isDirectory()) invalid(`Managed root is not a directory: ${lexical}`);
    real = fs.realpathSync(lexical);
  } catch (error) {
    if (error instanceof MoldeskError) throw error;
    return invalid(`Cannot read managed root: ${lexical}`);
  }
  return { lexical, real };
}

function confine(absolute: string, root: { lexical: string; real: string } | undefined): void {
  if (!root) return;
  if (!isWithinRoot(root.lexical, absolute)) outside(`Path is outside its managed root: ${absolute}`);
  let real: string;
  try {
    real = fs.realpathSync(absolute);
  } catch {
    return invalid(`Cannot resolve path: ${absolute}`);
  }
  if (!isWithinRoot(root.real, real)) outside(`Path resolves outside its managed root: ${absolute}`);
}

async function hashFile(file: string, signal: AbortSignal | undefined): Promise<{ sha256: string; sizeBytes: number }> {
  const hash = createHash("sha256");
  let sizeBytes = 0;
  try {
    for await (const chunk of fs.createReadStream(file)) {
      checkSignal(signal);
      hash.update(chunk as Buffer);
      sizeBytes += (chunk as Buffer).length;
    }
  } catch (error) {
    if (error instanceof MoldeskError) throw error;
    return invalid(`Cannot read artifact: ${file}`);
  }
  checkSignal(signal);
  return { sha256: hash.digest("hex"), sizeBytes };
}

/**
 * Validate, without mutating anything, that `directory` is an existing real directory inside `root`
 * with no user-controlled symlink in any component. Reuses the same root, alias and confinement
 * checks as artifact reads.
 */
export function assertOperationDirectory(directory: string, root: string): void {
  const validatedRoot = validateRoot(root);
  if (typeof directory !== "string" || directory.length === 0 || directory.includes("\0")) invalid("Invalid directory path.");
  const absolute = normalizeAlias(path.resolve(directory));
  if (!isWithinRoot(validatedRoot.lexical, absolute)) outside(`Directory is outside its managed root: ${absolute}`);
  assertNoSymlinks(absolute);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(absolute);
  } catch {
    return invalid(`Cannot read directory: ${absolute}`);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) invalid(`Not a regular directory: ${absolute}`);
  confine(absolute, validatedRoot);
}

export async function readOperationArtifact(
  file: string,
  options: OperationArtifactOptions = {},
): Promise<OperationFileIdentity> {
  checkSignal(options.signal);
  if (typeof file !== "string" || file.length === 0 || file.includes("\0")) invalid("Invalid artifact path.");
  if (options.maxBytes !== undefined && (!Number.isFinite(options.maxBytes) || options.maxBytes <= 0)) {
    invalid("maxBytes must be a positive number.");
  }
  const root = options.root === undefined ? undefined : validateRoot(options.root);
  const absolute = normalizeAlias(path.resolve(file));
  if (root && !isWithinRoot(root.lexical, absolute)) outside(`Path is outside its managed root: ${absolute}`);
  assertNoSymlinks(absolute);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(absolute);
  } catch {
    return invalid(`Cannot read artifact: ${absolute}`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) invalid(`Artifact is not a regular file: ${absolute}`);
  if (stat.size === 0) invalid(`Artifact is empty: ${absolute}`);
  if (options.maxBytes !== undefined && stat.size > options.maxBytes) invalid(`Artifact exceeds ${options.maxBytes} bytes: ${absolute}`);
  confine(absolute, root);
  const hashed = await hashFile(absolute, options.signal);
  if (hashed.sizeBytes !== stat.size) invalid(`Artifact changed while it was read: ${absolute}`);
  checkSignal(options.signal);
  // Report the caller's own spelling of the path; the alias-normalized form is only for comparisons.
  return { path: path.resolve(file), sha256: hashed.sha256, sizeBytes: hashed.sizeBytes };
}

export async function verifyOperationArtifact(
  file: OperationFileIdentity,
  options: OperationArtifactOptions = {},
): Promise<OperationFileIdentity> {
  checkIdentity(file);
  const actual = await readOperationArtifact(file.path, options);
  if (actual.sizeBytes !== file.sizeBytes) invalid(`Artifact size changed: ${actual.path}`, { expected: file.sizeBytes, actual: actual.sizeBytes });
  if (actual.sha256 !== file.sha256) invalid(`Artifact hash changed: ${actual.path}`);
  return actual;
}

export async function copyOperationArtifact(
  file: OperationFileIdentity,
  destination: string,
  options: { sourceRoot: string; destinationRoot: string; signal?: AbortSignal },
): Promise<OperationFileIdentity> {
  const { signal } = options;
  checkSignal(signal);
  const source = await verifyOperationArtifact(file, { root: options.sourceRoot, signal });

  const destinationRoot = validateRoot(options.destinationRoot);
  if (typeof destination !== "string" || destination.length === 0 || destination.includes("\0")) invalid("Invalid destination path.");
  const target = normalizeAlias(path.resolve(destination));
  if (!isWithinRoot(destinationRoot.lexical, target) || target === destinationRoot.lexical) {
    outside(`Destination is outside its managed root: ${target}`);
  }
  const parent = path.dirname(target);
  assertNoSymlinks(parent);
  confine(parent, destinationRoot);
  try {
    if (!fs.lstatSync(parent).isDirectory()) invalid(`Destination parent is not a directory: ${parent}`);
  } catch (error) {
    if (error instanceof MoldeskError) throw error;
    invalid(`Destination parent does not exist: ${parent}`);
  }

  const temporary = path.join(parent, `.${path.basename(target)}.tmp-${process.pid}-${randomUUID()}`);
  let linked = false;
  try {
    try {
      fs.copyFileSync(source.path, temporary, fs.constants.COPYFILE_EXCL);
    } catch {
      invalid(`Cannot copy artifact to ${temporary}`);
    }
    const copied = await hashFile(temporary, signal);
    if (copied.sha256 !== file.sha256 || copied.sizeBytes !== file.sizeBytes) invalid(`Copied bytes do not match the expected artifact: ${source.path}`);
    await verifyOperationArtifact(file, { root: options.sourceRoot, signal });
    checkSignal(signal);
    try {
      // Exclusive installation: link() fails with EEXIST instead of overwriting a target created meanwhile.
      fs.linkSync(temporary, target);
      linked = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") invalid(`Destination already exists: ${target}`);
      invalid(`Cannot install ${target} exclusively: ${(error as NodeJS.ErrnoException).code ?? "unknown error"}`);
    }
    fs.unlinkSync(temporary);
    const installed = await readOperationArtifact(target, { root: options.destinationRoot, signal });
    if (installed.sha256 !== file.sha256 || installed.sizeBytes !== file.sizeBytes) {
      invalid(`Installed artifact does not match the expected identity: ${target}`);
    }
    return { ...installed, path: path.resolve(destination) };
  } catch (error) {
    // We created this target moments ago (link succeeded), so removing it is safe; a pre-existing one is never touched.
    if (linked) fs.rmSync(target, { force: true });
    throw error;
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}
