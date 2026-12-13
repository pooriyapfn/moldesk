import { createHash } from "node:crypto";
import fs from "node:fs";
import type { RendererBundle } from "@moldesk/visualizer";
import { exportStructurePng, type ExportPngOptions } from "../../../analysis/export-png.js";
import { MoldeskError } from "../../../errors.js";
import type { ToolExecutionContext, ToolProducedResult } from "../../tool-definition.js";
import { toolDependencyChanged } from "../../tool-dependencies.js";
import { boundFile, readSceneText, writeToolReport } from "../shared.js";

export const STRUCTURE_PNG_DATA_SCHEMA: Record<string, unknown> = {
  type: "object",
  required: ["image", "source", "settings", "renderer"],
  properties: {
    image: { type: "object", required: ["sha256", "sizeBytes", "width", "height"] },
    renderer: { type: "object", required: ["browserVersion", "playwrightVersion", "molstarVersion", "rendererSha256", "browserExecutableSha256"] },
  },
};

/** Re-hash the approved browser executable immediately before launching it. */
function verifiedBrowser(context: ToolExecutionContext): { executable: string; sha256: string } {
  const dependency = context.dependencies["chromium"];
  if (!dependency) throw new Error("The chromium dependency was not resolved.");
  const executable = (dependency.handle as { executable: string }).executable;
  const expected = dependency.identity.files[0]?.sha256;
  let actual: string;
  try {
    actual = createHash("sha256").update(fs.readFileSync(executable)).digest("hex");
  } catch {
    throw toolDependencyChanged("chromium", "The approved browser executable is no longer readable.");
  }
  if (actual !== expected) throw toolDependencyChanged("chromium", "The browser executable changed after it was verified.");
  return { executable, sha256: actual };
}

/** `seam.render` is a trusted test seam (never reachable from YAML). */
export function structurePngExecutor(seam: Pick<ExportPngOptions, "render"> = {}) {
  return async (context: ToolExecutionContext): Promise<ToolProducedResult> => {
    const structure = boundFile(context, "structure");
    const rendererHandle = (context.dependencies["viewer-bundle"]?.handle as { renderer?: RendererBundle } | undefined)?.renderer;
    if (!rendererHandle) {
      throw new MoldeskError({
        code: "TOOL_DEPENDENCY_MISSING",
        message: "This installation has no PNG renderer bundle.",
        remediation: 'Reinstall MoleculeDesk with "npm install -g @moldesk/cli".',
        details: { dependency: "viewer-bundle" },
      });
    }
    const browser = verifiedBrowser(context);
    const sceneText = await readSceneText(context);
    const result = await exportStructurePng({
      structurePath: structure.path,
      ...(sceneText !== undefined ? { sceneText } : {}),
      settings: {
        width: Number(context.parameters["width"]),
        height: Number(context.parameters["height"]),
        representation: context.parameters["representation"] as "cartoon" | "sticks" | "surface",
        colorBy: context.parameters["color_by"] as "chain" | "plddt",
        background: context.parameters["background"] as "white" | "black" | "transparent",
        showLigands: context.parameters["show_ligands"] === true,
        showWater: context.parameters["show_water"] === true,
        bfactorIsPlddt: context.parameters["bfactor_is_plddt"] === true,
      },
      browserExecutable: browser.executable,
      signal: context.signal,
      timeoutMs: Math.max(1, context.deadline - Date.now()),
      renderer: rendererHandle,
      ...seam,
    });
    // The bytes are written once into the workspace; the validated PNG is published only on success.
    await context.workspace.writeFile("image.png", result.png);
    await writeToolReport(
      context,
      STRUCTURE_PNG_DATA_SCHEMA,
      {
        image: { sha256: result.sha256, sizeBytes: result.sizeBytes, width: result.width, height: result.height },
        source: result.source,
        settings: result.settings,
        renderer: { ...result.renderer, browserExecutableSha256: browser.sha256 },
        note: "Pixels are not guaranteed identical across browser, platform or GPU versions.",
      },
      result.warnings,
    );
    return { outputs: { image: [{ path: "image.png" }], report: [{ path: "report.json" }] } };
  };
}
