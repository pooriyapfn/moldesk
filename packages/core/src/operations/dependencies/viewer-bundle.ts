/** Viewer bundle dependency: the digest-verified Mol* report assets of @moldesk/visualizer. */
import { loadBundle, loadRendererBundle, type RendererBundle, type ViewerBundle } from "@moldesk/visualizer";
import { createToolDependencyResolver, makeToolDependencyIdentity, toolDependencyMissing } from "../tool-dependencies.js";

export const VIEWER_BUNDLE_DEPENDENCY_ID = "viewer-bundle";

export const viewerBundleDependency = createToolDependencyResolver(VIEWER_BUNDLE_DEPENDENCY_ID, async () => {
  let bundle: ReturnType<typeof loadBundle>;
  try {
    bundle = loadBundle();
  } catch (error) {
    throw toolDependencyMissing(
      VIEWER_BUNDLE_DEPENDENCY_ID,
      error instanceof Error ? error.message : "The viewer bundle could not be loaded.",
      'Reinstall MoleculeDesk with "npm install -g @moldesk/cli".',
    );
  }
  const { metadata } = bundle;
  // The PNG renderer is optional: reports never need it, and a build without it simply omits it.
  let renderer: RendererBundle | undefined;
  if (metadata.renderer !== undefined) {
    try {
      renderer = loadRendererBundle();
    } catch (error) {
      throw toolDependencyMissing(
        VIEWER_BUNDLE_DEPENDENCY_ID,
        error instanceof Error ? error.message : "The PNG renderer could not be loaded.",
        'Reinstall MoleculeDesk with "npm install -g @moldesk/cli".',
      );
    }
  }
  const files = [
    { path: "viewer.css", sha256: metadata.assets["viewer.css"], sizeBytes: Buffer.byteLength(bundle.css) },
    { path: "viewer.js", sha256: metadata.assets["viewer.js"], sizeBytes: Buffer.byteLength(bundle.js) },
    { path: `bundle:${metadata.bundleSha256}`, sha256: metadata.bundleSha256, sizeBytes: 0 },
    ...(renderer ? [{ path: "png.js", sha256: renderer.sha256, sizeBytes: Buffer.byteLength(renderer.js) }] : []),
  ];
  return {
    identity: makeToolDependencyIdentity({
      id: VIEWER_BUNDLE_DEPENDENCY_ID,
      kind: "bundle",
      version: `${metadata.viewerVersion}+molstar-${metadata.molstarVersion}+template-${metadata.templateVersion}`,
      files,
    }),
    handle: { ...bundle, renderer } satisfies ViewerBundle & { renderer: RendererBundle | undefined },
  };
});
