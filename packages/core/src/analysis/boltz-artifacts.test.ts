import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunRecord } from "../run.js";
import { artifactMismatch, hashArtifact, resolveBoltzPredictionArtifacts, verifyArtifact } from "./boltz-artifacts.js";

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "moldesk boltz artifacts "));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

type Entry = RunRecord["outputs"][number];

function put(id: string, record: string, file: string, text = `${id}:${file}`, group = "boltz_results_job"): Entry {
  const dir = path.join(root, "output", group, "predictions", record);
  fs.mkdirSync(dir, { recursive: true });
  const full = path.join(dir, file);
  fs.writeFileSync(full, text);
  return { id, path: full, sha256: createHash("sha256").update(text).digest("hex"), sizeBytes: Buffer.byteLength(text) };
}

const prediction = (record: string, n: number | string, opts: { pae?: boolean; plddt?: boolean; confidence?: boolean; group?: string } = {}): Entry[] => {
  const stem = `${record}_model_${n}`;
  const group = opts.group ?? "boltz_results_job";
  return [
    put("structures", record, `${stem}.cif`, "cif", group),
    ...(opts.confidence === false ? [] : [put("confidence", record, `confidence_${stem}.json`, "{}", group)]),
    ...(opts.pae ? [put("pae", record, `pae_${stem}.npz`, "pae", group)] : []),
    ...(opts.plddt ? [put("plddt", record, `plddt_${stem}.npz`, "plddt", group)] : []),
  ];
};

const run = (outputs: Entry[], overrides: Partial<RunRecord> = {}): RunRecord =>
  ({ model: "boltz", status: "succeeded", outputs, ...overrides }) as unknown as RunRecord;

const failure = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error as { code?: string; message: string };
  }
  throw new Error("expected rejection");
};

describe("resolveBoltzPredictionArtifacts", () => {
  it("selects one prediction with its confidence and optional PAE/PLDDT, keeping the legacy predictionRank name", async () => {
    const outputs = [...prediction("rec", 3, { pae: true, plddt: true }), ...prediction("rec", 4)];
    const result = await resolveBoltzPredictionArtifacts(run(outputs), { predictionRank: 3 });
    expect(result).toMatchObject({ recordId: "rec", predictionRank: 3 });
    expect(path.basename(result.structure.path)).toBe("rec_model_3.cif");
    expect(path.basename(result.confidence.path)).toBe("confidence_rec_model_3.json");
    expect(path.basename(result.pae!.path)).toBe("pae_rec_model_3.npz");
    expect(path.basename(result.plddt!.path)).toBe("plddt_rec_model_3.npz");
    expect(result.structure.sha256).toBe(outputs[0]!.sha256);
  });

  it("treats PAE and PLDDT as optional here and does not require affinity", async () => {
    const result = await resolveBoltzPredictionArtifacts(run(prediction("rec", 0)));
    expect(result.pae).toBeUndefined();
    expect(result.plddt).toBeUndefined();
  });

  it("requires exactly one prediction and honors recordId / predictionRank selectors", async () => {
    const two = [...prediction("a", 0), ...prediction("b", 0)];
    expect((await failure(resolveBoltzPredictionArtifacts(run(two)))).code).toBe("BOLTZ_ARTIFACT_MISMATCH");
    await expect(resolveBoltzPredictionArtifacts(run(two), { recordId: "b" })).resolves.toMatchObject({ recordId: "b" });
    expect((await failure(resolveBoltzPredictionArtifacts(run(two), { recordId: "c" }))).message).toMatch(/found 0/);
    expect((await failure(resolveBoltzPredictionArtifacts(run(two), { predictionRank: 7 }))).message).toMatch(/found 0/);
  });

  it("reports ambiguity across directories and ignores structures outside their record directory", async () => {
    const ambiguous = [...prediction("rec", 0), ...prediction("rec", 0, { group: "boltz_results_other" })];
    expect((await failure(resolveBoltzPredictionArtifacts(run(ambiguous), { recordId: "rec", predictionRank: 0 }))).message).toMatch(/found 2/);
    const stray = put("structures", "rec", "other_model_0.cif");
    expect((await failure(resolveBoltzPredictionArtifacts(run([stray])))).message).toMatch(/found 0/);
  });

  it("requires exactly one confidence sidecar in the same directory", async () => {
    expect((await failure(resolveBoltzPredictionArtifacts(run(prediction("rec", 0, { confidence: false }))))).message).toMatch(/Missing\/duplicate confidence/);
    const duplicate = [...prediction("rec", 0), prediction("rec", 0)[1]!];
    expect((await failure(resolveBoltzPredictionArtifacts(run(duplicate)))).code).toBe("BOLTZ_ARTIFACT_MISMATCH");
    // A confidence file for another directory is not borrowed.
    const other = [prediction("rec", 0, { confidence: false })[0]!, prediction("rec", 0, { group: "boltz_results_other" })[1]!];
    expect((await failure(resolveBoltzPredictionArtifacts(run(other)))).code).toBe("BOLTZ_ARTIFACT_MISMATCH");
  });

  it("is not affected by duplicate sidecars of a prediction that was not selected", async () => {
    const outputs = [...prediction("rec", 0), ...prediction("rec", 1), prediction("rec", 1)[1]!];
    await expect(resolveBoltzPredictionArtifacts(run(outputs), { predictionRank: 0 })).resolves.toMatchObject({ predictionRank: 0 });
  });

  it("rejects non-Boltz and unsuccessful runs", async () => {
    expect((await failure(resolveBoltzPredictionArtifacts(run(prediction("rec", 0), { model: "other" } as never)))).code).toBe("BOLTZ_ARTIFACT_MISMATCH");
    expect((await failure(resolveBoltzPredictionArtifacts(run(prediction("rec", 0), { status: "failed" } as never)))).code).toBe("BOLTZ_ARTIFACT_MISMATCH");
  });

  it("detects a corrupted selected artifact, including an optional one", async () => {
    const outputs = prediction("rec", 0, { pae: true });
    fs.writeFileSync(outputs[2]!.path, "changed bytes");
    expect((await failure(resolveBoltzPredictionArtifacts(run(outputs)))).code).toBe("BOLTZ_ARTIFACT_MISMATCH");
  });

  it("rejects a symlinked artifact", async () => {
    const outputs = prediction("rec", 0);
    const real = `${outputs[1]!.path}.real`;
    fs.renameSync(outputs[1]!.path, real);
    fs.symlinkSync(real, outputs[1]!.path);
    expect((await failure(resolveBoltzPredictionArtifacts(run(outputs)))).message).toMatch(/Symlink/);
  });
});

describe("hashArtifact / verifyArtifact compatibility wrappers", () => {
  it("hash a regular file and keep the maxBytes, empty-file and missing-file checks as BOLTZ_ARTIFACT_MISMATCH", async () => {
    const file = path.join(root, "f.bin");
    fs.writeFileSync(file, "data");
    expect(await hashArtifact(file)).toEqual({ path: file, sha256: createHash("sha256").update("data").digest("hex"), sizeBytes: 4 });
    expect(await hashArtifact(file, 4)).toMatchObject({ sizeBytes: 4 });
    expect((await failure(hashArtifact(file, 3))).code).toBe("BOLTZ_ARTIFACT_MISMATCH");
    fs.writeFileSync(path.join(root, "empty"), "");
    expect((await failure(hashArtifact(path.join(root, "empty")))).code).toBe("BOLTZ_ARTIFACT_MISMATCH");
    expect((await failure(hashArtifact(path.join(root, "missing")))).code).toBe("BOLTZ_ARTIFACT_MISMATCH");
    expect((await failure(hashArtifact(root))).code).toBe("BOLTZ_ARTIFACT_MISMATCH");
  });

  it("verify unchanged files and reject changed hash or size", async () => {
    const file = path.join(root, "f.bin");
    fs.writeFileSync(file, "data");
    const identity = await hashArtifact(file);
    await expect(verifyArtifact(identity)).resolves.toBeUndefined();
    expect((await failure(verifyArtifact({ ...identity, sizeBytes: 5 }))).message).toMatch(/Artifact changed/);
    fs.writeFileSync(file, "DATA");
    expect((await failure(verifyArtifact(identity))).code).toBe("BOLTZ_ARTIFACT_MISMATCH");
  });

  it("reject a symlink in the path", async () => {
    const real = path.join(root, "real.bin");
    fs.writeFileSync(real, "data");
    fs.symlinkSync(real, path.join(root, "link.bin"));
    expect((await failure(hashArtifact(path.join(root, "link.bin")))).message).toMatch(/Symlink/);
    expect(() => artifactMismatch("x")).toThrow();
  });
});
