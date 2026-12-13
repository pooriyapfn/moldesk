import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { decodePngPixels } from "@moldesk/visualizer";
import { getMoldeskPaths } from "@moldesk/runtime";
import { chromiumDependency, CHROMIUM_PATH_OPTION } from "../dependencies/chromium.js";
import { viewerBundleDependency } from "../dependencies/viewer-bundle.js";
import { runToolOperation } from "../run-tool.js";
import { createToolRegistry } from "../tool-registry.js";
import { tempDir, writeManaged } from "../tool-testkit.js";
import { validateProvidedOperationParameters } from "../parameters.js";
import { getDefaultToolRegistry } from "./catalog.js";
import { defineTool, type ToolDefinition } from "../tool-definition.js";
import { structurePngExecutor, STRUCTURE_PNG_DATA_SCHEMA } from "./structure-png/handler.js";
import { createStructurePngTool, STRUCTURE_PNG_CONTRACT } from "./structure-png/index.js";

const PDB = fs.readFileSync(path.resolve(import.meta.dirname, "../../../../visualizer/test/fixtures/1CRN.pdb"), "utf8");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const BROWSER = [process.env["MOLDESK_CHROMIUM_PATH"], "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"]
  .filter((c): c is string => typeof c === "string" && path.isAbsolute(c))
  .find((c) => fs.existsSync(c));

function setup(definition: ToolDefinition = createStructurePngTool()) {
  const root = tempDir();
  dirs.push(root);
  const structure = writeManaged(path.join(root, "in"), "1CRN.pdb", PDB);
  const registry = createToolRegistry({ definitions: [definition], dependencies: [chromiumDependency, viewerBundleDependency] });
  return { root, structure, registry };
}

describe("moldesk/structure-png@1 contract", () => {
  it("declares the exact parameters, dependencies and disabled caching", () => {
    const contract = getDefaultToolRegistry().get("moldesk/structure-png@1")!.contract;
    expect(contract.parameters.map((p) => [p.name, p.default])).toEqual([
      ["width", 1600],
      ["height", 1200],
      ["representation", "cartoon"],
      ["color_by", "chain"],
      ["background", "white"],
      ["show_ligands", true],
      ["show_water", false],
      ["bfactor_is_plddt", false],
    ]);
    expect(contract.requirements).toEqual({ installation: "tool-dependencies", dependencies: [{ id: "chromium" }, { id: "viewer-bundle" }] });
    expect(contract.policies.cache.mode).toBe("disabled");
    expect(validateProvidedOperationParameters(contract, { width: "64" }).errors.length).toBeGreaterThan(0);
    expect(validateProvidedOperationParameters(contract, { width: "5000" }).errors.length).toBeGreaterThan(0);
    expect(validateProvidedOperationParameters(contract, { background: "red" }).errors.length).toBeGreaterThan(0);
  });
});

describe("moldesk/structure-png@1 without a browser", () => {
  it("fails with a structured missing-dependency error, not a download or MODULE_NOT_FOUND", async () => {
    const { root, structure, registry } = setup();
    const previous = process.env["MOLDESK_CHROMIUM_PATH"];
    process.env["MOLDESK_CHROMIUM_PATH"] = path.join(root, "no-such-browser");
    try {
      await expect(
        runToolOperation("moldesk/structure-png@1", { structure }, { workspace: { root, directory: path.join(root, "w") }, paths: getMoldeskPaths() }, { registry }),
      ).rejects.toMatchObject({ code: "TOOL_DEPENDENCY_MISSING" });
    } finally {
      if (previous === undefined) delete process.env["MOLDESK_CHROMIUM_PATH"];
      else process.env["MOLDESK_CHROMIUM_PATH"] = previous;
    }
  });

  it("re-verifies the browser executable immediately before launch (stub renderer proves the guard, not rendering)", async () => {
    const dir = tempDir();
    dirs.push(dir);
    const exe = path.join(dir, "chrome");
    fs.writeFileSync(exe, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const inner = structurePngExecutor({ render: async () => { throw new Error("must not launch"); } });
    const swapping = defineTool({
      contract: STRUCTURE_PNG_CONTRACT,
      implementationVersion: "1.0.0",
      reportDataSchema: STRUCTURE_PNG_DATA_SCHEMA,
      execute: async (context) => {
        fs.writeFileSync(exe, "#!/bin/sh\nexit 1\n"); // changed after the runner verified it
        return inner(context);
      },
    });
    const { root, structure, registry } = setup(swapping);
    await expect(
      runToolOperation(
        "moldesk/structure-png@1",
        { structure },
        { workspace: { root, directory: path.join(root, "w") }, paths: getMoldeskPaths(), dependencyOptions: { chromium: { [CHROMIUM_PATH_OPTION]: exe } } },
        { registry },
      ),
    ).rejects.toMatchObject({ code: expect.stringMatching(/TOOL_DEPENDENCY_CHANGED|TOOL_EXECUTION_FAILED/) });
  });
});

describe.skipIf(BROWSER === undefined)("moldesk/structure-png@1 with a real local browser", () => {
  it("produces a real PNG through the generic runner with the declared dimensions", async () => {
    const { root, structure, registry } = setup();
    const result = await runToolOperation(
      "moldesk/structure-png@1",
      { structure },
      { workspace: { root, directory: path.join(root, "w") }, paths: getMoldeskPaths(), params: { width: "320", height: "240", background: "transparent" }, timeoutMs: 120_000 },
      { registry },
    );
    const png = fs.readFileSync(result.outputs["image"]![0]!.path);
    const image = decodePngPixels(png);
    expect([image.width, image.height, image.channels]).toEqual([320, 240, 4]);
    expect(image.data[3]).toBe(0);
    const report = JSON.parse(fs.readFileSync(result.outputs["report"]![0]!.path, "utf8")) as { data: { renderer: { browserVersion: string } }; dependencies: { id: string }[] };
    expect(report.data.renderer.browserVersion).toMatch(/\d/);
    expect(report.dependencies.map((d) => d.id)).toEqual(["chromium", "viewer-bundle"]);
  }, 240_000);
});
