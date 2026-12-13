// Step 1 packaging gate: packs every published workspace package, installs those
// tarballs into an unrelated temporary project, and runs the installed CLI binary.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "moldesk-pack-verify-"));
const packDir = path.join(tmp, "packs");
const installDir = path.join(tmp, "installed-project");
const unrelatedCwd = path.join(tmp, "unrelated-working-directory");

try {
  fs.mkdirSync(packDir, { recursive: true });
  fs.mkdirSync(installDir, { recursive: true });
  fs.mkdirSync(unrelatedCwd, { recursive: true });

  execFileSync("pnpm", ["build"], { cwd: repoRoot, stdio: "inherit" });

  const packageDirs = [
    "packages/registry",
    "packages/runtime",
    "packages/visualizer",
    "packages/adapters",
    "packages/core",
    "apps/cli",
  ];
  for (const packageDir of packageDirs) {
    execFileSync("pnpm", ["pack", "--pack-destination", packDir], {
      cwd: path.join(repoRoot, packageDir),
      stdio: "inherit",
    });
  }

  const tarballs = fs
    .readdirSync(packDir)
    .filter((name) => name.endsWith(".tgz"))
    .map((name) => path.join(packDir, name));
  if (tarballs.length !== packageDirs.length) {
    throw new Error(`Expected ${packageDirs.length} package tarballs; found ${tarballs.length}.`);
  }

  fs.writeFileSync(
    path.join(installDir, "package.json"),
    `${JSON.stringify({ name: "moldesk-pack-verification", private: true, version: "0.0.0" }, null, 2)}\n`,
  );
  execFileSync(
    "npm",
    ["install", "--ignore-scripts", "--no-audit", "--no-fund", ...tarballs],
    { cwd: installDir, stdio: "inherit" },
  );
  // The workflow store opens better-sqlite3, whose install script fetches/builds its native
  // binary. The tarball install above skips scripts, so rebuild just that dependency.
  execFileSync("npm", ["rebuild", "better-sqlite3"], { cwd: installDir, stdio: "inherit" });

  const installedRegistryModels = path.join(
    installDir,
    "node_modules",
    "@moldesk",
    "registry",
    "dist",
    "models",
  );
  const manifests = fs
    .readdirSync(installedRegistryModels, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const expected = ["bindcraft2", "boltz", "diffdock", "ligandmpnn", "opendde", "proteinmpnn", "rfd4-proteina"];
  if (manifests.join(",") !== expected.join(",")) {
    throw new Error(`Expected installed registry manifests ${expected.join(",")}; found ${manifests.join(",")}.`);
  }

  const cliBin = path.join(
    installDir,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "moldesk.cmd" : "moldesk",
  );
  const output = execFileSync(cliBin, ["list"], { cwd: unrelatedCwd, encoding: "utf-8" });
  for (const name of expected) {
    if (!output.includes(name)) {
      throw new Error(`Installed moldesk list is missing model "${name}". Output:\n${output}`);
    }
  }

  const installedCore = path.join(installDir, "node_modules", "@moldesk", "core");
  for (const file of ["validate.py", "self-test.py", "LICENSE"]) {
    if (!fs.existsSync(path.join(installedCore, "resources", "ipsae", file))) throw new Error(`Missing packaged ipSAE resource: ${file}`);
  }
  const interfaceSchema = JSON.parse(execFileSync(cliBin, ["schema", "moldesk.interface"], { cwd: unrelatedCwd, encoding: "utf8" }));
  if (!interfaceSchema.properties.result.properties.scores) throw new Error("Missing packaged interface schema");

  // The viewer bundle must ship inside the package and nothing browser-source-only may leak.
  const installedVisualizer = path.join(installDir, "node_modules", "@moldesk", "visualizer");
  for (const asset of ["viewer.js", "viewer.css", "bundle.json", "THIRD_PARTY_NOTICES.txt", "MOLSTAR_LICENSE.txt"]) {
    if (!fs.existsSync(path.join(installedVisualizer, "dist", "assets", asset))) {
      throw new Error(`Installed @moldesk/visualizer is missing dist/assets/${asset}.`);
    }
  }
  for (const leaked of ["src", "scripts", "test", "tsconfig.browser.json"]) {
    if (fs.existsSync(path.join(installedVisualizer, leaked))) {
      throw new Error(`Installed @moldesk/visualizer unexpectedly ships ${leaked}.`);
    }
  }

  // Generate a report with the installed CLI from an unrelated cwd (no repo/node_modules assumptions).
  const env = { ...process.env, MOLDESK_HOME: path.join(tmp, "moldesk-home") };
  const structure = path.join(unrelatedCwd, "tiny protein.pdb");
  fs.writeFileSync(
    structure,
    "ATOM      1  N   ALA A   1      11.104  13.207   2.100  1.00 20.00           N\nEND\n",
  );
  const reportPath = path.join(unrelatedCwd, "report.html");
  const viewJson = JSON.parse(
    execFileSync(cliBin, ["view", structure, "--output", reportPath, "--json"], {
      cwd: unrelatedCwd,
      env,
      encoding: "utf-8",
    }),
  );
  if (viewJson.status !== "created" || viewJson.path !== reportPath || !fs.existsSync(reportPath)) {
    throw new Error(`moldesk view did not create the report: ${JSON.stringify(viewJson)}`);
  }
  const reportHtml = fs.readFileSync(reportPath, "utf-8");
  if (!reportHtml.includes('id="moldesk-report"') || /<(script|link)[^>]+(src|href)=["']https?:/i.test(reportHtml)) {
    throw new Error("Generated report is not a self-contained MoleculeDesk report.");
  }

  const run = (args) =>
    JSON.parse(execFileSync(cliBin, args, { cwd: unrelatedCwd, env, encoding: "utf-8" }));

  // Structure analysis runs Mol* in Node, so its runtime dependencies must be installed too.
  const analysis = run(["analyze", structure, "--json"]);
  if (analysis.kind !== "moldesk.analysis" || analysis.result.chains[0]?.sequence !== "A") {
    throw new Error(`Installed moldesk analyze returned an unexpected result: ${JSON.stringify(analysis)}`);
  }

  // Workflow planning opens the durable plan store, so the packaged better-sqlite3 native binary
  // must load from the isolated install. Run the CPU example from the unrelated cwd.
  const workflowFile = path.join(unrelatedCwd, "verify-workflow.yaml");
  fs.writeFileSync(
    workflowFile,
    [
      "apiVersion: moldesk.ai/v1alpha1",
      "kind: Workflow",
      "metadata:",
      "  name: pack-verify",
      "  version: 0.1.0",
      "spec:",
      "  inputs:",
      "    structure:",
      "      type: structure_file",
      "      required: true",
      "  execution:",
      "    backend: local",
      "    cache: true",
      "    max_parallel: 1",
      "  steps:",
      "    - id: import",
      "      uses: moldesk/import-structure@1",
      "      with:",
      "        file: ${inputs.structure}",
      "      outputs:",
      "        structure: protein_structure",
      "    - id: analyze",
      "      uses: moldesk/structure-analysis@1",
      "      needs: [import]",
      "      with:",
      "        structure: ${steps.import.outputs.structure}",
      "      outputs:",
      "        report: json",
      "",
    ].join("\n"),
  );
  const plan = run(["workflow", "plan", workflowFile, "--input", `structure=${structure}`, "--json"]);
  if (
    plan.status !== "ok" ||
    !plan.planId ||
    plan.steps.map((step) => step.id).join(",") !== "import,analyze" ||
    plan.edges.length !== 1
  ) {
    throw new Error(`Installed moldesk workflow plan returned an unexpected result: ${JSON.stringify(plan)}`);
  }

  // Both workflow language versions must be discoverable and validate from the installed package.
  const schemas = run(["workflow", "schema", "--json"]);
  if (
    Object.keys(schemas.schemas ?? {}).sort().join() !== "moldesk.ai/v1alpha1,moldesk.ai/v1alpha2" ||
    schemas.schema?.properties?.apiVersion?.const !== "moldesk.ai/v1alpha1"
  ) {
    throw new Error(`Installed moldesk workflow schema did not list both language versions: ${Object.keys(schemas)}`);
  }
  const schemaV2 = run(["workflow", "schema", "--api-version", "moldesk.ai/v1alpha2", "--json"]);
  if (schemaV2.schema?.properties?.apiVersion?.const !== "moldesk.ai/v1alpha2") {
    throw new Error("Installed moldesk workflow schema --api-version did not select v1alpha2.");
  }
  if (JSON.stringify(schemaV2.schemas) !== JSON.stringify(schemas.schemas)) {
    throw new Error("Installed moldesk workflow schema maps differ between invocations.");
  }
  const discovered = schemas.operations.map((operation) => operation.uses);
  if (discovered.slice(0, 3).join() !== "moldesk/import-structure@1,moldesk/structure-analysis@1,moldesk/boltz@1" || discovered.length !== 3 + 19 + 7) {
    throw new Error(`Installed workflow discovery is not three compatibility entries, 19 registered tools and seven native models: ${discovered.join()}`);
  }
  if (JSON.stringify(schemas).includes("function")) {
    // Serialized discovery is data only; a stringified function would show up here.
    throw new Error("Installed workflow discovery contains executable content.");
  }
  const nativeFile = path.join(unrelatedCwd, "verify-native-workflow.yaml");
  fs.writeFileSync(
    nativeFile,
    [
      "apiVersion: moldesk.ai/v1alpha2",
      "kind: Workflow",
      "metadata:",
      "  name: pack-verify-native",
      "  version: 0.1.0",
      "spec:",
      "  inputs:",
      "    backbone:",
      "      value:",
      "        kind: file",
      "        semantic: structure",
      "        formats: [.pdb]",
      "  execution:",
      "    backend: local",
      "  steps:",
      "    - id: design",
      "      uses: moldesk/model/proteinmpnn@1",
      "      with:",
      "        input: ${inputs.backbone}",
      "",
    ].join("\n"),
  );
  const nativeValidation = run(["workflow", "validate", nativeFile, "--json"]);
  if (nativeValidation.status !== "ok" || nativeValidation.apiVersion !== "moldesk.ai/v1alpha2" || nativeValidation.order.join() !== "design") {
    throw new Error(`Installed moldesk could not validate a native workflow: ${JSON.stringify(nativeValidation)}`);
  }

  // Studio must serve its page and API from the packed CLI without a repo checkout.
  const studio = spawn(cliBin, ["studio", "--workspace", unrelatedCwd, "--no-open", "--json"], {
    cwd: unrelatedCwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const studioInfo = await new Promise((resolve, reject) => {
      const lines = readline.createInterface({ input: studio.stdout });
      let buffer = "";
      lines.on("line", (line) => {
        buffer += `${buffer ? "\n" : ""}${line}`;
        try {
          const value = JSON.parse(buffer);
          lines.close();
          resolve(value);
        } catch {
          // The JSON block is pretty-printed across several lines; keep reading.
        }
      });
      studio.once("exit", (code) => reject(new Error(`Studio exited before printing its URL (${code}).`)));
    });
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(studioInfo.url ?? "")) {
      throw new Error(`Studio returned an unexpected URL: ${studioInfo.url}`);
    }
    const page = await (await fetch(studioInfo.url)).text();
    const session = /const SESSION = "([a-f0-9]+)";/.exec(page)?.[1];
    if (!page.includes("MoleculeDesk Studio") || !session) {
      throw new Error("Packed Studio page is missing its page or session.");
    }
    const rejected = await fetch(`${studioInfo.url}/api/workspace`);
    if (rejected.status !== 403) throw new Error("Studio API accepted a request without its session.");
    const workspace = await (
      await fetch(`${studioInfo.url}/api/workspace`, { headers: { "x-studio-session": session } })
    ).json();
    if (!workspace.files?.some((file) => file.path === "verify-workflow.yaml")) {
      throw new Error(`Packed Studio did not list the workspace workflow: ${JSON.stringify(workspace)}`);
    }
    // Studio must never create approvals: a run request without a terminal approvalId is refused.
    const noApproval = await fetch(`${studioInfo.url}/api/runs`, {
      method: "POST",
      headers: { "x-studio-session": session, origin: studioInfo.url, "content-type": "application/json" },
      body: JSON.stringify({ planId: "0".repeat(64) }),
    });
    if (noApproval.status < 400 || noApproval.status >= 500) {
      throw new Error(`Packed Studio did not reject a run without an approvalId (HTTP ${noApproval.status}).`);
    }
  } finally {
    studio.kill("SIGTERM");
    await new Promise((resolve) => {
      if (studio.exitCode !== null || studio.signalCode !== null) resolve();
      else studio.once("exit", resolve);
    });
  }

  // Update lifecycle with the installed CLI: unchanged report is up to date; a stale one is
  // replaced with a backup, and the embedded data is byte-identical afterwards.
  const payloadOf = (html) => /"payload":"([^"]+)"/.exec(html)?.[1];
  if (run(["visualizer", "update", reportPath, "--json"]).status !== "up-to-date") {
    throw new Error("A freshly generated report should already be up to date.");
  }
  fs.writeFileSync(reportPath, reportHtml.replace("<body>", "<body><!-- stale viewer -->"));
  const updated = run(["visualizer", "update", reportPath, "--yes", "--json"]);
  const updatedHtml = fs.readFileSync(reportPath, "utf-8");
  if (
    updated.status !== "updated" ||
    !updated.backupPath ||
    !fs.readFileSync(updated.backupPath, "utf-8").includes("stale viewer") ||
    updatedHtml.includes("stale viewer") ||
    payloadOf(updatedHtml) !== payloadOf(reportHtml)
  ) {
    throw new Error(`moldesk visualizer update did not behave as specified: ${JSON.stringify(updated)}`);
  }

  // Shared operation contracts are metadata only: from the installed tarballs they must assemble
  // without any model installation, GPU, inference, download or credentials.
  const contractProbe = `
    const core = await import("@moldesk/core");
    const adapters = await import("@moldesk/adapters");
    const fail = (message) => { throw new Error(message); };
    for (const name of ["operationContractCatalog", "getOperationContract", "getModelOperationContract", "createOperationRegistry", "createModelOperationContract", "validateOperationContract", "operationContractFingerprint", "listAvailableModels"]) {
      if (typeof core[name] !== "function") fail("@moldesk/core is missing export " + name);
    }
    for (const name of ["validateModelOperationMetadata", "validateOperationParameterDescriptors"]) {
      if (typeof adapters[name] !== "function") fail("@moldesk/adapters is missing export " + name);
    }
    if (adapters.MODEL_OPERATION_POLICIES?.cache?.mode !== "disabled") fail("MODEL_OPERATION_POLICIES missing from @moldesk/adapters");
    const catalog = core.operationContractCatalog();
    const ids = catalog.map((contract) => contract.id);
    const expectedModels = ${JSON.stringify(expected)}.map((name) => "moldesk/model/" + name + "@1");
    if (new Set(ids).size !== 28 || ids.length !== 28) fail("Expected 28 unique contracts (7 models, 21 tools), got " + ids.join(","));
    const registry = core.getDefaultToolRegistry();
    if (registry.list().length !== 21) fail("Expected 21 registered tools, got " + registry.list().length);
    for (const name of ["runToolOperation", "runLocalTool", "createToolRegistry", "defineTool", "createToolDependencyResolver", "exportStructurePng", "computeStructureMetric", "serializeToolReport", "validateToolReport", "isNativeWorkflowPlan"]) {
      if (typeof core[name] !== "function") fail("@moldesk/core is missing export " + name);
    }
    for (const definition of registry.list()) {
      if (typeof definition.execute !== "function") fail(definition.contract.id + " has no executor");
      const described = registry.describe(definition.contract.id);
      if (JSON.stringify(JSON.parse(JSON.stringify(described))) !== JSON.stringify(described)) fail(definition.contract.id + " description is not plain data (callbacks must not serialize)");
    }
    for (const id of [...expectedModels, "moldesk/import-structure@1", "moldesk/structure-analysis@1"]) {
      if (!ids.includes(id)) fail("Missing operation contract " + id);
    }
    const manifests = new Map(core.listAvailableModels().map((manifest) => [manifest.name, manifest]));
    for (const [name, adapter] of Object.entries(adapters.adapterCatalog)) {
      if (!adapter.operation) fail("Installed adapter " + name + " has no operation metadata");
      const contract = core.getModelOperationContract(name);
      const manifest = manifests.get(name);
      if (JSON.stringify(contract.parameters) !== JSON.stringify(adapter.params ?? [])) fail(name + " parameters differ from its adapter");
      if (JSON.stringify(contract.outputs.map((output) => output.name)) !== JSON.stringify(manifest.outputs.map((output) => output.id))) fail(name + " outputs differ from its manifest");
      if (JSON.stringify(contract.outputs.map((output) => output.minItems)) !== JSON.stringify(manifest.outputs.map((output) => (output.required ? 1 : 0)))) fail(name + " requiredness differs from its manifest");
    }
    const outputsOf = (name) => core.getModelOperationContract(name).outputs;
    const mpnn = core.getModelOperationContract("proteinmpnn");
    if (mpnn.inputs[0].value.kind !== "file" || mpnn.inputs[0].value.formats.join() !== ".pdb") fail("ProteinMPNN input is not a .pdb file");
    if (outputsOf("proteinmpnn").length !== 1 || outputsOf("proteinmpnn")[0].value.semantic !== "sequence" || outputsOf("proteinmpnn")[0].value.kind !== "file") fail("ProteinMPNN output is not a FASTA file collection");
    if (outputsOf("proteinmpnn")[0].value.formats.join() !== ".fa" || outputsOf("proteinmpnn")[0].maxItems !== undefined) fail("ProteinMPNN must expose a collection of .fa files");
    if (outputsOf("boltz").length !== 5) fail("Boltz should expose five output groups");
    if (outputsOf("opendde").length !== 6) fail("OpenDDE should expose six output groups");
    const seed = core.getModelOperationContract("rfd4-proteina");
    const seedParam = seed.parameters.find((param) => param.name === "seed");
    if (!seedParam?.randomDefault || "default" in seedParam || seed.parameterDefaults.random.join() !== "seed" || seed.parameterDefaults.dynamic.join() !== "seed") fail("RFD4 seed must stay a random dynamic declaration");
    for (const contract of catalog) {
      if (JSON.stringify(JSON.parse(JSON.stringify(contract))) !== JSON.stringify(contract)) fail(contract.id + " is not serializable");
      if (core.validateOperationContract(contract).length !== 0) fail(contract.id + " does not validate");
      const first = core.operationContractFingerprint(contract);
      if (!/^[0-9a-f]{64}$/.test(first) || first !== core.operationContractFingerprint(contract)) fail(contract.id + " fingerprint is unstable");
    }
    const discovered = core.workflowOperationCatalog().map((operation) => operation.uses);
    if (discovered.slice(0, 3).join() !== "moldesk/import-structure@1,moldesk/structure-analysis@1,moldesk/boltz@1") fail("Legacy workflow compatibility entries changed: " + discovered.join());
    const native = discovered.slice(3);
    const models = native.filter((id) => id.startsWith("moldesk/model/"));
    const tools = native.filter((id) => !id.startsWith("moldesk/model/"));
    if (models.length !== 7 || tools.length !== 19 || native.join() !== [...native].sort().join()) fail("Native workflow entries changed: " + native.join());
    if (core.WORKFLOW_API_VERSIONS.join() !== "moldesk.ai/v1alpha1,moldesk.ai/v1alpha2") fail("Workflow API versions changed");
    for (const version of core.WORKFLOW_API_VERSIONS) {
      const schema = core.workflowJsonSchema({ apiVersion: version });
      if (JSON.stringify(JSON.parse(JSON.stringify(schema))) !== JSON.stringify(schema)) fail("Workflow schema is not serializable data");
    }
    console.log("operation-contracts-ok");
  `;
  const contractOutput = execFileSync("node", ["--input-type=module", "-e", contractProbe], {
    cwd: installDir,
    env,
    encoding: "utf-8",
  });
  if (!contractOutput.includes("operation-contracts-ok")) {
    throw new Error(`Installed operation contract smoke check failed: ${contractOutput}`);
  }

  // The generic native runner and the adapter-owned pure helpers must work from the installed
  // tarballs: a synthetic registered model runs through the real verification code with durable
  // child files under a temporary MOLDESK_HOME. No model is installed and no inference runs.
  const runnerProbe = `
    import crypto from "node:crypto";
    import fs from "node:fs";
    import os from "node:os";
    import path from "node:path";
    const core = await import("@moldesk/core");
    const adapters = await import("@moldesk/adapters");
    const runtime = await import("@moldesk/runtime");
    const fail = (message) => { throw new Error(message); };
    const sha = (data) => crypto.createHash("sha256").update(data).digest("hex");
    if (typeof core.runModelOperation !== "function") fail("@moldesk/core is missing runModelOperation");
    for (const name of ["validateModelOperationRuntime", "normalizeProteinSequence", "buildBoltzMonomerInput", "parseBoltzPredictionPath", "boltzPredictionSidecarPath", "groupBoltzPredictionOutputs"]) {
      if (typeof adapters[name] !== "function") fail("@moldesk/adapters is missing export " + name);
    }
    if (adapters.normalizeProteinSequence(" acd ") !== "ACD") fail("normalizeProteinSequence changed");
    if (JSON.stringify(adapters.buildBoltzMonomerInput("ACD")) !== JSON.stringify({ version: 1, sequences: [{ protein: { id: "A", sequence: "ACD", msa: "empty" } }] })) fail("Boltz monomer job changed");
    if (core.buildBoltzMonomerInput !== adapters.buildBoltzMonomerInput && JSON.stringify(core.buildBoltzMonomerInput("ACD")) !== JSON.stringify(adapters.buildBoltzMonomerInput("ACD"))) fail("core monomer re-export differs");
    const preset = adapters.adapterCatalog.boltz.operationRuntime.presets[0];
    const prepared = await preset.prepareInput({ sequence: "ACD" });
    if (preset.id !== "moldesk/boltz@1" || prepared.fileName !== "protein.yaml" || !prepared.contents.endsWith("\\n")) fail("Boltz preset changed");
    if (adapters.validateModelOperationRuntime(adapters.adapterCatalog.boltz).length !== 0) fail("Boltz runtime declaration is invalid");

    const dir = "/run/output/boltz_results_x/predictions";
    const out = (id, file) => ({ id, path: dir + "/" + file });
    const groups = adapters.groupBoltzPredictionOutputs([
      out("structures", "rec_a/rec_a_model_10.cif"), out("confidence", "rec_a/confidence_rec_a_model_0.json"), out("structures", "rec_a/rec_a_model_0.cif"),
      out("affinity", "rec_a/affinity_rec_a.json"), out("structures", "rec_b/rec_b_model_01.cif"), out("confidence", "rec_b/confidence_rec_b_model_01.json"),
    ]);
    if (groups.map((g) => g.predictionIndex).join() !== "0,10,1") fail("Boltz grouping order changed: " + groups.map((g) => g.predictionIndex).join());
    if (groups[0].confidence?.path !== dir + "/rec_a/confidence_rec_a_model_0.json" || groups[1].confidence || groups[2].confidence?.path.endsWith("model_01.json") !== true) fail("Boltz sidecar association changed");
    if (!groups[0].affinity || !groups[1].affinity || groups[2].affinity) fail("Boltz record-level affinity association changed");

    const home = fs.mkdtempSync(path.join(os.tmpdir(), "moldesk-runner-probe-"));
    try {
      const paths = runtime.getMoldeskPaths({ MOLDESK_HOME: home });
      const manifest = structuredClone(core.listAvailableModels().find((entry) => entry.name === "proteinmpnn"));
      manifest.name = "synthetic";
      manifest.outputs = [{ id: "models", glob: "models/*.cif", required: true }, { id: "extra", glob: "extra/*.json", required: false }];
      const unsupported = () => { throw new Error("hook must not run"); };
      const adapter = {
        modelName: "synthetic", params: [], validateInput: unsupported, installPlan: unsupported, command: unsupported, collectOutputs: unsupported, verifyInstallation: unsupported,
        operation: {
          schemaVersion: 1, id: "moldesk/model/synthetic@1", summary: "Synthetic.", input: { name: "input", semantic: "model_input" },
          outputs: [{ id: "models", semantic: "structure", formats: [".cif"], cardinality: "many" }, { id: "extra", semantic: "json", formats: [".json"], cardinality: "many" }],
          dynamicDefaultParameters: [], policies: adapters.MODEL_OPERATION_POLICIES,
        },
      };
      const registry = core.createOperationRegistry({ manifests: [manifest], adapters: { synthetic: adapter }, tools: [] });
      const userInput = path.join(home, "job.pdb");
      fs.writeFileSync(userInput, "ATOM\\n");
      const input = { root: home, path: userInput, sha256: sha(fs.readFileSync(userInput)), sizeBytes: fs.statSync(userInput).size };

      const scripted = (tamper) => async (model, inputPath, options) => {
        const runId = new Date().toISOString().replace(/[:.]/g, "-") + "-" + crypto.randomUUID();
        const childDir = runtime.runDir(runId, { MOLDESK_HOME: home });
        fs.mkdirSync(path.join(childDir, "input"), { recursive: true });
        fs.mkdirSync(path.join(childDir, "output", "models"), { recursive: true });
        const stored = path.join(childDir, "input", "job.pdb");
        fs.copyFileSync(inputPath, stored);
        options.onRunCreated?.(runId);
        const outputs = [];
        for (const name of ["b.cif", "a.cif"]) {
          const file = path.join(childDir, "output", "models", name);
          fs.writeFileSync(file, "data_" + name + "\\n");
          outputs.push({ id: "models", path: file, sha256: sha(fs.readFileSync(file)), sizeBytes: fs.statSync(file).size });
        }
        if (tamper) fs.writeFileSync(outputs[0].path, "tampered\\n");
        const record = {
          schemaVersion: 1, id: runId, status: "succeeded", model, modelVersion: manifest.modelVersion, adapterVersion: manifest.adapterVersion,
          runtime: "python", input: [{ originalPath: inputPath, storedPath: stored, sha256: sha(fs.readFileSync(stored)), role: "job" }], outputs,
          parameters: { supplied: options.params ?? {}, effective: {} }, command: { executable: "fake", args: [], cwd: childDir },
        };
        return { status: "succeeded", record };
      };
      const created = [];
      const result = await core.runModelOperation("moldesk/model/synthetic@1", input, { paths, onRunCreated: (id) => created.push(id) }, { registry, getAdapter: () => adapter, runModel: scripted(false) });
      if (created.length !== 1 || created[0] !== result.childRunId) fail("The child callback must fire exactly once with the child ID");
      if (result.outputs.models.map((file) => path.basename(file.path)).join() !== "a.cif,b.cif") fail("Both collection files must survive in path order");
      if (JSON.stringify(result.outputs.extra) !== "[]") fail("An absent optional collection must be []");
      for (const file of result.outputs.models) {
        if (sha(fs.readFileSync(file.path)) !== file.sha256 || fs.statSync(file.path).size !== file.sizeBytes || file.format !== ".cif") fail("Installed runner returned an unverified artifact");
      }
      if (result.groups.length !== 0) fail("A model without a group hook must return no groups");
      let rejected;
      try { await core.runModelOperation("moldesk/model/synthetic@1", input, { paths }, { registry, getAdapter: () => adapter, runModel: scripted(true) }); } catch (error) { rejected = error; }
      if (rejected?.code !== "OPERATION_OUTPUT_INVALID") fail("The installed runner must reject a tampered output, got " + rejected?.code);
      let unknown;
      try { await core.runModelOperation("moldesk/model/boltz@1", input, { paths }, { registry }); } catch (error) { unknown = error; }
      if (unknown?.code !== "UNKNOWN_OPERATION") fail("An injected registry must be authoritative");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
    console.log("generic-runner-ok");
  `;
  const runnerOutput = execFileSync("node", ["--input-type=module", "-e", runnerProbe], {
    cwd: installDir,
    env,
    encoding: "utf-8",
  });
  if (!runnerOutput.includes("generic-runner-ok")) {
    throw new Error(`Installed generic runner smoke check failed: ${runnerOutput}`);
  }

  // ---- Registered tools, plan shape 3 and the PNG renderer package, all from the unrelated cwd ----
  const toolCatalog = run(["tools", "list", "--json"]);
  if (toolCatalog.kind !== "moldesk.tool-catalog" || toolCatalog.tools.length !== 21) {
    throw new Error(`Installed moldesk tools list did not return 21 tools: ${JSON.stringify(toolCatalog).slice(0, 300)}`);
  }
  if (JSON.stringify(toolCatalog).includes("function")) throw new Error("Installed tool discovery contains executable content.");
  const described = run(["tools", "describe", "moldesk/structure-png@1", "--json"]);
  if (described.dependencies.join() !== "chromium,viewer-bundle" || described.effects.network !== "none") {
    throw new Error(`Installed tool description is wrong: ${JSON.stringify(described.dependencies)}`);
  }

  // A pure metric tool and the FASTA pair execute from installed package code; their output validates.
  const metricRun = run(["tools", "run", "moldesk/metric-radius-of-gyration@1", "--input", `structure=${structure}`, "--json"]);
  if (metricRun.kind !== "moldesk.tool-run" || metricRun.result.outputs.report.length !== 1) {
    throw new Error(`Installed tools run (metric) failed: ${JSON.stringify(metricRun).slice(0, 300)}`);
  }
  const metricReport = JSON.parse(fs.readFileSync(metricRun.result.outputs.report[0].path, "utf8"));
  if (metricReport.kind !== "moldesk.tool-report" || metricReport.data.metric !== "radius-of-gyration") {
    throw new Error("Installed metric report is not a valid moldesk.tool-report.");
  }
  const fastaRun = run(["tools", "run", "moldesk/extract-fasta@1", "--input", `structure=${structure}`, "--json"]);
  const fastaFile = fastaRun.result.outputs.sequences[0].path;
  const fastaCheck = run(["tools", "run", "moldesk/validate-fasta@1", "--input", `sequences=${fastaFile}`, "--json"]);
  if (JSON.parse(fs.readFileSync(fastaCheck.result.outputs.report[0].path, "utf8")).data.valid !== true) {
    throw new Error("Installed FASTA extraction then validation did not produce a valid report.");
  }

  // Plan shape 3 plans, stores and reports for a registered tool through the installed package.
  const metricWorkflow = path.join(unrelatedCwd, "verify-tool-workflow.yaml");
  fs.writeFileSync(
    metricWorkflow,
    [
      "apiVersion: moldesk.ai/v1alpha2",
      "kind: Workflow",
      "metadata:",
      "  name: pack-verify-tool",
      "  version: 0.1.0",
      "spec:",
      "  inputs:",
      "    structure:",
      "      value:",
      "        kind: file",
      "        semantic: structure",
      "        formats: [.pdb]",
      "  execution:",
      "    backend: local",
      "    cache: false",
      "    max_parallel: 1",
      "  steps:",
      "    - id: radius",
      "      uses: moldesk/metric-radius-of-gyration@1",
      "      with:",
      "        structure: ${inputs.structure}",
      "",
    ].join("\n"),
  );
  const toolPlan = run(["workflow", "plan", metricWorkflow, "--input", `structure=${structure}`, "--json"]);
  if (toolPlan.status !== "ok" || toolPlan.schemaVersion !== 3 || !toolPlan.steps[0]?.tool?.identity?.definitionSha256) {
    throw new Error(`Installed tool workflow did not plan as shape 3: ${JSON.stringify(toolPlan).slice(0, 400)}`);
  }

  // PNG: renderer assets and the runtime driver are packaged, and a missing browser is a structured
  // dependency error (never MODULE_NOT_FOUND or a download). Real rendering is checked by png-smoke.
  for (const asset of ["png.js"]) {
    if (!fs.existsSync(path.join(installedVisualizer, "dist", "assets", asset))) throw new Error(`Installed @moldesk/visualizer is missing dist/assets/${asset}.`);
  }
  const installedBundle = JSON.parse(fs.readFileSync(path.join(installedVisualizer, "dist", "assets", "bundle.json"), "utf8"));
  if (!/^[0-9a-f]{64}$/.test(installedBundle.renderer?.["png.js"] ?? "")) throw new Error("bundle.json does not record the PNG renderer digest.");
  const { createRequire } = await import("node:module");
  const resolvedDriver = createRequire(path.join(installedVisualizer, "package.json")).resolve("playwright-core");
  if (!resolvedDriver.includes("playwright-core")) throw new Error("playwright-core does not resolve from the installed visualizer package.");
  const noBrowser = JSON.parse(
    (() => {
      try {
        return execFileSync(cliBin, ["export", "png", structure, "--output", path.join(unrelatedCwd, "x.png"), "--json"], {
          cwd: unrelatedCwd,
          env: { ...env, MOLDESK_CHROMIUM_PATH: path.join(tmp, "no-such-browser") },
          encoding: "utf-8",
        });
      } catch (error) {
        return error.stdout?.toString() ?? "{}";
      }
    })(),
  );
  if (noBrowser.code !== "TOOL_DEPENDENCY_MISSING" || fs.existsSync(path.join(unrelatedCwd, "x.png"))) {
    throw new Error(`Missing browser was not a structured dependency error: ${JSON.stringify(noBrowser)}`);
  }

  console.log(`Installed package manifests OK: ${manifests.join(", ")}`);
  console.log("Installed moldesk view generated a self-contained report from an unrelated cwd.");
  console.log("Installed moldesk CLI works from an unrelated cwd.");
  console.log("Installed shared operation contracts: 28 contracts (7 models, 21 tools).");
  console.log("Installed tools: discovery, pure metric and FASTA execution, plan shape 3 and the PNG dependency path verified.");
  console.log("Installed generic native runner verified a synthetic model with two outputs and an absent optional collection.");
  console.log("pack:verify passed");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
