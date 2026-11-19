import { getAdapter, type ModelOperationContract, type ParamDescriptor } from "@moldesk/adapters";
import { getMoldeskPaths, getSystemReport, type MoldeskPaths, type SystemReport } from "@moldesk/runtime";
import { listAvailableModels, type ModelManifestV1, type PlatformId, type RuntimeKind, type RuntimeSpec } from "@moldesk/registry";
import { evaluateCompatibility, shortReason, type CompatibilityResult } from "../compatibility.js";
import { MoldeskError } from "../errors.js";
import { listInstalledModels } from "../install-state.js";
import { createModelOperationContract } from "../operations/model-contracts.js";
import { ENVELOPE_SCHEMA_VERSION, type AnalysisEnvelope } from "../schemas/envelope.js";
import { VERSION } from "../version.js";
import { WORKFLOW_API_VERSION_V1ALPHA2 } from "../workflows/versions.js";

type Value = string | number | boolean;

export interface ModelParameter {
  name: string;
  type: ParamDescriptor["type"];
  required: boolean;
  /** Static default. Some models choose a default per platform instead; see `defaultsByPlatform`. */
  default?: Value;
  /** Defaults the adapter picks for the platform a runtime was installed for (e.g. Boltz's `accelerator`). */
  defaultsByPlatform?: Record<string, Value>;
  min?: number;
  max?: number;
  /** Number parameters only: fractions are rejected. */
  integer?: boolean;
  enum?: Array<string | number>;
  description?: string;
  /** The value is drawn at random for every run; no fixed or platform default is shown. */
  randomDefault?: boolean;
  /** How the default is decided: `static` (none/fixed), `execution-preflight` (hook decides per run). */
  defaultResolution?: "static" | "execution-preflight";
}

export interface ModelDescription {
  name: string;
  displayName: string;
  modelVersion: string;
  adapterVersion: string;
  description: string;
  category: string;
  status: ModelManifestV1["status"];
  license?: string;
  homepage?: string;
  source?: { repository: string; revision: string };
  capabilities: { category: string; installable: boolean; installed: boolean; cloud: boolean };
  input: { formats: string[]; required: boolean };
  outputs: Array<{ id: string; glob: string; required: boolean }>;
  /** Exactly the `--param` names `moldesk run` accepts. */
  parameters: ModelParameter[];
  runtimes: Array<Record<string, unknown>>;
  hardware: ModelManifestV1["hardware"];
  assets: Array<{ id: string; url: string; sizeBytes?: number; license?: string; source?: string }>;
  /** Verdict for the machine this ran on, from the same logic as `moldesk list` and `moldesk install`. */
  compatibility: CompatibilityResult;
  verdict: string;
  cloud:
    | { available: false }
    | { available: true; provider: "runpod"; platform: string; minVramGb: number; minRamGb: number; gpuAllowList?: string[]; ephemeralDiskGb: number; volumeGb: number; cpuAssetPreparation: boolean };
  adapterVerification?: { lastVerifiedAt: string; platforms: string[]; notes?: string };
  /** The serializable shared operation contract; omitted for planned or adapter-less models. */
  operation?: ModelOperationContract;
  /** Workflow API versions that accept this model's contract ID. */
  workflowApiVersions?: string[];
}

export interface DescribeOptions {
  /** Test seam: a machine profile; defaults to probing this machine. */
  report?: SystemReport;
  /** Only judge this runtime, like `moldesk list --runtime`. */
  requestedRuntime?: RuntimeKind;
  paths?: MoldeskPaths;
  modelsDir?: string;
}

const compact = <T extends Record<string, unknown>>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;

/** Platforms a manifest's runtimes are built for, used to show the adapter's per-platform defaults. */
function manifestPlatforms(manifest: ModelManifestV1): PlatformId[] {
  const fromRuntimes = manifest.runtimes.flatMap((r) => (r.kind === "python" ? (r.platforms ?? []) : []));
  return [...new Set(fromRuntimes.length > 0 ? fromRuntimes : (manifest.hardware.platforms ?? []))];
}

function describeParameters(manifest: ModelManifestV1, contract: ModelOperationContract | undefined): ModelParameter[] {
  const adapter = getAdapter(manifest.name);
  const params = contract?.parameters ?? adapter?.params ?? [];
  const platforms = new Set(manifestPlatforms(manifest));
  const table = contract?.parameterDefaults.byPlatform ?? {};
  const dynamic = new Set(contract?.parameterDefaults.dynamic ?? []);
  const perPlatform = new Map<string, Record<string, Value>>();
  // Manifest platform order keeps the existing human output stable.
  const ordered = platforms.size > 0 ? [...platforms] : (Object.keys(table) as PlatformId[]);
  for (const platform of ordered) {
    for (const [key, value] of Object.entries(table[platform] ?? {})) {
      perPlatform.set(key, { ...(perPlatform.get(key) ?? {}), [platform]: value });
    }
  }
  return params.map((p: ParamDescriptor) =>
    compact({
      name: p.name,
      type: p.type,
      required: p.required === true,
      default: p.default,
      defaultsByPlatform: p.randomDefault ? undefined : perPlatform.get(p.name),
      min: p.min,
      max: p.max,
      integer: p.integer,
      enum: p.enum,
      description: p.description,
      randomDefault: p.randomDefault ? true : undefined,
      defaultResolution: dynamic.has(p.name) ? ("execution-preflight" as const) : undefined,
    }),
  );
}

function describeRuntime(runtime: RuntimeSpec): Record<string, unknown> {
  if (runtime.kind === "docker") {
    return compact({ kind: runtime.kind, image: runtime.image, digest: runtime.digest, gpu: runtime.gpu, estimatedDownloadBytes: runtime.estimatedDownloadBytes, estimatedDiskBytes: runtime.estimatedDiskBytes });
  }
  return compact({
    kind: runtime.kind,
    platforms: runtime.platforms,
    python: runtime.python,
    installer: runtime.installer,
    nvidiaGpu: runtime.nvidiaGpu,
    cuda: runtime.cuda,
    minVramGb: runtime.minVramGb,
    estimatedDownloadBytes: runtime.estimatedDownloadBytes,
    estimatedDiskBytes: runtime.estimatedDiskBytes,
  });
}

/** One self-describing document for a model, as a `moldesk.model` envelope. */
export async function describeModel(name: string, options: DescribeOptions = {}): Promise<AnalysisEnvelope<ModelDescription>> {
  const manifest = listAvailableModels(options.modelsDir).find((m) => m.name === name);
  if (!manifest) {
    throw new MoldeskError({ code: "UNKNOWN_MODEL", message: `Unknown model "${name.slice(0, 80)}".`, remediation: "Run `moldesk list` to see the available models." });
  }
  const report = options.report ?? (await getSystemReport());
  const compatibility = evaluateCompatibility(manifest, report, { requestedRuntime: options.requestedRuntime });
  const installed = listInstalledModels(options.paths ?? getMoldeskPaths()).some((m) => m.model === manifest.name && m.status === "ready");
  const adapter = getAdapter(manifest.name);
  const hasAdapter = adapter !== undefined;
  let operation: ModelOperationContract | undefined;
  if (adapter?.operation !== undefined && manifest.status !== "planned") {
    try {
      // Built from the manifest actually selected (including a custom modelsDir), never a mismatched global.
      operation = createModelOperationContract(manifest, adapter);
    } catch {
      operation = undefined;
    }
  }
  const verdict =
    compatibility.status === "compatible"
      ? "compatible"
      : compatibility.status === "warning"
        ? `warning: ${shortReason(compatibility)}`
        : manifest.status === "planned"
          ? "not installable"
          : `unsupported: ${shortReason(compatibility)}`;

  const description: ModelDescription = {
    name: manifest.name,
    displayName: manifest.displayName,
    modelVersion: manifest.modelVersion,
    adapterVersion: manifest.adapterVersion,
    description: manifest.description,
    category: manifest.category,
    status: manifest.status,
    ...(manifest.license ? { license: manifest.license } : {}),
    ...(manifest.homepage ? { homepage: manifest.homepage } : {}),
    ...(manifest.source ? { source: { repository: manifest.source.repository, revision: manifest.source.revision } } : {}),
    capabilities: { category: manifest.category, installable: manifest.status !== "planned" && hasAdapter, installed, cloud: manifest.cloud !== undefined },
    input: { formats: manifest.input.formats, required: manifest.input.required },
    outputs: manifest.outputs.map((o) => ({ id: o.id, glob: o.glob, required: o.required })),
    parameters: describeParameters(manifest, operation),
    runtimes: manifest.runtimes.map(describeRuntime),
    hardware: manifest.hardware,
    assets: (manifest.assets ?? []).map((a) => compact({ id: a.id, url: a.url, sizeBytes: a.sizeBytes, license: a.license, source: a.source })),
    compatibility,
    verdict,
    cloud: manifest.cloud
      ? compact({
          available: true as const,
          provider: "runpod" as const,
          platform: manifest.cloud.platform,
          minVramGb: manifest.cloud.minVramGb,
          minRamGb: manifest.cloud.minRamGb,
          gpuAllowList: manifest.cloud.gpuAllowList,
          ephemeralDiskGb: manifest.cloud.ephemeralDiskGb,
          volumeGb: manifest.cloud.volumeGb,
          cpuAssetPreparation: manifest.cloud.cpuAssetPreparation,
        })
      : { available: false },
    ...(operation ? { operation: structuredClone(operation), workflowApiVersions: [WORKFLOW_API_VERSION_V1ALPHA2] } : {}),
    ...(manifest.adapterVerification ? { adapterVerification: compact({ lastVerifiedAt: manifest.adapterVerification.lastVerifiedAt, platforms: manifest.adapterVerification.platforms, notes: manifest.adapterVerification.notes }) } : {}),
  };
  return {
    schemaVersion: ENVELOPE_SCHEMA_VERSION,
    kind: "moldesk.model",
    status: "ok",
    result: description,
    warnings: [],
    provenance: { moldeskVersion: VERSION },
  };
}
