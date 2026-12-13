/**
 * Chromium dependency: an existing local Chrome/Chromium executable. Candidates are an explicit
 * trusted API option, MOLDESK_CHROMIUM_PATH (absolute), then fixed system locations. Never downloads,
 * searches PATH, launches the browser, or accepts a path from workflow parameters.
 */
import fs from "node:fs";
import path from "node:path";
import { createToolDependencyResolver, makeToolDependencyIdentity, toolDependencyMissing } from "../tool-dependencies.js";
import { hashRegularFile } from "./files.js";

export const CHROMIUM_DEPENDENCY_ID = "chromium";
export const CHROMIUM_PATH_OPTION = "chromiumPath";
export const CHROMIUM_PATH_ENV = "MOLDESK_CHROMIUM_PATH";

const SYSTEM_CANDIDATES: Readonly<Record<string, readonly string[]>> = {
  darwin: ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"],
  linux: ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"],
};

function isExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function candidates(options: Readonly<Record<string, unknown>> | undefined): string[] {
  const explicit = options?.[CHROMIUM_PATH_OPTION];
  if (typeof explicit === "string" && explicit !== "") return [explicit];
  const env = process.env[CHROMIUM_PATH_ENV];
  if (env) return [env];
  return [...(SYSTEM_CANDIDATES[process.platform] ?? [])];
}

export const chromiumDependency = createToolDependencyResolver(CHROMIUM_DEPENDENCY_ID, async ({ options }) => {
  const list = candidates(options);
  const missing = () =>
    toolDependencyMissing(
      CHROMIUM_DEPENDENCY_ID,
      "No local Chrome or Chromium executable was found.",
      `Install Google Chrome or Chromium, or set ${CHROMIUM_PATH_ENV} to its absolute executable path. MoleculeDesk never downloads a browser.`,
      { searched: list },
    );
  const found = list.find((candidate) => path.isAbsolute(candidate) && isExecutable(candidate));
  if (!found) throw missing();
  const file = hashRegularFile(found);
  return {
    identity: makeToolDependencyIdentity({ id: CHROMIUM_DEPENDENCY_ID, kind: "browser", version: "unreported", files: [file] }),
    handle: { executable: file.path },
  };
});
