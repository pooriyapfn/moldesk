import type { ViewerBundle } from "@moldesk/visualizer";
import { resolveToolViewSpec } from "../../../analysis/scene.js";
import { createStandaloneReport } from "../../../visualization.js";
import type { ToolExecutionContext, ToolProducedResult } from "../../tool-definition.js";
import { boundFile, readSceneText, writeToolReport } from "../shared.js";

export const STRUCTURE_REPORT_DATA_SCHEMA: Record<string, unknown> = {
  type: "object",
  required: ["format", "html", "viewerVersion", "bundleSha256", "colorBy"],
  properties: { colorBy: { type: "string", enum: ["chain", "plddt"] } },
};

export async function executeStructureReport(context: ToolExecutionContext): Promise<ToolProducedResult> {
  const structure = boundFile(context, "structure");
  const bundle = context.dependencies["viewer-bundle"]?.handle as ViewerBundle | undefined;
  if (!bundle) throw new Error("The viewer-bundle dependency was not resolved.");
  const colorBy = context.parameters["color_by"] === "plddt" ? "plddt" : "chain";
  const { view, warnings } = resolveToolViewSpec(await readSceneText(context), {
    colorBy,
    label: context.parameters["label"] === true,
    bfactorIsPlddt: context.parameters["bfactor_is_plddt"] === true,
  });
  const published = await createStandaloneReport(structure.path, {
    outputPath: context.workspace.resolve("report.html"),
    signal: context.signal,
    view,
    bundle,
    confidenceDiscovery: "declared-only",
  });
  await writeToolReport(
    context,
    STRUCTURE_REPORT_DATA_SCHEMA,
    {
      format: published.format,
      html: { sha256: published.sha256, sizeBytes: published.sizeBytes },
      viewerVersion: published.viewerVersion,
      bundleSha256: published.bundleSha256,
      sourceSha256: published.sourceSha256,
      colorBy,
      sceneHighlights: view.components.length,
    },
    warnings,
  );
  return { outputs: { html: [{ path: "report.html" }], report: [{ path: "report.json" }] } };
}
