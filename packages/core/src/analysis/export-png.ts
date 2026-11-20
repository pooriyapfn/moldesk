/**
 * PNG export of one structure through the existing Mol* renderer. The visualizer owns the browser
 * rendering; this module validates and hashes the local structure, builds the scene components,
 * maps renderer errors to MoldeskError and publishes the PNG exclusively. Shared by the CLI
 * `export png` command and the `moldesk/structure-png@1` workflow tool.
 */
import fs from "node:fs";
import path from "node:path";
import {
  PngRenderError,
  renderStructurePng,
  writeFileExclusive,
  type PngBackground,
  type PngRepresentation,
  type RenderStructurePngOptions,
  type RenderStructurePngResult,
  type SceneComponent,
} from "@moldesk/visualizer";
import { MoldeskError } from "../errors.js";
import type { ColorBy } from "./scene.js";
import { buildSceneComponents, resolveToolViewSpec } from "./scene.js";
import { readStructureInput } from "./structure-input.js";

export const PNG_DEFAULTS = Object.freeze({
  width: 1600,
  height: 1200,
  representation: "cartoon" as PngRepresentation,
  colorBy: "chain" as ColorBy,
  background: "white" as PngBackground,
  showLigands: true,
  showWater: false,
});
export const PNG_MIN_DIMENSION = 128;
export const PNG_MAX_DIMENSION = 4096;

export interface ExportPngOptions {
  structurePath: string;
  /** Optional declared scene JSON text (highlights only; never names a structure). */
  sceneText?: string;
  settings?: Partial<{
    width: number;
    height: number;
    representation: PngRepresentation;
    colorBy: ColorBy;
    background: PngBackground;
    showLigands: boolean;
    showWater: boolean;
    bfactorIsPlddt: boolean;
  }>;
  /** Absolute path of a verified local Chrome/Chromium. */
  browserExecutable: string;
  /** New file to create; an existing file is never overwritten. Omit to get the bytes only. */
  outputPath?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Test seam for the renderer bundle. */
  renderer?: RenderStructurePngOptions["renderer"];
  /** Test seam: replaces the browser renderer. Never reachable from the CLI or workflows. */
  render?: (options: RenderStructurePngOptions) => Promise<RenderStructurePngResult>;
}

export interface ExportPngResult {
  png: Buffer;
  path?: string;
  sha256: string;
  sizeBytes: number;
  width: number;
  height: number;
  source: { sha256: string; sizeBytes: number; format: "pdb" | "mmcif" };
  settings: Required<Omit<NonNullable<ExportPngOptions["settings"]>, "bfactorIsPlddt">> & { bfactorIsPlddt: boolean };
  renderer: { browserVersion: string; playwrightVersion: string; molstarVersion: string; rendererSha256: string };
  warnings: Array<{ code: string; message: string }>;
}

const ERROR_REMEDIATION: Record<string, string> = {
  PNG_WEBGL_UNAVAILABLE: "Use a Chrome/Chromium with working (software) WebGL. MoleculeDesk never disables WebGL or falls back to a page screenshot.",
  PNG_BROWSER_LAUNCH_FAILED: "Check that the browser path is a working Chrome/Chromium. MoleculeDesk never downloads a browser.",
  PNG_CANCELLED: "Run the export again.",
  PNG_TIMEOUT: "Try a smaller image or a simpler representation.",
  PNG_NETWORK_ATTEMPT: "This is a renderer bug: the page tried to reach the network. Nothing was written.",
};

export function translatePngError(error: unknown): MoldeskError {
  if (error instanceof MoldeskError) return error;
  if (error instanceof PngRenderError) {
    return new MoldeskError({
      code: error.code,
      message: error.message,
      remediation: ERROR_REMEDIATION[error.code] ?? "See the message for details.",
      ...(error.details ? { details: error.details } : {}),
    });
  }
  return new MoldeskError({
    code: "PNG_RENDER_FAILED",
    message: error instanceof Error ? error.message : String(error),
    remediation: "Check the structure file and the browser installation.",
  });
}

const POLYMER_COMPONENT = /^(base|plddt-.*)$/;

/** Apply representation, ligand and water settings to the scene components built for the structure. */
export function arrangeComponents(
  components: SceneComponent[],
  settings: { representation: PngRepresentation; showLigands: boolean; showWater: boolean },
): SceneComponent[] {
  const out: SceneComponent[] = [];
  for (const component of components) {
    if (!settings.showLigands && (component.id === "ligand" || component.id === "ion")) continue;
    out.push(POLYMER_COMPONENT.test(component.id) ? { ...component, representation: settings.representation } : component);
  }
  if (settings.showWater) {
    out.push({ id: "water", structureId: "structure-1", selection: { kind: "molecule", type: "water" }, label: "Water", representation: "sticks" });
  }
  return out;
}

export async function exportStructurePng(options: ExportPngOptions): Promise<ExportPngResult> {
  const settings = { ...PNG_DEFAULTS, bfactorIsPlddt: false, ...(options.settings ?? {}) };
  const checked = [
    ["width", settings.width],
    ["height", settings.height],
  ] as const;
  for (const [name, value] of checked) {
    if (!Number.isInteger(value) || value < PNG_MIN_DIMENSION || value > PNG_MAX_DIMENSION) {
      throw new MoldeskError({
        code: "INVALID_PNG_ARGS",
        message: `${name} must be an integer from ${PNG_MIN_DIMENSION} to ${PNG_MAX_DIMENSION}.`,
        remediation: "Choose a size within the limits.",
      });
    }
  }
  if (options.outputPath !== undefined && fs.existsSync(options.outputPath)) {
    throw new MoldeskError({ code: "OUTPUT_EXISTS", message: `Refusing to overwrite existing file: ${options.outputPath}`, remediation: "Choose a new output path." });
  }
  if (options.signal?.aborted) throw translatePngError(new PngRenderError("PNG_CANCELLED", "PNG export was cancelled."));

  const input = readStructureInput(options.structurePath);
  const { view, warnings } = resolveToolViewSpec(options.sceneText, {
    colorBy: settings.colorBy,
    label: false,
    bfactorIsPlddt: settings.bfactorIsPlddt,
  });
  const built = await buildSceneComponents(input.path, view, "structure-1", { confidenceDiscovery: "declared-only" });
  const components = arrangeComponents(built, settings);

  let rendered: RenderStructurePngResult;
  try {
    rendered = await (options.render ?? renderStructurePng)({
      structure: { bytes: new TextEncoder().encode(input.text), format: input.format },
      components,
      settings: {
        width: settings.width,
        height: settings.height,
        representation: settings.representation,
        background: settings.background,
        showLigands: settings.showLigands,
        showWater: settings.showWater,
      },
      browserExecutable: options.browserExecutable,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.renderer ? { renderer: options.renderer } : {}),
    });
  } catch (error) {
    throw translatePngError(error);
  }
  if (options.signal?.aborted) throw translatePngError(new PngRenderError("PNG_CANCELLED", "PNG export was cancelled."));

  let written: string | undefined;
  if (options.outputPath !== undefined) {
    written = path.resolve(options.outputPath);
    try {
      await writeFileExclusive(written, rendered.png);
    } catch (error) {
      throw new MoldeskError({
        code: (error as { code?: string }).code === "OUTPUT_EXISTS" ? "OUTPUT_EXISTS" : "OUTPUT_WRITE_FAILED",
        message: error instanceof Error ? error.message : String(error),
        remediation: "Choose a new output path in an existing directory.",
      });
    }
  }
  return {
    png: rendered.png,
    ...(written ? { path: written } : {}),
    sha256: rendered.sha256,
    sizeBytes: rendered.png.length,
    width: rendered.width,
    height: rendered.height,
    source: { sha256: input.sha256, sizeBytes: input.sizeBytes, format: input.format },
    settings,
    renderer: {
      browserVersion: rendered.browserVersion,
      playwrightVersion: rendered.playwrightVersion,
      molstarVersion: rendered.molstarVersion,
      rendererSha256: rendered.rendererSha256,
    },
    warnings,
  };
}
