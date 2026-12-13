import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getMoldeskPaths } from "@moldesk/runtime";
import { createToolRegistry } from "../tool-registry.js";
import { runToolOperation } from "../run-tool.js";
import { validateProvidedOperationParameters } from "../parameters.js";
import { tempDir } from "../tool-testkit.js";
import { getDefaultToolRegistry } from "./catalog.js";
import { createFetchTool } from "./fetch-shared.js";
import { FETCH_PDB_SPEC } from "./fetch-pdb/spec.js";
import { FETCH_UNIPROT_SPEC } from "./fetch-uniprot/spec.js";

const CIF = `data_1ABC\nloop_\n_atom_site.group_PDB\n_atom_site.id\nATOM 1\n#\n`;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function transport(body: string, calls: string[], status = 200) {
  return {
    fetch: (async (url: string | URL | Request) => {
      calls.push(String(url));
      return new Response(status === 200 ? body : "no", { status, headers: { "last-modified": "Wed, 01 Jan 2025 00:00:00 GMT" } });
    }) as typeof fetch,
    now: () => new Date("2026-01-01T00:00:00Z"),
  };
}

async function runWith(spec: typeof FETCH_PDB_SPEC, body: string, params: Record<string, string>, status = 200) {
  const calls: string[] = [];
  const tool = createFetchTool(spec, transport(body, calls, status));
  const registry = createToolRegistry({ definitions: [tool], dependencies: [] });
  const root = tempDir();
  dirs.push(root);
  const result = await runToolOperation(spec.operationId, {}, { workspace: { root, directory: path.join(root, "attempt") }, paths: getMoldeskPaths(), params }, { registry });
  return { result, calls, root };
}

describe("fetch tools", () => {
  it("declare public-read, disable caching and do no work at discovery", () => {
    const registry = getDefaultToolRegistry();
    for (const id of ["moldesk/fetch-pdb@1", "moldesk/fetch-afdb@1", "moldesk/fetch-uniprot@1"]) {
      const contract = registry.get(id)!.contract;
      expect(contract.effects).toEqual({ network: "public-read" });
      expect(contract.policies.cache.mode).toBe("disabled");
      expect(contract.inputs).toEqual([]);
    }
  });

  it("validates ids and format as metadata only", () => {
    const contract = getDefaultToolRegistry().get("moldesk/fetch-pdb@1")!.contract;
    expect(validateProvidedOperationParameters(contract, { id: "" }).errors.length).toBeGreaterThan(0);
    expect(validateProvidedOperationParameters(contract, { id: "1CRN", format: "xml" }).errors.length).toBeGreaterThan(0);
    expect(validateProvidedOperationParameters(contract, { id: "1CRN", url: "http://evil" }).errors.length).toBeGreaterThan(0);
    expect(validateProvidedOperationParameters(contract, { id: "1CRN" }).errors).toEqual([]);
  });

  it("fetches through the injected transport into a private workspace cache with provenance", async () => {
    const { result, calls, root } = await runWith(FETCH_PDB_SPEC, CIF, { id: "1abc" });
    expect(calls).toEqual(["https://files.rcsb.org/download/1ABC.cif"]);
    expect(result.outputs["structure"]![0]!.relativePath ?? result.outputs["structure"]![0]!.path).toMatch(/1ABC\.cif$/);
    const provenance = JSON.parse(fs.readFileSync(result.outputs["provenance"]![0]!.path, "utf8")) as { source: string; license: unknown };
    expect(provenance.source).toBe("pdb");
    const report = JSON.parse(fs.readFileSync(result.outputs["report"]![0]!.path, "utf8")) as { data: { retrievedAt: string } };
    expect(report.data.retrievedAt).toBe("2026-01-01T00:00:00.000Z");
    expect(fs.existsSync(path.join(root, "attempt"))).toBe(true);
  });

  it("never turns an HTTP failure or malformed body into an artifact", async () => {
    await expect(runWith(FETCH_PDB_SPEC, CIF, { id: "1abc" }, 404)).rejects.toBeDefined();
    await expect(runWith(FETCH_PDB_SPEC, "not a structure", { id: "1abc" })).rejects.toBeDefined();
  });

  it("uniprot returns a FASTA file", async () => {
    const { result } = await runWith(FETCH_UNIPROT_SPEC, ">sp|P00533|EGFR\nMRPSGTAGAALLALLAALCPASRA\n", { id: "p00533" });
    expect(result.outputs["sequences"]![0]!.path).toMatch(/\.fasta$/);
  });
});
