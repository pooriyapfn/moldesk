import fs from "node:fs";
import path from "node:path";
import Ajv from "ajv";
import { afterEach, describe, expect, it } from "vitest";
import { getMoldeskPaths } from "@moldesk/runtime";
import { envelopeSchema, validateEnvelope } from "../schemas/envelope.js";
import { runLocalTool, toolRunEnvelope } from "./run-tool-local.js";
import { tempDir } from "./tool-testkit.js";

const PDB = path.resolve(import.meta.dirname, "../../../visualizer/test/fixtures/1CRN.pdb");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const home = () => {
  const dir = tempDir("moldesk-local-");
  dirs.push(dir);
  return dir;
};

describe("runLocalTool", () => {
  it("runs a registered tool from a local file and returns a schema-valid moldesk.tool-run envelope", async () => {
    const dir = home();
    const out = path.join(dir, "run-1");
    const run = await runLocalTool("moldesk/metric-center-of-mass@1", { inputs: { structure: PDB }, outputDir: out, paths: getMoldeskPaths({ MOLDESK_HOME: path.join(dir, "h") }) });
    expect(run.runRoot).toBe(out);
    const envelope = toolRunEnvelope(run);
    validateEnvelope(envelope, "moldesk.tool-run");
    const validate = new Ajv().compile(envelopeSchema("moldesk.tool-run"));
    expect(validate(envelope), JSON.stringify(validate.errors)).toBe(true);
    const report = JSON.parse(fs.readFileSync(run.result.outputs["report"]![0]!.path, "utf8")) as { data: { metric: string } };
    expect(report.data.metric).toBe("center-of-mass");
  });

  it("allocates a managed directory when no output is given and refuses unknown inputs, tools and existing outputs", async () => {
    const dir = home();
    const paths = getMoldeskPaths({ MOLDESK_HOME: path.join(dir, "h") });
    const run = await runLocalTool("moldesk/metric-bounding-box@1", { inputs: { structure: PDB }, paths });
    expect(run.runRoot.startsWith(paths.runs)).toBe(true);
    await expect(runLocalTool("moldesk/metric-bounding-box@1", { inputs: { nope: PDB }, paths })).rejects.toMatchObject({ code: "INVALID_TOOL_INPUT" });
    await expect(runLocalTool("moldesk/nothing@1", { paths })).rejects.toMatchObject({ code: "UNKNOWN_TOOL_OPERATION" });
    await expect(runLocalTool("moldesk/metric-bounding-box@1", { inputs: { structure: PDB }, outputDir: run.runRoot, paths })).rejects.toMatchObject({ code: "OUTPUT_EXISTS" });
    await expect(runLocalTool("moldesk/metric-bounding-box@1", { inputs: { structure: path.join(dir, "missing.pdb") }, paths })).rejects.toMatchObject({ code: "INPUT_NOT_FOUND" });
  });

  it("rejects a symlinked parent chain for an explicit output before creating anything", async () => {
    const dir = home();
    const target = path.join(dir, "target");
    fs.mkdirSync(target);
    fs.symlinkSync(target, path.join(dir, "link"));
    const paths = getMoldeskPaths({ MOLDESK_HOME: path.join(dir, "h") });
    await expect(runLocalTool("moldesk/metric-bounding-box@1", { inputs: { structure: PDB }, outputDir: path.join(dir, "link", "run"), paths })).rejects.toMatchObject({
      code: "OPERATION_ARTIFACT_INVALID",
    });
    expect(fs.readdirSync(target)).toEqual([]);
    // A deeper symlinked ancestor is rejected too, and a regular parent (under the OS tmp alias) still works.
    fs.mkdirSync(path.join(target, "sub"));
    await expect(runLocalTool("moldesk/metric-bounding-box@1", { inputs: { structure: PDB }, outputDir: path.join(dir, "link", "sub", "run"), paths })).rejects.toMatchObject({
      code: "OPERATION_ARTIFACT_INVALID",
    });
    expect(fs.readdirSync(path.join(target, "sub"))).toEqual([]);
    const ok = await runLocalTool("moldesk/metric-bounding-box@1", { inputs: { structure: PDB }, outputDir: path.join(target, "plain"), paths });
    expect(fs.existsSync(ok.runRoot)).toBe(true);
  });

  it("rejects a missing managed home beneath a symlinked ancestor before creating anything", async () => {
    const dir = home();
    const target = path.join(dir, "target");
    fs.mkdirSync(target);
    fs.symlinkSync(target, path.join(dir, "link"));
    // Neither `missing` nor `home` exists; the link above them points at a real directory.
    const paths = getMoldeskPaths({ MOLDESK_HOME: path.join(dir, "link", "missing", "home") });
    await expect(runLocalTool("moldesk/metric-bounding-box@1", { inputs: { structure: PDB }, paths })).rejects.toMatchObject({ code: "OPERATION_ARTIFACT_INVALID" });
    expect(fs.readdirSync(target)).toEqual([]);

    // A dangling symlink as the home's nearest existing ancestor is rejected too, with nothing created.
    const dangling = path.join(dir, "dangling");
    fs.symlinkSync(path.join(dir, "nowhere"), dangling);
    await expect(
      runLocalTool("moldesk/metric-bounding-box@1", { inputs: { structure: PDB }, paths: getMoldeskPaths({ MOLDESK_HOME: path.join(dangling, "home") }) }),
    ).rejects.toMatchObject({ code: "OPERATION_ARTIFACT_INVALID" });
    expect(fs.existsSync(path.join(dir, "nowhere"))).toBe(false);

    // A missing home under a regular (OS-aliased tmp) directory is still created component by component.
    const ok = await runLocalTool("moldesk/metric-bounding-box@1", { inputs: { structure: PDB }, paths: getMoldeskPaths({ MOLDESK_HOME: path.join(dir, "a", "b", "home") }) });
    expect(fs.statSync(ok.runRoot).isDirectory()).toBe(true);
  });

  it("rejects a symlinked managed run location before creating a directory inside its target", async () => {
    const dir = home();
    const homeDir = path.join(dir, "h");
    const paths = getMoldeskPaths({ MOLDESK_HOME: homeDir });
    const target = path.join(dir, "elsewhere");
    fs.mkdirSync(target);
    // `runs` itself is a symlink.
    fs.mkdirSync(homeDir);
    fs.symlinkSync(target, paths.runs);
    await expect(runLocalTool("moldesk/metric-bounding-box@1", { inputs: { structure: PDB }, paths })).rejects.toMatchObject({ code: "OPERATION_ARTIFACT_INVALID" });
    expect(fs.readdirSync(target)).toEqual([]);
    // `runs/tools` is a symlink.
    fs.rmSync(paths.runs);
    fs.mkdirSync(paths.runs);
    fs.symlinkSync(target, path.join(paths.runs, "tools"));
    await expect(runLocalTool("moldesk/metric-bounding-box@1", { inputs: { structure: PDB }, paths })).rejects.toMatchObject({ code: "OPERATION_ARTIFACT_INVALID" });
    expect(fs.readdirSync(target)).toEqual([]);
  });

  it("rejects invalid parameters before any dependency or execution", async () => {
    const dir = home();
    await expect(
      runLocalTool("moldesk/structure-inspect@1", { inputs: { structure: PDB }, params: { selector: "  " }, paths: getMoldeskPaths({ MOLDESK_HOME: path.join(dir, "h") }) }),
    ).rejects.toMatchObject({ code: "INVALID_TOOL_PARAMS" });
  });
});
