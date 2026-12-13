// Node APIs. Never loads the browser bundle as code; it is only read as text.
export * from "./contract.js";
export {
  BundleError,
  loadBundle,
  loadRendererBundle,
  sha256Hex,
  type BundleMetadata,
  type RendererBundle,
  type ViewerBundle,
} from "./bundle.js";
export {
  MAX_PNG_PIXELS,
  PngRenderError,
  decodePngPixels,
  renderStructurePng,
  validatePngBytes,
  type PngBackground,
  type PngRepresentation,
  type RenderStructurePngOptions,
  type RenderStructurePngResult,
} from "./png.js";
export {
  buildEnvelope,
  createReport,
  decodeEnvelope,
  extractEnvelope,
  renderHtml,
  ReportFormatError,
  type ReportEnvelopeV1,
  type ReportInput,
} from "./report.js";
export { exportReport, PublishError, writeFileExclusive, type ExportedReport } from "./export.js";
export { applyUpdate, planUpdate, type UpdatePlan, type UpdateResult, type UpdateStatus } from "./update.js";
