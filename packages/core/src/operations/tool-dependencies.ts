/**
 * Dependency resolver contract. A resolver has a pure serializable ID and read-only
 * `resolve`/`verify` methods; the executable handle never leaves the resolver or enters a plan.
 */
import type { MoldeskPaths } from "@moldesk/runtime";
import { MoldeskError } from "../errors.js";
import type { ToolDependencyIdentity, ToolVerifiedDependency } from "./tool-definition.js";
import { toolDependencyFingerprint } from "./tool-identity.js";

export interface ToolDependencyResolveContext {
  readonly paths: MoldeskPaths;
  readonly signal?: AbortSignal;
  /** Trusted API options only (never workflow parameters). */
  readonly options?: Readonly<Record<string, unknown>>;
}

export interface ToolDependencyResolver {
  readonly id: string;
  /** Read-only: hashes actual files; never installs, self-tests, probes a compiler or launches anything. */
  resolve(context: ToolDependencyResolveContext): Promise<ToolVerifiedDependency>;
  /** Re-resolve and require the exact expected identity. */
  verify(expected: ToolDependencyIdentity, context: ToolDependencyResolveContext): Promise<ToolVerifiedDependency>;
}

export function toolDependencyMissing(id: string, message: string, remediation: string, details?: Record<string, unknown>): MoldeskError {
  return new MoldeskError({
    code: "TOOL_DEPENDENCY_MISSING",
    message,
    remediation,
    details: { dependency: id, ...(details ?? {}) },
  });
}

export function toolDependencyChanged(id: string, message: string, details?: Record<string, unknown>): MoldeskError {
  return new MoldeskError({
    code: "TOOL_DEPENDENCY_CHANGED",
    message,
    remediation: "Plan and approve the workflow again against the current dependency.",
    details: { dependency: id, ...(details ?? {}) },
  });
}

/** Build a complete identity (computing its fingerprint) from the verified parts. */
export function makeToolDependencyIdentity(parts: Omit<ToolDependencyIdentity, "fingerprint">): ToolDependencyIdentity {
  return { ...parts, files: [...parts.files], fingerprint: toolDependencyFingerprint(parts) };
}

/** Implements `verify` as resolve + exact fingerprint comparison. */
export function createToolDependencyResolver(
  id: string,
  resolve: ToolDependencyResolver["resolve"],
): ToolDependencyResolver {
  return Object.freeze({
    id,
    resolve,
    async verify(expected: ToolDependencyIdentity, context: ToolDependencyResolveContext) {
      const current = await resolve(context);
      if (current.identity.id !== expected.id || current.identity.fingerprint !== expected.fingerprint) {
        throw toolDependencyChanged(id, `Dependency "${id}" changed after planning.`, {
          expectedFingerprint: expected.fingerprint,
          actualFingerprint: current.identity.fingerprint,
        });
      }
      return current;
    },
  });
}
