import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { adapterCatalog, getAdapter, validateAdapterCatalog } from "./catalog.js";
import type { ModelAdapterDefinition } from "./index.js";

describe("adapterCatalog", () => {
  it("matches source model directories without a hard-coded name list", () => {
    const modelsDir = fileURLToPath(new URL("../../../models", import.meta.url));
    const manifestNames = fs
      .readdirSync(modelsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(modelsDir, entry.name, "manifest.yaml")))
      .map((entry) => entry.name)
      .sort();
    const adapterNames = Object.keys(adapterCatalog).sort();

    expect(adapterNames).toEqual(manifestNames);
    for (const [name, adapter] of Object.entries(adapterCatalog)) expect(adapter.modelName).toBe(name);
  });

  it("has unique model names", () => {
    const names = Object.keys(adapterCatalog);
    expect(new Set(names).size).toBe(names.length);
  });

  it("rejects an available manifest without a compiled adapter", () => {
    const errors = validateAdapterCatalog([{ name: "missing-model", status: "available" }], {});
    expect(errors).toEqual([expect.stringContaining("missing-model")]);
  });

  it("makes installable adapters fail verification when files are absent", async () => {
    const context = { manifestName: "proteinmpnn", modelDir: "/model", assetsDir: "/assets" };
    const adapter = getAdapter("proteinmpnn");
    expect(adapter).toBeDefined();
    await expect(adapter!.verifyInstallation(context)).resolves.toMatchObject({ passed: false });
  });

  it("supplies valid, unique native operation metadata for every compiled adapter", () => {
    const ids = Object.values(adapterCatalog).map((adapter) => adapter.operation?.id);
    expect(ids.every((id) => typeof id === "string")).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort()).toEqual([
      "moldesk/model/bindcraft2@1",
      "moldesk/model/boltz@1",
      "moldesk/model/diffdock@1",
      "moldesk/model/ligandmpnn@1",
      "moldesk/model/opendde@1",
      "moldesk/model/proteinmpnn@1",
      "moldesk/model/rfd4-proteina@1",
    ]);
    const manifests = Object.keys(adapterCatalog).map((name) => ({ name, status: "available" as const }));
    expect(validateAdapterCatalog(manifests)).toEqual([]);
  });

  it("flags injected adapters with missing or inconsistent operation metadata, including beta ones", () => {
    const base = adapterCatalog.proteinmpnn!;
    const noMetadata = { ...base, modelName: "beta-model", operation: undefined } as ModelAdapterDefinition;
    const inconsistent = {
      ...base,
      modelName: "dyn-model",
      operation: { ...base.operation!, id: "moldesk/model/dyn-model@1", dynamicDefaultParameters: ["batch_size"] },
    } as ModelAdapterDefinition;
    const errors = validateAdapterCatalog(
      [
        { name: "beta-model", status: "beta" as never },
        { name: "dyn-model", status: "available" },
      ],
      { "beta-model": noMetadata, "dyn-model": inconsistent },
    );
    expect(errors.join("\n")).toContain('Adapter "beta-model" has no operation metadata');
    expect(errors.join("\n")).toContain("no resolveParamDefaults hook");
    expect([...errors].sort()).toEqual(errors);
  });

  it("keeps executable runtime hooks optional and validates declared ones at build time", () => {
    for (const [name, adapter] of Object.entries(adapterCatalog)) {
      if (name !== "boltz") expect(adapter.operationRuntime).toBeUndefined();
    }
    const manifests = Object.keys(adapterCatalog).map((name) => ({ name, status: "available" as const }));
    expect(validateAdapterCatalog(manifests)).toEqual([]);
    const broken = { ...adapterCatalog["proteinmpnn"]!, operationRuntime: { presets: [{ id: "bad" }] } } as unknown as ModelAdapterDefinition;
    expect(validateAdapterCatalog(manifests, { ...adapterCatalog, proteinmpnn: broken }).join("\n")).toMatch(/operation runtime/);
  });
});
