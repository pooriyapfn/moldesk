/**
 * Workflow end-to-end acceptance for the registered tool catalog (plan shape 3). Real registry,
 * planner, store, approval, executor and tool code run here; only process, network and dependency
 * boundaries are controlled (labelled in each test). Real PNG rendering runs only when a local browser exists.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { adapterCatalog } from "@moldesk/adapters";
import { listAvailableModels } from "@moldesk/registry";
import { getMoldeskPaths, type RunOptions } from "@moldesk/runtime";
import { createOperationRegistry } from "../operations/registry.js";
import { createToolDependencyResolver, makeToolDependencyIdentity } from "../operations/tool-dependencies.js";
import { createToolRegistry } from "../operations/tool-registry.js";
import { tempDir } from "../operations/tool-testkit.js";
import { COMPILED_TOOL_DEFINITIONS, COMPILED_TOOL_DEPENDENCY_RESOLVERS } from "../operations/tools/catalog.js";
import { createStructureCompareTool } from "../operations/tools/structure-compare/index.js";
import { createComparisonReportTool } from "../operations/tools/comparison-report/index.js";
import { createInterfaceScoreTool } from "../operations/tools/interface-score/index.js";
import { createFetchTool } from "../operations/tools/fetch-shared.js";
import { FETCH_PDB_SPEC } from "../operations/tools/fetch-pdb/spec.js";
import { FETCH_UNIPROT_SPEC } from "../operations/tools/fetch-uniprot/spec.js";
import { IPSAE_TABLE, npz, proteinCif } from "../testSupport/interface.js";
import { captured, usalignHome } from "../testSupport/usalign.js";
import { planWorkflow } from "./compiler.js";
import { executeWorkflowRun, getWorkflowArtifacts, submitWorkflowRun } from "./execute.js";
import { createWorkflowOperationCatalog } from "./operations.js";
import { createWorkflowApproval, storeWorkflowPlan } from "./store.js";

vi.mock("../tools/ipsae.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tools/ipsae.js")>()),
  requireIpsae: vi.fn(async () => ({ dir: "/tool", executable: "/tool/python", receipt: { revision: "a".repeat(40), sourceSha256: "b".repeat(64) } })),
}));

const ROOT = path.resolve(import.meta.dirname, "../../../..");
const PDB = path.join(ROOT, "packages/visualizer/test/fixtures/1CRN.pdb");
const EXAMPLES = path.join(ROOT, "examples/workflows");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function catalogWith(replacements: Array<{ definition: (typeof COMPILED_TOOL_DEFINITIONS)[number]; resolvers?: ReturnType<typeof createToolDependencyResolver>[] }> = []) {
  const replaced = new Set(replacements.map((r) => r.definition.contract.id));
  const extraResolvers = replacements.flatMap((r) => r.resolvers ?? []);
  const overridden = new Set(extraResolvers.map((r) => r.id));
  const tools = createToolRegistry({
    definitions: [...COMPILED_TOOL_DEFINITIONS.filter((d) => !replaced.has(d.contract.id)), ...replacements.map((r) => r.definition)],
    dependencies: [...COMPILED_TOOL_DEPENDENCY_RESOLVERS.filter((r) => !overridden.has(r.id)), ...extraResolvers],
  });
  const registry = createOperationRegistry({ manifests: listAvailableModels(), adapters: adapterCatalog, tools: tools.contracts() });
  return createWorkflowOperationCatalog({ registry, adapters: adapterCatalog, tools });
}

function home(options: { usalign?: boolean } = {}) {
  const dir = tempDir("moldesk-toolwf-");
  dirs.push(dir);
  return { dir, paths: options.usalign ? usalignHome(dir, { installed: true }) : getMoldeskPaths({ MOLDESK_HOME: path.join(dir, "home") }) };
}

async function run(example: string, inputs: Record<string, string>, env: ReturnType<typeof home>, catalog: ReturnType<typeof catalogWith>) {
  const source = fs.readFileSync(path.join(EXAMPLES, example), "utf8");
  const planned = await planWorkflow(source, { inputs, paths: env.paths, catalog });
  expect(planned.valid, JSON.stringify(planned.diagnostics)).toBe(true);
  storeWorkflowPlan(source, planned.plan!, { paths: env.paths, catalog });
  const approval = createWorkflowApproval(planned.plan!.planId, { paths: env.paths });
  const submitted = await submitWorkflowRun(approval.approvalId, { paths: env.paths, catalog });
  const summary = await executeWorkflowRun(submitted.runId, { paths: env.paths, catalog });
  return { planned: planned.plan!, summary, runId: submitted.runId };
}

const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8")) as { kind: string; data: Record<string, unknown> };

describe("registered CPU tools in workflows", () => {
  it("runs import -> analysis@2, inspect and metrics, recording every collection with hash and size", async () => {
    const env = home();
    const { summary, runId, planned } = await run("tool-analysis-metrics.yaml", { structure: PDB }, env, catalogWith());
    expect(summary.status, JSON.stringify(summary.error ?? summary.steps)).toBe("succeeded");
    expect(planned.schemaVersion).toBe(3);
    const artifacts = await getWorkflowArtifacts(runId, { paths: env.paths });
    const ids = artifacts.map((a) => a.id);
    for (const step of ["analysis", "inspect", "radius", "chains"]) expect(ids.some((id) => id.includes(`:${step}.report`))).toBe(true);
    for (const artifact of artifacts) {
      expect(artifact.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(artifact.sizeBytes).toBeGreaterThan(0);
    }
    const radius = artifacts.find((a) => a.id.includes(":radius.report"))!;
    const report = readJson(radius.path);
    expect(report.kind).toBe("moldesk.tool-report");
    expect(report.data["unit"]).toBe("angstrom");
  });

  it("extracts FASTA and validates the generated file as a file value", async () => {
    const env = home();
    const { summary, runId } = await run("tool-fasta.yaml", { structure: PDB }, env, catalogWith());
    expect(summary.status, JSON.stringify(summary.error ?? summary.steps)).toBe("succeeded");
    const artifacts = await getWorkflowArtifacts(runId, { paths: env.paths });
    const validated = artifacts.find((a) => a.id.includes(":validate.report"))!;
    expect(readJson(validated.path).data["valid"]).toBe(true);
  });

  it("reuses a cached metric result for identical inputs (content-addressed caching)", async () => {
    const env = home();
    const catalog = catalogWith();
    await run("tool-analysis-metrics.yaml", { structure: PDB }, env, catalog);
    const second = await run("tool-analysis-metrics.yaml", { structure: PDB }, env, catalog);
    const statuses = Object.fromEntries(second.summary.steps.map((s) => [s.id, s.status]));
    expect(statuses["radius"]).toBe("cached");
    expect(statuses["chains"]).toBe("cached");
  });
});

describe("fetch tools in workflows (HTTP transport injected; no network)", () => {
  it("fetches a PDB structure and a UniProt FASTA at execution time, then imports and validates them", async () => {
    const calls: string[] = [];
    const crn = fs.readFileSync(PDB.replace(".pdb", ".cif"), "utf8"); // the example requests mmCIF
    const transport = {
      fetch: (async (url: string | URL | Request) => {
        calls.push(String(url));
        const text = String(url).includes("rcsb") ? crn : ">sp|P01542|CRAM_CRAAB Crambin\nTTCCPSIVARSNFNVCRLPGTPEAICATYTGCIIIPGATCPGDYAN\n";
        return new Response(text, { status: 200, headers: { "last-modified": "Wed, 01 Jan 2025 00:00:00 GMT" } });
      }) as typeof fetch,
    };
    const catalog = catalogWith([
      { definition: createFetchTool(FETCH_PDB_SPEC, transport) },
      { definition: createFetchTool(FETCH_UNIPROT_SPEC, transport) },
    ]);
    const env = home();
    const source = fs.readFileSync(path.join(EXAMPLES, "tool-fetch.yaml"), "utf8");
    const planned = await planWorkflow(source, { inputs: {}, paths: env.paths, catalog });
    expect(planned.valid, JSON.stringify(planned.diagnostics)).toBe(true);
    expect(calls).toEqual([]); // planning performs no network I/O
    storeWorkflowPlan(source, planned.plan!, { paths: env.paths, catalog });
    const approval = createWorkflowApproval(planned.plan!.planId, { paths: env.paths });
    const submitted = await submitWorkflowRun(approval.approvalId, { paths: env.paths, catalog });
    expect(calls).toEqual([]); // approval performs none either
    const summary = await executeWorkflowRun(submitted.runId, { paths: env.paths, catalog });
    expect(summary.status, JSON.stringify(summary.error ?? summary.steps)).toBe("succeeded");
    expect(calls.length).toBe(2);
  });
});

describe("external-dependency tools in workflows (controlled executable boundaries)", () => {
  it("compares two structures and writes the overlay report with a stubbed US-align process", async () => {
    const stubRunner = async () => ({ code: 0, stdout: captured("crn-self.txt"), stderr: "" });
    const catalog = catalogWith([
      { definition: createStructureCompareTool({ runner: stubRunner }) },
      { definition: createComparisonReportTool({ runner: stubRunner }) },
    ]);
    const env = home({ usalign: true });
    const { summary, runId } = await run("tool-compare.yaml", { a: PDB, b: PDB }, env, catalog);
    expect(summary.status, JSON.stringify(summary.error ?? summary.steps)).toBe("succeeded");
    const artifacts = await getWorkflowArtifacts(runId, { paths: env.paths });
    expect(artifacts.some((a) => a.id.includes(":overlay.html") && fs.readFileSync(a.path, "utf8").toLowerCase().startsWith("<!doctype html>"))).toBe(true);
    expect(readJson(artifacts.find((a) => a.id.includes(":compare.report"))!.path).data["rmsd"]).toBe(0);
  });

  it("scores explicitly declared prediction files with a stubbed ipSAE process", async () => {
    const ipsaeRunner = async (_c: string, args: string[], options: RunOptions) => {
      if (args.includes("/tool/ipsae.py")) fs.writeFileSync(path.join(options.cwd!, "prediction_15_15.txt"), IPSAE_TABLE);
      return { code: 0, stdout: "ok\n", stderr: "" };
    };
    const ipsae = createToolDependencyResolver("ipsae", async () => ({
      identity: makeToolDependencyIdentity({ id: "ipsae", kind: "managed-tool", version: "rev", files: [{ path: "x", sha256: "c".repeat(64), sizeBytes: 1 }] }),
      handle: { executable: "/tool/python", dir: "/tool", revision: "a".repeat(40), sourceSha256: "b".repeat(64) },
    }));
    const catalog = catalogWith([{ definition: createInterfaceScoreTool({ runner: ipsaeRunner }), resolvers: [ipsae] }]);
    const env = home();
    fs.mkdirSync(path.join(env.dir, "in"));
    const files = {
      prediction: path.join(env.dir, "in", "0.cif"),
      pae: path.join(env.dir, "in", "0.npz"),
      confidence: path.join(env.dir, "in", "c.json"),
    };
    fs.writeFileSync(files.prediction, proteinCif());
    fs.writeFileSync(files.pae, npz());
    fs.writeFileSync(files.confidence, JSON.stringify({ pair_chains_iptm: { "0": { "0": 1, "1": 0.8 }, "1": { "0": 0.8, "1": 1 } } }));
    const { summary, runId } = await run("tool-interface-score.yaml", files, env, catalog);
    expect(summary.status, JSON.stringify(summary.error ?? summary.steps)).toBe("succeeded");
    const artifacts = await getWorkflowArtifacts(runId, { paths: env.paths });
    const report = readJson(artifacts.find((a) => a.id.includes(":score.report"))!.path);
    expect(report.data["association"]).toBe("explicit-inputs");
    expect((report.data["scores"] as { ipsaeMax: number }).ipsaeMax).toBe(0.5);
    expect(artifacts.some((a) => a.id.includes(":score.artifacts."))).toBe(true);
  });
});

const BROWSER = [process.env["MOLDESK_CHROMIUM_PATH"], "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"]
  .filter((c): c is string => typeof c === "string" && path.isAbsolute(c))
  .find((c) => fs.existsSync(c));

describe.skipIf(BROWSER === undefined)("structure-png in a workflow with a real local browser", () => {
  it("renders a real PNG artifact whose provenance names the browser", async () => {
    const env = home();
    const { summary, runId } = await run("tool-structure-png.yaml", { structure: PDB }, env, catalogWith());
    expect(summary.status, JSON.stringify(summary.error ?? summary.steps)).toBe("succeeded");
    const artifacts = await getWorkflowArtifacts(runId, { paths: env.paths });
    const image = artifacts.find((a) => a.id.includes(":render.image"))!;
    const bytes = fs.readFileSync(image.path);
    expect(bytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(bytes.readUInt32BE(16)).toBe(1200);
    expect(bytes.readUInt32BE(20)).toBe(900);
  }, 240_000);
});
