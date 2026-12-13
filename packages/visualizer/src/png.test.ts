import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { PngRenderError, renderStructurePng, validatePngBytes, decodePngPixels, type RenderStructurePngOptions } from "./png.js";
import { loadRendererBundle } from "./bundle.js";

const FIXTURE = path.resolve(import.meta.dirname, "../test/fixtures/1CRN.pdb");
const base = (overrides: Partial<RenderStructurePngOptions> = {}): RenderStructurePngOptions => ({
  structure: { bytes: new Uint8Array(readFileSync(FIXTURE)), format: "pdb" },
  components: [],
  settings: { width: 256, height: 256, representation: "cartoon", background: "white", showLigands: true, showWater: false },
  browserExecutable: "/definitely/not/a/browser",
  ...overrides,
});

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const b of bytes) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])));
  return Buffer.concat([head, data, crc]);
}
/** Tiny valid PNG for decoder tests: not a molecular render. */
function tinyPng(width: number, height: number, rgba: [number, number, number, number]): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, () => rgba).flat())]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

describe("PNG validation helpers", () => {
  it("accepts a PNG with matching IHDR and rejects wrong signature, size and dimensions", () => {
    const png = tinyPng(4, 3, [1, 2, 3, 255]);
    expect(validatePngBytes(png, 4, 3)).toMatchObject({ width: 4, height: 3, colorType: 6 });
    expect(() => validatePngBytes(png, 5, 3)).toThrow(/not 5x3/);
    expect(() => validatePngBytes(Buffer.from("not a png at all, definitely not one........"), 4, 3)).toThrow(/not a PNG/);
    expect(() => validatePngBytes(Buffer.alloc(10), 4, 3)).toThrow(PngRenderError);
  });

  it("decodes RGBA pixels", () => {
    const image = decodePngPixels(tinyPng(2, 2, [10, 20, 30, 0]));
    expect([...image.data.subarray(0, 4)]).toEqual([10, 20, 30, 0]);
    expect(image.channels).toBe(4);
  });
});

describe("renderStructurePng request validation (no browser needed)", () => {
  it.each([
    ["too narrow", { width: 100 }],
    ["too wide", { width: 5000 }],
    ["fractional", { height: 300.5 }],
    ["too many pixels", { width: 4096, height: 4097 }],
  ])("rejects %s geometry before launching anything", async (_name, geometry) => {
    const options = base();
    await expect(renderStructurePng({ ...options, settings: { ...options.settings, ...geometry } })).rejects.toMatchObject({ code: "PNG_INVALID_REQUEST" });
  });

  it("rejects empty structures, unknown settings and relative executables", async () => {
    await expect(renderStructurePng(base({ structure: { bytes: new Uint8Array(), format: "pdb" } }))).rejects.toMatchObject({ code: "PNG_INVALID_REQUEST" });
    const b = base();
    await expect(renderStructurePng({ ...b, settings: { ...b.settings, background: "red" as never } })).rejects.toMatchObject({ code: "PNG_INVALID_REQUEST" });
    await expect(renderStructurePng(base({ browserExecutable: "chrome" }))).rejects.toMatchObject({ code: "PNG_INVALID_REQUEST" });
  });

  it("is cancelled before any browser work when the signal is already aborted", async () => {
    await expect(renderStructurePng(base({ signal: AbortSignal.abort() }))).rejects.toMatchObject({ code: "PNG_CANCELLED" });
  });

  it("reports a structured launch error for a missing browser, never a download", async () => {
    if (!existsSync(path.resolve(import.meta.dirname, "../dist/assets/png.js"))) return; // renderer not built in this checkout
    const renderer = loadRendererBundle(path.resolve(import.meta.dirname, "../dist/assets"));
    await expect(renderStructurePng(base({ renderer }))).rejects.toMatchObject({ code: "PNG_BROWSER_LAUNCH_FAILED" });
  });
});

describe("renderer bundle", () => {
  it("loads only when its recorded digest matches", () => {
    const dir = path.resolve(import.meta.dirname, "../dist/assets");
    if (!existsSync(path.join(dir, "png.js"))) return;
    const bundle = loadRendererBundle(dir);
    expect(bundle.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(bundle.js).toContain("__moldeskPng");
    const copy = mkdtempSync(path.join(os.tmpdir(), "moldesk-renderer-"));
    try {
      for (const name of ["bundle.json", "viewer.js", "viewer.css"]) writeFileSync(path.join(copy, name), readFileSync(path.join(dir, name)));
      writeFileSync(path.join(copy, "png.js"), "tampered");
      expect(() => loadRendererBundle(copy)).toThrow(/renderer/i);
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });
});
