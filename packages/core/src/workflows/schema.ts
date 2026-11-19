import Ajv from "ajv";
import { isAlias, isMap, isScalar, isSeq, LineCounter, parseAllDocuments, type Document, type ParsedNode } from "yaml";
import {
  OPERATION_EXTENSION_PATTERN,
  OPERATION_FILE_SEMANTICS,
  type OperationValueDescriptor,
} from "@moldesk/adapters";
import {
  WORKFLOW_INPUT_TYPES,
  defaultWorkflowOperationCatalog,
  type WorkflowBackend,
  type WorkflowOperationCatalog,
  type WorkflowOperationId,
  type WorkflowResolvedOperation,
  type WorkflowValueType,
} from "./operations.js";
import {
  WORKFLOW_API_VERSIONS,
  WORKFLOW_API_VERSION_V1ALPHA1,
  WORKFLOW_API_VERSION_V1ALPHA2,
  type WorkflowApiVersion,
} from "./versions.js";

export const WORKFLOW_API_VERSION = WORKFLOW_API_VERSION_V1ALPHA1;
export const MAX_WORKFLOW_BYTES = 256 * 1024;

const ID_SOURCE = "[a-z][a-z0-9_-]{0,63}";
const ID_PATTERN = `^${ID_SOURCE}$`;
const REFERENCE_PATTERN = `^\\$\\{inputs\\.${ID_SOURCE}\\}$|^\\$\\{steps\\.${ID_SOURCE}\\.outputs\\.${ID_SOURCE}\\}$`;
const ID_REFERENCE = new RegExp(ID_PATTERN);
const INPUT_REFERENCE = new RegExp(`^\\$\\{inputs\\.(${ID_SOURCE})\\}$`);
const STEP_REFERENCE = new RegExp(`^\\$\\{steps\\.(${ID_SOURCE})\\.outputs\\.(${ID_SOURCE})\\}$`);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const CORE_TAGS = new Set(
  ["str", "int", "float", "bool", "null", "map", "seq"].map((name) => `tag:yaml.org,2002:${name}`),
);

export interface WorkflowInputDeclaration {
  type: (typeof WORKFLOW_INPUT_TYPES)[number];
  /** Optional inputs are not supported yet; every declared input must be bound. */
  required: true;
}

export interface WorkflowStep {
  id: string;
  uses: WorkflowOperationId;
  with: Record<string, string>;
  outputs: Record<string, WorkflowValueType>;
  needs: string[];
}

/** Legacy (v1alpha1) step. The meaning of this type never changes. */
export type WorkflowStepV1 = WorkflowStep;

/** `moldesk.ai/v1alpha2` external declaration: a complete shared value descriptor. */
export interface WorkflowInputDeclarationV2 {
  value: OperationValueDescriptor;
  /** Optional inputs are not supported yet; omitted `required` normalizes to true. */
  required: true;
}

/** `moldesk.ai/v1alpha2` step. Outputs are derived from the resolved contract; there is no `outputs` field. */
export interface WorkflowStepV2 {
  id: string;
  uses: string;
  with: Record<string, string>;
  parameters: Record<string, string>;
  needs: string[];
}

export interface WorkflowExecution {
  backend: WorkflowBackend;
  cache: boolean;
  max_parallel: 1;
}

export interface WorkflowDocument {
  apiVersion: typeof WORKFLOW_API_VERSION;
  kind: "Workflow";
  metadata: { name: string; version: string; description?: string };
  spec: {
    inputs: Record<string, WorkflowInputDeclaration>;
    execution: WorkflowExecution;
    steps: WorkflowStep[];
  };
}

export interface WorkflowDocumentV2 {
  apiVersion: typeof WORKFLOW_API_VERSION_V1ALPHA2;
  kind: "Workflow";
  metadata: { name: string; version: string; description?: string };
  spec: {
    inputs: Record<string, WorkflowInputDeclarationV2>;
    execution: WorkflowExecution;
    steps: WorkflowStepV2[];
  };
}

/** Legacy document type under its explicit name. */
export type WorkflowDocumentV1 = WorkflowDocument;
export type WorkflowAnyDocument = WorkflowDocument | WorkflowDocumentV2;

export interface WorkflowDiagnostic {
  code: string;
  message: string;
  path: string;
  line?: number;
  column?: number;
}

export interface WorkflowSourcePosition {
  line?: number;
  column?: number;
}

export interface WorkflowParseResult {
  valid: boolean;
  diagnostics: WorkflowDiagnostic[];
  /** The parsed document when it is `v1alpha1`. */
  workflow?: WorkflowDocument;
  /** The parsed document when it is `v1alpha2`. */
  workflowV2?: WorkflowDocumentV2;
  /** Either parsed document, discriminated by `apiVersion`. */
  document?: WorkflowAnyDocument;
  /**
   * One-based source position of a field path such as `spec.steps[1].needs[0]`.
   * Falls back to the nearest existing ancestor node; empty when none is found.
   */
  positionOf?: (fieldPath: string) => WorkflowSourcePosition;
}

export type WorkflowReference =
  | { kind: "input"; name: string }
  | { kind: "step"; stepId: string; output: string };

export function isValidWorkflowId(value: string): boolean {
  return ID_REFERENCE.test(value);
}

export function parseWorkflowReference(value: string): WorkflowReference | null {
  const input = INPUT_REFERENCE.exec(value);
  if (input) return { kind: "input", name: input[1] };
  const step = STEP_REFERENCE.exec(value);
  if (step) return { kind: "step", stepId: step[1], output: step[2] };
  return null;
}

function legacyOperationCondition(operation: WorkflowResolvedOperation): Record<string, unknown> {
  const ports = operation.ports[WORKFLOW_API_VERSION_V1ALPHA1]!;
  const required = ports.inputs.filter((input) => input.required).map((input) => input.name);
  return {
    if: { properties: { uses: { const: operation.uses } }, required: ["uses"] },
    then: {
      properties: {
        with: {
          type: "object",
          additionalProperties: false,
          ...(required.length > 0 ? { required } : {}),
          properties: Object.fromEntries(
            ports.inputs.map((input) => [input.name, { type: "string", pattern: REFERENCE_PATTERN }]),
          ),
        },
        outputs: {
          type: "object",
          additionalProperties: false,
          required: ports.outputs.map((output) => output.name),
          properties: Object.fromEntries(ports.outputs.map((output) => [output.name, { const: output.legacyType }])),
        },
      },
    },
  };
}

function nativeOperationCondition(operation: WorkflowResolvedOperation): Record<string, unknown> {
  const ports = operation.ports[WORKFLOW_API_VERSION_V1ALPHA2]!;
  const required = ports.inputs.filter((input) => input.required).map((input) => input.name);
  return {
    if: { properties: { uses: { const: operation.uses } }, required: ["uses"] },
    then: {
      properties: {
        with: {
          type: "object",
          additionalProperties: false,
          ...(required.length > 0 ? { required } : {}),
          properties: Object.fromEntries(
            ports.inputs.map((input) => [input.name, { type: "string", pattern: REFERENCE_PATTERN }]),
          ),
        },
        parameters: {
          type: "object",
          additionalProperties: false,
          properties: Object.fromEntries(
            operation.contract.parameters.map((param) => [param.name, { type: "string" }]),
          ),
        },
      },
    },
  };
}

const METADATA_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["name", "version"],
  properties: {
    name: { type: "string", pattern: ID_PATTERN, maxLength: 64 },
    version: { type: "string", minLength: 1, maxLength: 64, pattern: "^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$" },
    description: { type: "string", maxLength: 1000 },
  },
};

const EXECUTION_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["backend"],
  properties: {
    backend: { const: "local" },
    cache: { type: "boolean", default: true },
    max_parallel: { const: 1, default: 1 },
  },
};

const EXTENSION_PATTERN_SOURCE = String(OPERATION_EXTENSION_PATTERN).slice(1, -1);

const VALUE_DESCRIPTOR_SCHEMA = {
  oneOf: [
    {
      type: "object",
      additionalProperties: false,
      required: ["kind", "semantic", "formats"],
      properties: {
        kind: { const: "file" },
        semantic: { enum: [...OPERATION_FILE_SEMANTICS] },
        formats: {
          type: "array",
          minItems: 1,
          uniqueItems: true,
          items: { type: "string", pattern: EXTENSION_PATTERN_SOURCE },
        },
        containsProtein: { const: true },
      },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["kind", "semantic"],
      properties: { kind: { const: "value" }, semantic: { enum: ["protein_sequence", "json"] } },
    },
  ],
};

function operationsFor(catalog: WorkflowOperationCatalog, version: WorkflowApiVersion): WorkflowResolvedOperation[] {
  return catalog.list().filter((operation) => operation.apiVersions.includes(version));
}

function buildWorkflowJsonSchema(
  catalog: WorkflowOperationCatalog,
  version: WorkflowApiVersion,
): Record<string, unknown> {
  const operations = operationsFor(catalog, version);
  const legacy = version === WORKFLOW_API_VERSION_V1ALPHA1;
  return {
    $schema: "http://json-schema.org/draft-07/schema#",
    $id: `https://moldesk.dev/schemas/workflows/${version}`,
    title: "MoleculeDesk Workflow",
    type: "object",
    additionalProperties: false,
    required: ["apiVersion", "kind", "metadata", "spec"],
    properties: {
      apiVersion: { const: version },
      kind: { const: "Workflow" },
      metadata: METADATA_SCHEMA,
      spec: {
        type: "object",
        additionalProperties: false,
        required: ["inputs", "execution", "steps"],
        properties: {
          inputs: {
            type: "object",
            propertyNames: { pattern: ID_PATTERN },
            additionalProperties: legacy
              ? {
                  type: "object",
                  additionalProperties: false,
                  required: ["type"],
                  properties: {
                    type: { enum: WORKFLOW_INPUT_TYPES },
                    required: { const: true, default: true },
                  },
                }
              : {
                  type: "object",
                  additionalProperties: false,
                  required: ["value"],
                  properties: { value: VALUE_DESCRIPTOR_SCHEMA, required: { const: true, default: true } },
                },
          },
          execution: EXECUTION_SCHEMA,
          steps: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              additionalProperties: false,
              required: legacy ? ["id", "uses", "with", "outputs"] : ["id", "uses", "with"],
              properties: {
                id: { type: "string", pattern: ID_PATTERN, maxLength: 64 },
                uses: { enum: operations.map((operation) => operation.uses) },
                with: { type: "object" },
                ...(legacy ? { outputs: { type: "object" } } : { parameters: { type: "object", default: {} } }),
                needs: { type: "array", items: { type: "string", pattern: ID_PATTERN }, default: [] },
              },
              allOf: operations.map(legacy ? legacyOperationCondition : nativeOperationCondition),
            },
          },
        },
      },
    },
  };
}

interface CompiledSchema {
  schema: Record<string, unknown>;
  validate: import("ajv").ValidateFunction;
}

/** Compiled per immutable catalog identity and version; a different catalog never shares enums. */
const COMPILED = new WeakMap<WorkflowOperationCatalog, Map<WorkflowApiVersion, CompiledSchema>>();

function compiledSchema(catalog: WorkflowOperationCatalog, version: WorkflowApiVersion): CompiledSchema {
  let byVersion = COMPILED.get(catalog);
  if (!byVersion) {
    byVersion = new Map();
    COMPILED.set(catalog, byVersion);
  }
  let compiled = byVersion.get(version);
  if (!compiled) {
    const schema = buildWorkflowJsonSchema(catalog, version);
    compiled = { schema, validate: new Ajv({ allErrors: true, jsonPointers: true }).compile(schema) };
    byVersion.set(version, compiled);
  }
  return compiled;
}

export interface WorkflowSchemaOptions {
  apiVersion?: WorkflowApiVersion;
  catalog?: WorkflowOperationCatalog;
}

/** Detached copy of the draft-07 schema. No arguments returns the legacy `v1alpha1` schema. */
export function workflowJsonSchema(options: WorkflowSchemaOptions = {}): Record<string, unknown> {
  const version = options.apiVersion ?? WORKFLOW_API_VERSION_V1ALPHA1;
  if (!(WORKFLOW_API_VERSIONS as readonly string[]).includes(version)) {
    throw new Error(`Unsupported workflow API version: ${String(version)}.`);
  }
  const compiled = compiledSchema(options.catalog ?? defaultWorkflowOperationCatalog(), version);
  return JSON.parse(JSON.stringify(compiled.schema)) as Record<string, unknown>;
}

function pathText(parts: readonly string[]): string {
  if (parts.length === 0) return "(root)";
  return parts.reduce((text, part) => {
    if (/^\d+$/.test(part)) return `${text}[${part}]`;
    return text.length === 0 ? part : `${text}.${part}`;
  }, "");
}

function pointerParts(pointer: string): string[] {
  if (!pointer) return [];
  if (pointer.startsWith("/")) {
    return pointer
      .split("/")
      .slice(1)
      .map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
  }
  const parts: string[] = [];
  for (const match of pointer.matchAll(/\[(\d+)\]|\.?([^.[\]]+)/g)) {
    const part = match[1] ?? match[2];
    if (part !== undefined) parts.push(part);
  }
  return parts;
}

function position(node: ParsedNode | null | undefined, lineCounter: LineCounter) {
  if (!node?.range) return {};
  const pos = lineCounter.linePos(node.range[0]);
  return { line: pos.line, column: pos.col };
}

function locate(node: ParsedNode | null, parts: readonly string[]): ParsedNode | null {
  let current = node;
  for (const part of parts) {
    if (isMap(current)) {
      const pair = current.items.find((item) => isScalar(item.key) && String(item.key.value) === part);
      current = (pair?.value as ParsedNode | null | undefined) ?? null;
    } else if (isSeq(current)) {
      current = (current.items[Number(part)] as ParsedNode | null | undefined) ?? null;
    } else {
      return null;
    }
    if (!current) return null;
  }
  return current;
}

function report(
  diagnostics: WorkflowDiagnostic[],
  code: string,
  message: string,
  path: string,
  node?: ParsedNode | null,
  lineCounter?: LineCounter,
): void {
  diagnostics.push({
    code,
    message,
    path,
    ...(lineCounter ? position(node, lineCounter) : {}),
  });
}

function walkYaml(
  node: ParsedNode | null,
  parts: readonly string[],
  lineCounter: LineCounter,
  diagnostics: WorkflowDiagnostic[],
): void {
  if (!node) return;
  const path = pathText(parts);
  if (isAlias(node)) {
    report(diagnostics, "WORKFLOW_ALIAS", "YAML aliases are not supported; use literal values.", path, node, lineCounter);
    return;
  }
  if (node.tag && !CORE_TAGS.has(node.tag)) {
    report(diagnostics, "WORKFLOW_CUSTOM_TAG", `YAML tag "${node.tag}" is not supported.`, path, node, lineCounter);
  }
  if (isMap(node)) {
    for (const pair of node.items) {
      const key = isScalar(pair.key) ? String(pair.key.value) : undefined;
      const child = key === undefined ? parts : [...parts, key];
      if (pair.key) walkYaml(pair.key, child, lineCounter, diagnostics);
      if (key === "<<") {
        report(diagnostics, "WORKFLOW_MERGE_KEY", "YAML merge keys are not supported.", pathText(child), pair.key, lineCounter);
      } else if (key !== undefined && FORBIDDEN_KEYS.has(key)) {
        report(diagnostics, "WORKFLOW_FORBIDDEN_KEY", `Forbidden object key "${key}".`, pathText(child), pair.key, lineCounter);
      }
      walkYaml(pair.value as ParsedNode | null, child, lineCounter, diagnostics);
    }
  } else if (isSeq(node)) {
    node.items.forEach((item, index) => {
      walkYaml(item as ParsedNode | null, [...parts, String(index)], lineCounter, diagnostics);
    });
  }
}

function normalizeWorkflow(value: Record<string, unknown>): WorkflowDocument {
  const metadata = value["metadata"] as Record<string, unknown>;
  const spec = value["spec"] as Record<string, unknown>;
  const execution = spec["execution"] as Record<string, unknown>;
  const inputs = spec["inputs"] as Record<string, { type: WorkflowInputDeclaration["type"]; required?: boolean }>;
  const steps = spec["steps"] as Array<{
    id: string;
    uses: WorkflowOperationId;
    with: Record<string, string>;
    outputs: Record<string, WorkflowValueType>;
    needs?: string[];
  }>;

  return {
    apiVersion: WORKFLOW_API_VERSION,
    kind: "Workflow",
    metadata: {
      name: String(metadata["name"]),
      version: String(metadata["version"]),
      ...(metadata["description"] !== undefined ? { description: String(metadata["description"]) } : {}),
    },
    spec: {
      inputs: Object.fromEntries(
        Object.entries(inputs).map(([name, declaration]) => [
          name,
          { type: declaration.type, required: true },
        ]),
      ),
      execution: {
        backend: "local",
        cache: execution["cache"] === undefined ? true : Boolean(execution["cache"]),
        max_parallel: 1,
      },
      steps: steps.map((step) => ({
        id: step.id,
        uses: step.uses,
        with: { ...step.with },
        outputs: { ...step.outputs },
        needs: step.needs ?? [],
      })),
    },
  };
}

function normalizeWorkflowV2(value: Record<string, unknown>): WorkflowDocumentV2 {
  const metadata = value["metadata"] as Record<string, unknown>;
  const spec = value["spec"] as Record<string, unknown>;
  const execution = spec["execution"] as Record<string, unknown>;
  const inputs = spec["inputs"] as Record<string, { value: OperationValueDescriptor }>;
  const steps = spec["steps"] as Array<{
    id: string;
    uses: string;
    with: Record<string, string>;
    parameters?: Record<string, string>;
    needs?: string[];
  }>;
  return {
    apiVersion: WORKFLOW_API_VERSION_V1ALPHA2,
    kind: "Workflow",
    metadata: {
      name: String(metadata["name"]),
      version: String(metadata["version"]),
      ...(metadata["description"] !== undefined ? { description: String(metadata["description"]) } : {}),
    },
    spec: {
      inputs: Object.fromEntries(
        Object.entries(inputs).map(([name, declaration]) => [
          name,
          { value: JSON.parse(JSON.stringify(declaration.value)) as OperationValueDescriptor, required: true },
        ]),
      ),
      execution: {
        backend: "local",
        cache: execution["cache"] === undefined ? true : Boolean(execution["cache"]),
        max_parallel: 1,
      },
      steps: steps.map((step) => ({
        id: step.id,
        uses: step.uses,
        with: { ...step.with },
        parameters: { ...(step.parameters ?? {}) },
        needs: step.needs ?? [],
      })),
    },
  };
}

export interface ParseWorkflowOptions {
  /** Operation catalog used to build the schema. Defaults to the bundled catalog. */
  catalog?: WorkflowOperationCatalog;
}

export function parseWorkflowDocument(source: string, options: ParseWorkflowOptions = {}): WorkflowParseResult {
  const diagnostics: WorkflowDiagnostic[] = [];
  if (typeof source !== "string") {
    return {
      valid: false,
      diagnostics: [{ code: "WORKFLOW_INVALID_SOURCE", message: "Workflow source must be text.", path: "(root)" }],
    };
  }
  if (Buffer.byteLength(source, "utf8") > MAX_WORKFLOW_BYTES) {
    return {
      valid: false,
      diagnostics: [
        {
          code: "WORKFLOW_TOO_LARGE",
          message: `Workflow source exceeds ${MAX_WORKFLOW_BYTES} bytes.`,
          path: "(root)",
        },
      ],
    };
  }

  const lineCounter = new LineCounter();
  let documents: Document.Parsed[];
  try {
    documents = parseAllDocuments(source, { lineCounter, prettyErrors: false, uniqueKeys: true, customTags: [] });
  } catch (error) {
    return {
      valid: false,
      diagnostics: [
        {
          code: "WORKFLOW_YAML_SYNTAX",
          message: `YAML parse failed: ${error instanceof Error ? error.message : String(error)}`,
          path: "(root)",
        },
      ],
    };
  }

  if (documents.length > 1) {
    const second = documents[1];
    report(
      diagnostics,
      "WORKFLOW_MULTIPLE_DOCUMENTS",
      "A workflow must contain exactly one YAML document.",
      "(root)",
      second.contents,
      lineCounter,
    );
    return { valid: false, diagnostics };
  }

  const document = documents[0];
  if (!document || (document.contents === null && document.errors.length === 0)) {
    return {
      valid: false,
      diagnostics: [{ code: "WORKFLOW_EMPTY", message: "Workflow source contains no YAML document.", path: "(root)" }],
    };
  }
  for (const error of document.errors) {
    diagnostics.push({
      code: error.code === "DUPLICATE_KEY" ? "WORKFLOW_DUPLICATE_KEY" : "WORKFLOW_YAML_SYNTAX",
      message: error.message,
      path: "(root)",
      ...positionAtOffset(error.pos[0], lineCounter),
    });
  }
  // Unresolved tags surface only as warnings; the tag walk below reports them with a field path.
  for (const warning of document.warnings) {
    if (warning.code === "TAG_RESOLVE_FAILED") continue;
    diagnostics.push({
      code: "WORKFLOW_YAML_WARNING",
      message: warning.message,
      path: "(root)",
      ...positionAtOffset(warning.pos[0], lineCounter),
    });
  }
  if (diagnostics.length > 0) return { valid: false, diagnostics };

  walkYaml(document.contents, [], lineCounter, diagnostics);
  if (diagnostics.length > 0) return { valid: false, diagnostics };

  let value: unknown;
  try {
    value = document.toJS();
  } catch (error) {
    return {
      valid: false,
      diagnostics: [
        {
          code: "WORKFLOW_YAML_SYNTAX",
          message: `YAML conversion failed: ${error instanceof Error ? error.message : String(error)}`,
          path: "(root)",
        },
      ],
    };
  }

  const declaredVersion =
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)["apiVersion"]
      : undefined;
  if (declaredVersion !== undefined && !(WORKFLOW_API_VERSIONS as readonly unknown[]).includes(declaredVersion)) {
    const node = locate(document.contents, ["apiVersion"]);
    return {
      valid: false,
      diagnostics: [
        {
          code: "WORKFLOW_INVALID_VALUE",
          message: `apiVersion: unsupported workflow apiVersion; use ${WORKFLOW_API_VERSIONS.join(" or ")}.`,
          path: "apiVersion",
          ...position(node, lineCounter),
        },
      ],
    };
  }
  const version = (declaredVersion ?? WORKFLOW_API_VERSION_V1ALPHA1) as WorkflowApiVersion;
  const { validate: validateWorkflowDocument } = compiledSchema(
    options.catalog ?? defaultWorkflowOperationCatalog(),
    version,
  );
  if (!validateWorkflowDocument(value)) {
    for (const error of validateWorkflowDocument.errors ?? []) {
      if (error.keyword === "if") continue;
      const pointer = (error as { instancePath?: string; dataPath?: string }).instancePath ?? (error as { dataPath?: string }).dataPath ?? "";
      const base = pointerParts(pointer);
      const params = error.params as Record<string, unknown>;
      const parts =
        error.keyword === "additionalProperties"
          ? [...base, String(params["additionalProperty"])]
          : error.keyword === "required"
            ? [...base, String(params["missingProperty"])]
            : base;
      const node = locate(document.contents, parts) ?? locate(document.contents, base);
      diagnostics.push({
        code:
          error.keyword === "additionalProperties"
            ? "WORKFLOW_UNKNOWN_FIELD"
            : error.keyword === "required"
              ? "WORKFLOW_MISSING_FIELD"
              : "WORKFLOW_INVALID_VALUE",
        message: `${pathText(parts)}: ${error.message ?? "invalid value"}`,
        path: pathText(parts),
        ...position(node, lineCounter),
      });
    }
    return { valid: false, diagnostics };
  }

  const contents = document.contents;
  const positionOf = (fieldPath: string): WorkflowSourcePosition => {
    const parts = pointerParts(fieldPath);
    for (let length = parts.length; length >= 0; length--) {
      const node = locate(contents, parts.slice(0, length));
      if (node) return position(node, lineCounter);
    }
    return {};
  };
  if (version === WORKFLOW_API_VERSION_V1ALPHA2) {
    const workflowV2 = normalizeWorkflowV2(value as Record<string, unknown>);
    return { valid: true, diagnostics, workflowV2, document: workflowV2, positionOf };
  }
  const workflow = normalizeWorkflow(value as Record<string, unknown>);
  return { valid: true, diagnostics, workflow, document: workflow, positionOf };
}

function positionAtOffset(offset: number, lineCounter: LineCounter): { line: number; column: number } {
  const pos = lineCounter.linePos(offset);
  return { line: pos.line, column: pos.col };
}