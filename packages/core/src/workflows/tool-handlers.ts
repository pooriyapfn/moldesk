/**
 * Compatibility facade for historical (shape-1 and shape-2) plans. Each historical handler key is
 * derived from the registered tool definition and executed through the generic `runToolOperation`
 * runner, so there is no independently authored implementation of any tool. A handler key is only
 * ever looked up against the closed set of historical contracts: it is never an import path, module
 * name, shell command or evaluated code, and newer tools never appear here.
 */
import fs from "node:fs";
import path from "node:path";
import { MoldeskError } from "../errors.js";
import { BUILTIN_TOOL_OPERATION_CONTRACTS } from "../operations/builtins.js";
import { runToolOperation, TOOL_MAX_TIMEOUT_MS, type ToolOperationInput } from "../operations/run-tool.js";
import { getDefaultToolRegistry } from "../operations/tools/catalog.js";
import { workflowError } from "./managed-files.js";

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
  /** The run directory that confines the inputs and the attempt; defaults to the attempt directory. */
  runRoot?: string;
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
  runRoot?: string;
  signal?: AbortSignal;
}

export interface ToolHandler {
  run(request: ToolHandlerRequest): Promise<Record<string, ToolHandlerOutput>>;
  /**
   * Returns the file to stage for a verified cache hit. Omitted handlers stage the cached bytes
   * unchanged (and the executor requires them to hash identically).
   */
  rematerializeCacheHit?(request: ToolCacheRematerializeRequest): Promise<string>;
}

function cancelled(): Error {
  return workflowError(
    "WORKFLOW_RUN_CANCELLED",
    "The workflow run was cancelled before outputs were published.",
    "Resume the run when ready.",
  );
}

const LEGACY_FORMATS: Readonly<Record<string, string>> = Object.freeze({ ".pdb": "pdb", ".cif": "mmcif", ".json": "json" });

/** Maps a generic-runner failure back to the historical workflow error codes. */
function translate(error: unknown, stepId: string): unknown {
  if (!(error instanceof MoldeskError)) return error;
  const cause = typeof error.details?.["causeCode"] === "string" ? error.details["causeCode"] : undefined;
  if (error.code === "TOOL_CANCELLED") return cancelled();
  if (error.code === "TOOL_INPUT_CHANGED" || error.code === "INVALID_TOOL_INPUT" || cause === "TOOL_INPUT_CHANGED") {
    return workflowError(
      "WORKFLOW_ARTIFACT_DAMAGED",
      `Structure input hash changed for step "${stepId}".`,
      "Start a new run from a fresh approval.",
    );
  }
  if (error.code === "STRUCTURE_NO_PROTEIN" || cause === "STRUCTURE_NO_PROTEIN") {
    return workflowError(
      "WORKFLOW_STRUCTURE_NO_PROTEIN",
      `Structure for step "${stepId}" contains no protein chain.`,
      "Import a PDB/mmCIF file with at least one protein chain.",
    );
  }
  return error;
}

function runnerInputs(request: { inputs: Readonly<Record<string, ToolHandlerInput>>; runRoot?: string }, stepId: string): Record<string, ToolOperationInput> {
  const inputs: Record<string, ToolOperationInput> = {};
  for (const [port, file] of Object.entries(request.inputs)) {
    let sizeBytes: number;
    try {
      sizeBytes = fs.statSync(file.path).size;
    } catch {
      throw workflowError("WORKFLOW_ARTIFACT_DAMAGED", `Input "${port}" of step "${stepId}" is no longer readable.`, "Start a new run from a fresh approval.");
    }
    inputs[port] = { path: file.path, sha256: file.sha256, sizeBytes, root: request.runRoot ?? path.dirname(file.path) };
  }
  return inputs;
}

function facadeFor(key: string): ToolHandler {
  const definition = getDefaultToolRegistry().getByHandler(key);
  if (!definition) {
    throw workflowError("WORKFLOW_TOOL_HANDLER_UNSUPPORTED", `No tool handler is registered for ${JSON.stringify(key)}.`, "Use a supported workflow operation.");
  }
  const operationId = definition.contract.id;
  const declared = definition.contract.outputs.map((output) => output.name);
  const execute = async (
    request: { stepId: string; inputs: Readonly<Record<string, ToolHandlerInput>>; attemptDir: string; runRoot?: string; signal?: AbortSignal },
    cacheHit?: { outputs: Record<string, { path: string }[]> },
  ) => {
    try {
      return await runToolOperation(
        operationId,
        runnerInputs(request, request.stepId),
        {
          workspace: { root: request.runRoot ?? request.attemptDir, directory: request.attemptDir },
          // Historical handlers had no deadline of their own; the runner's maximum preserves that.
          timeoutMs: TOOL_MAX_TIMEOUT_MS,
          ...(request.signal ? { signal: request.signal } : {}),
          ...(cacheHit ? { cacheHit } : {}),
        },
        { registry: getDefaultToolRegistry() },
      );
    } catch (error) {
      throw translate(error, request.stepId);
    }
  };
  const handler: ToolHandler = {
    async run(request) {
      const result = await execute(request);
      const produced: Record<string, ToolHandlerOutput> = {};
      for (const name of declared) {
        const files = result.outputs[name] ?? [];
        if (files.length !== 1) {
          throw workflowError("WORKFLOW_MODEL_OUTPUT_INVALID", `Handler for "${request.stepId}" did not produce exactly one file for "${name}".`, "Repair the tool handler.");
        }
        const file = files[0]!;
        const legacyFormat = LEGACY_FORMATS[file.format];
        if (!legacyFormat) {
          throw workflowError("WORKFLOW_MODEL_OUTPUT_INVALID", `Output "${name}" has extension "${file.format}", which has no historical storage format.`, "Repair the tool handler.");
        }
        produced[name] = { path: file.path, extension: file.format, legacyFormat };
      }
      return produced;
    },
  };
  if (definition.materializeCacheHit) {
    handler.rematerializeCacheHit = async (request) => {
      const result = await execute({ ...request }, { outputs: { [request.output]: [{ path: request.cachedPath }] } });
      const file = result.outputs[request.output]?.[0];
      if (!file) throw workflowError("WORKFLOW_MISSING_OUTPUT", `Cache re-materialization produced no "${request.output}".`, "Recompute the step.");
      return file.path;
    };
  }
  return handler;
}

const HISTORICAL_KEYS: ReadonlySet<string> = new Set(BUILTIN_TOOL_OPERATION_CONTRACTS.map((contract) => contract.execution.handler));
const FACADES = new Map<string, ToolHandler>();

/** The historical handler keys, sorted. */
export function toolHandlerKeys(): string[] {
  return [...HISTORICAL_KEYS].sort();
}

/** Exact lookup among the historical keys; anything else is rejected before a plan is claimed or run. */
export function getToolHandler(key: unknown): ToolHandler {
  if (typeof key !== "string" || !HISTORICAL_KEYS.has(key)) {
    throw workflowError(
      "WORKFLOW_TOOL_HANDLER_UNSUPPORTED",
      `No tool handler is registered for ${JSON.stringify(key)}.`,
      "Use a supported workflow operation.",
    );
  }
  let facade = FACADES.get(key);
  if (!facade) {
    facade = facadeFor(key);
    FACADES.set(key, facade);
  }
  return facade;
}
