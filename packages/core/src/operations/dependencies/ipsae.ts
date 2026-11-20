/** ipSAE dependency: the receipt-verified Python environment, pinned script and validation scripts. */
import fs from "node:fs";
import path from "node:path";
import { MoldeskError } from "../../errors.js";
import { IPSAE_REVISION, requireIpsae } from "../../tools/ipsae.js";
import { createToolDependencyResolver, makeToolDependencyIdentity, toolDependencyMissing } from "../tool-dependencies.js";
import { hashRegularFile } from "./files.js";

export const IPSAE_DEPENDENCY_ID = "ipsae";

export const ipsaeDependency = createToolDependencyResolver(IPSAE_DEPENDENCY_ID, async ({ paths }) => {
  try {
    const installation = await requireIpsae(paths);
    // requireIpsae has just verified every inventory hash; record them without installedAt.
    const files = Object.entries(installation.receipt.files)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([relative, sha256]) => ({
        path: relative,
        sha256,
        sizeBytes: fs.statSync(path.join(installation.dir, relative)).size,
      }));
    const python = hashRegularFile(installation.executable);
    files.push({ path: ".python-executable", sha256: python.sha256, sizeBytes: python.sizeBytes });
    return {
      identity: makeToolDependencyIdentity({ id: IPSAE_DEPENDENCY_ID, kind: "managed-tool", version: IPSAE_REVISION, files }),
      handle: {
        executable: installation.executable,
        source: installation.source,
        dir: installation.dir,
        revision: installation.receipt.revision,
        sourceSha256: installation.receipt.sourceSha256,
      },
    };
  } catch (error) {
    if (error instanceof MoldeskError) {
      throw toolDependencyMissing(IPSAE_DEPENDENCY_ID, error.message, error.remediation ?? "Run `moldesk install ipsae`.", { cause: error.code });
    }
    throw error;
  }
});
