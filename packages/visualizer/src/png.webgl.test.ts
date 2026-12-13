/**
 * Negative path: a browser WITHOUT WebGL. This is a fixture-backed test (the browser driver is
 * replaced by a recording fake whose page reports the renderer's own "no WebGL" failure); it never
 * launches Chrome and never disables WebGL anywhere. The real-browser acceptance stays in
 * `scripts/png-smoke.mjs` and the Chrome-gated tests, which render with WebGL enabled.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RendererBundle } from "./bundle.js";

const calls: string[] = [];
const state = { evaluateError: undefined as Error | undefined };

vi.mock("playwright-core", () => {
  const page = {
    on: () => undefined,
    setContent: async () => {
      calls.push("setContent");
    },
    evaluate: async (fn: unknown) => {
      if (typeof fn === "string") {
        calls.push("dispose");
        return undefined;
      }
      calls.push("evaluate");
      if (state.evaluateError) throw state.evaluateError;
      return { dataUri: "data:image/png;base64,AAAA" };
    },
  };
  const context = {
    route: async () => undefined,
    on: () => undefined,
    newPage: async () => page,
    close: async () => {
      calls.push("context.close");
    },
  };
  const browser = {
    newContext: async () => context,
    version: () => "Fake/0",
    close: async () => {
      calls.push("browser.close");
    },
  };
  return { chromium: { launch: async () => (calls.push("launch"), browser) } };
});

const { PngRenderError, renderStructurePng } = await import("./png.js");

const renderer: RendererBundle = {
  metadata: { molstarVersion: "0.0.0" } as RendererBundle["metadata"],
  js: "/* fixture */",
  css: "",
  sha256: "0".repeat(64),
};
const request = () => ({
  structure: { bytes: new Uint8Array(readFileSync(path.resolve(import.meta.dirname, "../test/fixtures/1CRN.pdb"))), format: "pdb" as const },
  components: [],
  settings: { width: 256, height: 256, representation: "cartoon" as const, background: "white" as const, showLigands: true, showWater: false },
  browserExecutable: "/fixture/chrome",
  renderer,
});

beforeEach(() => {
  calls.length = 0;
  state.evaluateError = undefined;
});

describe("renderStructurePng when WebGL is unavailable (fixture-backed, no real browser)", () => {
  it.each([
    ["the page glue's own failure", "PNG_WEBGL_UNAVAILABLE: WebGL is not available in this browser, so a molecular image cannot be rendered."],
    ["a Mol* context creation error", "Error: WebGL unsupported in this browser, use a different browser"],
  ])("fails with a structured PNG_WEBGL_UNAVAILABLE for %s, cleans up and publishes nothing", async (_name, message) => {
    state.evaluateError = new Error(message);
    const outcome = await renderStructurePng(request()).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    expect("value" in outcome).toBe(false); // no image bytes are ever returned
    const error = (outcome as { error: InstanceType<typeof PngRenderError> }).error;
    expect(error).toBeInstanceOf(PngRenderError);
    expect(error.code).toBe("PNG_WEBGL_UNAVAILABLE");
    expect(error.message).toMatch(/WebGL is not available/);
    // The renderer was disposed and both the context and the browser were closed, in that order.
    expect(calls).toEqual(["launch", "setContent", "evaluate", "dispose", "context.close", "browser.close"]);
  });

  it("does not report other renderer failures as missing WebGL", async () => {
    state.evaluateError = new Error("the structure has no atoms");
    await expect(renderStructurePng(request())).rejects.toMatchObject({ code: "PNG_RENDER_FAILED" });
    expect(calls.slice(-2)).toEqual(["context.close", "browser.close"]);
  });
});
