import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { boltzPredictionSidecarPath, parseBoltzPredictionPath } from "@moldesk/adapters";
import { getMoldeskPaths, runCommand, type MoldeskPaths, type RunOptions, type RunResult } from "@moldesk/runtime";
import { MoldeskError } from "../errors.js";
import type { RunRecord } from "../run.js";
import { VERSION } from "../version.js";
import { requireIpsae } from "../tools/ipsae.js";
import { hashArtifact, verifyArtifact, artifactMismatch, resolveBoltzPredictionArtifacts, type HashedFile } from "./boltz-artifacts.js";
import { mapBoltzProteinTokens } from "./interface-mapping.js";
import { parseIpsaeOutput, type InterfaceScores } from "./ipsae-output.js";
import { readStructureInput, readTextInput } from "./structure-input.js";
import type { AnalysisEnvelope } from "../schemas/envelope.js";
import { writeFileExclusive } from "@moldesk/visualizer";

export interface InterfaceScoreResult {
  inputs: { structure: HashedFile; pae: HashedFile; confidence: HashedFile; plddt?: HashedFile };
  chains: { target: { authId: string; labelId: string }; binder: { authId: string; labelId: string } };
  settings: { paeCutoffAngstrom: number; distanceCutoffAngstrom: number };
  tokenMapping: { mode: "boltz-two-protein-chains"; count: number; sha256: string };
  scores: InterfaceScores;
  scorer: { name: "ipsae"; revision: string; sourceSha256: string };
  artifacts: HashedFile[];
  /** Present only for explicitly supplied files: the association is the caller's declaration, not proven by a run record. */
  association?: "explicit-inputs";
}
export interface InterfaceScoreOptions {
  structure: string; pae: string; confidence: string; plddt?: string;
  targetChain: string; binderChain: string;
  paeCutoffAngstrom?: number; distanceCutoffAngstrom?: number;
  /** When supplied, binds every selected sidecar to an unchanged successful run. */
  runRecord?: RunRecord;
  outputPath?: string; paths?: MoldeskPaths; signal?: AbortSignal; timeoutMs?: number;
  runner?: (command: string, args: string[], options: RunOptions) => Promise<RunResult>;
}
function fail(code: string, message: string, details?: Record<string, unknown>): never {
  throw new MoldeskError({ code, message, remediation: "Check prediction inputs, tool installation and scoring artifacts.", details });
}

interface KernelParams {
  inputs: InterfaceScoreResult["inputs"];
  targetChain: string;
  binderChain: string;
  pae: number;
  distance: number;
  tool: { executable: string; dir: string; revision: string; sourceSha256: string };
  /** Creates (or returns) the private working directory, after validation and before any file is written. */
  prepareWorkdir: () => string;
  /** Which non-empty files in the working directory are published as scientific artifacts. */
  keepArtifact: (file: string) => boolean;
  /** Re-verify the executable immediately before each launch. */
  beforeLaunch?: () => Promise<void> | void;
  onLog?: (script: string, stdout: string, stderr: string) => void;
  association?: "explicit-inputs";
  signal?: AbortSignal;
  timeoutMs?: number;
  runner?: InterfaceScoreOptions["runner"];
}

/** The shared scoring kernel: snapshot, validate, run ipSAE on snapshots, parse. Legacy and explicit APIs both end here. */
async function scoreInterfaceKernel(params: KernelParams): Promise<AnalysisEnvelope<InterfaceScoreResult>> {
  const { inputs } = params;
  const input = readStructureInput(inputs.structure.path);
  if (input.sha256 !== inputs.structure.sha256) artifactMismatch("Structure changed during validation.");
  const mapping = await mapBoltzProteinTokens(input, params.targetChain, params.binderChain);
  const confidenceInput = readTextInput(inputs.confidence.path, "Boltz confidence", 1024 ** 2);
  if (confidenceInput.sha256 !== inputs.confidence.sha256) artifactMismatch("Confidence changed during validation.");
  let confidence;
  try { confidence = JSON.parse(confidenceInput.text); }
  catch { artifactMismatch("Invalid confidence JSON."); }
  const pairs = confidence?.pair_chains_iptm;
  if (!pairs || Object.keys(pairs).sort().join() !== "0,1" || ["0", "1"].some((i) =>
    !pairs[i] || Object.keys(pairs[i]).sort().join() !== "0,1" || ["0", "1"].some((j) => typeof pairs[i][j] !== "number" || !Number.isFinite(pairs[i][j]) || pairs[i][j] < 0 || pairs[i][j] > 1))) artifactMismatch("Confidence chain indices must match the two Boltz chains (0,1).");
  const cwd = params.prepareWorkdir();
  const checked = async (script: string, args: string[]) => {
    await params.beforeLaunch?.();
    const result = await (params.runner ?? runCommand)(params.tool.executable, ["-I", "-B", path.join(params.tool.dir, script), ...args], {
      cwd, env: { PATH: process.env.PATH ?? "", OMP_NUM_THREADS: "1", OPENBLAS_NUM_THREADS: "1", VECLIB_MAXIMUM_THREADS: "1" },
      timeoutMs: params.timeoutMs ?? 120_000, signal: params.signal, maxOutputBytes: 1024 ** 2,
    });
    fs.writeFileSync(path.join(cwd, `${script}.stdout.log`), result.stdout, { mode: 0o600 });
    fs.writeFileSync(path.join(cwd, `${script}.stderr.log`), result.stderr, { mode: 0o600 });
    params.onLog?.(script, result.stdout, result.stderr);
    if (params.signal?.aborted || result.cancelled) fail("INTERFACE_CANCELLED", "Interface evaluation cancelled.", { artifacts: cwd });
    if (result.outputLimitExceeded || result.timedOut) fail("IPSAE_EXECUTION_FAILED", "ipSAE exceeded its time/output limit.", { artifacts: cwd });
    if (result.code !== 0) fail(script === "validate.py" && result.code === 2 ? (result.stderr.includes("PAE_STRUCTURE_MISMATCH") ? "PAE_STRUCTURE_MISMATCH" : "INVALID_PAE") : "IPSAE_EXECUTION_FAILED", result.stderr.slice(-4000) || `ipSAE exited ${result.code}.`, { artifacts: cwd });
  };
  // Snapshot first, then verify both source and snapshot hashes; validation/scoring read only snapshots.
  for (const [key, file] of Object.entries(inputs)) {
    const dest = path.join(cwd, key === "structure" ? "original.cif" : `${key}_prediction${key === "confidence" ? ".json" : ".npz"}`);
    fs.copyFileSync(file.path, dest, fs.constants.COPYFILE_EXCL);
    if ((await hashArtifact(dest)).sha256 !== file.sha256) artifactMismatch("Artifact changed while snapshotting.");
    await verifyArtifact(file);
  }
  fs.writeFileSync(path.join(cwd, "prediction.cif"), mapping.canonicalCif);
  fs.writeFileSync(path.join(cwd, "token-mapping.json"), JSON.stringify({ tokens: mapping.tokens, chains: mapping.chains, aliases: { target: mapping.targetAlias, binder: mapping.binderAlias } }));
  await checked("validate.py", [String(mapping.tokenMapping.count)]);
  await checked("ipsae.py", ["pae_prediction.npz", "prediction.cif", String(params.pae), String(params.distance)]);
  const table = path.join(cwd, `prediction_${String(params.pae).padStart(2, "0")}_${String(params.distance).padStart(2, "0")}.txt`);
  if (!fs.existsSync(table) || fs.statSync(table).size > 1024 ** 2) fail("IPSAE_NO_RESULT", "Missing/oversized ipSAE result table.", { artifacts: cwd });
  const scores = parseIpsaeOutput(fs.readFileSync(table, "utf8"), mapping.targetAlias, mapping.binderAlias, params.pae, params.distance);
  const artifacts: HashedFile[] = [];
  for (const file of fs.readdirSync(cwd).sort()) {
    const full = path.join(cwd, file);
    // Empty diagnostic logs are valid; scientific artifacts are never empty.
    if (fs.statSync(full).size > 0 && params.keepArtifact(file)) artifacts.push(await hashArtifact(full));
  }
  return {
    schemaVersion: 1, kind: "moldesk.interface", status: "ok", result: {
      inputs, chains: mapping.chains, settings: { paeCutoffAngstrom: params.pae, distanceCutoffAngstrom: params.distance }, tokenMapping: mapping.tokenMapping, scores,
      scorer: { name: "ipsae", revision: params.tool.revision, sourceSha256: params.tool.sourceSha256 }, artifacts,
      ...(params.association ? { association: params.association } : {}),
    }, warnings: [{ code: "MODELED_INTERFACE", message: "ipSAE assesses a modeled interface, not measured affinity. Raw ancillary columns are unvalidated and are not published as metrics." }],
    provenance: { moldeskVersion: VERSION, tool: { name: "ipsae", version: params.tool.revision } },
  };
}

/** CPU-only, offline evaluation. Never installs a tool or executes the generated PyMOL script. */
export async function scoreProteinInterface(options: InterfaceScoreOptions): Promise<AnalysisEnvelope<InterfaceScoreResult>> {
  const pae = options.paeCutoffAngstrom ?? 15, distance = options.distanceCutoffAngstrom ?? 15;
  if (![pae, distance].every((v) => Number.isSafeInteger(v) && v > 0) || !options.targetChain || !options.binderChain || options.targetChain === options.binderChain ||
      (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0))) fail("INVALID_INTERFACE_ARGS", "Distinct chain roles, positive integer cutoffs and a positive timeout are required.");
  if (options.signal?.aborted) fail("INTERFACE_CANCELLED", "Interface evaluation cancelled.");
  if (options.outputPath && fs.existsSync(options.outputPath)) fail("OUTPUT_EXISTS", `File exists: ${options.outputPath}`);
  const tool = await requireIpsae(options.paths);
  const structure = await hashArtifact(options.structure, 32 * 1024 ** 2);
  const identity = parseBoltzPredictionPath(structure.path);
  if (!identity) artifactMismatch("Expected a Boltz prediction filename ending _model_<rank>.cif.");
  const sidecar = async (file: string, role: "pae" | "confidence" | "plddt", cap: number) => {
    if (path.resolve(file) !== path.resolve(boltzPredictionSidecarPath(identity, role))) artifactMismatch(`${role} must be the exact sidecar of ${structure.path}.`);
    return hashArtifact(file, cap);
  };
  const inputs = { structure, pae: await sidecar(options.pae, "pae", 34 * 1024 ** 2),
    confidence: await sidecar(options.confidence, "confidence", 1024 ** 2),
    ...(options.plddt ? { plddt: await sidecar(options.plddt, "plddt", 34 * 1024 ** 2) } : {}) };
  if (options.runRecord) {
    // `predictionRank` is the legacy selector name for the Boltz model index.
    const recorded = await resolveBoltzPredictionArtifacts(options.runRecord, { recordId: identity.recordId, predictionRank: identity.predictionIndex });
    for (const [key, file] of Object.entries(inputs)) {
      const expected = recorded[key as "structure" | "pae" | "confidence" | "plddt"];
      if (!expected || expected.sha256 !== file.sha256 || expected.sizeBytes !== file.sizeBytes) artifactMismatch(`Selected ${key} differs from its run record.`);
    }
  }
  const envelope = await scoreInterfaceKernel({
    inputs, targetChain: options.targetChain, binderChain: options.binderChain, pae, distance,
    tool: { executable: tool.executable, dir: tool.dir, revision: tool.receipt.revision, sourceSha256: tool.receipt.sourceSha256 },
    prepareWorkdir: () => {
      const paths = options.paths ?? getMoldeskPaths();
      const cwd = options.outputPath ? `${path.resolve(options.outputPath)}.artifacts` : path.join(paths.runs, "interfaces", randomUUID());
      fs.mkdirSync(path.dirname(cwd), { recursive: true });
      try { fs.mkdirSync(cwd, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") fail("OUTPUT_EXISTS", `Scoring artifacts exist: ${cwd}`); throw error; }
      return cwd;
    },
    keepArtifact: () => true,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.runner ? { runner: options.runner } : {}),
  });
  if (options.outputPath) await writeFileExclusive(options.outputPath, `${JSON.stringify(envelope, null, 2)}\n`, 0o600);
  return envelope;
}

export interface InterfaceArtifactsOptions {
  /** Verified identities of the declared files (paths already confined by the caller). */
  structure: HashedFile; pae: HashedFile; confidence: HashedFile; plddt?: HashedFile;
  targetChain: string; binderChain: string;
  paeCutoffAngstrom?: number; distanceCutoffAngstrom?: number;
  /** Existing, empty, confined working directory; every artifact stays under it. */
  outputDir: string;
  /** The verified ipSAE dependency the caller approved. It is re-verified against the installation immediately before each launch. */
  dependency: { executable: string; dir: string; revision: string; sourceSha256: string };
  paths?: MoldeskPaths; signal?: AbortSignal; timeoutMs?: number;
  onLog?: (script: string, stdout: string, stderr: string) => void;
  runner?: InterfaceScoreOptions["runner"];
}

/** Scientific artifacts published from a scoring directory; logs, PyMOL scripts and other files are excluded. */
export const INTERFACE_ARTIFACT_PATTERN = /\.(json|txt|cif|npz)$/;
export function isScientificInterfaceArtifact(file: string): boolean {
  return INTERFACE_ARTIFACT_PATTERN.test(file) && !/\.(stdout|stderr)\.log$/.test(file);
}

/**
 * Score explicitly declared files. The files are a user-declared association (`association: "explicit-inputs"`):
 * no filename convention, sibling lookup or run record is needed or consulted. The legacy API keeps its exact checks.
 */
export async function scoreProteinInterfaceArtifacts(options: InterfaceArtifactsOptions): Promise<AnalysisEnvelope<InterfaceScoreResult>> {
  const pae = options.paeCutoffAngstrom ?? 15, distance = options.distanceCutoffAngstrom ?? 15;
  if (![pae, distance].every((v) => Number.isSafeInteger(v) && v > 0) || !options.targetChain || !options.binderChain || options.targetChain === options.binderChain ||
      (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0))) fail("INVALID_INTERFACE_ARGS", "Distinct chain roles, positive integer cutoffs and a positive timeout are required.");
  if (options.signal?.aborted) fail("INTERFACE_CANCELLED", "Interface evaluation cancelled.");
  const inputs = { structure: await hashArtifact(options.structure.path, 32 * 1024 ** 2), pae: await hashArtifact(options.pae.path, 34 * 1024 ** 2),
    confidence: await hashArtifact(options.confidence.path, 1024 ** 2), ...(options.plddt ? { plddt: await hashArtifact(options.plddt.path, 34 * 1024 ** 2) } : {}) };
  for (const [key, file] of Object.entries(inputs)) {
    const declared = (options as unknown as Record<string, HashedFile | undefined>)[key];
    if (!declared || declared.sha256 !== file.sha256 || declared.sizeBytes !== file.sizeBytes) artifactMismatch(`Declared ${key} differs from the bytes on disk.`);
  }
  const reverify = async (): Promise<void> => {
    if (options.signal?.aborted) fail("INTERFACE_CANCELLED", "Interface evaluation cancelled.");
    const current = await requireIpsae(options.paths);
    const expected = options.dependency;
    if (current.executable !== expected.executable || current.dir !== expected.dir || current.receipt.revision !== expected.revision || current.receipt.sourceSha256 !== expected.sourceSha256) {
      fail("IPSAE_DAMAGED", "The ipSAE installation changed after it was verified.");
    }
  };
  await reverify();
  return scoreInterfaceKernel({
    inputs, targetChain: options.targetChain, binderChain: options.binderChain, pae, distance,
    tool: options.dependency,
    prepareWorkdir: () => options.outputDir,
    keepArtifact: isScientificInterfaceArtifact,
    beforeLaunch: reverify,
    association: "explicit-inputs",
    ...(options.onLog ? { onLog: options.onLog } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.runner ? { runner: options.runner } : {}),
  });
}
