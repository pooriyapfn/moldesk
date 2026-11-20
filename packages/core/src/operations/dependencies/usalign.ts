/** US-align dependency: the receipt-verified managed executable. Read-only; never compiles or runs it. */
import { MoldeskError } from "../../errors.js";
import { requireUsalign, USALIGN_VERSION } from "../../tools/usalign.js";
import { createToolDependencyResolver, makeToolDependencyIdentity, toolDependencyMissing } from "../tool-dependencies.js";
import { hashRegularFile } from "./files.js";

export const USALIGN_DEPENDENCY_ID = "usalign";

export const usalignDependency = createToolDependencyResolver(USALIGN_DEPENDENCY_ID, async ({ paths }) => {
  try {
    const installation = requireUsalign(paths);
    const file = hashRegularFile(installation.executable);
    return {
      identity: makeToolDependencyIdentity({
        id: USALIGN_DEPENDENCY_ID,
        kind: "managed-tool",
        version: `${USALIGN_VERSION}+${installation.receipt.commit}`,
        files: [file],
      }),
      handle: { executable: file.path, version: installation.version },
    };
  } catch (error) {
    if (error instanceof MoldeskError) {
      throw toolDependencyMissing(USALIGN_DEPENDENCY_ID, error.message, error.remediation ?? "Run `moldesk install usalign`.", { cause: error.code });
    }
    throw error;
  }
});
