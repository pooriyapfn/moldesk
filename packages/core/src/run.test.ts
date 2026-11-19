import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getMoldeskPaths, type InstallCommandRunner, type ExecuteRequest, type ExecutionResult, type RuntimeProvider } from "@moldesk/runtime";
import { listAvailableModels } from "@moldesk/registry";
import { adapterCatalog } from "@moldesk/adapters";
import { createInstallationPlan, installModel } from "./installation.js";
import { digest } from "./hash.js";
import { listInstalledModels } from "./install-state.js";
import { runModel } from "./run.js";

const hashFailure = vi.hoisted(() => ({ message: undefined as string | undefined }));

vi.mock("./hash.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./hash.js")>();
  return {
    ...actual,
    sha256File: async (file: string) => {
      if (hashFailure.message) throw new Error(hashFailure.message);
      return actual.sha256File(file);
    },
  };
});

const homes: string[] = [];

function tempPaths() {
  // Intentionally includes a space to exercise the "paths containing spaces" requirement.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "moldesk core run "));
  homes.push(home);
  return getMoldeskPaths({ MOLDESK_HOME: home });
}

afterEach(() => {
  hashFailure.message = undefined;
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

function successfulInstallRunner(revision: string): InstallCommandRunner {
  return async (command, args) => {
    if (command === "git" && args[0] === "init") {
      const source = args[1]!;
      fs.mkdirSync(path.join(source, "vanilla_model_weights"), { recursive: true });
      fs.mkdirSync(path.join(path.dirname(source), "assets", "vanilla_model_weights"), { recursive: true });
      fs.writeFileSync(path.join(source, "protein_mpnn_run.py"), "# pinned source\n");
      fs.writeFileSync(path.join(source, "vanilla_model_weights", "v_48_020.pt"), "weights");
      fs.writeFileSync(path.join(path.dirname(source), "assets", "vanilla_model_weights", "v_48_020.pt"), "weights");
    }
    if (command === "git" && args.includes("rev-parse")) return { code: 0, stdout: `${revision}\n`, stderr: "" };
    if (command === "uv" && args[0] === "venv") fs.mkdirSync(path.join(args.at(-1)!, "bin"), { recursive: true });
    if (command === "uv" && args.includes("freeze")) return { code: 0, stdout: "numpy==1.26.4\ntorch==2.2.1\n", stderr: "" };
    if (args[0] === "--version") return { code: 0, stdout: "Python 3.11.9\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
}

/** Installs a real ProteinMPNN fixture (fake install commands, no network) so `runModel` has a genuine `InstalledModel` to resolve. */
async function installFixture(paths: ReturnType<typeof getMoldeskPaths>) {
  const manifest = { ...listAvailableModels().find((item) => item.name === "proteinmpnn")!, assets: [] };
  const runtime = manifest.runtimes.find((item) => item.kind === "python")!;
  const planned = await createInstallationPlan(manifest, runtime, paths);
  await installModel(planned, { paths, runner: successfulInstallRunner(manifest.source!.revision), uvExecutable: "uv" });
  return planned.targetDir;
}

/** A fake RuntimeProvider whose `execute()` is fully scripted by the test. */
function fakeProvider(
  behavior: (request: ExecuteRequest) => ExecutionResult | Promise<ExecutionResult>,
): RuntimeProvider {
  return {
    kind: "python",
    async inspect() {
      return { kind: "python", available: true };
    },
    async prepare(request) {
      return { kind: "python", executable: request.targetDir, fingerprint: request.runtimeFingerprint };
    },
    async execute(request) {
      request.onSpawn?.(4242);
      return behavior(request);
    },
    async remove() {},
  };
}

function writeSequenceOutput(request: ExecuteRequest): void {
  const seqsDir = path.join(request.cwd, "output", "seqs");
  fs.mkdirSync(seqsDir, { recursive: true });
  fs.writeFileSync(path.join(seqsDir, "input.fa"), ">input\nMKV\n");
}

function writeInputFixture(dir: string, name = "input.pdb"): string {
  fs.mkdirSync(dir, { recursive: true });
  const inputPath = path.join(dir, name);
  fs.writeFileSync(inputPath, "ATOM      1  N   MET A   1\n");
  return inputPath;
}

describe("runModel", () => {
  it("succeeds end-to-end, checksumming outputs and finalizing run.json", async () => {
    const paths = tempPaths();
    await installFixture(paths);
    const inputPath = writeInputFixture(paths.home);

    const result = await runModel("proteinmpnn", inputPath, {
      paths,
      runtimeProvider: fakeProvider((request) => {
        writeSequenceOutput(request);
        return { exitCode: 0, stdoutPath: path.join(request.cwd, "stdout.log"), stderrPath: path.join(request.cwd, "stderr.log") };
      }),
    });

    expect(result.status).toBe("succeeded");
    expect(result.record.outputs).toHaveLength(1);
    expect(result.record.outputs[0]!.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.record.process?.pid).toBe(4242);
    const onDisk = JSON.parse(fs.readFileSync(path.join(result.record.command.cwd, "run.json"), "utf8"));
    expect(onDisk.status).toBe("succeeded");
  }, 15000);

  it("fails on nonzero exit without attempting output collection", async () => {
    const paths = tempPaths();
    await installFixture(paths);
    const inputPath = writeInputFixture(paths.home);
    let collectAttempted = false;

    const result = await runModel("proteinmpnn", inputPath, {
      paths,
      runtimeProvider: fakeProvider((request) => {
        // Deliberately do NOT write an output file; if collectOutputs ran, it would throw
        // MISSING_REQUIRED_OUTPUT instead of leaving RUN_EXECUTION_FAILED as the error.
        collectAttempted = fs.existsSync(path.join(request.cwd, "output", "seqs"));
        return { exitCode: 1, stdoutPath: path.join(request.cwd, "stdout.log"), stderrPath: path.join(request.cwd, "stderr.log") };
      }),
    });

    expect(collectAttempted).toBe(false);
    expect(result.status).toBe("failed");
    expect(result.record.error?.code).toBe("RUN_EXECUTION_FAILED");
    expect(result.record.outputs).toHaveLength(0);
  });

  it("fails on missing required output despite exit code 0", async () => {
    const paths = tempPaths();
    await installFixture(paths);
    const inputPath = writeInputFixture(paths.home);

    const result = await runModel("proteinmpnn", inputPath, {
      paths,
      runtimeProvider: fakeProvider((request) => ({
        exitCode: 0,
        stdoutPath: path.join(request.cwd, "stdout.log"),
        stderrPath: path.join(request.cwd, "stderr.log"),
      })),
    });

    expect(result.status).toBe("failed");
    expect(result.record.error?.code).toBe("MISSING_REQUIRED_OUTPUT");
  });

  it("rejects for an invalid (non-.pdb) input before allocating a run directory", async () => {
    const paths = tempPaths();
    await installFixture(paths);
    const inputPath = writeInputFixture(paths.home, "input.txt");

    await expect(runModel("proteinmpnn", inputPath, { paths })).rejects.toMatchObject({ code: "INVALID_RUN_INPUT" });
    expect(fs.existsSync(paths.runs)).toBe(false);
  });

  it("rejects for invalid params before allocating a run directory", async () => {
    const paths = tempPaths();
    await installFixture(paths);
    const inputPath = writeInputFixture(paths.home);

    await expect(
      runModel("proteinmpnn", inputPath, { paths, params: { num_seq_per_target: "not-a-number" } }),
    ).rejects.toMatchObject({ code: "INVALID_RUN_PARAMS" });
    expect(fs.existsSync(paths.runs)).toBe(false);
  });

  it("marks a run cancelled regardless of the reported exit code", async () => {
    const paths = tempPaths();
    await installFixture(paths);
    const inputPath = writeInputFixture(paths.home);

    const result = await runModel("proteinmpnn", inputPath, {
      paths,
      runtimeProvider: fakeProvider((request) => ({
        exitCode: 0,
        stdoutPath: path.join(request.cwd, "stdout.log"),
        stderrPath: path.join(request.cwd, "stderr.log"),
        cancelled: true,
      })),
    });

    expect(result.status).toBe("cancelled");
    expect(result.record.error?.code).toBe("RUN_CANCELLED");
  });

  it("finalizes run.json even when execution throws unexpectedly after allocation", async () => {
    const paths = tempPaths();
    await installFixture(paths);
    const inputPath = writeInputFixture(paths.home);

    const result = await runModel("proteinmpnn", inputPath, {
      paths,
      runtimeProvider: fakeProvider(() => {
        throw new Error("simulated runtime crash");
      }),
    });

    expect(result.status).toBe("failed");
    expect(result.record.error?.message).toContain("simulated runtime crash");
    expect(result.record.finishedAt).toBeDefined();
  });

  it("finalizes run.json as failed when input snapshotting throws after the run directory is allocated", async () => {
    const paths = tempPaths();
    await installFixture(paths);
    const inputPath = writeInputFixture(paths.home);
    let executed = false;
    hashFailure.message = "simulated hashing failure";

    const result = await runModel("proteinmpnn", inputPath, {
      paths,
      runtimeProvider: fakeProvider(() => {
        executed = true;
        throw new Error("must not execute");
      }),
    });

    expect(executed).toBe(false);
    expect(result.status).toBe("failed");
    expect(result.record.error).toEqual({ code: "RUN_SNAPSHOT_FAILED", message: "simulated hashing failure" });
    expect(result.record.finishedAt).toBeDefined();
    const onDisk = JSON.parse(fs.readFileSync(path.join(result.record.command.cwd, "run.json"), "utf8"));
    expect(onDisk.status).toBe("failed");
    expect(onDisk.error.code).toBe("RUN_SNAPSHOT_FAILED");
    expect(onDisk.finishedAt).toBeDefined();
  });

  it("dispatches remote runs before any local installation lookup and rejects mixed or incomplete options", async () => {
    const paths = tempPaths();
    const inputPath = writeInputFixture(paths.home);
    const cloud = { cachePolicy: "ephemeral" as const, maxBudgetUsd: 1, maxLifetimeSeconds: 60, quote: {} as never, approval: { quoteId: "q", approvedAt: "t", acknowledged: ["lifetime-risk" as const] } };
    await expect(runModel("proteinmpnn", inputPath, { paths, compute: "runpod" })).rejects.toMatchObject({ code: "CLOUD_OPTIONS_REQUIRED" });
    await expect(runModel("proteinmpnn", inputPath, { paths, compute: "runpod", cloud, runtime: "docker" })).rejects.toMatchObject({ code: "CLOUD_RUNTIME_UNSUPPORTED" });
    await expect(runModel("proteinmpnn", inputPath, { paths, cloud })).rejects.toMatchObject({ code: "CLOUD_OPTIONS_WITHOUT_CLOUD" });
    // Nothing is installed here, yet the remote path is reached (it fails on its own missing backend, not MODEL_NOT_INSTALLED).
    await expect(
      runModel("proteinmpnn", inputPath, { paths, compute: "runpod", cloud, cloudDeps: { provider: {} as never } }),
    ).rejects.toMatchObject({ code: "CLOUD_BACKEND_MISSING" });
    expect(fs.existsSync(paths.runs)).toBe(false);
  });

  it("writes status:running with the real pid before execute() resolves", async () => {
    const paths = tempPaths();
    await installFixture(paths);
    const inputPath = writeInputFixture(paths.home);
    let observedMidRun: { status?: string; process?: { pid?: number } } | undefined;

    await runModel("proteinmpnn", inputPath, {
      paths,
      runtimeProvider: fakeProvider((request) => {
        writeSequenceOutput(request);
        const runJsonPath = path.join(request.cwd, "run.json");
        observedMidRun = JSON.parse(fs.readFileSync(runJsonPath, "utf8"));
        return { exitCode: 0, stdoutPath: path.join(request.cwd, "stdout.log"), stderrPath: path.join(request.cwd, "stderr.log") };
      }),
    });

    expect(observedMidRun?.status).toBe("running");
    expect(observedMidRun?.process?.pid).toBe(4242);
  });

  it("copies outputs to --output and reports a collision without changing the run's own status", async () => {
    const paths = tempPaths();
    await installFixture(paths);
    const inputPath = writeInputFixture(paths.home);
    const exportDir = fs.mkdtempSync(path.join(os.tmpdir(), "moldesk core run export "));
    homes.push(exportDir);
    fs.writeFileSync(path.join(exportDir, "input.fa"), "pre-existing");

    const result = await runModel("proteinmpnn", inputPath, {
      paths,
      outputDir: exportDir,
      runtimeProvider: fakeProvider((request) => {
        writeSequenceOutput(request);
        return { exitCode: 0, stdoutPath: path.join(request.cwd, "stdout.log"), stderrPath: path.join(request.cwd, "stderr.log") };
      }),
    });

    expect(result.status).toBe("succeeded");
    expect(result.exportError?.code).toBe("OUTPUT_COLLISION");
    expect(fs.readFileSync(path.join(exportDir, "input.fa"), "utf8")).toBe("pre-existing");
  });
});

describe("runModel expectation guards and callback safety", () => {
  const okExecution = (request: ExecuteRequest) => ({
    exitCode: 0,
    stdoutPath: path.join(request.cwd, "stdout.log"),
    stderrPath: path.join(request.cwd, "stderr.log"),
  });
  const runIds = (paths: ReturnType<typeof tempPaths>) => (fs.existsSync(paths.runs) ? fs.readdirSync(paths.runs) : []);
  const sha = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

  async function ready() {
    const paths = tempPaths();
    await installFixture(paths);
    const inputPath = writeInputFixture(paths.home);
    const installed = listInstalledModels(paths)[0]!;
    const expectedInstallation = {
      installationId: installed.installationId,
      // runModel compares against the catalog manifest digest (the fixture installs a trimmed copy).
      manifestSha256: digest(listAvailableModels().find((item) => item.name === "proteinmpnn")!),
      runtimeFingerprint: installed.runtime.fingerprint,
      environmentFingerprint: installed.environmentFingerprint,
    };
    const expectedInput = { sha256: sha(inputPath), sizeBytes: fs.statSync(inputPath).size };
    return { paths, inputPath, expectedInstallation, expectedInput };
  }

  it("runs unchanged when the guards are omitted and succeeds when they match", async () => {
    const { paths, inputPath, expectedInput, expectedInstallation } = await ready();
    const provider = fakeProvider((request) => {
      writeSequenceOutput(request);
      return okExecution(request);
    });
    expect((await runModel("proteinmpnn", inputPath, { paths, runtimeProvider: provider })).status).toBe("succeeded");
    const guarded = await runModel("proteinmpnn", inputPath, { paths, runtimeProvider: provider, expectedInput, expectedInstallation });
    expect(guarded.status).toBe("succeeded");
  }, 20000);

  it("rejects malformed expectations before allocating a run directory", async () => {
    const { paths, inputPath, expectedInstallation } = await ready();
    const bad: Array<Record<string, unknown>> = [
      { expectedInput: { sha256: "ABC", sizeBytes: 4 } },
      { expectedInput: { sha256: "a".repeat(64), sizeBytes: 0 } },
      { expectedInput: { sha256: "a".repeat(64), sizeBytes: 1.5 } },
      { expectedInput: { sha256: "a".repeat(64), sizeBytes: 4, extra: 1 } },
      { expectedInput: "x" },
      { expectedInstallation: { ...expectedInstallation, installationId: "" } },
      { expectedInstallation: { ...expectedInstallation, manifestSha256: "zz" } },
      { expectedInstallation: { installationId: "x" } },
    ];
    for (const options of bad) {
      const error = await runModel("proteinmpnn", inputPath, { paths, ...(options as object) }).catch((e) => e);
      expect(error.code, JSON.stringify(options)).toBe("INVALID_RUN_EXPECTATION");
    }
    expect(runIds(paths)).toEqual([]);
  });

  it("rejects expectations for cloud runs before validating them or building any cloud dependency", async () => {
    const { paths, inputPath } = await ready();
    let touched = false;
    const options = {
      paths,
      compute: "runpod" as const,
      expectedInput: { sha256: "not-valid", sizeBytes: -1 },
      get cloudDeps() {
        touched = true;
        return undefined;
      },
    };
    const error = await runModel("proteinmpnn", inputPath, options).catch((e) => e);
    expect(error.code).toBe("RUN_EXPECTATION_UNSUPPORTED");
    expect(touched).toBe(false);
    expect(runIds(paths)).toEqual([]);
  });

  it("rejects a changed installation before allocation and before the provider", async () => {
    const { paths, inputPath, expectedInstallation } = await ready();
    let launched = false;
    for (const field of ["installationId", "manifestSha256", "runtimeFingerprint", "environmentFingerprint"] as const) {
      const changed = { ...expectedInstallation, [field]: field === "manifestSha256" ? "b".repeat(64) : "different" };
      const error = await runModel("proteinmpnn", inputPath, {
        paths,
        expectedInstallation: changed,
        runtimeProvider: fakeProvider((request) => {
          launched = true;
          return okExecution(request);
        }),
      }).catch((e) => e);
      expect(error.code, field).toBe("RUN_INSTALLATION_CHANGED");
    }
    expect(launched).toBe(false);
    expect(runIds(paths)).toEqual([]);
  });

  it("finalizes a failed child with RUN_INPUT_CHANGED when the copied bytes differ, before the provider", async () => {
    const { paths, inputPath, expectedInput } = await ready();
    let launched = false;
    const result = await runModel("proteinmpnn", inputPath, {
      paths,
      expectedInput: { ...expectedInput, sha256: "c".repeat(64) },
      runtimeProvider: fakeProvider((request) => {
        launched = true;
        return okExecution(request);
      }),
    });
    expect(launched).toBe(false);
    expect(result.status).toBe("failed");
    expect(result.record.error?.code).toBe("RUN_INPUT_CHANGED");
    expect(result.record.input[0]).toMatchObject({ role: "job", sha256: expectedInput.sha256 });
    const onDisk = JSON.parse(fs.readFileSync(path.join(result.record.command.cwd, "run.json"), "utf8"));
    expect(onDisk.status).toBe("failed");
    // Size is compared too.
    const sized = await runModel("proteinmpnn", inputPath, { paths, expectedInput: { ...expectedInput, sizeBytes: expectedInput.sizeBytes + 1 } });
    expect(sized.record.error?.code).toBe("RUN_INPUT_CHANGED");
  });

  it("catches a source changed between preflight and snapshot using the stored bytes", async () => {
    const { paths, inputPath, expectedInput } = await ready();
    const validate = vi.spyOn(adapterCatalog["proteinmpnn"]!, "validateInput").mockImplementation(async () => {
      fs.writeFileSync(inputPath, "ATOM      1  N   MET A   2\n");
    });
    let launched = false;
    try {
      const result = await runModel("proteinmpnn", inputPath, {
        paths,
        expectedInput,
        runtimeProvider: fakeProvider((request) => {
          launched = true;
          return okExecution(request);
        }),
      });
      expect(result.record.error?.code).toBe("RUN_INPUT_CHANGED");
      expect(launched).toBe(false);
    } finally {
      validate.mockRestore();
    }
  });

  it("finalizes a failed child, never starts the provider and leaves no preparing record when the callback throws", async () => {
    const { paths, inputPath } = await ready();
    let launched = false;
    const result = await runModel("proteinmpnn", inputPath, {
      paths,
      onRunCreated: () => {
        throw new Error("journal write failed");
      },
      runtimeProvider: fakeProvider((request) => {
        launched = true;
        return okExecution(request);
      }),
    });
    expect(launched).toBe(false);
    expect(result.status).toBe("failed");
    expect(result.record.error?.message).toContain("journal write failed");
    const onDisk = JSON.parse(fs.readFileSync(path.join(result.record.command.cwd, "run.json"), "utf8"));
    expect(onDisk.status).toBe("failed");
    expect(onDisk.finishedAt).toBeDefined();
  });

  it("finalizes a cancelled child without launching when aborted during the callback or command preparation", async () => {
    const { paths, inputPath } = await ready();
    let launched = false;
    const provider = fakeProvider((request) => {
      launched = true;
      return okExecution(request);
    });

    const first = new AbortController();
    const duringCallback = await runModel("proteinmpnn", inputPath, { paths, signal: first.signal, onRunCreated: () => first.abort(), runtimeProvider: provider });
    expect(duringCallback).toMatchObject({ status: "cancelled", record: { error: { code: "RUN_CANCELLED" } } });

    const second = new AbortController();
    const original = adapterCatalog["proteinmpnn"]!.command;
    const command = vi.spyOn(adapterCatalog["proteinmpnn"]!, "command").mockImplementation(async (context) => {
      second.abort();
      return original.call(adapterCatalog["proteinmpnn"]!, context);
    });
    try {
      const duringCommand = await runModel("proteinmpnn", inputPath, { paths, signal: second.signal, runtimeProvider: provider });
      expect(duringCommand).toMatchObject({ status: "cancelled", record: { error: { code: "RUN_CANCELLED" } } });
    } finally {
      command.mockRestore();
    }
    expect(launched).toBe(false);
  });

  it("calls the callback after the durable record exists and before the provider starts", async () => {
    const { paths, inputPath } = await ready();
    const events: string[] = [];
    const result = await runModel("proteinmpnn", inputPath, {
      paths,
      onRunCreated: (id) => {
        events.push(`callback:${JSON.parse(fs.readFileSync(path.join(paths.runs, id, "run.json"), "utf8")).status}`);
      },
      runtimeProvider: fakeProvider((request) => {
        events.push("provider");
        writeSequenceOutput(request);
        return okExecution(request);
      }),
    });
    expect(result.status).toBe("succeeded");
    expect(events).toEqual(["callback:preparing", "provider"]);
  }, 20000);
});
