import { describe, expect, it } from "vitest";
import { COMPILED_TOOL_DEFINITIONS, getDefaultToolRegistry } from "./catalog.js";

const EXPECTED = [
  "moldesk/assay-ranking@1",
  "moldesk/comparison-report@1",
  "moldesk/extract-fasta@1",
  "moldesk/fetch-afdb@1",
  "moldesk/fetch-pdb@1",
  "moldesk/fetch-uniprot@1",
  "moldesk/import-structure@1",
  "moldesk/interface-score@1",
  "moldesk/metric-bounding-box@1",
  "moldesk/metric-center-of-mass@1",
  "moldesk/metric-chain-summary@1",
  "moldesk/metric-confidence@1",
  "moldesk/metric-radius-of-gyration@1",
  "moldesk/metric-secondary-structure@1",
  "moldesk/metric-sequence-gaps@1",
  "moldesk/structure-analysis@1",
  "moldesk/structure-analysis@2",
  "moldesk/structure-compare@1",
  "moldesk/structure-inspect@1",
  "moldesk/structure-png@1",
  "moldesk/structure-report@1",
  "moldesk/validate-fasta@1",
];

describe("compiled tool catalog", () => {
  it("registers exactly the 22 approved contracts with unique handlers", () => {
    const ids = getDefaultToolRegistry().list().map((d) => d.contract.id).sort();
    expect(ids).toEqual(EXPECTED);
    expect(COMPILED_TOOL_DEFINITIONS).toHaveLength(22);
    const handlers = COMPILED_TOOL_DEFINITIONS.map((d) => (d.contract.execution as { handler: string }).handler);
    expect(new Set(handlers).size).toBe(22);
  });

  it("every new definition declares implementation 1.0.0, a report schema (except legacy) and a resolvable dependency set", () => {
    const registry = getDefaultToolRegistry();
    for (const definition of registry.list()) {
      expect(definition.implementationVersion).toBe("1.0.0");
      if (definition.contract.id.endsWith("@1") && ["import-structure", "structure-analysis"].some((n) => definition.contract.id.includes(n))) continue;
      expect(definition.reportDataSchema, definition.contract.id).toBeDefined();
      const requirements = definition.contract.requirements;
      if (requirements.installation === "tool-dependencies") {
        for (const dependency of requirements.dependencies) expect(registry.dependencyResolver(dependency.id), dependency.id).toBeDefined();
      }
    }
  });

  it("only the fetch tools declare a public-read effect", () => {
    const reading = getDefaultToolRegistry().list().filter((d) => d.contract.effects?.network === "public-read").map((d) => d.contract.id).sort();
    expect(reading).toEqual(["moldesk/fetch-afdb@1", "moldesk/fetch-pdb@1", "moldesk/fetch-uniprot@1"]);
  });
});
