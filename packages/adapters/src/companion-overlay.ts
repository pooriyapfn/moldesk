import type { InputValidationContext } from "./index.js";

/**
 * Build the ID → managed-file map from a validation context. Returns `undefined` when no overlay was
 * supplied (omitted context behaves as before). An explicit empty array yields an empty map. Duplicate
 * overlay IDs, unknown IDs and missing declared IDs are reported through `reject`; the overlay must
 * match the declared companion ID set exactly.
 */
export function companionOverlay(
  context: InputValidationContext | undefined,
  declaredIds: readonly string[],
  reject: (message: string) => never,
): Map<string, string> | undefined {
  const entries = context?.companionInputs;
  if (entries === undefined) return undefined;
  const map = new Map<string, string>();
  for (const entry of entries) {
    if (map.has(entry.id)) reject(`Companion overlay lists "${entry.id}" more than once.`);
    map.set(entry.id, entry.path);
  }
  const declared = new Set(declaredIds);
  for (const id of map.keys()) {
    if (!declared.has(id)) reject(`Companion overlay supplies undeclared companion "${id}".`);
  }
  for (const id of declared) {
    if (!map.has(id)) reject(`Companion overlay is missing declared companion "${id}".`);
  }
  return map;
}
