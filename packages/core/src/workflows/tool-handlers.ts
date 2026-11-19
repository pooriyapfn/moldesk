/**
 * Closed table of the CPU workflow tools, keyed by the shared contract's `execution.handler`.
 * A handler key is only ever looked up here: it is never an import path, module name, shell command
 * or evaluated code. This is a dispatch adapter for the two existing tools, not a plugin mechanism.
 */
import fs from "node:fs";
import path from "node:path";
import { analyzeStructureFile } from "../analysis/analyze.js";
import { parseStructure } from "../analysis/molstar-model.js";
import { readStructureInput } from "../analysis/structure-input.js";
import { atomicWrite, workflowError } from "./managed-files.js";

/** A verified managed input handed to a handler. */
export interface ToolHandlerInput {
  /** Absolute path of the managed file. */
  path: string;
  sha256: string;
}

export interface ToolHandlerRequest {
  stepId: string;
  inputs: Readonly<Record<string, ToolHandlerInput>>;
  attemptDir: string;
  signal: AbortSignal;
}

/** One produced file. Handlers return exactly one file per declared output. */
export interface ToolHandlerOutput {
  /** Absolute path; either the attempt directory or a verified input to copy. */
  path: string;
  /** Lower-case dotted extension of the produced file. */
  extension: string;
  /** Historical `v1alpha1` storage format token (`pdb`, `mmcif`, `json`). */
  legacyFormat: string;
}

export interface ToolCacheRematerializeRequest {
  stepId: string;
  output: string;
  cachedPath: string;
  inputs: Readonly<Record<string, ToolHandlerInput>>;
  attemptDir: string;
  extension: string;
}

export interface ToolHandler {
  run(request: ToolHandlerRequest): Promise<Record<string, ToolHandlerOutput>>;
  /**
   * Returns the file to stage for a verified cache hit. Omitted handlers stage the cached bytes
   * unchanged (and the executor requires them to hash identically).
   */
  rematerializeCacheHit?(request: ToolCacheRematerializeRequest): string;
}

function cancelled(): Error {
  return workflowError(
    "WORKFLOW_RUN_CANCELLED",
    "The workflow run was cancelled before outputs were published.",
    "Resume the run when ready.",
  );
}

function required(request: ToolHandlerRequest, port: string): ToolHandlerInput {
  const input = request.inputs[port];
  if (!input) {
    throw workflowError("WORKFLOW_MISSING_OUTPUT", `Operation input "${port}" was not resolved.`, "Fix the workflow bindings and plan again.");
  }
  return input;
}

function extensionOfFormat(format: string): string {
  return format === "mmcif" ? ".cif" : format === "pdb" ? ".pdb" : ".txt";
}

const importStructure: ToolHandler = {
  async run(request) {
    const file = required(request, "file");
    const input = readStructureInput(file.path);
    if (input.sha256 !== file.sha256) {
      throw workflowError(
        "WORKFLOW_ARTIFACT_DAMAGED",
        `Structure input hash changed for step "${request.stepId}".`,
        "Start a new run from a fresh approval.",
      );
    }
    const parsed = await parseStructure(input);
    const hasProtein = parsed.chains.some((chain) => chain.residues.some((residue) => residue.kind === "protein"));
    if (!hasProtein) {
      throw workflowError(
        "WORKFLOW_STRUCTURE_NO_PROTEIN",
        `Structure for step "${request.stepId}" contains no protein chain.`,
        "Import a PDB/mmCIF file with at least one protein chain.",
      );
    }
    if (request.signal.aborted) throw cancelled();
    return { structure: { path: file.path, extension: extensionOfFormat(input.format), legacyFormat: input.format } };
  },
};

const structureAnalysis: ToolHandler = {
  async run(request) {
    const structure = required(request, "structure");
    const envelope = await analyzeStructureFile(structure.path);
    if (request.signal.aborted) throw cancelled();
    fs.mkdirSync(request.attemptDir, { recursive: true });
    const reportPath = path.join(request.attemptDir, "report.json");
    atomicWrite(reportPath, `${JSON.stringify(envelope, null, 2)}\n`);
    return { report: { path: reportPath, extension: ".json", legacyFormat: "json" } };
  },
  rematerializeCacheHit(request) {
    // The cached report names the run that produced it; rewrite its provenance to this run's input.
    const envelope = JSON.parse(fs.readFileSync(request.cachedPath, "utf8")) as {
      input?: { path?: string; format?: string; sha256?: string };
    };
    const current = request.inputs["structure"];
    if (!current) {
      throw workflowError("WORKFLOW_MISSING_OUTPUT", 'Operation input "structure" was not resolved.', "Fix the workflow bindings and plan again.");
    }
    envelope.input = { ...(envelope.input ?? {}), path: current.path };
    const materialized = path.join(request.attemptDir, `${request.output}${request.extension}.materialized`);
    fs.mkdirSync(path.dirname(materialized), { recursive: true });
    atomicWrite(materialized, `${JSON.stringify(envelope, null, 2)}\n`);
    return materialized;
  },
};

const TOOL_HANDLERS: Readonly<Record<string, ToolHandler>> = Object.freeze(
  Object.assign(Object.create(null) as Record<string, ToolHandler>, {
    "import-structure": importStructure,
    "structure-analysis": structureAnalysis,
  }),
);

/** The registered handler keys, sorted. */
export function toolHandlerKeys(): string[] {
  return Object.keys(TOOL_HANDLERS).sort();
}

/** Exact lookup in the closed table; anything else is rejected before a plan is claimed or run. */
export function getToolHandler(key: unknown): ToolHandler {
  if (typeof key !== "string" || !Object.prototype.hasOwnProperty.call(TOOL_HANDLERS, key)) {
    throw workflowError(
      "WORKFLOW_TOOL_HANDLER_UNSUPPORTED",
      `No tool handler is registered for ${JSON.stringify(key)}.`,
      "Use a supported workflow operation.",
    );
  }
  return TOOL_HANDLERS[key]!;
}
