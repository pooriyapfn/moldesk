// Real-browser acceptance for PNG export. Drives the locally installed Chrome/Chromium through the
// same renderStructurePng the CLI and workflow tool use. Never downloads a browser.
// Exit codes: 0 pass, 1 fail, 2 skipped (no browser) -- a skip is NOT verification.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PngRenderError, renderStructurePng } from "../dist/index.js";
import { decodePngPixels } from "../dist/png.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, "../test/fixtures");
const CANDIDATES = [
  process.env.MOLDESK_CHROMIUM_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter(Boolean);
const executable = CANDIDATES.find((c) => path.isAbsolute(c) && existsSync(c));
if (!executable) {
  console.log("SKIPPED: no local Chrome/Chromium found (set MOLDESK_CHROMIUM_PATH). A skip is not verification.");
  process.exit(2);
}

const failures = [];
const check = (ok, message) => {
  console.log(`${ok ? "  ok  " : " FAIL "} ${message}`);
  if (!ok) failures.push(message);
};

const base = (id, name, format) => ({
  structure: { bytes: new Uint8Array(readFileSync(path.join(fixtures, name))), format },
  components: [
    { id: "base", structureId: "structure-1", selection: { kind: "all" }, label: "Structure", representation: "cartoon" },
  ],
  settings: { width: 400, height: 300, representation: "cartoon", background: "white", showLigands: true, showWater: false },
  browserExecutable: executable,
  timeoutMs: 120_000,
});

function stats(image) {
  const { width, height, channels, data } = image;
  const at = (x, y) => Array.from(data.subarray((y * width + x) * channels, (y * width + x) * channels + channels));
  const corners = [at(1, 1), at(width - 2, 1), at(1, height - 2), at(width - 2, height - 2)];
  const bg = corners[0];
  let different = 0;
  for (let i = 0; i < data.length; i += channels) {
    if (Math.abs(data[i] - bg[0]) + Math.abs(data[i + 1] - bg[1]) + Math.abs(data[i + 2] - bg[2]) > 24 || (channels === 4 && data[i + 3] !== bg[3])) different++;
  }
  return { corners, molecularFraction: different / (width * height) };
}

try {
  for (const [name, format] of [["1CRN.pdb", "pdb"], ["1CRN.cif", "mmcif"]]) {
    const result = await renderStructurePng(base("a", name, format));
    const image = decodePngPixels(result.png);
    check(image.width === 400 && image.height === 300, `${name}: exact 400x300 output`);
    const s = stats(image);
    check(s.molecularFraction > 0.01 && s.molecularFraction < 0.95, `${name}: nonuniform molecular pixels (${(s.molecularFraction * 100).toFixed(1)}% differ from background)`);
    check(s.corners.every((c) => c[0] > 245 && c[1] > 245 && c[2] > 245), `${name}: white background corners`);
    check(result.blockedRequests.length === 0, `${name}: no network attempts`);
    console.log(`        browser ${result.browserVersion}, playwright ${result.playwrightVersion}, Mol* ${result.molstarVersion}, renderer ${result.rendererSha256.slice(0, 12)}, ${result.png.length} bytes`);
  }

  const black = decodePngPixels((await renderStructurePng({ ...base("b", "1CRN.pdb", "pdb"), settings: { ...base("b", "1CRN.pdb", "pdb").settings, background: "black" } })).png);
  check(stats(black).corners.every((c) => c[0] < 10 && c[1] < 10 && c[2] < 10), "black background corners");

  const transparent = decodePngPixels((await renderStructurePng({ ...base("c", "1CRN.pdb", "pdb"), settings: { ...base("c", "1CRN.pdb", "pdb").settings, background: "transparent" } })).png);
  check(transparent.channels === 4 && stats(transparent).corners.every((c) => c[3] === 0), "transparent background has real alpha");

  const sticks = await renderStructurePng({ ...base("d", "1CRN.pdb", "pdb"), settings: { ...base("d", "1CRN.pdb", "pdb").settings, representation: "sticks" } });
  check(decodePngPixels(sticks.png).width === 400, "sticks representation renders");

  const controller = new AbortController();
  const pending = renderStructurePng({ ...base("e", "1CRN.pdb", "pdb"), signal: controller.signal });
  setTimeout(() => controller.abort(), 300);
  await pending.then(
    () => check(false, "abort: expected cancellation"),
    (error) => check(error instanceof PngRenderError && error.code === "PNG_CANCELLED", "abort stops rendering with PNG_CANCELLED"),
  );

  await renderStructurePng({ ...base("f", "1CRN.pdb", "pdb"), settings: { ...base("f", "1CRN.pdb", "pdb").settings, width: 64 } }).then(
    () => check(false, "tiny width must be rejected"),
    (error) => check(error.code === "PNG_INVALID_REQUEST", "geometry out of bounds is rejected"),
  );
} catch (error) {
  check(false, `unexpected failure: ${error instanceof Error ? `${error.name} ${error.code ?? ""}: ${error.message}` : String(error)}`);
}
console.log(failures.length ? `\n${failures.length} PNG check(s) FAILED` : "\nAll PNG checks passed");
process.exit(failures.length ? 1 : 0);
