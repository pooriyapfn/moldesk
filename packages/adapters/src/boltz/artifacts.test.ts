import path from "node:path";
import { describe, expect, it } from "vitest";
import type { CollectedOutput } from "../index.js";
import { boltzPredictionSidecarPath, groupBoltzPredictionOutputs, parseBoltzPredictionPath } from "./artifacts.js";
import { boltzOperationRuntime } from "./operation-runtime.js";

const out = "/run/output";
const dir = (record: string, root = "job") => path.join(out, `boltz_results_${root}`, "predictions", record);
const cif = (record: string, n: string | number, root?: string): CollectedOutput => ({
  id: "structures",
  path: path.join(dir(record, root), `${record}_model_${n}.cif`),
});
const side = (id: string, record: string, n: string | number, ext: string, prefix = id, root?: string): CollectedOutput => ({
  id,
  path: path.join(dir(record, root), `${prefix}_${record}_model_${n}.${ext}`),
});
const conf = (r: string, n: string | number, root?: string) => side("confidence", r, n, "json", "confidence", root);
const pae = (r: string, n: string | number, root?: string) => side("pae", r, n, "npz", "pae", root);
const aff = (r: string, root?: string): CollectedOutput => ({ id: "affinity", path: path.join(dir(r, root), `affinity_${r}.json`) });

describe("parseBoltzPredictionPath", () => {
  it("parses from the end so record IDs may contain underscores and _model_", () => {
    expect(parseBoltzPredictionPath("/x/my_rec_model_x_model_3.cif")).toMatchObject({
      recordId: "my_rec_model_x",
      predictionIndex: 3,
      stem: "my_rec_model_x_model_3",
      directory: "/x",
    });
  });

  it("keeps the original stem including leading zeroes", () => {
    const identity = parseBoltzPredictionPath("/x/a_model_007.cif")!;
    expect(identity.predictionIndex).toBe(7);
    expect(identity.stem).toBe("a_model_007");
    expect(boltzPredictionSidecarPath(identity, "confidence")).toBe("/x/confidence_a_model_007.json");
    expect(boltzPredictionSidecarPath(identity, "pae")).toBe("/x/pae_a_model_007.npz");
    expect(boltzPredictionSidecarPath(identity, "plddt")).toBe("/x/plddt_a_model_007.npz");
    expect(boltzPredictionSidecarPath(identity, "affinity")).toBe("/x/affinity_a.json");
  });

  it("rejects unsafe or unrecognized names", () => {
    expect(parseBoltzPredictionPath("/x/a_model_99999999999999999999.cif")).toBeUndefined();
    expect(parseBoltzPredictionPath("/x/ccd.cif")).toBeUndefined();
    expect(parseBoltzPredictionPath("/x/_model_1.cif")).toBeUndefined();
    expect(parseBoltzPredictionPath("/x/a_model_1.pdb")).toBeUndefined();
  });
});

describe("groupBoltzPredictionOutputs", () => {
  it("is independent of output order and sorts numerically (0, 2, 10)", () => {
    const groups = groupBoltzPredictionOutputs([cif("a", 10), conf("a", 2), cif("a", 0), pae("a", 10), cif("a", 2), conf("a", 10), conf("a", 0)]);
    expect(groups.map((g) => g.predictionIndex)).toEqual([0, 2, 10]);
    expect(groups.map((g) => g.confidence?.path)).toEqual([conf("a", 0).path, conf("a", 2).path, conf("a", 10).path]);
    expect(groups.map((g) => g.pae?.path)).toEqual([undefined, undefined, pae("a", 10).path]);
  });

  it("never pairs across records, indices or directories", () => {
    const groups = groupBoltzPredictionOutputs([
      cif("a", 0),
      cif("b", 0),
      cif("a", 0, "other"),
      conf("b", 0),
      conf("a", 1),
      conf("a", 0, "other"),
    ]);
    const byKey = new Map(groups.map((g) => [`${g.directory}|${g.recordId}`, g.confidence?.path]));
    expect(byKey.get(`${dir("a")}|a`)).toBeUndefined();
    expect(byKey.get(`${dir("b")}|b`)).toBe(conf("b", 0).path);
    expect(byKey.get(`${dir("a", "other")}|a`)).toBe(conf("a", 0, "other").path);
  });

  it("matches leading-zero stems exactly and does not reconstruct them from numbers", () => {
    const groups = groupBoltzPredictionOutputs([cif("a", "01"), conf("a", 1), conf("a", "01")]);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.confidence?.path).toBe(conf("a", "01").path);
  });

  it("shares record-level affinity with every prediction of that record only", () => {
    const groups = groupBoltzPredictionOutputs([cif("a", 0), cif("a", 1), cif("b", 0), aff("a")]);
    expect(groups.map((g) => g.affinity?.path)).toEqual([aff("a").path, aff("a").path, undefined]);
  });

  it("tolerates missing optional members and ignores unrelated structures", () => {
    const stray: CollectedOutput = { id: "structures", path: path.join(dir("a"), "ccd.cif") };
    const groups = groupBoltzPredictionOutputs([stray, cif("a", 0)]);
    expect(groups).toHaveLength(1);
    for (const role of ["confidence", "pae", "plddt", "affinity"] as const) expect(groups[0]![role]).toBeUndefined();
    expect(groupBoltzPredictionOutputs([stray])).toEqual([]);
  });

  it("rejects duplicate sidecars and duplicate structures instead of overwriting", () => {
    expect(() => groupBoltzPredictionOutputs([cif("a", 0), conf("a", 0), conf("a", 0)])).toThrow(/Duplicate confidence/);
    expect(() => groupBoltzPredictionOutputs([cif("a", 0), cif("a", 0)])).toThrow(/Duplicate structure/);
    try {
      groupBoltzPredictionOutputs([cif("a", 0), aff("a"), aff("a")]);
    } catch (error) {
      expect((error as { code?: string }).code).toBe("BOLTZ_ARTIFACT_MISMATCH");
    }
  });

  it("maps to generic output groups keyed by output-root-relative path", async () => {
    const groups = await boltzOperationRuntime.describeOutputGroups!({ outputDir: out }, [cif("a", 1), conf("a", 1), aff("a"), cif("a", 0)]);
    expect(groups.map((g) => g.id)).toEqual([
      "boltz_results_job/predictions/a/a_model_0.cif",
      "boltz_results_job/predictions/a/a_model_1.cif",
    ]);
    expect(groups[1]).toMatchObject({
      key: { recordId: "a", predictionIndex: 1 },
      members: [
        { role: "structure", output: cif("a", 1) },
        { role: "confidence", output: conf("a", 1) },
        { role: "affinity", output: aff("a") },
      ],
    });
  });
});
