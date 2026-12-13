import type { Command } from "commander";
import { getDefaultToolRegistry, MoldeskError, runLocalTool, toolRunEnvelope } from "@moldesk/core";
import { reportFailure } from "../utils/report-errors.js";

const collect = (value: string, all: string[] = []): string[] => [...all, value];

/** `name=value` pairs; the first `=` splits, duplicates and empty names are rejected. */
export function parsePairs(values: string[] | undefined, label: string): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const pair of values ?? []) {
    const at = pair.indexOf("=");
    const name = at <= 0 ? "" : pair.slice(0, at);
    if (name === "" || /[\s]/.test(name)) {
      throw new MoldeskError({ code: "INVALID_TOOL_INPUT", message: `Invalid ${label} "${pair}".`, remediation: `Use ${label} name=value.` });
    }
    if (name in out) {
      throw new MoldeskError({ code: "INVALID_TOOL_INPUT", message: `${label} "${name}" was given more than once.`, remediation: "Give each name once." });
    }
    out[name] = pair.slice(at + 1);
  }
  return out;
}

export function registerToolsCommand(program: Command): void {
  const tools = program.command("tools").description("List, describe and run registered tool operations");

  tools
    .command("list")
    .description("List registered tool operations (no dependency is resolved and nothing is launched)")
    .option("--json", "print the result as JSON")
    .action((options: { json?: boolean }) => {
      try {
        const registry = getDefaultToolRegistry();
        const descriptions = registry.list().map((definition) => registry.describe(definition.contract.id)!);
        if (options.json) {
          console.log(
            JSON.stringify(
              {
                schemaVersion: 1,
                kind: "moldesk.tool-catalog",
                tools: descriptions.map((d) => ({
                  id: d.contract.id,
                  summary: d.contract.summary,
                  implementationVersion: d.implementationVersion,
                  dependencies: d.dependencies,
                  effects: d.effects,
                  cache: d.cache.mode,
                })),
              },
              null,
              2,
            ),
          );
          return;
        }
        for (const d of descriptions) {
          const extras = [d.dependencies.length ? `needs ${d.dependencies.join(", ")}` : "", d.effects.network === "public-read" ? "public read" : ""].filter(Boolean).join("; ");
          console.log(`${d.contract.id}  ${d.contract.summary}${extras ? `  [${extras}]` : ""}`);
        }
      } catch (error) {
        reportFailure(error, options.json);
      }
    });

  tools
    .command("describe <operation-id>")
    .description("Show one tool's contract, report schema, dependencies and effects")
    .option("--json", "print the result as JSON")
    .action((operationId: string, options: { json?: boolean }) => {
      try {
        const description = getDefaultToolRegistry().describe(operationId);
        if (!description) {
          throw new MoldeskError({
            code: "UNKNOWN_TOOL_OPERATION",
            message: `No registered tool "${operationId}".`,
            remediation: "Run `moldesk tools list` to see the available tools.",
          });
        }
        if (options.json) {
          console.log(JSON.stringify({ schemaVersion: 1, kind: "moldesk.tool", ...description }, null, 2));
          return;
        }
        const { contract } = description;
        console.log(`${contract.id} (implementation ${description.implementationVersion})`);
        console.log(contract.summary);
        console.log(`Dependencies: ${description.dependencies.join(", ") || "none"}   Network: ${description.effects.network}   Cache: ${description.cache.mode}`);
        console.log("Inputs:");
        for (const input of contract.inputs) {
          const v = input.value;
          console.log(`  ${input.name}${input.required ? "" : " (optional)"}: ${v.kind === "file" ? `${v.semantic} file ${v.formats.join(",")}` : `${v.semantic} value`}`);
        }
        console.log("Parameters:");
        if (contract.parameters.length === 0) console.log("  (none)");
        for (const p of contract.parameters) console.log(`  ${p.name} (${p.type})${p.required ? " required" : p.default !== undefined ? ` = ${String(p.default)}` : ""}`);
        console.log("Outputs:");
        for (const output of contract.outputs) {
          const v = output.value;
          console.log(`  ${output.name}: ${v.kind === "file" ? `${v.semantic} ${v.formats.join(",")}` : v.semantic} ${output.minItems}..${output.maxItems ?? "n"}`);
        }
      } catch (error) {
        reportFailure(error, options.json);
      }
    });

  tools
    .command("run <operation-id>")
    .description("Run one registered tool on local files")
    .option("--input <name=value>", "an input: a file path, or JSON text for a value input (repeatable)", collect)
    .option("--param <name=value>", "a parameter (repeatable)", collect)
    .option("--output <dir>", "write the run into this new directory (must not exist)")
    .option("--json", "print the result as one moldesk.tool-run JSON document")
    .action(async (operationId: string, options: { input?: string[]; param?: string[]; output?: string; json?: boolean }) => {
      const controller = new AbortController();
      const onSignal = (): void => controller.abort();
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
      try {
        const run = await runLocalTool(operationId, {
          inputs: parsePairs(options.input, "--input"),
          params: parsePairs(options.param, "--param"),
          ...(options.output ? { outputDir: options.output } : {}),
          signal: controller.signal,
        });
        const envelope = toolRunEnvelope(run);
        if (options.json) {
          console.log(JSON.stringify(envelope, null, 2));
          return;
        }
        const { result } = run;
        console.log(`${result.operationId} succeeded in ${result.provenance.durationMs} ms`);
        for (const [name, items] of Object.entries(result.outputs)) {
          if (items.length === 0) console.log(`  ${name}: (empty)`);
          for (const item of items) console.log(`  ${name}: ${item.path}  ${item.sizeBytes} bytes  sha256 ${item.sha256.slice(0, 12)}`);
        }
        for (const dependency of result.identity.dependencies) console.log(`  dependency ${dependency.id} ${dependency.version}`);
        console.log(`Run directory: ${run.runRoot}`);
      } catch (error) {
        reportFailure(error, options.json);
      } finally {
        process.removeListener("SIGINT", onSignal);
        process.removeListener("SIGTERM", onSignal);
      }
    });
}
