/**
 * Run one registered tool from local files (CLI `moldesk tools run`). Local input files are copied
 * into a managed `inputs` directory under a fresh run root (hashed and size-bounded) and the same
 * generic runner executes the tool. No raw handler key, command or executable is accepted.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { OperationJsonValue } from "@moldesk/adapters";
import { getMoldeskPaths, type MoldeskPaths } from "@moldesk/runtime";
import { MoldeskError } from "../errors.js";
import { ENVELOPE_SCHEMA_VERSION, type AnalysisEnvelope } from "../schemas/envelope.js";
import { VERSION } from "../version.js";
import { assertOperationDirectory, readOperationArtifact } from "./artifacts.js";
import { runToolOperation, type RunToolOperationResult, type ToolOperationInput } from "./run-tool.js";
import type { ToolLogger } from "./tool-definition.js";
import { getDefaultToolRegistry } from "./tools/catalog.js";
import type { ToolRegistry } from "./tool-registry.js";
import { ensureToolDirectory } from "./tool-workspace.js";

const MAX_LOCAL_INPUT_BYTES = 64 * 1024 * 1024;

export interface RunLocalToolOptions {
  /** Port name -> local file path (file ports) or JSON text (value ports). */
  inputs?: Readonly<Record<string, string>>;
  params?: Readonly<Record<string, string>>;
  /** A new directory to hold the run; it must not exist. Default: a fresh managed directory. */
  outputDir?: string;
  paths?: MoldeskPaths;
  signal?: AbortSignal;
  logger?: ToolLogger;
  timeoutMs?: number;
  registry?: ToolRegistry;
  dependencyOptions?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

function invalid(code: string, message: string, remediation: string): MoldeskError {
  return new MoldeskError({ code, message, remediation });
}

export interface LocalToolRun {
  result: RunToolOperationResult;
  runRoot: string;
}

export async function runLocalTool(operationId: string, options: RunLocalToolOptions = {}): Promise<LocalToolRun> {
  const registry = options.registry ?? getDefaultToolRegistry();
  const definition = registry.get(operationId);
  if (!definition) {
    throw invalid("UNKNOWN_TOOL_OPERATION", `No registered tool "${operationId}".`, "Run `moldesk tools list` to see the available tools.");
  }
  const contract = definition.contract;
  const supplied = options.inputs ?? {};
  const known = new Map(contract.inputs.map((input) => [input.name, input]));
  for (const name of Object.keys(supplied)) {
    if (!known.has(name)) {
      throw invalid("INVALID_TOOL_INPUT", `Unknown input "${name}" for ${operationId}.`, `Inputs: ${[...known.keys()].join(", ") || "(none)"}.`);
    }
  }
  const paths = options.paths ?? getMoldeskPaths();
  const runRoot = options.outputDir ? path.resolve(options.outputDir) : path.join(paths.runs, "tools", randomUUID());
  if (fs.existsSync(runRoot)) {
    throw invalid("OUTPUT_EXISTS", `Output directory already exists: ${runRoot}`, "Choose a new directory.");
  }
  const parent = path.dirname(runRoot);
  // The whole parent chain is validated before anything is created (no symlinks, OS aliases such as
  // /tmp and /var tolerated), so a rejected path leaves every symlink target untouched.
  if (options.outputDir) {
    if (!fs.existsSync(parent) || !fs.statSync(parent).isDirectory()) {
      throw invalid("OUTPUT_PARENT_MISSING", `The parent directory does not exist: ${parent}`, "Create the parent directory first.");
    }
    assertOperationDirectory(parent, parent);
  } else {
    // Default location: managed `<home>/runs/tools/<id>`. Existing components are checked and any
    // missing ones are created one at a time, each only after its parent was validated.
    // The home itself may not exist yet: its nearest existing ancestor (symlinks included, via lstat)
    // is validated first, so a missing home beneath a symlinked ancestor is rejected before the
    // first mutation instead of being created through the link by a recursive mkdir.
    const home = path.resolve(paths.home);
    let base = home;
    for (;;) {
      try {
        fs.lstatSync(base);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        const up = path.dirname(base);
        if (up === base) break;
        base = up;
      }
    }
    assertOperationDirectory(base, base);
    ensureToolDirectory(base, parent);
  }
  // The final directory is created exclusively (non-recursive mkdir fails on any existing entry).
  fs.mkdirSync(runRoot, { mode: 0o700 });

  const bound: Record<string, ToolOperationInput> = {};
  const inputsDir = path.join(runRoot, "inputs");
  for (const [name, value] of Object.entries(supplied)) {
    const descriptor = known.get(name)!.value;
    if (descriptor.kind === "value") {
      let parsed: OperationJsonValue;
      try {
        parsed = JSON.parse(value) as OperationJsonValue;
      } catch {
        throw invalid("INVALID_TOOL_INPUT", `Input "${name}" must be JSON text.`, 'Pass --input name=\'{"key":"value"}\'.');
      }
      bound[name] = { value: parsed };
      continue;
    }
    const source = path.resolve(value);
    const extension = path.extname(source).toLowerCase();
    const info = (() => {
      try {
        return fs.statSync(source);
      } catch {
        throw invalid("INPUT_NOT_FOUND", `Input file not found: ${source}`, "Check the path and try again.");
      }
    })();
    if (!info.isFile() || info.size === 0 || info.size > MAX_LOCAL_INPUT_BYTES) {
      throw invalid("INVALID_TOOL_INPUT", `Input "${name}" must be a non-empty regular file of at most ${MAX_LOCAL_INPUT_BYTES} bytes.`, "Check the file.");
    }
    ensureToolDirectory(runRoot, inputsDir);
    const dest = path.join(inputsDir, `${name}${extension}`);
    fs.copyFileSync(source, dest, fs.constants.COPYFILE_EXCL);
    const identity = await readOperationArtifact(dest, { root: runRoot, maxBytes: MAX_LOCAL_INPUT_BYTES });
    bound[name] = { ...identity, root: runRoot };
  }

  const result = await runToolOperation(
    operationId,
    bound,
    {
      workspace: { root: runRoot, directory: path.join(runRoot, "run") },
      paths,
      ...(options.params ? { params: options.params } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.logger ? { logger: options.logger } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.dependencyOptions ? { dependencyOptions: options.dependencyOptions } : {}),
    },
    { registry },
  );
  return { result, runRoot };
}

/** The `moldesk.tool-run` envelope for a finished local tool run. */
export function toolRunEnvelope(run: LocalToolRun): AnalysisEnvelope<Record<string, unknown>> {
  const { result } = run;
  return {
    schemaVersion: ENVELOPE_SCHEMA_VERSION,
    kind: "moldesk.tool-run",
    status: "ok",
    result: {
      operationId: result.operationId,
      status: result.provenance.status,
      identity: {
        contractSha256: result.identity.contractSha256,
        definitionSha256: result.identity.definitionSha256,
        implementationVersion: result.identity.implementationVersion,
        dependencies: result.identity.dependencies.map((d) => ({ id: d.id, kind: d.kind, version: d.version, fingerprint: d.fingerprint })),
        effects: result.identity.effects,
      },
      parameters: { supplied: { ...result.suppliedParameters }, effective: { ...result.effectiveParameters } },
      inputs: JSON.parse(JSON.stringify(result.inputs)),
      outputs: JSON.parse(JSON.stringify(result.outputs)),
      groups: JSON.parse(JSON.stringify(result.groups)),
      outputDirectory: run.runRoot,
      ...(result.logs.stdout !== undefined || result.logs.stderr !== undefined ? { logs: JSON.parse(JSON.stringify(result.logs)) } : {}),
      timing: { startedAt: result.provenance.startedAt, finishedAt: result.provenance.finishedAt, durationMs: result.provenance.durationMs },
    },
    warnings: [],
    provenance: { moldeskVersion: VERSION },
  };
}
