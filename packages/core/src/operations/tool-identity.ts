/** Canonical identity helpers for tool integrations. Pure; imports nothing from workflows. */
import { createHash } from "node:crypto";
import type { ToolOperationContract } from "@moldesk/adapters";
import { compareStrings } from "./data.js";
import { operationContractFingerprint } from "./fingerprint.js";
import type { ToolDependencyIdentity, ToolIntegrationIdentity } from "./tool-definition.js";

export function canonicalToolData(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalToolData);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort(compareStrings)) {
      const item = (value as Record<string, unknown>)[key];
      if (item !== undefined) out[key] = canonicalToolData(item);
    }
    return out;
  }
  return value;
}

export function canonicalToolSha256(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(canonicalToolData(value)), "utf8").digest("hex");
}

/** SHA-256 of the contract, implementation version and report data schema. Never hashes function source. */
export function toolDefinitionSha256(input: {
  contract: ToolOperationContract;
  implementationVersion: string;
  reportDataSchema?: Record<string, unknown> | undefined;
}): string {
  return canonicalToolSha256({
    contract: input.contract,
    implementationVersion: input.implementationVersion,
    ...(input.reportDataSchema === undefined ? {} : { reportDataSchema: input.reportDataSchema }),
  });
}

/** Fingerprint of the complete verified dependency identity (everything except `fingerprint`). */
export function toolDependencyFingerprint(identity: Omit<ToolDependencyIdentity, "fingerprint">): string {
  return canonicalToolSha256({
    id: identity.id,
    kind: identity.kind,
    version: identity.version,
    files: [...identity.files].sort((a, b) => compareStrings(a.path, b.path)),
  });
}

export function sortDependencyIdentities(items: readonly ToolDependencyIdentity[]): ToolDependencyIdentity[] {
  return items
    .map((item) => ({ ...item, files: [...item.files].sort((a, b) => compareStrings(a.path, b.path)) }))
    .sort((a, b) => compareStrings(a.id, b.id));
}

export function buildToolIntegrationIdentity(input: {
  contract: ToolOperationContract;
  implementationVersion: string;
  reportDataSchema?: Record<string, unknown> | undefined;
  dependencies: readonly ToolDependencyIdentity[];
}): ToolIntegrationIdentity {
  return {
    operationId: input.contract.id,
    contractSha256: operationContractFingerprint(input.contract),
    definitionSha256: toolDefinitionSha256(input),
    implementationVersion: input.implementationVersion,
    dependencies: sortDependencyIdentities(input.dependencies),
    effects: { network: input.contract.effects?.network ?? "none" },
  };
}

/** Exact canonical equality of two integration identities. */
export function toolIntegrationIdentitiesEqual(a: ToolIntegrationIdentity, b: ToolIntegrationIdentity): boolean {
  return canonicalToolSha256(a) === canonicalToolSha256(b);
}
