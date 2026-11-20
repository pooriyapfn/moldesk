import fs from "node:fs";
import type { Command } from "commander";
import { chromiumDependency, exportStructurePng, getMoldeskPaths, MoldeskError, PNG_DEFAULTS } from "@moldesk/core";
import { reportFailure } from "../utils/report-errors.js";

interface PngOptions {
  output?: string;
  scene?: string;
  width: string;
  height: string;
  representation: string;
  colorBy: string;
  background: string;
  ligands: boolean;
  water?: boolean;
  bfactorIsPlddt?: boolean;
  json?: boolean;
}

function oneOf<T extends string>(value: string, allowed: readonly T[], flag: string): T {
  if (!(allowed as readonly string[]).includes(value)) {
    throw new MoldeskError({ code: "INVALID_PNG_ARGS", message: `Invalid ${flag} "${value}".`, remediation: `Use one of: ${allowed.join(", ")}.` });
  }
  return value as T;
}

function integer(value: string, flag: string): number {
  if (!/^\d+$/.test(value)) throw new MoldeskError({ code: "INVALID_PNG_ARGS", message: `${flag} must be a whole number.`, remediation: "See --help." });
  return Number(value);
}

export function registerExportCommand(program: Command): void {
  const exportCommand = program.command("export").description("Export a structure to another format");
  exportCommand
    .command("png <structure>")
    .description("Render a structure to a PNG with the offline Mol* renderer in a local Chrome/Chromium")
    .requiredOption("--output <file>", "the PNG to create (must not exist)")
    .option("--scene <file>", "highlights from a scene JSON file (it may not name a structure)")
    .option("--width <pixels>", "image width", String(PNG_DEFAULTS.width))
    .option("--height <pixels>", "image height", String(PNG_DEFAULTS.height))
    .option("--representation <kind>", "cartoon, sticks or surface", PNG_DEFAULTS.representation)
    .option("--color-by <mode>", "chain or plddt", PNG_DEFAULTS.colorBy)
    .option("--background <color>", "white, black or transparent", PNG_DEFAULTS.background)
    .option("--no-ligands", "do not draw ligands and ions")
    .option("--water", "draw water molecules")
    .option("--bfactor-is-plddt", "treat the B-factor column as pLDDT (only if you know it is)")
    .option("--json", "print the result as JSON")
    .action(async (structure: string, options: PngOptions) => {
      const controller = new AbortController();
      const onSignal = (): void => controller.abort();
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
      try {
        const browser = await chromiumDependency.resolve({ paths: getMoldeskPaths() });
        const executable = (browser.handle as { executable: string }).executable;
        const result = await exportStructurePng({
          structurePath: structure,
          ...(options.scene ? { sceneText: fs.readFileSync(options.scene, "utf8") } : {}),
          settings: {
            width: integer(options.width, "--width"),
            height: integer(options.height, "--height"),
            representation: oneOf(options.representation, ["cartoon", "sticks", "surface"] as const, "--representation"),
            colorBy: oneOf(options.colorBy, ["chain", "plddt"] as const, "--color-by"),
            background: oneOf(options.background, ["white", "black", "transparent"] as const, "--background"),
            showLigands: options.ligands,
            showWater: options.water === true,
            bfactorIsPlddt: options.bfactorIsPlddt === true,
          },
          browserExecutable: executable,
          outputPath: options.output!,
          signal: controller.signal,
        });
        const document = {
          schemaVersion: 1,
          kind: "moldesk.png-export",
          status: "ok",
          output: { path: result.path, sha256: result.sha256, sizeBytes: result.sizeBytes, width: result.width, height: result.height },
          source: result.source,
          settings: result.settings,
          renderer: { ...result.renderer, browserExecutableSha256: browser.identity.files[0]?.sha256 },
          warnings: result.warnings,
        };
        if (options.json) {
          console.log(JSON.stringify(document, null, 2));
          return;
        }
        console.log(`${result.path}  ${result.width}x${result.height}  ${result.sizeBytes} bytes`);
        console.log(`  SHA-256 ${result.sha256}`);
        console.log(`  Browser ${result.renderer.browserVersion}, Mol* ${result.renderer.molstarVersion}, renderer ${result.renderer.rendererSha256.slice(0, 12)}`);
        for (const w of result.warnings) console.error(`Warning: ${w.message}`);
      } catch (error) {
        reportFailure(error, options.json);
      } finally {
        process.removeListener("SIGINT", onSignal);
        process.removeListener("SIGTERM", onSignal);
      }
    });
}
