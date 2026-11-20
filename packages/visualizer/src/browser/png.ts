// Dedicated rendering entry for PNG export. It exposes a narrow page API on `window.__moldeskPng`
// (init / render / dispose) over the same Viewer/Mol* bridge and offline plugin spec as the report
// viewer. It has no UI, no report shell and no network: bytes and scene data arrive as arguments.
import { Viewer, type LoadedResource, type RepresentationKind } from "./molstar";
import type { MolecularFormat, Scene, SceneComponent } from "../contract";

export interface PngRenderRequest {
  format: MolecularFormat;
  /** The structure file text, embedded by the caller. */
  text: string;
  components: SceneComponent[];
  representation: RepresentationKind;
  showLigands: boolean;
  showWater: boolean;
  width: number;
  height: number;
  background: "white" | "black" | "transparent";
}

export interface PngRenderResponse {
  dataUri: string;
  width: number;
  height: number;
}

export interface MoldeskPngApi {
  init(): Promise<void>;
  render(request: PngRenderRequest): Promise<PngRenderResponse>;
  dispose(): void;
}

declare global {
  interface Window {
    __moldeskPng?: MoldeskPngApi;
  }
}

const PREVIEW_LONG_SIDE = 900;
let viewer: Viewer | undefined;

function fail(code: string, message: string): never {
  const error = new Error(message);
  error.name = code;
  throw error;
}

const api: MoldeskPngApi = {
  async init() {
    const root = document.getElementById("root");
    if (!root) fail("PNG_RENDER_FAILED", "The render container is missing.");
    viewer = await Viewer.create(root);
    if (!viewer.canvas) fail("PNG_WEBGL_UNAVAILABLE", "WebGL is not available in this browser, so a molecular image cannot be rendered.");
  },

  async render(request) {
    if (!viewer) fail("PNG_RENDER_FAILED", "The renderer was not initialized.");
    const root = document.getElementById("root") as HTMLElement;
    // Fit the preview canvas to the requested aspect so the camera frames the structure for the output shape.
    const scale = PREVIEW_LONG_SIDE / Math.max(request.width, request.height);
    root.style.width = `${Math.max(64, Math.round(request.width * scale))}px`;
    root.style.height = `${Math.max(64, Math.round(request.height * scale))}px`;
    viewer.handleResize();

    const scene: Scene = {
      id: "png",
      title: "png",
      structures: [{ id: "structure-1", resourceId: "structure" }],
      components: request.components,
    };
    const resources = new Map<string, LoadedResource>([
      ["structure", { format: request.format, bytes: new TextEncoder().encode(request.text) }],
    ]);
    await viewer.loadScene(scene, resources, {
      representation: request.representation,
      showLigands: request.showLigands,
      showWater: request.showWater,
    });
    viewer.setBackground(request.background === "black" ? "#000000" : "#ffffff");
    viewer.resetCamera();
    await viewer.settle();
    const dataUri = await viewer.renderPng({ width: request.width, height: request.height, transparent: request.background === "transparent" });
    if (!dataUri.startsWith("data:image/png;base64,")) fail("PNG_RENDER_FAILED", "Mol* did not return a PNG.");
    return { dataUri, width: request.width, height: request.height };
  },

  dispose() {
    viewer?.dispose();
    viewer = undefined;
  },
};

window.__moldeskPng = api;
