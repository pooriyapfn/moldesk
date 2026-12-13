/**
 * The registered AlphaFold DB tool, run through the real generic tool runner. The only injected
 * piece is the HTTP transport (the global `fetch` the guarded downloader uses), so the fixed
 * source, the API-then-file resolution, the host allowlist and the provenance are all the real ones.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getMoldeskPaths } from "@moldesk/runtime";
import { runToolOperation } from "../run-tool.js";
import { tempDir } from "../tool-testkit.js";
import { getDefaultToolRegistry } from "./catalog.js";

const ID = "moldesk/fetch-afdb@1";
const CIF = "data_AF-P00533-F1\n#\nloop_\n_atom_site.group_PDB\n_atom_site.id\nATOM 1\n";
const PDB = "HEADER    TEST\nATOM      1  N   ALA A   1      11.104  13.207   2.100  1.00 20.00           N\nEND\n";
const API = (overrides: Record<string, unknown> = {}): string =>
  JSON.stringify([
    {
      entryId: "AF-P00533-F1",
      uniprotAccession: "P00533",
      latestVersion: 6,
      modelCreatedDate: "2025-08-01T00:00:00Z",
      cifUrl: "https://alphafold.ebi.ac.uk/files/AF-P00533-F1-model_v6.cif",
      pdbUrl: "https://alphafold.ebi.ac.uk/files/AF-P00533-F1-model_v6.pdb",
      ...overrides,
    },
  ]);

const dirs: string[] = [];
const requests: string[] = [];
let routes: Record<string, string>;

beforeEach(() => {
  requests.length = 0;
  routes = {
    "/api/prediction/P00533": API(),
    "/files/AF-P00533-F1-model_v6.cif": CIF,
    "/files/AF-P00533-F1-model_v6.pdb": PDB,
  };
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    requests.push(url.href);
    const body = routes[url.pathname];
    return body === undefined ? new Response("no", { status: 404 }) : new Response(body, { status: 200 });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function run(params: Record<string, string>) {
  const root = tempDir();
  dirs.push(root);
  const result = await runToolOperation(ID, {}, { workspace: { root, directory: path.join(root, "attempt") }, paths: getMoldeskPaths({ MOLDESK_HOME: path.join(root, "home") }), params }, { registry: getDefaultToolRegistry() });
  const readJson = (name: string) => JSON.parse(fs.readFileSync(result.outputs[name]![0]!.path, "utf8")) as Record<string, any>;
  return { result, readJson };
}

describe("moldesk/fetch-afdb@1 through the real tool runner with an injected HTTP transport", () => {
  it("resolves the file through the API and returns an mmCIF with AlphaFold DB provenance", async () => {
    const { result, readJson } = await run({ id: "p00533" });
    expect(requests).toEqual(["https://alphafold.ebi.ac.uk/api/prediction/P00533", "https://alphafold.ebi.ac.uk/files/AF-P00533-F1-model_v6.cif"]);
    const structure = result.outputs["structure"]![0]!;
    expect(structure.format).toBe(".cif");
    expect(structure.relativePath).toMatch(/AF-P00533-F1\.cif$/);
    expect(fs.readFileSync(structure.path, "utf8")).toBe(CIF);

    const provenance = readJson("provenance");
    expect(provenance).toMatchObject({
      source: "afdb",
      id: "P00533",
      format: "mmcif",
      sourceVersion: "v6",
      sourceVersionKind: "alphafold-model-version",
      url: "https://alphafold.ebi.ac.uk/files/AF-P00533-F1-model_v6.cif",
      apiUrl: "https://alphafold.ebi.ac.uk/api/prediction/P00533",
      license: { name: "CC-BY-4.0" },
      details: { entryId: "AF-P00533-F1", modelCreatedDate: "2025-08-01T00:00:00Z" },
    });
    expect(provenance["sha256"]).toBe(structure.sha256);

    const report = readJson("report");
    expect(report["kind"]).toBe("moldesk.tool-report");
    expect(report["operationId"]).toBe(ID);
    expect(report["data"]).toMatchObject({ source: "afdb", id: "P00533", format: "mmcif", file: { name: "AF-P00533-F1.cif", sha256: structure.sha256 } });
    expect((report["warnings"] as { code: string }[]).map((w) => w.code)).toEqual(["PREDICTED_STRUCTURE"]);
    expect(result.effectiveParameters).toEqual({ id: "p00533", format: "mmcif", refresh: false });
  });

  it("returns a PDB when asked for the pdb format", async () => {
    const { result, readJson } = await run({ id: "P00533", format: "pdb" });
    expect(requests[1]).toBe("https://alphafold.ebi.ac.uk/files/AF-P00533-F1-model_v6.pdb");
    expect(result.outputs["structure"]![0]!.format).toBe(".pdb");
    expect(readJson("report")["data"]).toMatchObject({ format: "pdb", file: { name: "AF-P00533-F1.pdb" } });
  });

  it("refuses an API answer that points at another host or entry, publishing nothing", async () => {
    for (const cifUrl of ["https://evil.example/files/AF-P00533-F1-model_v6.cif", "https://alphafold.ebi.ac.uk/files/AF-Q9Y6K9-F1-model_v6.cif"]) {
      routes["/api/prediction/P00533"] = API({ cifUrl });
      requests.length = 0;
      await expect(run({ id: "P00533" })).rejects.toBeDefined();
      expect(requests).toEqual(["https://alphafold.ebi.ac.uk/api/prediction/P00533"]);
    }
  });

  it("rejects a missing entry (HTTP 404) and malformed identifiers before any request", async () => {
    delete routes["/api/prediction/P00533"];
    await expect(run({ id: "P00533" })).rejects.toBeDefined();
    requests.length = 0;
    await expect(run({ id: "../P00533" })).rejects.toBeDefined();
    expect(requests).toEqual([]);
  });
});
