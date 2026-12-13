// Pure ranking of measured assay results per candidate. Nothing here reads model confidence:
// the input is measured data only.
import { MoldeskError } from "../errors.js";

export type RankDirection = "higher-better" | "lower-better";

export interface AssayCandidate {
  candidate: string;
  /** Total rows supplied for this candidate, including missing values. */
  rows: number;
  /** Rows with a finite measurement. */
  measurements: number;
  mean: number | null;
  /** Competition rank (1, 2, 2, 4). Tied candidates share a rank. Null when no measurement. */
  rank: number | null;
  tied: boolean;
  status: "ranked" | "missing";
}

export interface AssayRanking {
  direction: RankDirection;
  candidates: AssayCandidate[];
  rankedCount: number;
  missingCount: number;
}

const MISSING = new Set(["", "na", "n/a", "nan", "null", "none", "nd", "-"]);

function invalid(message: string): MoldeskError {
  return new MoldeskError({
    code: "INVALID_ASSAY_TABLE",
    message,
    remediation: 'Provide a CSV with a header containing "candidate" and "value" columns; blank, NA or NaN values count as missing.',
  });
}

function splitCsvLine(line: string): string[] {
  const cells: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { cells.push(cell); cell = ""; }
    else cell += ch;
  }
  if (quoted) throw invalid("Unterminated quoted field in the assay table.");
  cells.push(cell);
  return cells.map((c) => c.trim());
}

/** Parse CSV text (header with candidate and value columns) into rows. Values of null are missing. */
export function parseAssayTable(text: string): { candidate: string; value: number | null }[] {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/).filter((l) => l.trim() !== "");
  if (lines.length === 0) throw invalid("The assay table is empty.");
  const header = splitCsvLine(lines[0]!).map((h) => h.toLowerCase());
  const ci = header.indexOf("candidate");
  const vi = header.indexOf("value");
  if (ci < 0 || vi < 0) throw invalid('The assay table header must contain "candidate" and "value".');
  if (lines.length === 1) throw invalid("The assay table has no data rows.");
  return lines.slice(1).map((line, i) => {
    const cells = splitCsvLine(line);
    const candidate = cells[ci] ?? "";
    if (candidate === "") throw invalid(`Row ${i + 2} has no candidate.`);
    const raw = (cells[vi] ?? "").trim();
    if (MISSING.has(raw.toLowerCase())) return { candidate, value: null };
    const value = Number(raw);
    if (!Number.isFinite(value)) throw invalid(`Row ${i + 2} has a non-numeric value "${raw}".`);
    return { candidate, value };
  });
}

/** Rank candidates by mean measurement. Missing candidates are listed last and never ranked. */
export function rankAssay(rows: readonly { candidate: string; value: number | null }[], direction: RankDirection): AssayRanking {
  const groups = new Map<string, { rows: number; values: number[] }>();
  for (const r of rows) {
    const g = groups.get(r.candidate) ?? { rows: 0, values: [] };
    g.rows++;
    if (r.value !== null) g.values.push(r.value);
    groups.set(r.candidate, g);
  }
  const all: AssayCandidate[] = [...groups].map(([candidate, g]) => {
    const mean = g.values.length === 0 ? null : g.values.reduce((a, b) => a + b, 0) / g.values.length;
    return { candidate, rows: g.rows, measurements: g.values.length, mean, rank: null, tied: false, status: mean === null ? "missing" : "ranked" };
  });
  const sign = direction === "higher-better" ? -1 : 1;
  const ranked = all.filter((c) => c.mean !== null).sort((a, b) => sign * (a.mean! - b.mean!) || (a.candidate < b.candidate ? -1 : 1));
  const missing = all.filter((c) => c.mean === null).sort((a, b) => (a.candidate < b.candidate ? -1 : 1));
  ranked.forEach((c, i) => {
    const prev = ranked[i - 1];
    c.rank = prev && prev.mean === c.mean ? prev.rank : i + 1;
  });
  for (const c of ranked) c.tied = ranked.filter((o) => o.rank === c.rank).length > 1;
  return { direction, candidates: [...ranked, ...missing], rankedCount: ranked.length, missingCount: missing.length };
}
