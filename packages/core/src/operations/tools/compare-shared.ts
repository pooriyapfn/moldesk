/** Shared by the two US-align tools: parameter descriptors, input ports and report data shaping. */
import type { ToolOperationContract } from "@moldesk/adapters";
import type { CompareOptions, CompareResult } from "../../analysis/compare.js";
import type { ToolExecutionContext } from "../tool-definition.js";
import { STRUCTURE_INPUT } from "./shared.js";

export const COMPARE_PARAMETERS = [
  { name: "chain_a", type: "string", description: "Auth chain id in structure A (default: first polymer chain)." },
  { name: "chain_b", type: "string", description: "Auth chain id in structure B (default: first polymer chain)." },
  { name: "multimer", type: "boolean", default: false, description: "Align all polymer chains; cannot be combined with chain_a/chain_b." },
] as const;

export const COMPARE_PARAMETER_RULES: NonNullable<ToolOperationContract["parameterRules"]> = [
  { kind: "nonempty", parameter: "chain_a" },
  { kind: "nonempty", parameter: "chain_b" },
  { kind: "forbids-when", parameter: "multimer", equals: true, forbidden: ["chain_a", "chain_b"] },
];

export const COMPARE_INPUTS = [STRUCTURE_INPUT("a"), STRUCTURE_INPUT("b")] as const;

export function compareOptionsFrom(context: ToolExecutionContext): CompareOptions {
  const dependency = context.dependencies["usalign"];
  if (!dependency) throw new Error("The usalign dependency was not resolved.");
  const handle = dependency.handle as { executable: string; version: string };
  const sha256 = dependency.identity.files[0]?.sha256;
  if (!sha256) throw new Error("The usalign dependency identity has no executable hash.");
  const chainA = context.parameters["chain_a"];
  const chainB = context.parameters["chain_b"];
  return {
    multimer: context.parameters["multimer"] === true,
    ...(typeof chainA === "string" ? { chainA } : {}),
    ...(typeof chainB === "string" ? { chainB } : {}),
    paths: context.paths,
    signal: context.signal,
    timeoutMs: Math.max(1, context.deadline - Date.now()),
    verifiedUsalign: { executable: handle.executable, sha256, version: handle.version },
  };
}

/** The scientific CompareResult with runtime paths replaced by input identities. */
export function normalizeCompareResult(result: CompareResult): Record<string, unknown> {
  const { inputs, report: _report, ...rest } = result;
  return {
    ...rest,
    inputs: {
      a: { format: inputs.a.format, sha256: inputs.a.sha256 },
      b: { format: inputs.b.format, sha256: inputs.b.sha256 },
    },
  };
}

export const COMPARE_DATA_SCHEMA: Record<string, unknown> = {
  type: "object",
  required: ["mode", "inputs", "chains", "alignedLength", "rmsd", "tmScore", "transform", "mapping"],
  properties: { mode: { type: "string", enum: ["monomer", "multimer"] } },
};
