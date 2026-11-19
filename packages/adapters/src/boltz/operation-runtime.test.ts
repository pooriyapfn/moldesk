import fs from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { validateModelOperationRuntime } from "../operation-runtime.js";
import { boltzAdapter } from "./index.js";
import { boltzOperationRuntime, buildBoltzMonomerInput } from "./operation-runtime.js";

describe("boltz operation runtime", () => {
  const [preset] = boltzOperationRuntime.presets!;

  it("declares exactly the legacy compatibility preset", () => {
    expect(boltzOperationRuntime.presets).toHaveLength(1);
    expect(preset).toMatchObject({
      id: "moldesk/boltz@1",
      inputs: [{ name: "sequence", value: { kind: "value", semantic: "protein_sequence" }, required: true }],
      parameters: { diffusion_samples: "1" },
      projections: [{ name: "structure", collection: "structures", format: ".cif" }],
    });
    expect(validateModelOperationRuntime(boltzAdapter)).toEqual([]);
  });

  it("prepares one chain A with an empty MSA in protein.yaml", async () => {
    const prepared = await preset!.prepareInput({ sequence: " acd " });
    expect(prepared.fileName).toBe("protein.yaml");
    expect(prepared.contents).toBe(
      `${JSON.stringify({ version: 1, sequences: [{ protein: { id: "A", sequence: "ACD", msa: "empty" } }] }, null, 2)}\n`,
    );
    expect(buildBoltzMonomerInput("ACD")).toEqual({
      version: 1,
      sequences: [{ protein: { id: "A", sequence: "ACD", msa: "empty" } }],
    });
  });

  it("rejects invalid sequences with the shared error", async () => {
    for (const value of ["", "AXC", "A".repeat(4097), 5, undefined]) {
      await expect(Promise.resolve().then(() => preset!.prepareInput({ sequence: value as never }))).rejects.toMatchObject({
        code: "INVALID_PROTEIN_SEQUENCE",
      });
    }
  });

  it("performs no filesystem access while preparing", async () => {
    const spies = ["writeFileSync", "readFileSync", "mkdirSync", "existsSync"].map((name) =>
      vi.spyOn(fs, name as "writeFileSync").mockImplementation(() => {
        throw new Error("filesystem must not be touched");
      }),
    );
    try {
      await expect(Promise.resolve(preset!.prepareInput({ sequence: "ACD" }))).resolves.toMatchObject({ fileName: "protein.yaml" });
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
  });
});
