import type { OperationValueDescriptor } from "@moldesk/adapters";
import { STRUCTURE_EXTENSIONS } from "../analysis/structure-input.js";

/** Collection cardinality of a producer output or a consumer's expectation. */
export interface WorkflowCardinality {
  readonly minItems: number;
  readonly maxItems?: number;
}

export type WorkflowTypeMismatchCode = "kind" | "semantic" | "protein" | "formats" | "cardinality";

export interface WorkflowTypeMismatch {
  code: WorkflowTypeMismatchCode;
  message: string;
}

/** True only when the producer proves exactly one item (`minItems === 1 && maxItems === 1`). */
export function isSingleton(cardinality: WorkflowCardinality | undefined): boolean {
  return cardinality !== undefined && cardinality.minItems === 1 && cardinality.maxItems === 1;
}

/** A scalar consumer port holds one value; an external input or inline value is a singleton. */
export const SCALAR_CARDINALITY: WorkflowCardinality = Object.freeze({ minItems: 1, maxItems: 1 });

/**
 * Decide whether a producer (output collection or external declaration) may bind to a scalar consumer
 * input. Rules: same value kind; equal file semantic; protein guarantee propagated; the producer's
 * whole emitted format set must be accepted by the consumer (set inclusion); a collection must be
 * proven singular. Returns structured reasons; an empty array means assignable.
 */
export function checkAssignable(
  producer: OperationValueDescriptor,
  consumer: OperationValueDescriptor,
  producerCardinality: WorkflowCardinality = SCALAR_CARDINALITY,
): WorkflowTypeMismatch[] {
  const out: WorkflowTypeMismatch[] = [];
  if (producer.kind !== consumer.kind) {
    out.push({
      code: "kind",
      message: `a ${producer.kind} (${producer.semantic}) cannot bind to a ${consumer.kind} (${consumer.semantic}); files and inline values are distinct.`,
    });
    return out;
  }
  if (producer.semantic !== consumer.semantic) {
    out.push({ code: "semantic", message: `semantic ${producer.semantic} is not ${consumer.semantic}.` });
  }
  if (producer.kind === "file" && consumer.kind === "file") {
    if (consumer.containsProtein === true && producer.containsProtein !== true) {
      out.push({ code: "protein", message: "the consumer requires a protein but the producer does not guarantee one." });
    }
    const accepted = new Set(consumer.formats);
    const missing = producer.formats.filter((format) => !accepted.has(format));
    if (missing.length > 0) {
      out.push({
        code: "formats",
        message: `producer may emit ${missing.join(", ")}, which the consumer does not accept (${consumer.formats.join(", ")}).`,
      });
    }
  }
  if (!isSingleton(producerCardinality)) {
    out.push({
      code: "cardinality",
      message: `a collection of ${producerCardinality.minItems}..${producerCardinality.maxItems ?? "n"} items cannot bind to a scalar input; collection selection is not supported.`,
    });
  }
  return out;
}

/** Whether an actual dotted, lower-case extension is allowed by a descriptor. Inline values never match. */
export function descriptorAcceptsExtension(descriptor: OperationValueDescriptor, extension: string): boolean {
  return descriptor.kind === "file" && descriptor.formats.includes(extension.toLowerCase());
}

// ---------------------------------------------------------------------------------------------
// Legacy token projections (v1alpha1). Dotted extensions are kept distinct from storage tokens.
// ---------------------------------------------------------------------------------------------

export type LegacyWorkflowToken = "structure_file" | "protein_sequence" | "protein_structure" | "json";

const structureFormats = (): string[] => [...STRUCTURE_EXTENSIONS];

/** Shared descriptor that a historical v1alpha1 type token stands for. */
export function legacyTokenDescriptor(token: LegacyWorkflowToken): OperationValueDescriptor {
  switch (token) {
    case "structure_file":
      return { kind: "file", semantic: "structure", formats: structureFormats() };
    case "protein_structure":
      return { kind: "file", semantic: "structure", formats: structureFormats(), containsProtein: true };
    case "protein_sequence":
      return { kind: "value", semantic: "protein_sequence" };
    case "json":
      return { kind: "file", semantic: "json", formats: [".json"] };
  }
}

/** Storage format token (`pdb`/`mmcif`) to the dotted extensions it covers; kept separate from extensions. */
export const LEGACY_STORAGE_EXTENSIONS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  pdb: [".pdb", ".ent"],
  mmcif: [".cif", ".mmcif"],
});
