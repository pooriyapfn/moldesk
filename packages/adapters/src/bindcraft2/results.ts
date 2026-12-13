// Client-side validation of BindCraft2 campaign results. Cloud runs collect outputs on a machine
// with no BindCraft2 runtime, so this mirrors the stdlib-Python probe in index.ts in plain
// TypeScript. Both enforce the same invariants; keep them in step.
import fs from "node:fs";
import path from "node:path";

export interface CampaignSummary {
  attempted: number;
  accepted: number;
  requested: number;
  budget: number;
  budgetExhausted: boolean;
  goalReached: boolean;
}

const SAFE_DESIGN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

function reject(message: string): never {
  throw new Error(message);
}

/** RFC 4180 reader: quoted fields may hold commas, quotes ("") and newlines. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let i = 0;
  const endRow = (): void => {
    row.push(cell);
    cell = "";
    // A blank line yields one empty cell and is not a record (matches csv.DictReader).
    if (!(row.length === 1 && row[0] === "")) rows.push(row);
    row = [];
  };
  while (i < text.length) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i += 2; continue; }
      if (ch === '"') { quoted = false; i++; continue; }
      cell += ch;
      i++;
    } else if (ch === '"') { quoted = true; i++; }
    else if (ch === ",") { row.push(cell); cell = ""; i++; }
    else if (ch === "\r" && text[i + 1] === "\n") { endRow(); i += 2; }
    else if (ch === "\n" || ch === "\r") { endRow(); i++; }
    else { cell += ch; i++; }
  }
  if (quoted) reject("unterminated quoted CSV field");
  if (cell !== "" || row.length > 0) endRow();
  return rows;
}

function confined(root: string, file: string): void {
  const real = path.resolve(file);
  const rel = path.relative(path.resolve(root), real);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) reject(`unsafe output: ${file}`);
  for (let p = real; p !== path.resolve(root); p = path.dirname(p)) {
    if (fs.existsSync(p) && fs.lstatSync(p).isSymbolicLink()) reject(`unsafe output: ${file}`);
  }
}

function table(root: string, file: string): { fields: string[]; rows: Record<string, string>[] } {
  confined(root, file);
  const records = parseCsv(fs.readFileSync(file, "utf8"));
  const fields = records[0];
  if (!fields || new Set(fields).size !== fields.length) reject(`invalid CSV: ${file}`);
  const rows = records.slice(1).map((record) => {
    if (record.length !== fields.length) reject(`malformed CSV: ${file}`);
    return Object.fromEntries(fields.map((f, k) => [f, record[k]!]));
  });
  return { fields, rows };
}

function finiteCoordinates(file: string): void {
  const text = fs.readFileSync(file, "utf8");
  const lines = text.split(/\r?\n/);
  const header: string[] = [];
  let k = lines.findIndex((l) => l.startsWith("_atom_site."));
  if (k < 0) reject(`invalid structure: ${file}`);
  for (; k < lines.length && lines[k]!.startsWith("_atom_site."); k++) header.push(lines[k]!.trim());
  const cols = ["_atom_site.Cartn_x", "_atom_site.Cartn_y", "_atom_site.Cartn_z"].map((c) => header.indexOf(c));
  if (cols.some((c) => c < 0)) reject(`invalid structure: ${file}`);
  let atoms = 0;
  for (; k < lines.length; k++) {
    const line = lines[k]!.trim();
    if (line === "" || line === "#" || line.startsWith("loop_") || line.startsWith("_") || line.startsWith("data_")) break;
    const cells = line.split(/\s+/);
    for (const c of cols) if (!Number.isFinite(Number(cells[c]))) reject(`invalid structure: ${file}`);
    atoms++;
  }
  if (atoms === 0) reject(`invalid structure: ${file}`);
}

/**
 * Validate a collected campaign directory and return its summary. Throws Error on any violation.
 * `resolvedCampaignFile` is the run's frozen campaign (moldesk-campaign.json).
 */
export function validateCampaignResults(root: string, resolvedCampaignFile: string, structures: readonly string[]): CampaignSummary {
  const campaign = JSON.parse(fs.readFileSync(path.join(root, resolvedCampaignFile), "utf8")) as { max_trajectories: number; number_of_final_designs: number };
  const meta: unknown = JSON.parse(fs.readFileSync(path.join(root, "campaign_metadata.json"), "utf8"));
  if (meta === null || typeof meta !== "object" || Array.isArray(meta)) reject("campaign metadata must be an object");

  const traj = table(root, path.join(root, "1_Trajectories/!_Trajectories.csv"));
  if (!traj.fields.includes("design") || !traj.fields.includes("trajectory") || traj.rows.length === 0) reject("no completed trajectories");
  const summary = table(root, path.join(root, "summary.csv"));
  const counts = new Map<string, number>();
  for (const r of summary.rows) {
    if (r["scope"] === "campaign" && (r["metric"] === "trajectories" || r["metric"] === "accepted_designs")) counts.set(r["metric"], Number(r["mean"]));
  }
  const attempted = counts.get("trajectories");
  const accepted = counts.get("accepted_designs");
  if (attempted === undefined || accepted === undefined || !Number.isInteger(attempted) || !Number.isInteger(accepted) || attempted <= 0 || accepted < 0) reject("invalid campaign counts");
  if (attempted > campaign.max_trajectories) reject("trajectory budget exceeded");
  if (attempted < traj.rows.length) reject("inconsistent trajectory summary");

  const ranked = path.join(root, "3_Ranked/!_Ranked.csv");
  if (fs.existsSync(ranked)) {
    const r = table(root, ranked);
    if (!r.fields.includes("design") || !r.fields.includes("rank")) reject("invalid ranked table");
    if (r.rows.length !== accepted) reject("inconsistent accepted count");
    if (!r.rows.every((row, n) => Number(row["rank"]) === n + 1 && /^\d+$/.test(row["rank"]!))) reject("invalid ranks");
    if (new Set(r.rows.map((row) => row["design"])).size !== r.rows.length) reject("duplicate accepted designs");
    const dir = path.dirname(ranked);
    for (const row of r.rows) {
      const design = row["design"]!;
      if (!SAFE_DESIGN.test(design)) reject("unsafe design name");
      const ok = fs.readdirSync(dir).some((name) => {
        if (!(name === `${design}.cif` || (name.startsWith(`${design}_`) && name.endsWith(".cif")))) return false;
        if (name === `${design}_monomer.cif`) return false;
        const stat = fs.lstatSync(path.join(dir, name));
        return stat.isFile() && !stat.isSymbolicLink();
      });
      if (!ok) reject(`missing accepted structure: ${design}`);
    }
  } else if (accepted !== 0) reject("accepted designs missing ranked table");

  if (!(accepted >= campaign.number_of_final_designs || attempted === campaign.max_trajectories)) reject("campaign stopped before its budget or goal");
  const refolded = path.join(root, "2_Refolded/!_Refolded.csv");
  if (fs.existsSync(refolded)) table(root, refolded);
  for (const file of structures) finiteCoordinates(file);
  return {
    attempted,
    accepted,
    requested: campaign.number_of_final_designs,
    budget: campaign.max_trajectories,
    budgetExhausted: attempted === campaign.max_trajectories,
    goalReached: accepted >= campaign.number_of_final_designs,
  };
}
