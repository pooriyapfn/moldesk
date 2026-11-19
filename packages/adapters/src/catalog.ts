import type { ModelAdapterDefinition } from "./index.js";
import type { ModelManifestV1 } from "@moldesk/registry";
import { validateModelOperationMetadata } from "./operation-contract.js";
import { validateModelOperationRuntime } from "./operation-runtime.js";
import { proteinmpnnAdapter } from "./proteinmpnn/index.js";
import { ligandmpnnAdapter } from "./ligandmpnn/index.js";
import { boltzAdapter } from "./boltz/index.js";
import { diffdockAdapter } from "./diffdock/index.js";
import { openddeAdapter } from "./opendde/index.js";
import { bindcraft2Adapter } from "./bindcraft2/index.js";
import { rfd4ProteinaAdapter } from "./rfd4-proteina/index.js";

export const adapterCatalog: Record<string, ModelAdapterDefinition> = {
  bindcraft2: bindcraft2Adapter,
  proteinmpnn: proteinmpnnAdapter,
  ligandmpnn: ligandmpnnAdapter,
  boltz: boltzAdapter,
  diffdock: diffdockAdapter,
  opendde: openddeAdapter,
  "rfd4-proteina": rfd4ProteinaAdapter,
};

export function getAdapter(modelName: string): ModelAdapterDefinition | undefined {
  return adapterCatalog[modelName];
}

export function hasAdapter(modelName: string): boolean {
  return modelName in adapterCatalog;
}

export function validateAdapterCatalog(
  manifests: ReadonlyArray<Pick<ModelManifestV1, "name" | "status">>,
  catalog: Record<string, ModelAdapterDefinition> = adapterCatalog,
): string[] {
  const manifestsByName = new Map(manifests.map((manifest) => [manifest.name, manifest]));
  const errors: string[] = [];

  for (const manifest of manifests) {
    if (manifest.status === "available" && !Object.hasOwn(catalog, manifest.name)) {
      errors.push(`Available model "${manifest.name}" has no compiled adapter registration.`);
    }
  }
  for (const [name, adapter] of Object.entries(catalog)) {
    if (!manifestsByName.has(name)) errors.push(`Adapter "${name}" has no registry manifest.`);
    if (adapter.modelName !== name) {
      errors.push(`Adapter catalog key "${name}" does not match adapter.modelName "${adapter.modelName}".`);
    }
    if (adapter.operation === undefined) {
      errors.push(`Adapter "${name}" has no operation metadata; add operation.ts and set adapter.operation.`);
    } else {
      errors.push(
        ...validateModelOperationMetadata(adapter.operation, {
          modelName: adapter.modelName,
          params: adapter.params ?? [],
          hasDefaultResolver: typeof adapter.resolveParamDefaults === "function",
        }),
      );
    }
    if (adapter.operationRuntime !== undefined) errors.push(...validateModelOperationRuntime(adapter));
  }

  return errors.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
