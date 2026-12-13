import type { ModelAdapterDefinition } from "@moldesk/adapters";
import { adapterCatalog } from "@moldesk/adapters";
import { listAvailableModels } from "@moldesk/registry";
import { describe, expect, it, vi } from "vitest";
import { createOperationRegistry } from "../operations/registry.js";
import {
  WORKFLOW_OPERATION_IDS,
  createWorkflowOperationCatalog,
  defaultWorkflowOperationCatalog,
  workflowOperationCatalog,
} from "./operations.js";

describe("workflow operation catalog", () => {
  it("lists three legacy entries first, then the registered tools and seven native models, sorted", () => {
    const ids = workflowOperationCatalog().map((entry) => entry.uses);
    expect(ids.slice(0, 3)).toEqual([...WORKFLOW_OPERATION_IDS]);
    const native = ids.slice(3);
    expect(native.filter((id) => id.startsWith("moldesk/model/"))).toHaveLength(7);
    expect(native.filter((id) => !id.startsWith("moldesk/model/"))).toHaveLength(20);
    expect(native).toEqual([...native].sort());
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).not.toContain("moldesk/model/boltz@2");
  });

  it("scopes versions: CPU tools both, legacy Boltz alias v1alpha1 only, natives v1alpha2 only", () => {
    const catalog = defaultWorkflowOperationCatalog();
    expect(catalog.resolve("moldesk/import-structure@1", "moldesk.ai/v1alpha2")).toBeDefined();
    expect(catalog.resolve("moldesk/boltz@1", "moldesk.ai/v1alpha1")?.mode).toBe("preset");
    expect(catalog.resolve("moldesk/boltz@1", "moldesk.ai/v1alpha2")).toBeUndefined();
    expect(catalog.resolve("moldesk/model/proteinmpnn@1", "moldesk.ai/v1alpha1")).toBeUndefined();
    expect(catalog.resolve("moldesk/model/proteinmpnn@1", "moldesk.ai/v1alpha2")?.mode).toBe("native-model");
    expect(catalog.resolve("moldesk/nope@1")).toBeUndefined();
  });

  it("derives native metadata from the contract and fingerprints the preset binding", () => {
    const catalog = defaultWorkflowOperationCatalog();
    const mpnn = catalog.resolve("moldesk/model/proteinmpnn@1")!;
    expect(mpnn.contract.kind).toBe("model");
    expect(mpnn.ports["moldesk.ai/v1alpha2"]!.inputs.map((p) => p.name)).toEqual(["input"]);
    const preset = catalog.resolve("moldesk/boltz@1")!.preset!;
    expect(preset.fixedParameters).toEqual({ diffusion_samples: "1" });
    expect(preset.bindingFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(catalog.list())).not.toContain("prepareInput");
  });

  it("legacy ports keep historical tokens", () => {
    const boltz = defaultWorkflowOperationCatalog().resolve("moldesk/boltz@1")!.ports["moldesk.ai/v1alpha1"]!;
    expect(boltz.inputs[0]!.legacyType).toBe("protein_sequence");
    expect(boltz.outputs[0]!.legacyType).toBe("protein_structure");
  });

  it("uses only the injected registry and adapters, never a global fallback, and runs no hook", () => {
    const manifests = listAvailableModels().filter((m) => m.name === "proteinmpnn");
    const adapters = { proteinmpnn: adapterCatalog["proteinmpnn"]! } as Record<string, ModelAdapterDefinition>;
    const spy = vi.spyOn(adapters.proteinmpnn!, "validateInput");
    const registry = createOperationRegistry({ manifests, adapters });
    const catalog = createWorkflowOperationCatalog({ registry, adapters });
    expect(catalog.list().map((e) => e.uses)).toContain("moldesk/import-structure@1");
    expect(catalog.resolve("moldesk/boltz@1")).toBeUndefined();
    expect(catalog.resolve("moldesk/model/boltz@1")).toBeUndefined();
    expect(spy).not.toHaveBeenCalled();
  });
});
