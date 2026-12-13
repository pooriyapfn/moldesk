import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertSafeRelativePath, createToolWorkspace, ensureToolDirectory } from "./tool-workspace.js";
import { tempDir, writeManaged } from "./tool-testkit.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function root(): string {
  const dir = tempDir();
  dirs.push(dir);
  return dir;
}

describe("tool workspace confinement", () => {
  it("rejects unsafe relative paths", () => {
    for (const bad of ["", "/abs", "../x", "a/../b", "a//b", "a/./b", "a\\b"]) {
      expect(() => assertSafeRelativePath(bad), bad).toThrow();
    }
    expect(() => assertSafeRelativePath("out/a.txt")).not.toThrow();
  });

  it("writes exclusively and refuses overwrites", async () => {
    const base = root();
    const ws = createToolWorkspace({ root: base, inputs: new Map() });
    await ws.writeFile("out/a.txt", "one");
    expect(fs.readFileSync(path.join(base, "out/a.txt"), "utf8")).toBe("one");
    await expect(ws.writeFile("out/a.txt", "two")).rejects.toThrow(/already exists/);
  });

  it("refuses to write through a symlinked directory, even inside the root", async () => {
    const base = root();
    fs.mkdirSync(path.join(base, "real"));
    fs.symlinkSync(path.join(base, "real"), path.join(base, "link"));
    const ws = createToolWorkspace({ root: base, inputs: new Map() });
    await expect(ws.writeFile("link/a.txt", "x")).rejects.toThrow();
    expect(fs.existsSync(path.join(base, "real/a.txt"))).toBe(false);
  });

  it("refuses to write through a symlink pointing outside", async () => {
    const base = root();
    const outside = root();
    fs.symlinkSync(outside, path.join(base, "escape"));
    const ws = createToolWorkspace({ root: base, inputs: new Map() });
    await expect(ws.writeFile("escape/a.txt", "x")).rejects.toThrow();
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it("refuses a file symlink at the destination", async () => {
    const base = root();
    const outside = root();
    fs.symlinkSync(path.join(outside, "target.txt"), path.join(base, "a.txt"));
    const ws = createToolWorkspace({ root: base, inputs: new Map() });
    await expect(ws.writeFile("a.txt", "x")).rejects.toThrow();
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it("copies a verified input and rejects an unknown port", async () => {
    const base = root();
    const inputRoot = root();
    const input = writeManaged(inputRoot, "in.txt", "hello");
    const ws = createToolWorkspace({ root: base, inputs: new Map([["data", { ...input }]]) });
    await ws.copyInput("data", "work/in.txt");
    expect(fs.readFileSync(path.join(base, "work/in.txt"), "utf8")).toBe("hello");
    await expect(ws.copyInput("nope", "work/x.txt")).rejects.toThrow(/No bound file input/);
  });

  it("ensureToolDirectory rejects targets outside the root", () => {
    const base = root();
    expect(() => ensureToolDirectory(base, path.join(base, "..", "elsewhere"))).toThrow();
  });
});
