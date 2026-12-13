/** Fixture-backed: the renderer seam reports "no WebGL"; no browser is launched and WebGL is never disabled. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PngRenderError } from "@moldesk/visualizer";
import { exportStructurePng } from "./export-png.js";

const PDB = path.resolve(import.meta.dirname, "../../../visualizer/test/fixtures/1CRN.pdb");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("exportStructurePng when WebGL is unavailable", () => {
  it("fails with a structured error and creates no image file", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "moldesk-webgl-"));
    dirs.push(dir);
    const output = path.join(dir, "out.png");
    await expect(
      exportStructurePng({
        structurePath: PDB,
        browserExecutable: "/fixture/chrome",
        outputPath: output,
        render: async () => {
          throw new PngRenderError("PNG_WEBGL_UNAVAILABLE", "WebGL is not available in this browser, so a molecular image cannot be rendered.");
        },
      }),
    ).rejects.toMatchObject({ code: "PNG_WEBGL_UNAVAILABLE", remediation: expect.stringMatching(/never disables WebGL/) });
    expect(fs.existsSync(output)).toBe(false);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});
