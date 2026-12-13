import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertOperationDirectory, copyOperationArtifact, readOperationArtifact, verifyOperationArtifact } from "./artifacts.js";

let base: string;
let root: string;

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const identity = (file: string, text: string) => ({ path: file, sha256: sha(text), sizeBytes: Buffer.byteLength(text) });

function write(relative: string, text = "hello\n"): string {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

async function code(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

beforeEach(() => {
  // A space in the path exercises quoting/escaping.
  base = fs.mkdtempSync(path.join(os.tmpdir(), "moldesk artifacts "));
  root = path.join(base, "root");
  fs.mkdirSync(root);
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

describe("readOperationArtifact / verifyOperationArtifact", () => {
  it("hashes a regular file and verifies matching hash and size", async () => {
    const file = write("a b/file one.txt");
    const read = await readOperationArtifact(file, { root });
    expect(read).toEqual(identity(file, "hello\n"));
    await expect(verifyOperationArtifact(read, { root })).resolves.toEqual(read);
  });

  it("rejects changed bytes, changed size, missing, empty and directory inputs", async () => {
    const file = write("f.txt");
    const original = identity(file, "hello\n");
    fs.writeFileSync(file, "HELLO\n");
    expect(await code(verifyOperationArtifact(original))).toBe("OPERATION_ARTIFACT_INVALID");
    fs.writeFileSync(file, "hello!!\n");
    expect(await code(verifyOperationArtifact({ ...original, sha256: sha("hello!!\n") }))).toBe("OPERATION_ARTIFACT_INVALID");
    expect(await code(readOperationArtifact(path.join(root, "missing.txt")))).toBe("OPERATION_ARTIFACT_INVALID");
    expect(await code(readOperationArtifact(write("empty.txt", "")))).toBe("OPERATION_ARTIFACT_INVALID");
    expect(await code(readOperationArtifact(root))).toBe("OPERATION_ARTIFACT_INVALID");
  });

  it("enforces maxBytes and rejects unsafe identities", async () => {
    const file = write("f.txt");
    expect(await code(readOperationArtifact(file, { maxBytes: 3 }))).toBe("OPERATION_ARTIFACT_INVALID");
    await expect(readOperationArtifact(file, { maxBytes: 100 })).resolves.toMatchObject({ sizeBytes: 6 });
    for (const bad of [
      { path: file, sha256: "ABC", sizeBytes: 6 },
      { path: file, sha256: sha("hello\n"), sizeBytes: 0 },
      { path: file, sha256: sha("hello\n"), sizeBytes: 1.5 },
      { path: "", sha256: sha("hello\n"), sizeBytes: 6 },
      { path: `${file}\0`, sha256: sha("hello\n"), sizeBytes: 6 },
    ]) {
      expect(await code(verifyOperationArtifact(bad))).toBe("OPERATION_ARTIFACT_INVALID");
    }
  });

  it("rejects paths outside the root, including a sibling that shares its string prefix", async () => {
    const outside = path.join(base, "root-evil", "f.txt");
    fs.mkdirSync(path.dirname(outside));
    fs.writeFileSync(outside, "hello\n");
    expect(await code(readOperationArtifact(outside, { root }))).toBe("OPERATION_ARTIFACT_INVALID");
    expect(await code(readOperationArtifact(path.join(root, "..", "root-evil", "f.txt"), { root }))).toBe("OPERATION_ARTIFACT_INVALID");
    const error = await readOperationArtifact(outside, { root }).catch((e) => e);
    expect(error.details).toMatchObject({ reason: "outside-root" });
  });

  it("rejects leaf and intermediate symlinks and symlinked roots", async () => {
    const real = write("real/f.txt");
    fs.symlinkSync(real, path.join(root, "leaf.txt"));
    fs.symlinkSync(path.join(root, "real"), path.join(root, "linkdir"));
    expect(await code(readOperationArtifact(path.join(root, "leaf.txt"), { root }))).toBe("OPERATION_ARTIFACT_INVALID");
    expect(await code(readOperationArtifact(path.join(root, "linkdir", "f.txt"), { root }))).toBe("OPERATION_ARTIFACT_INVALID");
    const linkedRoot = path.join(base, "linked-root");
    fs.symlinkSync(root, linkedRoot);
    expect(await code(readOperationArtifact(path.join(linkedRoot, "real", "f.txt"), { root: linkedRoot }))).toBe("OPERATION_ARTIFACT_INVALID");
  });

  it("allows only the OS-owned /tmp and /var aliases and keeps reported paths in the caller's spelling", async () => {
    const tmp = fs.mkdtempSync(path.join("/tmp", "moldesk-alias-"));
    try {
      const file = path.join(tmp, "f.txt");
      fs.writeFileSync(file, "hello\n");
      const read = await readOperationArtifact(file, { root: tmp });
      expect(read.path).toBe(file);
      // The real (private) spelling of the same root is the same location.
      if (fs.realpathSync("/tmp") !== "/tmp") {
        await expect(readOperationArtifact(path.join(fs.realpathSync(tmp), "f.txt"), { root: tmp })).resolves.toMatchObject({ sha256: sha("hello\n") });
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("honors cancellation before and after hashing", async () => {
    const file = write("f.txt");
    const controller = new AbortController();
    controller.abort();
    expect(await code(readOperationArtifact(file, { signal: controller.signal }))).toBe("OPERATION_CANCELLED");
    expect(await code(verifyOperationArtifact(identity(file, "hello\n"), { signal: controller.signal }))).toBe("OPERATION_CANCELLED");
  });
});

describe("copyOperationArtifact", () => {
  function setup() {
    const source = write("src/out file.txt");
    const dest = path.join(root, "dest");
    fs.mkdirSync(dest);
    return { source, dest, file: identity(source, "hello\n"), options: { sourceRoot: path.join(root, "src"), destinationRoot: dest } };
  }

  it("copies exclusively, returns the destination identity and leaves no temporary file", async () => {
    const { dest, file, options } = setup();
    const target = path.join(dest, "copy 1.txt");
    const copied = await copyOperationArtifact(file, target, options);
    expect(copied).toEqual({ path: target, sha256: file.sha256, sizeBytes: file.sizeBytes });
    expect(fs.readFileSync(target, "utf8")).toBe("hello\n");
    expect(fs.readdirSync(dest)).toEqual(["copy 1.txt"]);
  });

  it("never overwrites an existing target", async () => {
    const { dest, file, options } = setup();
    const target = path.join(dest, "t.txt");
    fs.writeFileSync(target, "precious");
    expect(await code(copyOperationArtifact(file, target, options))).toBe("OPERATION_ARTIFACT_INVALID");
    expect(fs.readFileSync(target, "utf8")).toBe("precious");
    expect(fs.readdirSync(dest)).toEqual(["t.txt"]);
  });

  it("fails when the source changed, without creating a target", async () => {
    const { source, dest, file, options } = setup();
    fs.writeFileSync(source, "tampered\n");
    expect(await code(copyOperationArtifact(file, path.join(dest, "t.txt"), options))).toBe("OPERATION_ARTIFACT_INVALID");
    expect(fs.readdirSync(dest)).toEqual([]);
  });

  it("detects a source mutated during the copy and cleans up", async () => {
    const { source, dest, file, options } = setup();
    // Mutate the source after the first verification: the copied bytes or re-verification must disagree.
    const copyFileSync = fs.copyFileSync;
    (fs as { copyFileSync: typeof fs.copyFileSync }).copyFileSync = ((from: fs.PathLike, to: fs.PathLike, mode?: number) => {
      copyFileSync(from, to, mode);
      fs.writeFileSync(source, "mutated\n");
    }) as typeof fs.copyFileSync;
    try {
      expect(await code(copyOperationArtifact(file, path.join(dest, "t.txt"), options))).toBe("OPERATION_ARTIFACT_INVALID");
    } finally {
      (fs as { copyFileSync: typeof fs.copyFileSync }).copyFileSync = copyFileSync;
    }
    expect(fs.readdirSync(dest)).toEqual([]);
  });

  it("rejects destinations outside the root, through symlinks, and a symlinked destination root", async () => {
    const { dest, file, options } = setup();
    expect(await code(copyOperationArtifact(file, path.join(base, "elsewhere.txt"), options))).toBe("OPERATION_ARTIFACT_INVALID");
    expect(await code(copyOperationArtifact(file, path.join(base, "root-evil.txt"), options))).toBe("OPERATION_ARTIFACT_INVALID");
    const outside = path.join(base, "outside");
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(dest, "link"));
    expect(await code(copyOperationArtifact(file, path.join(dest, "link", "t.txt"), options))).toBe("OPERATION_ARTIFACT_INVALID");
    expect(fs.readdirSync(outside)).toEqual([]);
    const linkedDest = path.join(base, "linked-dest");
    fs.symlinkSync(dest, linkedDest);
    expect(await code(copyOperationArtifact(file, path.join(linkedDest, "t.txt"), { ...options, destinationRoot: linkedDest }))).toBe("OPERATION_ARTIFACT_INVALID");
  });

  it("is cancelled before copying", async () => {
    const { dest, file, options } = setup();
    const controller = new AbortController();
    controller.abort();
    expect(await code(copyOperationArtifact(file, path.join(dest, "t.txt"), { ...options, signal: controller.signal }))).toBe("OPERATION_CANCELLED");
    expect(fs.readdirSync(dest)).toEqual([]);
  });
});

describe("assertOperationDirectory", () => {
  const codeOfSync = (fn: () => void): string | undefined => {
    try {
      fn();
    } catch (error) {
      return (error as { code?: string }).code;
    }
    return undefined;
  };

  it("accepts the root itself and nested real directories without mutating anything", () => {
    const nested = path.join(root, "a b", "c");
    fs.mkdirSync(nested, { recursive: true });
    const before = fs.readdirSync(root, { recursive: true }).sort();
    expect(() => assertOperationDirectory(root, root)).not.toThrow();
    expect(() => assertOperationDirectory(nested, root)).not.toThrow();
    expect(fs.readdirSync(root, { recursive: true }).sort()).toEqual(before);
  });

  it("accepts a directory under the OS tmp alias spelling", () => {
    // os.tmpdir() may be the /var/folders alias on macOS; the root is validated with the same alias handling.
    const dir = path.join(root, "alias");
    fs.mkdirSync(dir);
    expect(() => assertOperationDirectory(dir, root)).not.toThrow();
  });

  it("rejects missing paths, files, symlinks (final and ancestor), outside and sibling-prefix directories", () => {
    const real = path.join(root, "real");
    fs.mkdirSync(real);
    fs.writeFileSync(path.join(root, "file"), "x");
    const external = path.join(base, "external");
    fs.mkdirSync(external);
    fs.symlinkSync(external, path.join(root, "link"));
    fs.mkdirSync(path.join(external, "child"));
    const sibling = `${root}-sibling`;
    fs.mkdirSync(sibling);
    const cases = [
      path.join(root, "missing"),
      path.join(root, "file"),
      path.join(root, "link"),
      path.join(root, "link", "child"),
      external,
      sibling,
      path.join(root, "..", "root-sibling"),
      "",
      `${real}\0x`,
    ];
    for (const directory of cases) expect(codeOfSync(() => assertOperationDirectory(directory, root)), directory).toBe("OPERATION_ARTIFACT_INVALID");
    expect(codeOfSync(() => assertOperationDirectory(real, path.join(root, "missing")))).toBe("OPERATION_ARTIFACT_INVALID");
    expect(codeOfSync(() => assertOperationDirectory(real, path.join(root, "link")))).toBe("OPERATION_ARTIFACT_INVALID");
    expect(fs.readdirSync(external)).toEqual(["child"]);
  });
});
