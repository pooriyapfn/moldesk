import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getMoldeskPaths } from "@moldesk/runtime";
import { runToolOperation } from "../run-tool.js";
import { tempDir, writeManaged } from "../tool-testkit.js";
import { getDefaultToolRegistry } from "./catalog.js";
import { validateProvidedOperationParameters } from "../parameters.js";

const PDB = path.resolve(import.meta.dirname, "../../../../visualizer/test/fixtures/1CRN.pdb");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function run(id: string, files: Record<string, { name: string; text: string }>, params: Record<string, string> = {}) {
  const root = tempDir();
  dirs.push(root);
  const inputs: Record<string, ReturnType<typeof writeManaged>> = {};
  for (const [port, f] of Object.entries(files)) inputs[port] = writeManaged(path.join(root, "in"), f.name, f.text);
  const result = await runToolOperation(id, inputs, { workspace: { root, directory: path.join(root, "attempt") }, paths: getMoldeskPaths(), params });
  const read = (collection: string) => fs.readFileSync(result.outputs[collection]![0]!.path, "utf8");
  return { result, read, root };
}
const crn = { structure: { name: "1CRN.pdb", text: fs.readFileSync(PDB, "utf8") } };
const reportOf = (text: string) => JSON.parse(text) as { kind: string; data: Record<string, unknown>; warnings: { code: string }[] };

describe("pure Stage 2 tools", () => {
  it("registers the pure tools with the expected IDs", () => {
    const ids = getDefaultToolRegistry().list().map((d) => d.contract.id);
    for (const id of [
      "moldesk/structure-analysis@2",
      "moldesk/structure-inspect@1",
      "moldesk/extract-fasta@1",
      "moldesk/validate-fasta@1",
      ...["radius-of-gyration", "center-of-mass", "bounding-box", "confidence", "secondary-structure", "chain-summary", "sequence-gaps"].map((m) => `moldesk/metric-${m}@1`),
    ]) expect(ids).toContain(id);
  });

  it("structure-analysis@2 wraps the analyzer result with declared-only confidence", async () => {
    const { read } = await run("moldesk/structure-analysis@2", crn);
    const report = reportOf(read("report"));
    expect(report.kind).toBe("moldesk.tool-report");
    expect((report.data["chains"] as unknown[]).length).toBeGreaterThan(0);
    expect(report.warnings.map((w) => w.code)).toContain("NO_CONFIDENCE_SOURCE");
    expect(JSON.stringify(report)).not.toContain("/in/");
  });

  it("does not discover a sibling run.json (declared-only)", async () => {
    const root = tempDir();
    dirs.push(root);
    const file = writeManaged(path.join(root, "in"), "1CRN.pdb", crn.structure.text);
    fs.writeFileSync(
      path.join(root, "in", "run.json"),
      JSON.stringify({ schemaVersion: 1, id: "r", model: "boltz", outputs: [{ id: "structures", sha256: file.sha256 }] }),
    );
    const result = await runToolOperation(
      "moldesk/metric-confidence@1",
      { structure: file },
      { workspace: { root, directory: path.join(root, "attempt") }, paths: getMoldeskPaths() },
    );
    const report = reportOf(fs.readFileSync(result.outputs["report"]![0]!.path, "utf8"));
    expect(report.data["source"]).toBeNull();
    expect(report.warnings.map((w) => w.code)).toContain("NO_CONFIDENCE_SOURCE");
  });

  it("the explicit B-factor flag is the only way to get confidence from an experimental file", async () => {
    const { read } = await run("moldesk/metric-confidence@1", crn, { bfactor_is_plddt: "true" });
    const data = reportOf(read("report")).data;
    expect(data["source"]).toBe("user-flag");
    expect(data["scale"]).toBe("0-100");
  });

  it("every metric projects a report, and metric reports are byte-identical across paths", async () => {
    for (const metric of ["radius-of-gyration", "center-of-mass", "bounding-box", "confidence", "secondary-structure", "chain-summary", "sequence-gaps"]) {
      const a = await run(`moldesk/metric-${metric}@1`, crn);
      const b = await run(`moldesk/metric-${metric}@1`, crn);
      expect(a.read("report"), metric).toBe(b.read("report"));
      expect(reportOf(a.read("report")).data["metric"]).toBe(metric);
    }
    const rg = reportOf((await run("moldesk/metric-radius-of-gyration@1", crn)).read("report")).data;
    expect(rg["unit"]).toBe("angstrom");
    expect(typeof rg["value"]).toBe("number");
  });

  it("structure-inspect reports residues and rejects blank selectors before any execution", async () => {
    const { read } = await run("moldesk/structure-inspect@1", crn, { selector: "A:1-3", radius: "4" });
    expect((reportOf(read("report")).data["residues"] as unknown[]).length).toBe(3);
    const contract = getDefaultToolRegistry().get("moldesk/structure-inspect@1")!.contract;
    expect(validateProvidedOperationParameters(contract, { selector: "  " }).errors.length).toBeGreaterThan(0);
    expect(validateProvidedOperationParameters(contract, { selector: "A:1", radius: "0" }).errors.length).toBeGreaterThan(0);
    expect(validateProvidedOperationParameters(contract, { selector: "A:1" }).errors).toEqual([]);
    await expect(run("moldesk/structure-inspect@1", crn, { selector: "Z:999" })).rejects.toBeDefined();
  });

  it("extract-fasta writes one record per polymer chain; validate-fasta accepts it and rejects bad input", async () => {
    const extracted = await run("moldesk/extract-fasta@1", crn);
    const fasta = extracted.read("sequences");
    expect(fasta.startsWith(">")).toBe(true);
    const report = reportOf(extracted.read("report"));
    expect((report.data["records"] as { sequenceSource: string }[])[0]!.sequenceSource).toMatch(/full-entity-sequence|modeled-residues/);
    const ok = await run("moldesk/validate-fasta@1", { sequences: { name: "s.fa", text: fasta } });
    expect(reportOf(ok.read("report")).data["valid"]).toBe(true);
    await expect(run("moldesk/validate-fasta@1", { sequences: { name: "bad.fa", text: ">a\nAC!GT\n>a\nAAA\n" } })).rejects.toBeDefined();
  });

  it("analysis@2 handles a nucleic-acid-only structure without the legacy protein restriction", async () => {
    const rna = "ATOM      1  P     G A   1       0.000   0.000   0.000  1.00  0.00           P\nATOM      2  O5'   G A   1       1.000   1.000   0.000  1.00  0.00           O\nEND\n";
    const { read } = await run("moldesk/structure-analysis@2", { structure: { name: "rna.pdb", text: rna } });
    expect(reportOf(read("report")).kind).toBe("moldesk.tool-report");
  });
});

describe("assay-ranking tool", () => {
  const csv = "candidate,value\nA,5\nB,5\nC,1\nD,\nE,NA\nC,3\n";

  it("ranks synthetic measurements with ties and missing data through the tool runner", async () => {
    const { read } = await run("moldesk/assay-ranking@1", { measurements: { name: "assay.csv", text: csv } });
    const report = reportOf(read("report"));
    const data = report.data as { rankedCount: number; missingCount: number; candidates: { candidate: string; rank: number | null; tied: boolean }[] };
    expect(data.candidates.map((c) => [c.candidate, c.rank, c.tied])).toEqual([
      ["A", 1, true], ["B", 1, true], ["C", 3, false], ["D", null, false], ["E", null, false],
    ]);
    expect(report.warnings.map((w) => w.code)).toEqual(["MISSING_MEASUREMENTS"]);
  });

  it("honors direction=lower-better", async () => {
    const { read } = await run("moldesk/assay-ranking@1", { measurements: { name: "assay.csv", text: csv } }, { direction: "lower-better" });
    const data = reportOf(read("report")).data as { candidates: { candidate: string }[] };
    expect(data.candidates[0]!.candidate).toBe("C");
  });
});

