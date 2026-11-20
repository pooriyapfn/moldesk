import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getMoldeskPaths } from "@moldesk/runtime";
import { chromiumDependency, CHROMIUM_PATH_ENV, CHROMIUM_PATH_OPTION } from "./dependencies/chromium.js";
import { usalignDependency } from "./dependencies/usalign.js";
import { ipsaeDependency } from "./dependencies/ipsae.js";
import { viewerBundleDependency } from "./dependencies/viewer-bundle.js";
import { createToolDependencyResolver, makeToolDependencyIdentity } from "./tool-dependencies.js";

const dirs: string[] = [];
afterEach(() => {
  delete process.env[CHROMIUM_PATH_ENV];
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function temp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "moldesk-dep-"));
  dirs.push(dir);
  return dir;
}
function emptyPaths() {
  const home = temp();
  return { ...getMoldeskPaths(), tools: path.join(home, "tools") };
}

describe("dependency resolvers", () => {
  it("createToolDependencyResolver.verify detects any identity change", async () => {
    let version = "1";
    const resolver = createToolDependencyResolver("x", async () => ({
      identity: makeToolDependencyIdentity({ id: "x", kind: "bundle", version, files: [] }),
      handle: null,
    }));
    const ctx = { paths: getMoldeskPaths() };
    const first = await resolver.resolve(ctx);
    await expect(resolver.verify(first.identity, ctx)).resolves.toBeDefined();
    version = "2";
    await expect(resolver.verify(first.identity, ctx)).rejects.toMatchObject({ code: "TOOL_DEPENDENCY_CHANGED" });
  });

  it("usalign and ipsae report a structured missing dependency, never installing", async () => {
    const paths = emptyPaths();
    await expect(usalignDependency.resolve({ paths })).rejects.toMatchObject({ code: "TOOL_DEPENDENCY_MISSING" });
    await expect(ipsaeDependency.resolve({ paths })).rejects.toMatchObject({ code: "TOOL_DEPENDENCY_MISSING" });
    expect(fs.existsSync(paths.tools)).toBe(false);
  });

  it("chromium binds the hash of an explicit executable and ignores PATH and parameters", async () => {
    const dir = temp();
    const exe = path.join(dir, "chrome");
    fs.writeFileSync(exe, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const resolved = await chromiumDependency.resolve({ paths: getMoldeskPaths(), options: { [CHROMIUM_PATH_OPTION]: exe } });
    expect(resolved.identity.version).toBe("unreported");
    expect(resolved.identity.files[0]!.path).toBe(fs.realpathSync(exe));
    fs.writeFileSync(exe, "#!/bin/sh\nexit 1\n");
    await expect(chromiumDependency.verify(resolved.identity, { paths: getMoldeskPaths(), options: { [CHROMIUM_PATH_OPTION]: exe } })).rejects.toMatchObject({
      code: "TOOL_DEPENDENCY_CHANGED",
    });
  });

  it("chromium honours MOLDESK_CHROMIUM_PATH and rejects relative or missing paths", async () => {
    process.env[CHROMIUM_PATH_ENV] = "relative/chrome";
    await expect(chromiumDependency.resolve({ paths: getMoldeskPaths() })).rejects.toMatchObject({ code: "TOOL_DEPENDENCY_MISSING" });
    process.env[CHROMIUM_PATH_ENV] = path.join(temp(), "nope");
    await expect(chromiumDependency.resolve({ paths: getMoldeskPaths() })).rejects.toMatchObject({ code: "TOOL_DEPENDENCY_MISSING" });
  });

  it("viewer-bundle identity is stable and covers the bundle assets", async () => {
    let resolved;
    try {
      resolved = await viewerBundleDependency.resolve({ paths: getMoldeskPaths() });
    } catch (error) {
      expect((error as { code: string }).code).toBe("TOOL_DEPENDENCY_MISSING"); // bundle not built in this checkout
      return;
    }
    const again = await viewerBundleDependency.resolve({ paths: getMoldeskPaths() });
    expect(again.identity.fingerprint).toBe(resolved.identity.fingerprint);
    expect(resolved.identity.files.map((f) => f.path)).toContain("viewer.js");
  });
});
