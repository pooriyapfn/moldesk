import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getMoldeskPaths, type ExecuteRequest, type ExecutionResult, type RuntimeProvider } from "@moldesk/runtime";
import { digest } from "./hash.js";
import { listAvailableModels } from "@moldesk/registry";
import { runModel, type RunCompanionExpectation } from "./run.js";
import { installFakeModel } from "./testSupport/operation-fixture.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const sha = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const PDB = "HEADER    TEST\nATOM      1  N   MET A   1      11.104  13.207   2.070  1.00 20.00           N\nEND\n";

function setup() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "moldesk-guard-")));
  dirs.push(home);
  const paths = getMoldeskPaths({ MOLDESK_HOME: home });
  const record = installFakeModel(paths, "diffdock");
  const originals = path.join(home, "originals");
  const managed = path.join(home, "managed");
  fs.mkdirSync(originals);
  fs.mkdirSync(managed);
  fs.writeFileSync(path.join(originals, "protein.pdb"), PDB);
  fs.writeFileSync(path.join(managed, "protein.pdb"), PDB);
  fs.writeFileSync(path.join(managed, "ligand.sdf"), "ligand\n\n\n  0  0  0  0  0  0  0  0  0  0999 V2000\nM  END\n$$$$\n");
  const job = path.join(managed, "job.json");
  fs.writeFileSync(job, JSON.stringify({ proteinPath: "protein.pdb", ligand: { smiles: "CCO" } }));
  const expectedInstallation = {
    installationId: record.installationId,
    manifestSha256: digest(listAvailableModels().find((m) => m.name === "diffdock")),
    runtimeFingerprint: record.runtime.fingerprint,
    environmentFingerprint: record.environmentFingerprint,
  };
  const protein = path.join(managed, "protein.pdb");
  const companion: RunCompanionExpectation = {
    id: "protein",
    declaredSourcePath: "protein.pdb",
    path: protein,
    root: managed,
    sha256: sha(protein),
    sizeBytes: fs.statSync(protein).size,
  };
  let started = 0;
  const provider: RuntimeProvider = {
    kind: "python",
    async inspect() {
      return { kind: "python", available: true };
    },
    async prepare(request) {
      return { kind: "python", executable: request.targetDir, fingerprint: request.runtimeFingerprint };
    },
    async execute(_request: ExecuteRequest): Promise<ExecutionResult> {
      started += 1;
      return { exitCode: 1, signal: undefined, durationMs: 1 } as unknown as ExecutionResult;
    },
    async remove() {},
  };
  return { paths, job, companion, provider, expectedInstallation, started: () => started, managed };
}

describe("runModel expectedCompanionInputs", () => {
  it("rejects malformed expectations before allocating anything", async () => {
    const { paths, job, companion, provider } = setup();
    const bad: unknown[] = [
      "x",
      [{ ...companion, extra: 1 }],
      [{ ...companion, id: "../x" }],
      [{ ...companion, sha256: "ABC" }],
      [{ ...companion, path: "relative" }],
      [companion, companion],
    ];
    for (const value of bad) {
      await expect(
        runModel("diffdock", job, { paths, runtimeProvider: provider, expectedCompanionInputs: value as never }),
      ).rejects.toMatchObject({ code: "INVALID_RUN_EXPECTATION" });
    }
  });

  it("is local-only", async () => {
    const { paths, job } = setup();
    await expect(
      runModel("diffdock", job, { paths, compute: "runpod", expectedCompanionInputs: [] }),
    ).rejects.toMatchObject({ code: "RUN_EXPECTATION_UNSUPPORTED" });
  });

  it("cannot suppress or add a declared companion", async () => {
    const { paths, job, companion, provider, started } = setup();
    await expect(
      runModel("diffdock", job, { paths, runtimeProvider: provider, expectedCompanionInputs: [] }),
    ).rejects.toMatchObject({ code: "RUN_COMPANION_INPUT_CHANGED" });
    await expect(
      runModel("diffdock", job, {
        paths,
        runtimeProvider: provider,
        expectedCompanionInputs: [companion, { ...companion, id: "extra" }],
      }),
    ).rejects.toMatchObject({ code: "RUN_COMPANION_INPUT_CHANGED" });
    await expect(
      runModel("diffdock", job, {
        paths,
        runtimeProvider: provider,
        expectedCompanionInputs: [{ ...companion, declaredSourcePath: "other.pdb" }],
      }),
    ).rejects.toMatchObject({ code: "RUN_COMPANION_INPUT_CHANGED" });
    expect(started()).toBe(0);
  });

  it("rejects a managed companion that changed after approval, before any provider start", async () => {
    const { paths, job, companion, provider, started, managed } = setup();
    fs.appendFileSync(path.join(managed, "protein.pdb"), "REMARK tampered\n");
    await expect(
      runModel("diffdock", job, { paths, runtimeProvider: provider, expectedCompanionInputs: [companion] }),
    ).rejects.toMatchObject({ code: "RUN_COMPANION_INPUT_CHANGED" });
    expect(started()).toBe(0);
  });

  it("validates against managed files and snapshots verified bytes with roles, ignoring the original location", async () => {
    const { paths, job, companion, provider, expectedInstallation } = setup();
    // The job's declared path does not resolve to an existing file beside the job in the original
    // location; only the managed overlay makes the guarded run valid.
    const result = await runModel("diffdock", job, {
      paths,
      runtimeProvider: provider,
      expectedInstallation,
      expectedCompanionInputs: [companion],
    });
    expect(result.record.input.map((entry) => entry.role)).toEqual(["job", "protein"]);
    const stored = result.record.input.find((entry) => entry.role === "protein")!;
    expect(stored.sha256).toBe(companion.sha256);
    expect(stored.storedPath).toContain(`${path.sep}input${path.sep}`);
  });
});
