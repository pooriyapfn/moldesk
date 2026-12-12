import { describe, expect, it } from "vitest";
import { parseAssayTable, rankAssay } from "./assay-ranking.js";

const rank = (csv: string, dir: "higher-better" | "lower-better" = "higher-better") => rankAssay(parseAssayTable(csv), dir);
const byId = (r: ReturnType<typeof rank>, id: string) => r.candidates.find((c) => c.candidate === id)!;

describe("assay ranking", () => {
  it("ranks by mean of replicates, highest first", () => {
    const r = rank("candidate,value\nA,1\nA,3\nB,5\nC,0.5\n");
    expect(r.candidates.map((c) => [c.candidate, c.rank, c.mean])).toEqual([["B", 1, 5], ["A", 2, 2], ["C", 3, 0.5]]);
  });

  it("ranks lowest first when lower is better", () => {
    const r = rank("candidate,value\nA,10\nB,2\nC,5\n", "lower-better");
    expect(r.candidates.map((c) => c.candidate)).toEqual(["B", "C", "A"]);
  });

  it("gives tied candidates a shared competition rank and skips the next rank", () => {
    const r = rank("candidate,value\nA,4\nB,4\nC,2\nD,9\nE,4\n");
    expect(r.candidates.map((c) => [c.candidate, c.rank, c.tied])).toEqual([
      ["D", 1, false], ["A", 2, true], ["B", 2, true], ["E", 2, true], ["C", 5, false],
    ]);
  });

  it("treats a tie of replicate means as a tie", () => {
    const r = rank("candidate,value\nA,1\nA,3\nB,2\n");
    expect(byId(r, "A").rank).toBe(1);
    expect(byId(r, "B").rank).toBe(1);
  });

  it("lists candidates without data last, unranked, and ignores missing replicate rows", () => {
    const r = rank("candidate,value\nA,3\nA,\nB,NA\nC,nan\nD,7\nB,\n");
    expect(r.rankedCount).toBe(2);
    expect(r.missingCount).toBe(2);
    expect(r.candidates.map((c) => [c.candidate, c.rank, c.status])).toEqual([
      ["D", 1, "ranked"], ["A", 2, "ranked"], ["B", null, "missing"], ["C", null, "missing"],
    ]);
    expect(byId(r, "A")).toMatchObject({ rows: 2, measurements: 1, mean: 3 });
  });

  it("handles every candidate missing", () => {
    const r = rank("candidate,value\nA,\nB,NA\n");
    expect(r.rankedCount).toBe(0);
    expect(r.candidates.every((c) => c.rank === null)).toBe(true);
  });

  it("is deterministic for tied candidates regardless of input order", () => {
    const a = rank("candidate,value\nB,1\nA,1\n");
    const b = rank("candidate,value\nA,1\nB,1\n");
    expect(a).toEqual(b);
  });

  it("accepts column order, quoting, BOM and CRLF", () => {
    const r = rank('﻿note,Value,Candidate\r\nx,2,"KRAS, G12D"\r\ny,1,wt\r\n');
    expect(r.candidates.map((c) => c.candidate)).toEqual(["KRAS, G12D", "wt"]);
  });

  it.each([
    ["", "empty"],
    ["candidate,value\n", "no data rows"],
    ["id,score\nA,1\n", "header"],
    ["candidate,value\nA,abc\n", "non-numeric"],
    ["candidate,value\n,3\n", "no candidate"],
  ])("rejects %j (%s)", (csv) => {
    expect(() => parseAssayTable(csv)).toThrow(/assay table|candidate|non-numeric/i);
  });
});
