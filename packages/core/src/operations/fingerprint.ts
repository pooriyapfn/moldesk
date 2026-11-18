import { createHash } from "node:crypto";
import type { OperationContract } from "@moldesk/adapters";
import { MoldeskError } from "../errors.js";
import { compareStrings } from "./data.js";
import { validateOperationContract } from "./validation.js";

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort(compareStrings)) {
      const item = (value as Record<string, unknown>)[key];
      if (item !== undefined) out[key] = canonicalize(item);
    }
    return out;
  }
  return value;
}

/**
 * SHA-256 (lowercase hex) of the canonical JSON of the complete contract. It identifies a
 * descriptor only — not a result-cache key, plan ID, approval signature or environment
 * fingerprint — and includes no resolved defaults, time, paths or machine state.
 */
export function operationContractFingerprint(contract: OperationContract): string {
  const diagnostics = validateOperationContract(contract);
  if (diagnostics.length > 0) {
    throw new MoldeskError({
      code: "INVALID_OPERATION_CONTRACT",
      message: `Cannot fingerprint an invalid operation contract: ${diagnostics[0]}`,
      remediation: "Pass a contract that validateOperationContract accepts.",
      details: { diagnostics },
    });
  }
  return createHash("sha256").update(JSON.stringify(canonicalize(contract)), "utf8").digest("hex");
}
