import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseWorkflowDocument } from "./schema.js";
import { defaultWorkflowOperationCatalog } from "./operations.js";

const DIR = path.resolve(import.meta.dirname, "../../../../examples/workflows");
const EXAMPLES = fs.readdirSync(DIR).filter((f) => f.startsWith("tool-") && f.endsWith(".yaml")).sort();

describe("tool workflow examples", () => {
  it("ships the six documented examples", () => {
    expect(EXAMPLES).toEqual(["tool-analysis-metrics.yaml", "tool-compare.yaml", "tool-fasta.yaml", "tool-fetch.yaml", "tool-interface-score.yaml", "tool-structure-png.yaml"]);
  });

  it.each(EXAMPLES)("%s validates against the registry catalog", (name) => {
    const catalog = defaultWorkflowOperationCatalog();
    const parsed = parseWorkflowDocument(fs.readFileSync(path.join(DIR, name), "utf8"), { catalog });
    expect(parsed.valid, JSON.stringify(parsed.diagnostics)).toBe(true);
  });
});
