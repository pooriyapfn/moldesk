import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  WorkflowStore,
  approveWorkflowPlan,
  getMoldeskPaths,
  getWorkflowStatus,
  listAvailableModels,
  submitWorkflowRun,
} from "@moldesk/core";
import { startStudioServer, type StudioServer } from "./server.js";

const example = fileURLToPath(new URL("../../../../examples/workflows/structure-analysis.yaml", import.meta.url));
const boltzExample = fileURLToPath(new URL("../../../../examples/workflows/boltz-analysis.yaml", import.meta.url));
const fixture = fileURLToPath(new URL("../../../../packages/visualizer/test/fixtures/1CRN.pdb", import.meta.url));

let studio: StudioServer;
let temporary: string;
let workflowSource: string;
let paths: ReturnType<typeof getMoldeskPaths>;
const TERMINAL = ["succeeded", "failed", "cancelled", "interrupted"];

async function call(pathname: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("x-studio-session", studio.sessionSecret);
  if (init.method === "POST") {
    headers.set("origin", studio.url);
    headers.set("content-type", "application/json");
  }
  return fetch(`${studio.url}${pathname}`, { ...init, headers });
}

async function json<T = any>(pathname: string, init: RequestInit = {}): Promise<T> {
  const response = await call(pathname, init);
  const body = (await response.json()) as T;
  expect(response.ok).toBe(true);
  return body;
}

/** Plans through the Studio API, then approves the way a terminal would (core policy, test confirmer). */
async function plannedAndApproved(): Promise<{ planId: string; approvalId: string }> {
  const planned = await json<{ plan: { planId: string } }>("/api/plan", {
    method: "POST",
    body: JSON.stringify({ source: workflowSource, inputs: { structure: "1CRN.pdb" } }),
  });
  const { approval } = await approveWorkflowPlan(planned.plan.planId, { paths, confirm: () => true });
  return { planId: planned.plan.planId, approvalId: approval.approvalId };
}

/** An approved run that has been submitted but not started, so tests control its lifecycle. */
async function submittedRun(): Promise<string> {
  const { approvalId } = await plannedAndApproved();
  return (await submitWorkflowRun(approvalId, { paths })).runId;
}

async function waitTerminal(runId: string): Promise<any> {
  let snapshot: any;
  for (let attempt = 0; attempt < 150; attempt += 1) {
    snapshot = await json(`/api/runs/${runId}`);
    if (TERMINAL.includes(snapshot.runStatus)) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return snapshot;
}

function parseSse(text: string): Array<{ id?: number; event: string; data: any }> {
  return text
    .split("\n\n")
    .filter((block) => block.trim().length > 0)
    .map((block) => {
      const fields: Record<string, string> = {};
      for (const line of block.split("\n")) {
        const index = line.indexOf(": ");
        if (index > 0) fields[line.slice(0, index)] = line.slice(index + 2);
      }
      return {
        ...(fields["id"] ? { id: Number(fields["id"]) } : {}),
        event: fields["event"] ?? "message",
        data: JSON.parse(fields["data"] ?? "null"),
      };
    });
}

function rawGet(pathname: string, headers: Record<string, string>): Promise<number> {
  const port = Number(new URL(studio.url).port);
  return new Promise<number>((resolve, reject) => {
    const request = http.get({ hostname: "127.0.0.1", port, path: pathname, headers }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on("error", reject);
  });
}

const SEQUENCE = "TTCCPSIVARSNFNVCRLPGTPEAICATYTGCIIIPGATCPGDYAN";
const BOLTZ_FINGERPRINT = `python-${"a".repeat(64)}`;

function proteinCif(): string {
  const fields = "group_PDB id type_symbol label_atom_id label_alt_id label_comp_id label_seq_id auth_seq_id pdbx_PDB_ins_code label_asym_id Cartn_x Cartn_y Cartn_z occupancy label_entity_id auth_asym_id auth_comp_id B_iso_or_equiv pdbx_PDB_model_num".split(" ");
  const atoms = Array.from({ length: 4 }, (_, i) => ["CA", "CB"].map((atom, j) => `ATOM ${i * 2 + j + 1} C ${atom} . ALA ${i % 2 + 1} ${i % 2 + 1} ? A ${i % 2 * 3} ${(i >> 1) * 4 + j} 0 1 1 A ALA 90 1`)).flat();
  return `data_prediction\nloop_\n_entity.id\n_entity.type\n1 polymer\n#\nloop_\n_struct_asym.id\n_struct_asym.entity_id\nA 1\n#\nloop_\n_entity_poly_seq.entity_id\n_entity_poly_seq.num\n_entity_poly_seq.mon_id\n1 1 ALA\n1 2 ALA\n#\nloop_\n${fields.map((f) => `_atom_site.${f}`).join("\n")}\n${atoms.join("\n")}\n#\n`;
}

function installFakeBoltz(targetPaths: ReturnType<typeof getMoldeskPaths>): string {
  const manifest = listAvailableModels().find((entry) => entry.name === "boltz")!;
  const installDir = path.join(targetPaths.models, manifest.name, manifest.modelVersion, BOLTZ_FINGERPRINT);
  fs.mkdirSync(installDir, { recursive: true });
  const record = {
    schemaVersion: 1,
    installationId: `installation-${BOLTZ_FINGERPRINT.slice(-8)}`,
    model: manifest.name,
    displayName: manifest.displayName,
    modelVersion: manifest.modelVersion,
    adapterVersion: manifest.adapterVersion,
    runtime: {
      kind: "python",
      fingerprint: BOLTZ_FINGERPRINT,
      python: {
        version: "3.11",
        executable: "/usr/bin/python3",
        lockSha256: "a".repeat(64),
        platform: "darwin-arm64",
        platformSelected: true,
        postInstall: [],
      },
    },
    environmentFingerprint: `environment-${BOLTZ_FINGERPRINT.slice(-8)}`,
    installDir,
    ...(manifest.source ? { source: { repository: manifest.source.repository, revision: manifest.source.revision } } : {}),
    assets: (manifest.assets ?? []).map((asset) => ({
      id: asset.id,
      path: path.join(installDir, "assets", asset.target),
      sha256: asset.sha256,
      sizeBytes: asset.sizeBytes ?? 0,
    })),
    manifestSha256: createHash("sha256").update(JSON.stringify(manifest)).digest("hex"),
    verification: { passed: true },
    dependencyLock: [],
    installedAt: "2026-01-01T00:00:00.000Z",
    verifiedAt: "2026-01-01T00:00:00.000Z",
    status: "ready",
  };
  fs.writeFileSync(path.join(installDir, "installation.json"), JSON.stringify(record));
  fs.mkdirSync(targetPaths.state, { recursive: true });
  fs.writeFileSync(
    path.join(targetPaths.state, "installed-models.json"),
    JSON.stringify({ schemaVersion: 1, installations: [record] }, null, 2),
  );
  return installDir;
}

function fakeBoltzProvider(onStart: () => void, gate: Promise<void>) {
  return {
    kind: "python",
    async inspect() {
      return { kind: "python", available: true };
    },
    async prepare(request: { targetDir: string; runtimeFingerprint: string }) {
      return { kind: "python", executable: request.targetDir, fingerprint: request.runtimeFingerprint };
    },
    async execute(request: { cwd: string }) {
      onStart();
      await gate;
      const directory = path.join(request.cwd, "output", "boltz_results_protein", "predictions", "rec");
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, "rec_model_0.cif"), proteinCif());
      fs.writeFileSync(path.join(directory, "confidence_rec_model_0.json"), JSON.stringify({ confidence_score: 0.9 }));
      fs.writeFileSync(path.join(directory, "pae_rec_model_0.npz"), "synthetic");
      return {
        exitCode: 0,
        stdoutPath: path.join(request.cwd, "stdout.log"),
        stderrPath: path.join(request.cwd, "stderr.log"),
      };
    },
    async remove() {},
  };
}

function partialPost(
  url: string,
  headers: Record<string, string>,
  partialBody: string,
): { request: http.ClientRequest; response: Promise<{ status: number; body: string }> } {
  const target = new URL(url);
  let resolveResponse!: (value: { status: number; body: string }) => void;
  let rejectResponse!: (error: unknown) => void;
  const response = new Promise<{ status: number; body: string }>((resolve, reject) => {
    resolveResponse = resolve;
    rejectResponse = reject;
  });
  const request = http.request(
    {
      hostname: target.hostname,
      port: Number(target.port),
      path: target.pathname,
      method: "POST",
      headers,
    },
    (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolveResponse({ status: res.statusCode ?? 0, body }));
    },
  );
  request.on("error", rejectResponse);
  request.write(partialBody);
  return { request, response };
}

beforeAll(async () => {
  temporary = fs.mkdtempSync(path.join(os.tmpdir(), "moldesk-studio-test-"));
  const workspace = path.join(temporary, "workspace");
  fs.mkdirSync(workspace);
  fs.copyFileSync(example, path.join(workspace, "structure-analysis.yaml"));
  fs.copyFileSync(fixture, path.join(workspace, "1CRN.pdb"));
  workflowSource = fs.readFileSync(example, "utf8");
  paths = getMoldeskPaths({ MOLDESK_HOME: path.join(temporary, "home") });
  studio = await startStudioServer({
    workspaceRoot: workspace,
    paths,
  });
});

afterAll(async () => {
  await studio?.close();
  fs.rmSync(temporary, { recursive: true, force: true });
});

describe("Studio server", () => {
  it("serves the page and lists workspace YAML", async () => {
    const page = await fetch(studio.url);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("MoleculeDesk Studio");

    const workspace = await json<{ files: Array<{ path: string }> }>("/api/workspace");
    expect(workspace.files.map((file) => file.path)).toContain("structure-analysis.yaml");
  });

  it("rejects API reads without the session and mutations from another origin", async () => {
    const unauthenticated = await fetch(`${studio.url}/api/workspace`);
    expect(unauthenticated.status).toBe(403);

    const crossOrigin = await fetch(`${studio.url}/api/plan`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-studio-session": studio.sessionSecret,
        origin: "http://evil.example",
      },
      body: JSON.stringify({ source: workflowSource, inputs: { structure: "1CRN.pdb" } }),
    });
    expect(crossOrigin.status).toBe(403);
    expect((await crossOrigin.json()) as { code: string }).toMatchObject({ code: "STUDIO_ORIGIN_REJECTED" });
  });

  it("rejects an invalid Host header", async () => {
    const port = Number(new URL(studio.url).port);
    const status = await new Promise<number>((resolve, reject) => {
      const request = http.get(
        { hostname: "127.0.0.1", port, path: "/api/workspace", headers: { host: "evil.example", "x-studio-session": studio.sessionSecret } },
        (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        },
      );
      request.on("error", reject);
    });
    expect(status).toBe(400);
  });

  it("refuses to read a YAML file outside the workspace", async () => {
    const outside = path.join(temporary, "outside.yaml");
    fs.writeFileSync(outside, "apiVersion: moldesk.ai/v1alpha1\n");
    const response = await call(`/api/file?path=${encodeURIComponent(outside)}`);
    expect(response.status).toBe(400);
    expect((await response.json()) as { code: string }).toMatchObject({ code: "STUDIO_FILE_OUTSIDE_WORKSPACE" });
  });

  it("validates and plans, then runs the CPU workflow and serves verified artifacts", async () => {
    const validation = await json<{ valid: boolean; inputs: Array<{ name: string }> }>("/api/validate", {
      method: "POST",
      body: JSON.stringify({ source: workflowSource }),
    });
    expect(validation.valid).toBe(true);
    expect(validation.inputs.map((input) => input.name)).toEqual(["structure"]);

    const planned = await json<{ valid: boolean; plan: { planId: string; steps: Array<{ id: string }> } }>("/api/plan", {
      method: "POST",
      body: JSON.stringify({ source: workflowSource, inputs: { structure: "1CRN.pdb" } }),
    });
    expect(planned.valid).toBe(true);
    expect(planned.plan.steps.map((step) => step.id)).toEqual(["import", "analyze"]);

    const { approval } = await approveWorkflowPlan(planned.plan.planId, { paths, confirm: () => true });
    const started = await json<{ runId: string; duplicate: boolean }>("/api/runs", {
      method: "POST",
      body: JSON.stringify({ approvalId: approval.approvalId, planId: planned.plan.planId }),
    });
    expect(started.duplicate).toBe(false);

    const snapshot = await waitTerminal(started.runId);
    expect(snapshot.runStatus).toBe("succeeded");
    expect(snapshot.steps.map((step: { status: string }) => step.status)).toEqual(["succeeded", "succeeded"]);
    expect(snapshot.artifacts).toHaveLength(2);
    expect(snapshot.artifacts.every((artifact: { verified: boolean }) => artifact.verified)).toBe(true);

    const report = snapshot.artifacts.find((artifact: { type: string }) => artifact.type === "json");
    const download = await call(`/api/runs/${started.runId}/artifacts/${report.id}`);
    expect(download.status).toBe(200);
    const envelope = (await download.json()) as { kind: string };
    expect(envelope.kind).toBe("moldesk.analysis");

    const events = await call(`/api/runs/${started.runId}/events`, { headers: { "last-event-id": "0" } });
    const stream = await events.text();
    expect(stream).toContain("event: workflow");
    expect(stream).toContain("event: end");

    // The same approval cannot start a second run.
    const again = await json<{ runId: string; duplicate: boolean }>("/api/runs", {
      method: "POST",
      body: JSON.stringify({ approvalId: approval.approvalId, planId: planned.plan.planId }),
    });
    expect(again).toMatchObject({ runId: started.runId, duplicate: true });
  }, 20_000);
});

const nativeSource = `apiVersion: moldesk.ai/v1alpha2
kind: Workflow
metadata:
  name: native-tools
  version: "1"
spec:
  inputs:
    structure:
      value:
        kind: file
        semantic: structure
        formats: [.pdb]
  execution:
    backend: local
  steps:
    - id: import
      uses: moldesk/import-structure@1
      with:
        file: \${inputs.structure}
    - id: analyze
      uses: moldesk/structure-analysis@1
      needs: [import]
      with:
        structure: \${steps.import.outputs.structure}
`;

describe("Studio with the contract-native language", () => {
  it("describes descriptor inputs, plans asynchronously, runs and lists collection artifacts", async () => {
    const validation = await json<{ valid: boolean; apiVersion: string; order: string[]; inputs: Array<{ name: string; inputKind: string; descriptor: { kind: string } }> }>(
      "/api/validate",
      { method: "POST", body: JSON.stringify({ source: nativeSource }) },
    );
    expect(validation).toMatchObject({ valid: true, apiVersion: "moldesk.ai/v1alpha2", order: ["import", "analyze"] });
    expect(validation.inputs).toEqual([expect.objectContaining({ name: "structure", inputKind: "path", descriptor: expect.objectContaining({ kind: "file" }) })]);

    const escaped = await json<{ valid: boolean; diagnostics: Array<{ code: string }> }>("/api/plan", {
      method: "POST",
      body: JSON.stringify({ source: nativeSource, inputs: { structure: "../outside.pdb" } }),
    });
    expect(escaped.valid).toBe(false);
    expect(escaped.diagnostics.map((d) => d.code)).toContain("WORKFLOW_INPUT_OUTSIDE_WORKSPACE");

    const planned = await json<{ valid: boolean; plan: { planId: string; schemaVersion: number; steps: Array<{ id: string; outputs: Array<{ name: string }> }> } }>("/api/plan", {
      method: "POST",
      body: JSON.stringify({ source: nativeSource, inputs: { structure: "1CRN.pdb" } }),
    });
    expect(planned.valid).toBe(true);
    expect(planned.plan.schemaVersion).toBe(3);

    const { approval } = await approveWorkflowPlan(planned.plan.planId, { paths, confirm: () => true });
    const started = await json<{ runId: string }>("/api/runs", {
      method: "POST",
      body: JSON.stringify({ approvalId: approval.approvalId, planId: planned.plan.planId }),
    });
    const snapshot = await waitTerminal(started.runId);
    expect(snapshot.runStatus).toBe("succeeded");
    expect(snapshot.artifacts.map((a: { outputName: string; outputIndex: number }) => [a.outputName, a.outputIndex])).toEqual([
      ["structure", 0],
      ["report", 0],
    ]);
    const structure = snapshot.artifacts.find((a: { outputName: string }) => a.outputName === "structure");
    const download = await call(`/api/runs/${started.runId}/artifacts/${encodeURIComponent(structure.id)}`);
    expect(download.status).toBe(200);
    expect(download.headers.get("content-disposition")).not.toContain("..");
    const report = snapshot.artifacts.find((a: { outputName: string }) => a.outputName === "report");
    const reportResponse = await call(`/api/runs/${started.runId}/artifacts/${encodeURIComponent(report.id)}`);
    expect(reportResponse.headers.get("content-type")).toContain("application/json");
  }, 30_000);
});

const BROWSER = [process.env["MOLDESK_CHROMIUM_PATH"], "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"]
  .filter((c): c is string => typeof c === "string" && path.isAbsolute(c))
  .find((c) => fs.existsSync(c));

const pngSource = fs.readFileSync(fileURLToPath(new URL("../../../../examples/workflows/tool-structure-png.yaml", import.meta.url)), "utf8").replace('width: "1200"', 'width: "320"').replace('height: "900"', 'height: "240"');
const metricSource = fs.readFileSync(fileURLToPath(new URL("../../../../examples/workflows/tool-analysis-metrics.yaml", import.meta.url)), "utf8");

describe("Studio with registered tools (plan shape 3)", () => {
  it("shows tool identity, effects and dependencies in the plan and serves metric reports", async () => {
    const planned = await json<{ valid: boolean; plan: { planId: string; schemaVersion: number; steps: Array<{ id: string; tool?: { timeoutMs: number; effectiveParameters: Record<string, unknown>; identity: { effects: { network: string }; dependencies: unknown[] } } }> } }>("/api/plan", {
      method: "POST",
      body: JSON.stringify({ source: metricSource, inputs: { structure: "1CRN.pdb" } }),
    });
    expect(planned.valid).toBe(true);
    expect(planned.plan.schemaVersion).toBe(3);
    const inspect = planned.plan.steps.find((step) => step.id === "inspect")!;
    expect(inspect.tool!.effectiveParameters).toMatchObject({ selector: "A:1-5", radius: 5 });
    expect(inspect.tool!.identity.effects.network).toBe("none");
    expect(inspect.tool!.timeoutMs).toBe(120000);

    const { approval } = await approveWorkflowPlan(planned.plan.planId, { paths, confirm: () => true });
    const started = await json<{ runId: string }>("/api/runs", { method: "POST", body: JSON.stringify({ approvalId: approval.approvalId, planId: planned.plan.planId }) });
    const snapshot = await waitTerminal(started.runId);
    expect(snapshot.runStatus, JSON.stringify(snapshot.error ?? snapshot.steps)).toBe("succeeded");
    const radius = snapshot.artifacts.find((a: { id: string }) => a.id.includes(":radius.report"));
    const response = await call(`/api/runs/${started.runId}/artifacts/${encodeURIComponent(radius.id)}`);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("content-disposition")).toContain("attachment");
    expect(JSON.parse(await response.text()).kind).toBe("moldesk.tool-report");
  }, 60_000);

  it.skipIf(BROWSER === undefined)("serves a rendered PNG as image/png with nosniff, inline only when asked", async () => {
    const planned = await json<{ plan: { planId: string } }>("/api/plan", { method: "POST", body: JSON.stringify({ source: pngSource, inputs: { structure: "1CRN.pdb" } }) });
    const { approval } = await approveWorkflowPlan(planned.plan.planId, { paths, confirm: () => true });
    const started = await json<{ runId: string }>("/api/runs", { method: "POST", body: JSON.stringify({ approvalId: approval.approvalId, planId: planned.plan.planId }) });
    const snapshot = await waitTerminal(started.runId);
    expect(snapshot.runStatus, JSON.stringify(snapshot.error ?? snapshot.steps)).toBe("succeeded");
    const image = snapshot.artifacts.find((a: { id: string }) => a.id.includes(":render.image"));
    const download = await call(`/api/runs/${started.runId}/artifacts/${encodeURIComponent(image.id)}`);
    expect(download.headers.get("content-type")).toBe("image/png");
    expect(download.headers.get("x-content-type-options")).toBe("nosniff");
    expect(download.headers.get("content-disposition")).toContain("attachment");
    const bytes = Buffer.from(await download.arrayBuffer());
    expect(bytes.subarray(1, 4).toString("latin1")).toBe("PNG");
    const inline = await call(`/api/runs/${started.runId}/artifacts/${encodeURIComponent(image.id)}?inline=1`);
    expect(inline.headers.get("content-disposition")).toBe("inline");
    expect(inline.headers.get("content-type")).toBe("image/png");
    const noSession = await fetch(`${studio.url}/api/runs/${started.runId}/artifacts/${encodeURIComponent(image.id)}?inline=1`);
    expect(noSession.status).toBe(403);
  }, 120_000);
});

describe("Studio server hardening", () => {
  it("listens on 127.0.0.1 only", () => {
    const address = studio.server.address() as { address: string };
    expect(address.address).toBe("127.0.0.1");
    expect(studio.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  it("rejects a localhost Host and a localhost Origin", async () => {
    const port = Number(new URL(studio.url).port);
    expect(await rawGet("/api/workspace", { host: `localhost:${port}`, "x-studio-session": studio.sessionSecret })).toBe(400);
    const response = await fetch(`${studio.url}/api/validate`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-studio-session": studio.sessionSecret,
        origin: `http://localhost:${port}`,
      },
      body: JSON.stringify({ source: workflowSource }),
    });
    expect(response.status).toBe(403);
  });

  it("requires the session on the event stream and artifact routes", async () => {
    for (const route of [
      "/api/runs/some-run/events",
      "/api/runs/some-run/artifacts/some-artifact",
      "/api/runs/some-run/artifacts/some-artifact/preview",
    ]) {
      const response = await fetch(`${studio.url}${route}`);
      expect(response.status, route).toBe(403);
      expect(await response.json()).toMatchObject({ code: "STUDIO_SESSION_REJECTED" });
    }
  });

  it("never creates approvals: a planId alone, a bad ID or a forged approvalId is refused", async () => {
    const { planId, approvalId } = await plannedAndApproved();
    const post = (body: unknown) => call("/api/runs", { method: "POST", body: JSON.stringify(body) });

    const planOnly = await post({ planId });
    expect(planOnly.status).toBe(400);
    expect(await planOnly.json()).toMatchObject({ code: "STUDIO_BODY_INVALID" });

    expect((await post({ approvalId: planId.slice(0, 4) })).status).toBe(400);
    expect((await post({ approvalId: 7 })).status).toBe(400);
    expect((await post({ approvalId })).status).toBe(400);

    const forged = await post({ approvalId: "00000000-0000-4000-8000-000000000000", planId });
    expect(forged.status).toBe(404);
    expect(await forged.json()).toMatchObject({ code: "WORKFLOW_APPROVAL_NOT_FOUND" });

    // The planId route cannot have produced any approval or run.
    const store = WorkflowStore.open(paths);
    try {
      expect(store.getApproval(approvalId)?.consumedAt).toBeNull();
    } finally {
      store.close();
    }
  });

  it("rejects an approval that belongs to a different plan", async () => {
    const { approvalId } = await plannedAndApproved();
    const response = await call("/api/runs", {
      method: "POST",
      body: JSON.stringify({ approvalId, planId: "f".repeat(64) }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "WORKFLOW_APPROVAL_PLAN_MISMATCH" });
  });

  it("rejects unsafe run and artifact IDs before touching core", async () => {
    expect((await call("/api/runs/..%2F..%2Fetc")).status).toBe(400);
    expect((await call("/api/runs/..%2Fx/artifacts/y")).status).toBe(400);
    expect((await call("/api/runs/2026-01-01T00-00-00-000Z-x/artifacts/..%2Fsecret")).status).toBe(400);
    expect((await call("/api/runs/2026-01-01T00-00-00-000Z-x/artifacts/..%2Fsecret/preview")).status).toBe(400);
    expect((await call("/api/runs/..%2Fx/resume", { method: "POST", body: "{}" })).status).toBe(400);
  });

  it("serves no innerHTML-style sinks in the page", async () => {
    const page = await (await fetch(studio.url)).text();
    expect(page).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
    expect(page).toContain("moldesk workflow approve");
    // Stale Plan responses are ignored after any draft or binding edit, and Run submits the plan.
    expect(page).toContain("state.revision");
    expect(page).toContain("revision !== state.revision");
    expect(page).toContain("const planId = state.plan.planId");
  });

  it("replays only newer events on reconnect, each once, followed by a snapshot", async () => {
    const { planId, approvalId } = await plannedAndApproved();
    const started = await json<{ runId: string }>("/api/runs", { method: "POST", body: JSON.stringify({ approvalId, planId }) });
    await waitTerminal(started.runId);

    const full = parseSse(await (await call(`/api/runs/${started.runId}/events`)).text());
    const ids = full.filter((item) => item.event === "workflow").map((item) => item.id!);
    expect(ids.length).toBeGreaterThan(3);
    expect(new Set(ids).size).toBe(ids.length);
    expect(full[0]!.event).toBe("snapshot");

    const cursor = ids[Math.floor(ids.length / 2)]!;
    const resumed = parseSse(
      await (await call(`/api/runs/${started.runId}/events`, { headers: { "last-event-id": String(cursor) } })).text(),
    );
    const replayed = resumed.filter((item) => item.event === "workflow").map((item) => item.id!);
    expect(replayed).toEqual(ids.filter((id) => id > cursor));
    expect(resumed[0]!.event).toBe("snapshot");
    expect(resumed.some((item) => item.event === "snapshot" && item.data.runId === started.runId)).toBe(true);
    expect(resumed[resumed.length - 1]!.event).toBe("end");
  }, 20_000);

  it("cancels a queued run and refuses to resume a cancelled run", async () => {
    const runId = await submittedRun();
    const cancelled = await json<{ cancelRequested: boolean }>(`/api/runs/${runId}/cancel`, { method: "POST", body: "{}" });
    expect(cancelled.cancelRequested).toBe(true);
    expect(getWorkflowStatus(runId, { paths }).run.status).toBe("cancelled");

    const resume = await call(`/api/runs/${runId}/resume`, { method: "POST", body: "{}" });
    expect(resume.status).toBe(409);
    expect(await resume.json()).toMatchObject({ code: "WORKFLOW_RUN_CANCELLED" });
    expect(getWorkflowStatus(runId, { paths }).run.status).toBe("cancelled");
  });

  it("resumes an interrupted run and returns 404 for an unknown run", async () => {
    const runId = await submittedRun();
    const store = WorkflowStore.open(paths);
    try {
      store.acquireRun(runId, { id: "dead-owner", pid: 2147483646, host: os.hostname() });
    } finally {
      store.close();
    }
    expect(getWorkflowStatus(runId, { paths }).run.status).toBe("running");

    const resume = await call(`/api/runs/${runId}/resume`, { method: "POST", body: "{}" });
    expect(resume.status).toBe(202);
    const snapshot = await waitTerminal(runId);
    expect(snapshot.runStatus).toBe("succeeded");
    expect(getWorkflowStatus(runId, { paths }).run.status).toBe("succeeded");

    const unknown = await call("/api/runs/2026-01-01T00-00-00-000Z-nope/resume", { method: "POST", body: "{}" });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ code: "WORKFLOW_RUN_NOT_FOUND" });
  }, 20_000);

  it("returns 409 when a live owner is still running the run", async () => {
    const runId = await submittedRun();
    const store = WorkflowStore.open(paths);
    try {
      store.acquireRun(runId, { id: "live-owner", pid: process.pid, host: os.hostname() });
    } finally {
      store.close();
    }
    const resume = await call(`/api/runs/${runId}/resume`, { method: "POST", body: "{}" });
    expect(resume.status).toBe(409);
    expect(await resume.json()).toMatchObject({ code: "WORKFLOW_OWNER_BUSY" });
  });

  it("previews structures offline under a sandbox CSP and rejects other artifacts", async () => {
    const { planId, approvalId } = await plannedAndApproved();
    const started = await json<{ runId: string }>("/api/runs", { method: "POST", body: JSON.stringify({ approvalId, planId }) });
    const snapshot = await waitTerminal(started.runId);
    const structure = snapshot.artifacts.find((artifact: { type: string }) => artifact.type === "protein_structure");
    const report = snapshot.artifacts.find((artifact: { type: string }) => artifact.type === "json");

    const preview = await call(`/api/runs/${started.runId}/artifacts/${structure.id}/preview`);
    expect(preview.status).toBe(200);
    expect(preview.headers.get("content-type")).toContain("text/html");
    const csp = preview.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("sandbox");
    expect(csp).toContain("allow-scripts");
    expect(csp).not.toContain("allow-same-origin");
    expect(await preview.text()).toMatch(/<html/i);

    const unsupported = await call(`/api/runs/${started.runId}/artifacts/${report.id}/preview`);
    expect(unsupported.status).toBe(400);
    expect(await unsupported.json()).toMatchObject({ code: "STUDIO_PREVIEW_UNSUPPORTED" });

    const unknown = await call(`/api/runs/${started.runId}/artifacts/does-not-exist/preview`);
    expect(unknown.status).toBe(404);
  }, 30_000);

  it("stops new work, aborts active runs and awaits settlement on close", async () => {
    const local = await startStudioServer({ workspaceRoot: studio.workspaceRoot, paths });
    const planned = await fetch(`${local.url}/api/plan`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-studio-session": local.sessionSecret,
        origin: local.url,
      },
      body: JSON.stringify({ source: workflowSource, inputs: { structure: "1CRN.pdb" } }),
    });
    const plan = (await planned.json()) as { plan: { planId: string } };
    const { approval } = await approveWorkflowPlan(plan.plan.planId, { paths, confirm: () => true });
    const started = await fetch(`${local.url}/api/runs`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-studio-session": local.sessionSecret,
        origin: local.url,
      },
      body: JSON.stringify({ approvalId: approval.approvalId, planId: plan.plan.planId }),
    });
    expect(started.status).toBe(202);
    const { runId } = (await started.json()) as { runId: string };

    await local.close();
    expect(TERMINAL).toContain(getWorkflowStatus(runId, { paths }).run.status);
    await expect(fetch(`${local.url}/api/workspace`)).rejects.toThrow();
  }, 20_000);

  it("rejects a body that resolves during shutdown and drains the admitted run", async () => {
    const raceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moldesk-studio-race-"));
    const workspace = path.join(raceRoot, "workspace");
    fs.mkdirSync(workspace);
    fs.copyFileSync(boltzExample, path.join(workspace, "boltz-analysis.yaml"));
    const racePaths = getMoldeskPaths({ MOLDESK_HOME: path.join(raceRoot, "home") });
    installFakeBoltz(racePaths);

    let resolveStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    let resolveGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      resolveGate = resolve;
    });
    const local = await startStudioServer({
      workspaceRoot: workspace,
      paths: racePaths,
      execution: { runtimeProvider: fakeBoltzProvider(resolveStarted, gate) as never },
    });
    const source = fs.readFileSync(boltzExample, "utf8");
    try {
      const planned = await fetch(`${local.url}/api/plan`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-studio-session": local.sessionSecret,
          origin: local.url,
        },
        body: JSON.stringify({ source, inputs: { sequence: SEQUENCE } }),
      });
      const plan = (await planned.json()) as { plan: { planId: string } };
      const first = await approveWorkflowPlan(plan.plan.planId, { paths: racePaths, confirm: () => true });
      const second = await approveWorkflowPlan(plan.plan.planId, { paths: racePaths, confirm: () => true });

      const accepted = await fetch(`${local.url}/api/runs`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-studio-session": local.sessionSecret,
          origin: local.url,
        },
        body: JSON.stringify({ approvalId: first.approval.approvalId, planId: plan.plan.planId }),
      });
      expect(accepted.status).toBe(202);
      const { runId } = (await accepted.json()) as { runId: string };
      await started;

      const body = JSON.stringify({ approvalId: second.approval.approvalId, planId: plan.plan.planId });
      const split = Math.floor(body.length / 2);
      const pending = partialPost(
        `${local.url}/api/runs`,
        {
          "content-type": "application/json",
          "x-studio-session": local.sessionSecret,
          origin: local.url,
        },
        body.slice(0, split),
      );
      await new Promise<void>((resolve) => pending.request.once("socket", () => resolve()));
      await new Promise((resolve) => setTimeout(resolve, 50));

      let closed = false;
      const closing = local.close().then(() => {
        closed = true;
      });
      pending.request.end(body.slice(split));
      const response = await pending.response;
      expect(response.status).toBe(503);
      expect(JSON.parse(response.body)).toMatchObject({ code: "STUDIO_SHUTTING_DOWN" });

      const store = WorkflowStore.open(racePaths);
      try {
        expect(store.getApproval(second.approval.approvalId)).toMatchObject({ runId: null, consumedAt: null });
      } finally {
        store.close();
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(closed).toBe(false);

      resolveGate();
      await closing;
      expect(closed).toBe(true);
      expect(TERMINAL).toContain(getWorkflowStatus(runId, { paths: racePaths }).run.status);
    } finally {
      resolveGate();
      fs.rmSync(raceRoot, { recursive: true, force: true });
    }
  }, 30_000);
});
