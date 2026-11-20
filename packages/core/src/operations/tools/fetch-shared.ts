/**
 * Factory for the fixed-source fetch tools. The source is baked into each compiled definition; no
 * parameter can select a host, URL, path, header, credential or redirect policy. Trusted tests may
 * pass a transport (fetch/endpoints/clock); that seam is never reachable from YAML.
 */
import type { ToolOperationContract } from "@moldesk/adapters";
import { fetchStructure, type FetchOptions } from "../../fetch/fetch.js";
import type { FetchSource } from "../../fetch/sources.js";
import { defineTool, type ToolDefinition, type ToolExecutionContext, type ToolProducedResult } from "../tool-definition.js";
import { NEW_TOOL_IMPLEMENTATION_VERSION, REPORT_OUTPUT, toolContract, uncachedPolicies, warningsOf, writeToolReport } from "./shared.js";

export interface FetchToolDefinitionSpec {
  readonly source: FetchSource;
  readonly operationId: string;
  readonly handler: string;
  readonly summary: string;
  /** Workspace output collection holding the scientific file. */
  readonly fileCollection: "structure" | "sequences";
  readonly formats: readonly string[];
  readonly semantic: "structure" | "sequence";
}

export type FetchToolTransport = Pick<FetchOptions, "fetch" | "endpoints" | "now" | "maxBytes">;

export const FETCH_DATA_SCHEMA: Record<string, unknown> = {
  type: "object",
  required: ["source", "id", "format", "file", "retrievedAt", "license"],
  properties: {
    source: { type: "string", enum: ["pdb", "afdb", "uniprot"] },
    id: { type: "string", minLength: 1 },
    format: { type: "string", enum: ["mmcif", "pdb", "fasta"] },
    file: { type: "object", required: ["name", "sha256", "sizeBytes"] },
  },
};

export function fetchContract(spec: FetchToolDefinitionSpec): ToolOperationContract {
  const withFormat = spec.source !== "uniprot";
  return toolContract({
    id: spec.operationId,
    summary: spec.summary,
    handler: spec.handler,
    inputs: [],
    outputs: [
      {
        name: spec.fileCollection,
        value: { kind: "file", semantic: spec.semantic, formats: [...spec.formats] },
        minItems: 1,
        maxItems: 1,
        source: { kind: "tool-result" },
      },
      {
        name: "provenance",
        value: { kind: "file", semantic: "json", formats: [".json"] },
        minItems: 1,
        maxItems: 1,
        source: { kind: "tool-result" },
      },
      REPORT_OUTPUT,
    ],
    parameters: [
      { name: "id", type: "string", required: true, description: "Source identifier (validated by the source's own grammar)." },
      ...(withFormat ? [{ name: "format", type: "string" as const, default: "mmcif", enum: ["mmcif", "pdb"], description: "File format." }] : []),
      { name: "refresh", type: "boolean", default: false, description: "Ignore any previously downloaded copy." },
    ],
    parameterRules: [{ kind: "nonempty", parameter: "id" }],
    effects: { network: "public-read" },
    policies: uncachedPolicies("Remote bytes are obtained at execution time and may change; results are not reused across runs."),
  });
}

export function createFetchTool(spec: FetchToolDefinitionSpec, transport: FetchToolTransport = {}): ToolDefinition {
  const execute = async (context: ToolExecutionContext): Promise<ToolProducedResult> => {
    const id = String(context.parameters["id"]);
    const format = spec.source === "uniprot" ? undefined : (String(context.parameters["format"]) as "mmcif" | "pdb");
    // Private, confined cache and output locations under the attempt workspace.
    context.workspace.mkdir("cache");
    context.workspace.mkdir("fetched");
    const options: FetchOptions = {
      ...transport,
      ...(format ? { format } : {}),
      refresh: context.parameters["refresh"] === true,
      outputDir: context.workspace.resolve("fetched"),
      paths: { ...context.paths, cache: context.workspace.resolve("cache") },
      signal: context.signal,
      timeoutMs: Math.max(1, context.deadline - Date.now()),
    };
    const envelope = await fetchStructure(`${spec.source}:${id}`, options);
    const fetched = envelope.result.files[0]!;
    const relative = `fetched/${fetched.name}`;
    await context.workspace.writeJson("provenance.json", JSON.parse(JSON.stringify(envelope.result.provenance)));
    await writeToolReport(
      context,
      FETCH_DATA_SCHEMA,
      {
        source: envelope.result.source,
        id: envelope.result.id,
        format: envelope.result.format,
        file: { name: fetched.name, sha256: fetched.sha256, sizeBytes: fetched.sizeBytes },
        url: envelope.result.provenance.url,
        retrievedAt: envelope.result.provenance.retrievedAt,
        sourceVersion: envelope.result.provenance.sourceVersion,
        sourceVersionKind: envelope.result.provenance.sourceVersionKind,
        license: envelope.result.provenance.license,
        note: "Bytes were retrieved at execution time; they were not part of the approved plan.",
      },
      warningsOf(envelope),
    );
    return { outputs: { [spec.fileCollection]: [{ path: relative }], provenance: [{ path: "provenance.json" }], report: [{ path: "report.json" }] } };
  };
  return defineTool({
    contract: fetchContract(spec),
    implementationVersion: NEW_TOOL_IMPLEMENTATION_VERSION,
    reportDataSchema: FETCH_DATA_SCHEMA,
    execute,
  });
}
