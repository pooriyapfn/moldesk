import { analyzeStructureFile } from "../../../analysis/analyze.js";
import fs from "node:fs";
import type { ToolCacheMaterializationContext, ToolExecutionContext, ToolProducedResult } from "../../tool-definition.js";

/** Historical envelope-format analysis; keeps legacy-auto confidence discovery by design. */
export async function executeStructureAnalysisV1(context: ToolExecutionContext): Promise<ToolProducedResult> {
  const input = context.inputs["structure"];
  if (!input || input.kind !== "file") throw new Error('Operation input "structure" was not resolved.');
  const envelope = await analyzeStructureFile(input.artifact.path);
  await context.workspace.writeJson("report.json", JSON.parse(JSON.stringify(envelope)));
  return { outputs: { report: [{ path: "report.json" }] } };
}

/** The cached envelope names the run that produced it; rewrite its provenance to this run's input. */
export async function materializeStructureAnalysisV1(context: ToolCacheMaterializationContext): Promise<ToolProducedResult> {
  const input = context.inputs["structure"];
  const cached = context.cachedOutputs["report"]?.[0];
  if (!input || input.kind !== "file" || !cached) throw new Error("A cached report and the structure input are required.");
  const envelope = JSON.parse(fs.readFileSync(cached.path, "utf8")) as { input?: Record<string, unknown> };
  envelope.input = { ...(envelope.input ?? {}), path: input.artifact.path };
  await context.workspace.writeJson("report.json", envelope as never);
  return { outputs: { report: [{ path: "report.json" }] } };
}
