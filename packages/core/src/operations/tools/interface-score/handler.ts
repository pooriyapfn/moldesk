import path from "node:path";
import { scoreProteinInterfaceArtifacts, type InterfaceArtifactsOptions } from "../../../analysis/interface.js";
import type { ToolExecutionContext, ToolProducedResult } from "../../tool-definition.js";
import { boundFile, optionalBoundFile, warningsOf, writeToolReport } from "../shared.js";

export const INTERFACE_SCORE_DATA_SCHEMA: Record<string, unknown> = {
  type: "object",
  required: ["association", "chains", "settings", "tokenMapping", "scores", "scorer", "artifacts"],
  properties: { association: { type: "string", enum: ["explicit-inputs"] } },
};

export function interfaceScoreExecutor(seam: Pick<InterfaceArtifactsOptions, "runner"> = {}) {
  return async (context: ToolExecutionContext): Promise<ToolProducedResult> => {
    const dependency = context.dependencies["ipsae"]?.handle as InterfaceArtifactsOptions["dependency"] | undefined;
    if (!dependency) throw new Error("The ipsae dependency was not resolved.");
    context.workspace.mkdir("score");
    const plddt = optionalBoundFile(context, "plddt");
    const envelope = await scoreProteinInterfaceArtifacts({
      structure: boundFile(context, "structure"),
      pae: boundFile(context, "pae"),
      confidence: boundFile(context, "confidence"),
      ...(plddt ? { plddt } : {}),
      targetChain: String(context.parameters["target_chain"]),
      binderChain: String(context.parameters["binder_chain"]),
      paeCutoffAngstrom: Number(context.parameters["pae_cutoff"]),
      distanceCutoffAngstrom: Number(context.parameters["distance_cutoff"]),
      outputDir: context.workspace.resolve("score"),
      dependency,
      paths: context.paths,
      signal: context.signal,
      timeoutMs: Math.max(1, context.deadline - Date.now()),
      onLog: (script, stdout, stderr) => {
        if (stdout) context.log("stdout", `[${script}] ${stdout}`);
        if (stderr) context.log("stderr", `[${script}] ${stderr}`);
      },
      ...seam,
    });
    const { inputs, artifacts, ...rest } = envelope.result;
    const identity = (file: { sha256: string; sizeBytes: number }) => ({ sha256: file.sha256, sizeBytes: file.sizeBytes });
    const published = artifacts.map((artifact) => ({ name: path.basename(artifact.path), ...identity(artifact) }));
    await writeToolReport(
      context,
      INTERFACE_SCORE_DATA_SCHEMA,
      {
        ...rest,
        inputs: Object.fromEntries(Object.entries(inputs).map(([key, file]) => [key, identity(file)])),
        artifacts: published,
      },
      warningsOf(envelope),
    );
    return {
      outputs: {
        report: [{ path: "report.json" }],
        artifacts: published.map((artifact) => ({ path: `score/${artifact.name}` })),
      },
    };
  };
}
