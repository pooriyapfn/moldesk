import type {
  ModelAdapterDefinition,
  ModelOperationContract,
  OperationOutputCollection,
} from "@moldesk/adapters";
import { validateModelOperationMetadata } from "@moldesk/adapters";
import type { ModelManifestV1 } from "@moldesk/registry";
import { MoldeskError } from "../errors.js";
import { cloneData, deepFreeze } from "./data.js";
import { validateOperationContract } from "./validation.js";

function invalid(identity: string, diagnostics: readonly string[]): never {
  throw new MoldeskError({
    code: "INVALID_OPERATION_CONTRACT",
    message: `Cannot assemble operation contract for ${identity}: ${diagnostics[0] ?? "invalid"}${diagnostics.length > 1 ? ` (+${diagnostics.length - 1} more)` : ""}`,
    remediation:
      "Fix the adapter's operation.ts metadata, the model manifest, or the adapter parameter descriptors so they agree, then rebuild.",
    details: { operation: identity, diagnostics: [...diagnostics] },
  });
}

/** Literal filename suffix of a glob's last segment (e.g. `.npz`), or undefined if it has none. */
function literalSuffix(glob: string): string | undefined {
  const segment = glob.slice(glob.lastIndexOf("/") + 1);
  const match = /\.[A-Za-z0-9_-]+$/.exec(segment);
  return match ? match[0].toLowerCase() : undefined;
}

/**
 * Assemble one model's contract from adapter semantic metadata, the adapter's own parameter
 * descriptors and the registry manifest. Metadata only: no adapter hook is invoked and no
 * installation, platform or default is consulted.
 */
export function createModelOperationContract(
  manifest: ModelManifestV1,
  adapter: ModelAdapterDefinition,
): ModelOperationContract {
  const identity = `model "${manifest.name}"`;
  const diagnostics: string[] = [];
  if (adapter.modelName !== manifest.name) {
    invalid(identity, [`adapter.modelName "${adapter.modelName}" does not match manifest name "${manifest.name}".`]);
  }
  const metadata = adapter.operation;
  if (metadata === undefined) invalid(identity, ["adapter has no operation metadata."]);
  const params = adapter.params ?? [];
  diagnostics.push(
    ...validateModelOperationMetadata(metadata, {
      modelName: manifest.name,
      params,
      hasDefaultResolver: typeof adapter.resolveParamDefaults === "function",
    }),
  );
  if (diagnostics.length > 0) invalid(identity, diagnostics);
  if (!manifest.runtimes.some((runtime) => runtime.kind === "python")) {
    invalid(identity, ["manifest declares no python runtime; the local-python contract cannot be emitted."]);
  }

  const metaById = new Map<string, (typeof metadata.outputs)[number]>();
  for (const output of metadata.outputs) {
    if (metaById.has(output.id)) diagnostics.push(`duplicate output metadata id "${output.id}".`);
    metaById.set(output.id, output);
  }
  const seenManifestIds = new Set<string>();
  const outputs: OperationOutputCollection[] = [];
  for (const spec of manifest.outputs) {
    if (seenManifestIds.has(spec.id)) {
      diagnostics.push(`duplicate manifest output id "${spec.id}".`);
      continue;
    }
    seenManifestIds.add(spec.id);
    const meta = metaById.get(spec.id);
    if (meta === undefined) {
      diagnostics.push(`manifest output "${spec.id}" has no semantic declaration in operation metadata.`);
      continue;
    }
    const suffix = literalSuffix(spec.glob);
    if (suffix !== undefined && !meta.formats.includes(suffix)) {
      diagnostics.push(`output "${spec.id}" glob "${spec.glob}" ends in "${suffix}", which is not in declared formats [${meta.formats.join(", ")}].`);
    }
    outputs.push({
      name: spec.id,
      value: { kind: "file", semantic: meta.semantic, formats: [...meta.formats] },
      minItems: spec.required ? 1 : 0,
      ...(meta.cardinality === "one" ? { maxItems: 1 } : {}),
      source: { kind: "model-output", id: spec.id, glob: spec.glob },
    });
  }
  for (const id of metaById.keys()) {
    if (!seenManifestIds.has(id)) diagnostics.push(`operation metadata declares output "${id}" that the manifest does not.`);
  }
  if (diagnostics.length > 0) invalid(identity, diagnostics);

  const randomNames = params.filter((param) => param.randomDefault === true).map((param) => param.name);
  const contract: ModelOperationContract = {
    schemaVersion: 1,
    id: metadata.id,
    summary: metadata.summary,
    kind: "model",
    model: {
      name: manifest.name,
      modelVersion: manifest.modelVersion,
      adapterVersion: manifest.adapterVersion,
    },
    execution: { backend: "local", runner: "runModel", runtime: "python" },
    requirements: { installation: "ready" },
    inputs: [
      {
        name: "input",
        value: { kind: "file", semantic: metadata.input.semantic, formats: [...manifest.input.formats] },
        required: manifest.input.required,
      },
    ],
    outputs,
    parameters: cloneData(params),
    parameterDefaults: {
      dynamic: [...metadata.dynamicDefaultParameters],
      random: randomNames,
      resolution: "execution-preflight",
      ...(metadata.parameterDefaultsByPlatform !== undefined
        ? { byPlatform: cloneData(metadata.parameterDefaultsByPlatform) }
        : {}),
    },
    companions: {
      discovery: typeof adapter.resolveCompanionInputs === "function" ? "adapter-hook" : "none",
      scope: "declared-only",
      snapshot: "primary-and-declared-companions",
      identity: "primary-and-declared-companion-sha256",
    },
    policies: cloneData(metadata.policies),
  };

  const assembled = validateOperationContract(contract);
  if (assembled.length > 0) invalid(identity, assembled);
  return deepFreeze(contract);
}
