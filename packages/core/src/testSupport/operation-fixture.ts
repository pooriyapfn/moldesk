import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { listAvailableModels } from "@moldesk/registry";
import { modelInstallDir, type MoldeskPaths } from "@moldesk/runtime";
import { digest } from "../hash.js";
import { writeInstallState, type InstalledModel } from "../install-state.js";
import type { RunModelOptions, RunModelResult, RunRecord } from "../run.js";
import { allocateRunDirectory } from "../run-lifecycle.js";

export const sha256Of = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

/** Writes a ready fake local Boltz installation (no network) and returns its record. */
export function installFakeBoltz(paths: MoldeskPaths, fingerprint = `python-${"a".repeat(64)}`): InstalledModel {
  return installFakeModel(paths, "boltz", fingerprint);
}

/**
 * Writes a ready fake local installation for any bundled model (real manifest, no network) and
 * returns its record. Production code has no knowledge of this helper.
 */
export function installFakeModel(
  paths: MoldeskPaths,
  modelName: string,
  fingerprint = `python-${"a".repeat(64)}`,
): InstalledModel {
  const manifest = listAvailableModels().find((entry) => entry.name === modelName)!;
  const installDir = modelInstallDir(manifest.name, manifest.modelVersion, fingerprint, { MOLDESK_HOME: paths.home });
  fs.mkdirSync(installDir, { recursive: true });
  const record: InstalledModel = {
    schemaVersion: 1,
    installationId: `installation-${fingerprint.slice(-8)}`,
    model: manifest.name,
    displayName: manifest.displayName,
    modelVersion: manifest.modelVersion,
    adapterVersion: manifest.adapterVersion,
    runtime: {
      kind: "python",
      fingerprint,
      python: {
        version: "3.11",
        executable: "/usr/bin/python3",
        lockSha256: "a".repeat(64),
        platform: "darwin-arm64",
        platformSelected: true,
        postInstall: [],
      },
    },
    environmentFingerprint: `environment-${fingerprint.slice(-8)}`,
    installDir,
    ...(manifest.source ? { source: { repository: manifest.source.repository, revision: manifest.source.revision } } : {}),
    assets: (manifest.assets ?? []).map((asset) => ({
      id: asset.id,
      path: path.join(installDir, "assets", asset.target),
      sha256: asset.sha256,
      sizeBytes: asset.sizeBytes ?? 0,
    })),
    manifestSha256: digest(manifest),
    verification: { passed: true },
    dependencyLock: [],
    installedAt: "2026-01-01T00:00:00.000Z",
    verifiedAt: "2026-01-01T00:00:00.000Z",
    status: "ready",
  };
  fs.writeFileSync(path.join(installDir, "installation.json"), JSON.stringify(record));
  writeInstallState({ schemaVersion: 1, installations: [record] }, paths);
  return record;
}

export interface ScriptedOutput {
  id: string;
  /** Path relative to the child's output directory. */
  relativePath: string;
  contents: string;
}

export interface ScriptedChildOptions {
  paths: MoldeskPaths;
  model: string;
  modelVersion: string;
  adapterVersion: string;
  outputs: ScriptedOutput[];
  status?: "succeeded" | "failed" | "cancelled";
  installationFingerprint?: string;
  manifestSha256?: string;
  /** Runs after the callback and before the record is returned; may corrupt anything. */
  tamper?: (child: { record: RunRecord; runDirPath: string; inputDir: string; outputDir: string }) => void;
  /** When false the scripted runner never calls `onRunCreated` (simulates a snapshot failure). */
  callCallback?: boolean;
  /** Observed in order: "callback", "provider". */
  events?: string[];
}

/** A stand-in for `runModel` that writes a genuine durable child record, input and outputs. */
export function scriptedRunModel(options: ScriptedChildOptions): (model: string, input: string, runOptions?: RunModelOptions) => Promise<RunModelResult> {
  return async (_model, inputPath, runOptions = {}) => {
    const dirs = allocateRunDirectory(options.paths);
    const stored = path.join(dirs.inputDir, path.basename(inputPath));
    fs.copyFileSync(inputPath, stored);
    const record: RunRecord = {
      schemaVersion: 1,
      id: dirs.runId,
      status: options.status ?? "succeeded",
      model: options.model,
      modelVersion: options.modelVersion,
      adapterVersion: options.adapterVersion,
      moldeskVersion: "test",
      runtime: "python",
      installationFingerprint: options.installationFingerprint ?? "python-fp",
      manifestSha256: options.manifestSha256 ?? "0".repeat(64),
      hardware: {} as RunRecord["hardware"],
      input: [{ originalPath: inputPath, storedPath: stored, sha256: sha256Of(fs.readFileSync(stored)), role: "job" }],
      parameters: { supplied: runOptions.params ?? {}, effective: {} },
      command: { executable: "fake", args: [], cwd: dirs.runDirPath },
      startedAt: "2026-01-01T00:00:00.000Z",
      outputs: [],
      logs: { stdout: path.join(dirs.runDirPath, "stdout.log"), stderr: path.join(dirs.runDirPath, "stderr.log") },
    };
    if (options.callCallback !== false) {
      options.events?.push("callback");
      runOptions.onRunCreated?.(record.id);
    }
    options.events?.push("provider");
    if (record.status === "failed") record.error = { code: "RUN_EXECUTION_FAILED", message: "fake model exited with code 1." };
    if (record.status === "cancelled") record.error = { code: "RUN_CANCELLED", message: "Run was cancelled." };
    if (record.status === "succeeded") {
      for (const output of options.outputs) {
        const file = path.join(dirs.outputDir, output.relativePath);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, output.contents);
        record.outputs.push({ id: output.id, path: file, sha256: sha256Of(output.contents), sizeBytes: Buffer.byteLength(output.contents) });
      }
    }
    options.tamper?.({ record, runDirPath: dirs.runDirPath, inputDir: dirs.inputDir, outputDir: dirs.outputDir });
    return { status: record.status as RunModelResult["status"], record };
  };
}
