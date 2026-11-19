import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getMoldeskPaths } from "@moldesk/runtime";
import { installFakeModel } from "../testSupport/operation-fixture.js";
import { runModelOperation } from "./run-model.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const sha = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const PDB = "HEADER    TEST\nATOM      1  N   MET A   1      11.104  13.207   2.070  1.00 20.00           N\nEND\n";

function setup() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "moldesk-rm-comp-")));
  dirs.push(home);
  const paths = getMoldeskPaths({ MOLDESK_HOME: home });
  installFakeModel(paths, "diffdock");
  const root = path.join(home, "package");
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "protein.pdb"), PDB);
  const jobPath = path.join(root, "job.json");
  fs.writeFileSync(jobPath, JSON.stringify({ proteinPath: "protein.pdb", ligand: { smiles: "CCO" } }));
  const input = { path: jobPath, root, sha256: sha(jobPath), sizeBytes: fs.statSync(jobPath).size };
  const companion = {
    id: "protein",
    declaredSourcePath: "protein.pdb",
    path: path.join(root, "protein.pdb"),
    root,
    sha256: sha(path.join(root, "protein.pdb")),
    sizeBytes: Buffer.byteLength(PDB),
  };
  return { paths, input, companion, home };
}

describe("runModelOperation companion guard", () => {
  it("refuses a companion outside the input's managed root", async () => {
    const { paths, input, companion, home } = setup();
    const elsewhere = path.join(home, "elsewhere.pdb");
    fs.writeFileSync(elsewhere, PDB);
    await expect(
      runModelOperation("moldesk/model/diffdock@1", input, {
        paths,
        companionInputs: [{ ...companion, path: elsewhere }],
      }),
    ).rejects.toMatchObject({ code: "INVALID_OPERATION_INPUT" });
  });

  it("cannot suppress a required companion with an empty set", async () => {
    const { paths, input } = setup();
    await expect(
      runModelOperation("moldesk/model/diffdock@1", input, { paths, companionInputs: [] }),
    ).rejects.toMatchObject({ code: "OPERATION_INPUT_CHANGED" });
  });

  it("maps a tampered managed companion to OPERATION_INPUT_CHANGED", async () => {
    const { paths, input, companion } = setup();
    fs.appendFileSync(companion.path, "REMARK tampered\n");
    await expect(
      runModelOperation("moldesk/model/diffdock@1", input, { paths, companionInputs: [companion] }),
    ).rejects.toMatchObject({ code: "OPERATION_INPUT_CHANGED" });
  });
});
