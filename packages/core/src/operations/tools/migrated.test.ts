import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getMoldeskPaths } from "@moldesk/runtime";
import { runToolOperation } from "../run-tool.js";
import { tempDir, writeManaged } from "../tool-testkit.js";

const PDB = path.resolve(import.meta.dirname, "../../../../visualizer/test/fixtures/1CRN.pdb");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("migrated tools run through the generic runner", () => {
  it("import-structure copies the verified structure; structure-analysis@1 keeps the legacy envelope", async () => {
    const root = tempDir();
    dirs.push(root);
    const file = writeManaged(path.join(root, "in"), "1CRN.pdb", fs.readFileSync(PDB, "utf8"));
    const paths = getMoldeskPaths();
    const imported = await runToolOperation("moldesk/import-structure@1", { file }, { workspace: { root, directory: path.join(root, "a1") }, paths });
    const structure = imported.outputs["structure"]![0]!;
    expect(structure.format).toBe(".pdb");
    expect(structure.sha256).toBe(file.sha256);
    const analysed = await runToolOperation(
      "moldesk/structure-analysis@1",
      { structure: { path: structure.path, root, sha256: structure.sha256, sizeBytes: structure.sizeBytes } },
      { workspace: { root, directory: path.join(root, "a2") }, paths },
    );
    const envelope = JSON.parse(fs.readFileSync(analysed.outputs["report"]![0]!.path, "utf8")) as { kind: string };
    expect(envelope.kind).toBe("moldesk.analysis");
  });

  it("import-structure rejects a structure without protein", async () => {
    const root = tempDir();
    dirs.push(root);
    const file = writeManaged(path.join(root, "in"), "x.pdb", "HETATM    1  O   HOH A   1       0.000   0.000   0.000  1.00  0.00           O\nEND\n");
    await expect(
      runToolOperation("moldesk/import-structure@1", { file }, { workspace: { root, directory: path.join(root, "a1") }, paths: getMoldeskPaths() }),
    ).rejects.toMatchObject({ code: expect.stringMatching(/^(TOOL_EXECUTION_FAILED|INVALID_TOOL_INPUT)$/) });
  });
});
