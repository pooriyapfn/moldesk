import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PngRenderError, decodePngPixels as decodePngPixelsForTests } from "@moldesk/visualizer";
import { arrangeComponents, exportStructurePng, translatePngError } from "./export-png.js";

const FIXTURES = path.resolve(import.meta.dirname, "../../../visualizer/test/fixtures");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "moldesk-png-"));
  dirs.push(dir);
  return dir;
};

const fakeRender = (calls: unknown[]) => async (options: Parameters<NonNullable<Parameters<typeof exportStructurePng>[0]["render"]>>[0]) => {
  calls.push(options);
  return {
    png: Buffer.from("\x89PNG\r\n\x1a\nstub"),
    width: options.settings.width,
    height: options.settings.height,
    sha256: "a".repeat(64),
    browserVersion: "test",
    playwrightVersion: "test",
    molstarVersion: "test",
    rendererSha256: "b".repeat(64),
    blockedRequests: [],
  };
};

describe("exportStructurePng (renderer replaced by a stub; this proves wiring, not rendering)", () => {
  it("passes validated bytes, settings and scene components to the renderer and publishes exclusively", async () => {
    const calls: Array<{ components: Array<{ id: string; representation?: string }>; settings: { width: number }; structure: { format: string } }> = [];
    const out = path.join(tmp(), "a.png");
    const result = await exportStructurePng({
      structurePath: path.join(FIXTURES, "1CRN.pdb"),
      settings: { width: 640, height: 480, representation: "sticks", showWater: true },
      browserExecutable: "/unused",
      outputPath: out,
      render: fakeRender(calls) as never,
    });
    expect(fs.readFileSync(out).length).toBe(result.sizeBytes);
    expect(calls[0]!.settings.width).toBe(640);
    expect(calls[0]!.structure.format).toBe("pdb");
    const base = calls[0]!.components.find((c) => c.id === "base");
    expect(base?.representation).toBe("sticks");
    expect(calls[0]!.components.some((c) => c.id === "water")).toBe(true);
    await expect(
      exportStructurePng({ structurePath: path.join(FIXTURES, "1CRN.pdb"), browserExecutable: "/unused", outputPath: out, render: fakeRender([]) as never }),
    ).rejects.toMatchObject({ code: "OUTPUT_EXISTS" });
  });

  it("rejects bad geometry, missing pLDDT sources and pre-aborted signals before rendering", async () => {
    const calls: unknown[] = [];
    const common = { structurePath: path.join(FIXTURES, "1CRN.pdb"), browserExecutable: "/unused", render: fakeRender(calls) as never };
    await expect(exportStructurePng({ ...common, settings: { width: 10 } })).rejects.toMatchObject({ code: "INVALID_PNG_ARGS" });
    await expect(exportStructurePng({ ...common, settings: { colorBy: "plddt" } })).rejects.toMatchObject({ code: "PLDDT_UNAVAILABLE" });
    await expect(exportStructurePng({ ...common, signal: AbortSignal.abort() })).rejects.toMatchObject({ code: "PNG_CANCELLED" });
    expect(calls).toHaveLength(0);
  });

  it("drops ligands when hidden and maps renderer errors to structured codes", () => {
    const comps = [
      { id: "base", structureId: "s", selection: { kind: "all" as const } },
      { id: "ligand", structureId: "s", selection: { kind: "all" as const } },
    ];
    expect(arrangeComponents(comps, { representation: "surface", showLigands: false, showWater: false }).map((c) => c.id)).toEqual(["base"]);
    expect(translatePngError(new PngRenderError("PNG_WEBGL_UNAVAILABLE", "no webgl")).code).toBe("PNG_WEBGL_UNAVAILABLE");
    expect(translatePngError(new Error("boom")).code).toBe("PNG_RENDER_FAILED");
  });

  it("applies effective parameters over scene globals and rejects scene structures", async () => {
    const common = { structurePath: path.join(FIXTURES, "1CRN.pdb"), browserExecutable: "/unused", render: fakeRender([]) as never };
    await expect(exportStructurePng({ ...common, sceneText: JSON.stringify({ structure: "x.pdb", components: [] }) })).rejects.toMatchObject({ code: "INVALID_SCENE" });
    const result = await exportStructurePng({ ...common, sceneText: JSON.stringify({ colorBy: "plddt", components: [] }) });
    expect(result.warnings.map((w) => w.code)).toContain("SCENE_GLOBAL_OVERRIDDEN");
  });
});

/** Real rendering, only when a local browser exists. A skip is not verification. */
const BROWSER = [process.env["MOLDESK_CHROMIUM_PATH"], "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"]
  .filter((c): c is string => typeof c === "string" && path.isAbsolute(c))
  .find((c) => fs.existsSync(c));

describe.skipIf(BROWSER === undefined)("exportStructurePng with a real local browser", () => {
  it("renders crambin PDB and mmCIF with exact dimensions, real pixels and the requested background", async () => {
    for (const name of ["1CRN.pdb", "1CRN.cif"]) {
      const result = await exportStructurePng({ structurePath: path.join(FIXTURES, name), settings: { width: 320, height: 240, background: "white" }, browserExecutable: BROWSER!, timeoutMs: 120_000 });
      const image = decodePngPixelsForTests(result.png);
      expect([image.width, image.height]).toEqual([320, 240]);
      const at = (x: number, y: number) => [...image.data.subarray((y * image.width + x) * image.channels, (y * image.width + x) * image.channels + 3)];
      expect(at(1, 1).every((v) => v > 245)).toBe(true);
      let different = 0;
      for (let i = 0; i < image.data.length; i += image.channels) if (image.data[i]! < 200) different++;
      expect(different).toBeGreaterThan(200);
    }
  }, 240_000);
});
