import { createHash } from "node:crypto";
import fs from "node:fs";

export interface HashedFile {
  readonly path: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

/** Hash one regular file at its canonical path (symlinks resolved first). */
export function hashRegularFile(file: string): HashedFile {
  const canonical = fs.realpathSync(file);
  const stat = fs.statSync(canonical);
  if (!stat.isFile()) throw new Error(`${canonical} is not a regular file`);
  return { path: canonical, sha256: createHash("sha256").update(fs.readFileSync(canonical)).digest("hex"), sizeBytes: stat.size };
}
