import type { ModelAdapterDefinition, ModelOperationMetadata } from "@moldesk/adapters";
import { MODEL_OPERATION_POLICIES, adapterCatalog } from "@moldesk/adapters";
import { listAvailableModels } from "@moldesk/registry";
import type { ModelManifestV1 } from "@moldesk/registry";

export const manifests = (): ModelManifestV1[] => listAvailableModels();
export const manifestFor = (name: string): ModelManifestV1 => manifests().find((m) => m.name === name)!;
export const adapterFor = (name: string): ModelAdapterDefinition => adapterCatalog[name]!;

const boom = (name: string) => () => {
  throw new Error(`hook ${name} must not be invoked`);
};

/** An adapter whose every hook throws, to prove contract creation never executes adapter code. */
export function throwingAdapter(
  name: string,
  operation: ModelOperationMetadata,
  extras: Partial<ModelAdapterDefinition> = {},
): ModelAdapterDefinition {
  return {
    modelName: name,
    params: [{ name: "level", type: "number", integer: true, min: 1, max: 9, default: 3 }],
    operation,
    validateInput: boom("validateInput"),
    installPlan: boom("installPlan"),
    command: boom("command"),
    collectOutputs: boom("collectOutputs"),
    verifyInstallation: boom("verifyInstallation"),
    ...extras,
  } as ModelAdapterDefinition;
}

export function syntheticMetadata(name: string): ModelOperationMetadata {
  return {
    schemaVersion: 1,
    id: `moldesk/model/${name}@1`,
    summary: "Run the synthetic model.",
    input: { name: "input", semantic: "model_input" },
    outputs: [
      { id: "report", semantic: "json", formats: [".json"], cardinality: "one" },
      { id: "models", semantic: "structure", formats: [".cif"], cardinality: "many" },
    ],
    dynamicDefaultParameters: [],
    policies: MODEL_OPERATION_POLICIES,
  };
}

/** A valid synthetic manifest cloned from a real one so it satisfies the registry schema. */
export function syntheticManifest(name: string): ModelManifestV1 {
  const manifest = structuredClone(manifestFor("proteinmpnn"));
  manifest.name = name;
  manifest.outputs = [
    { id: "report", glob: "report.json", required: true },
    { id: "models", glob: "models/*.cif", required: false },
  ];
  return manifest;
}
