// Node-side PNG export of a structure through the existing Mol* renderer, in a locally installed
// Chrome/Chromium driven by playwright-core. The browser page is about:blank populated with trusted
// inline bundled code and structured data. Nothing is downloaded, no URL is navigated to, and the
// browser is closed on every path. playwright-core is imported only when rendering is requested.
import { createRequire } from "node:module";
import { inflateSync } from "node:zlib";
import type { MolecularFormat, SceneComponent } from "./contract.js";
import { loadRendererBundle, sha256Hex, type RendererBundle } from "./bundle.js";

export type PngRepresentation = "cartoon" | "sticks" | "surface";
export type PngBackground = "white" | "black" | "transparent";

export const MAX_PNG_PIXELS = 16_777_216;
const MIN_DIMENSION = 128;
const MAX_DIMENSION = 4096;
const MAX_PNG_BYTES = 128 * 1024 * 1024;
const MAX_STRUCTURE_BYTES = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export class PngRenderError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "PngRenderError";
  }
}

export interface RenderStructurePngOptions {
  structure: { bytes: Uint8Array; format: MolecularFormat };
  /** Scene components for the structure (ids reference `structure-1`). */
  components: SceneComponent[];
  settings: {
    width: number;
    height: number;
    representation: PngRepresentation;
    background: PngBackground;
    showLigands: boolean;
    showWater: boolean;
  };
  /** Absolute path of the verified local Chrome/Chromium executable. Never downloaded or searched for. */
  browserExecutable: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Test seam: a pre-verified renderer bundle (defaults to the installed one). */
  renderer?: RendererBundle;
}

export interface RenderStructurePngResult {
  png: Buffer;
  width: number;
  height: number;
  sha256: string;
  browserVersion: string;
  playwrightVersion: string;
  molstarVersion: string;
  rendererSha256: string;
  /** Request URLs the page tried to reach (always empty on success; any attempt is an error). */
  blockedRequests: string[];
}

function invalid(message: string): never {
  throw new PngRenderError("PNG_INVALID_REQUEST", message);
}

function checkRequest(options: RenderStructurePngOptions): void {
  const { width, height } = options.settings;
  for (const [name, value] of [["width", width], ["height", height]] as const) {
    if (!Number.isInteger(value) || value < MIN_DIMENSION || value > MAX_DIMENSION) {
      invalid(`${name} must be an integer from ${MIN_DIMENSION} to ${MAX_DIMENSION}.`);
    }
  }
  if (width * height > MAX_PNG_PIXELS) invalid(`width x height must not exceed ${MAX_PNG_PIXELS} pixels.`);
  if (!["cartoon", "sticks", "surface"].includes(options.settings.representation)) invalid("Unknown representation.");
  if (!["white", "black", "transparent"].includes(options.settings.background)) invalid("Unknown background.");
  if (options.structure.bytes.length === 0 || options.structure.bytes.length > MAX_STRUCTURE_BYTES) {
    invalid("The structure must be non-empty and at most 64 MiB.");
  }
  if (!["pdb", "mmcif"].includes(options.structure.format)) invalid("Unsupported structure format.");
  if (typeof options.browserExecutable !== "string" || !options.browserExecutable.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(options.browserExecutable)) {
    invalid("The browser executable must be an absolute path.");
  }
}

/** Validates the PNG signature, IHDR dimensions and a sane byte size. Returns the IHDR facts. */
export function validatePngBytes(png: Uint8Array, width: number, height: number): { width: number; height: number; colorType: number; bitDepth: number } {
  const buffer = Buffer.from(png.buffer, png.byteOffset, png.byteLength);
  if (buffer.length < 33 || buffer.length > MAX_PNG_BYTES) throw new PngRenderError("PNG_INVALID_OUTPUT", "The rendered image has an invalid size.");
  if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) throw new PngRenderError("PNG_INVALID_OUTPUT", "The rendered image is not a PNG.");
  if (buffer.readUInt32BE(8) !== 13 || buffer.subarray(12, 16).toString("latin1") !== "IHDR") {
    throw new PngRenderError("PNG_INVALID_OUTPUT", "The rendered PNG has no IHDR chunk.");
  }
  const actual = { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20), bitDepth: buffer[24]!, colorType: buffer[25]! };
  if (actual.width !== width || actual.height !== height) {
    throw new PngRenderError("PNG_INVALID_OUTPUT", `The rendered PNG is ${actual.width}x${actual.height}, not ${width}x${height}.`);
  }
  return actual;
}

/** Decode an 8-bit RGB/RGBA non-interlaced PNG to raw rows of pixels (test and diagnostic helper). */
export function decodePngPixels(png: Uint8Array): { width: number; height: number; channels: number; data: Buffer } {
  const buffer = Buffer.from(png.buffer, png.byteOffset, png.byteLength);
  const header = validatePngBytes(buffer, buffer.readUInt32BE(16), buffer.readUInt32BE(20));
  if (header.bitDepth !== 8 || (header.colorType !== 6 && header.colorType !== 2)) {
    throw new PngRenderError("PNG_INVALID_OUTPUT", "Only 8-bit RGB/RGBA PNGs can be inspected.");
  }
  const channels = header.colorType === 6 ? 4 : 3;
  const parts: Buffer[] = [];
  for (let offset = 8; offset < buffer.length; ) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.subarray(offset + 4, offset + 8).toString("latin1");
    if (type === "IDAT") parts.push(buffer.subarray(offset + 8, offset + 8 + length));
    offset += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(parts));
  const stride = header.width * channels;
  const out = Buffer.alloc(stride * header.height);
  for (let y = 0; y < header.height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? out[y * stride + x - channels]! : 0;
      const b = y > 0 ? out[(y - 1) * stride + x]! : 0;
      const c = x >= channels && y > 0 ? out[(y - 1) * stride + x - channels]! : 0;
      let value = row[x]!;
      if (filter === 1) value += a;
      else if (filter === 2) value += b;
      else if (filter === 3) value += Math.floor((a + b) / 2);
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        value += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[y * stride + x] = value & 0xff;
    }
  }
  return { width: header.width, height: header.height, channels, data: out };
}

function pageHtml(renderer: RendererBundle, css: string): string {
  const csp = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; worker-src blob:; connect-src data: blob:";
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><style>${css}\nhtml,body{margin:0;background:transparent}#root{position:relative;width:800px;height:600px}</style></head><body><div id="root"></div><script>${renderer.js}</script></body></html>`;
}

/** Render one structure to PNG bytes using the real Mol* renderer. Closes everything on every path. */
export async function renderStructurePng(options: RenderStructurePngOptions): Promise<RenderStructurePngResult> {
  checkRequest(options);
  if (options.signal?.aborted) throw new PngRenderError("PNG_CANCELLED", "PNG export was cancelled.");
  const renderer = options.renderer ?? loadRendererBundle();
  const { width, height } = options.settings;
  const require = createRequire(import.meta.url);
  let playwrightVersion = "unknown";
  let chromium: typeof import("playwright-core").chromium;
  try {
    ({ chromium } = await import("playwright-core"));
    playwrightVersion = (require("playwright-core/package.json") as { version: string }).version;
  } catch (error) {
    throw new PngRenderError("PNG_BROWSER_DRIVER_MISSING", `playwright-core could not be loaded: ${error instanceof Error ? error.message : String(error)}`);
  }

  let browser: import("playwright-core").Browser | undefined;
  let context: import("playwright-core").BrowserContext | undefined;
  let page: import("playwright-core").Page | undefined;
  const blocked: string[] = [];
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const guard = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new PngRenderError("PNG_TIMEOUT", "PNG export timed out.")), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    onAbort = () => reject(new PngRenderError("PNG_CANCELLED", "PNG export was cancelled."));
    options.signal?.addEventListener("abort", onAbort, { once: true });
  });
  guard.catch(() => undefined);

  const work = (async (): Promise<RenderStructurePngResult> => {
    try {
      // Sandbox retained; software WebGL via SwiftShader as in the report smoke harness. WebGL is never disabled.
      browser = await chromium.launch({
        executablePath: options.browserExecutable,
        headless: true,
        args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist", "--enable-webgl"],
      });
    } catch (error) {
      throw new PngRenderError("PNG_BROWSER_LAUNCH_FAILED", `The browser could not be launched: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
    }
    context = await browser.newContext({ deviceScaleFactor: 1, serviceWorkers: "block", acceptDownloads: false, viewport: { width: 1024, height: 768 } });
    const allowed = (url: string) => url.startsWith("data:") || url.startsWith("blob:") || url === "about:blank";
    await context.route("**/*", (route) => {
      const url = route.request().url();
      if (allowed(url)) return route.continue();
      blocked.push(url);
      return route.abort("blockedbyclient");
    });
    context.on("request", (request) => {
      if (!allowed(request.url()) && !blocked.includes(request.url())) blocked.push(request.url());
    });
    page = await context.newPage();
    page.on("popup", (popup) => {
      blocked.push("popup");
      void popup.close().catch(() => undefined);
    });
    page.on("websocket", (socket) => blocked.push(socket.url()));
    page.on("download", (download) => {
      blocked.push("download");
      void download.cancel().catch(() => undefined);
    });
    await page.setContent(pageHtml(renderer, renderer.css), { waitUntil: "load" });
    const text = new TextDecoder("utf-8", { fatal: true }).decode(options.structure.bytes);
    const request = {
      format: options.structure.format,
      text,
      components: options.components,
      representation: options.settings.representation,
      showLigands: options.settings.showLigands,
      showWater: options.settings.showWater,
      width,
      height,
      background: options.settings.background,
    };
    let response: { dataUri: string };
    try {
      type PageApi = { __moldeskPng: { init(): Promise<void>; render(r: unknown): Promise<{ dataUri: string }>; dispose(): void } };
      await page.evaluate(() => (globalThis as unknown as PageApi).__moldeskPng.init());
      response = await page.evaluate((r) => (globalThis as unknown as PageApi).__moldeskPng.render(r), request);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/PNG_WEBGL_UNAVAILABLE/.test(message) || /WebGL/i.test(message)) throw new PngRenderError("PNG_WEBGL_UNAVAILABLE", "WebGL is not available in this browser, so a molecular image cannot be rendered.");
      throw new PngRenderError("PNG_RENDER_FAILED", `The renderer failed: ${message.split("\n")[0]}`);
    }
    if (blocked.length > 0) throw new PngRenderError("PNG_NETWORK_ATTEMPT", "The renderer attempted network access, which is not allowed.", { requests: blocked.slice(0, 10) });
    const png = Buffer.from(response.dataUri.slice("data:image/png;base64,".length), "base64");
    validatePngBytes(png, width, height);
    const browserVersion = browser.version();
    return {
      png,
      width,
      height,
      sha256: sha256Hex(png),
      browserVersion,
      playwrightVersion,
      molstarVersion: renderer.metadata.molstarVersion,
      rendererSha256: renderer.sha256,
      blockedRequests: [],
    };
  })();
  work.catch(() => undefined);

  try {
    return await Promise.race([work, guard]);
  } finally {
    clearTimeout(timer);
    if (onAbort) options.signal?.removeEventListener("abort", onAbort);
    try {
      await page?.evaluate("window.__moldeskPng && window.__moldeskPng.dispose()").catch(() => undefined);
    } catch {
      // page may already be closed
    }
    await context?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
  }
}
