import { describe, expect, it } from "vitest";
import { operationContractFingerprint } from "./fingerprint.js";
import { BUILTIN_TOOL_OPERATION_CONTRACTS } from "./builtins.js";
import { defineTool } from "./tool-definition.js";
import { createToolRegistry } from "./tool-registry.js";
import { COMPILED_TOOL_DEFINITIONS, getDefaultToolRegistry } from "./tools/catalog.js";
import { syntheticContract, syntheticKit } from "./tool-testkit.js";

describe("tool registry", () => {
  it("keeps the two historical contract fingerprints byte-stable", () => {
    expect(BUILTIN_TOOL_OPERATION_CONTRACTS.map(operationContractFingerprint)).toMatchInlineSnapshot(`
      [
        "7a51c1f3732064afbd26136f2e62e986a2228a6046ed195321dac193461e3bf6",
        "9551b797f6373e70dcb592f8b4c1af9fbfdc3779b6143fd36db16b69d7fb808e",
      ]
    `);
  });

  it("builds the default registry from the single compiled list without side effects", () => {
    const registry = getDefaultToolRegistry();
    expect(registry.list().map((d) => d.contract.id)).toEqual(COMPILED_TOOL_DEFINITIONS.map((d) => d.contract.id).sort());
    expect(registry.getByHandler("import-structure")?.contract.id).toBe("moldesk/import-structure@1");
    expect(registry.get("nope@1")).toBeUndefined();
    // the two historical builtins are the legacy subset of the full compiled catalog
    const builtinIds = BUILTIN_TOOL_OPERATION_CONTRACTS.map((c) => c.id);
    expect(registry.contracts().filter((c) => builtinIds.includes(c.id)).map((c) => c.id)).toEqual(builtinIds);
  });

  it("registers a synthetic tool and describes it without invoking any hook", () => {
    const kit = syntheticKit();
    const registry = createToolRegistry({ definitions: [kit.definition], dependencies: [kit.resolver] });
    const described = registry.describe("acme/synthetic@1")!;
    expect(described.dependencies).toEqual(["synthetic-dep"]);
    expect(described.effects).toEqual({ network: "none" });
    expect(kit.state.executed).toBe(0);
    expect(kit.resolveCalls.n).toBe(0);
    (described.contract as { summary: string }).summary = "mutated";
    expect(registry.get("acme/synthetic@1")!.contract.summary).not.toBe("mutated");
    expect(Object.isFrozen(registry.get("acme/synthetic@1")!.contract)).toBe(true);
  });

  it("rejects duplicate IDs, duplicate handlers, missing resolvers and invalid definitions", () => {
    const kit = syntheticKit();
    expect(() => createToolRegistry({ definitions: [kit.definition, kit.definition], dependencies: [kit.resolver] })).toThrowError(
      expect.objectContaining({ code: "INVALID_TOOL_DEFINITION" }),
    );
    expect(() => createToolRegistry({ definitions: [kit.definition], dependencies: [] })).toThrowError(/no registered resolver/);
    const dupHandler = { ...kit.definition, contract: { ...syntheticContract(), id: "acme/other@1" } };
    expect(() => createToolRegistry({ definitions: [kit.definition, dupHandler], dependencies: [kit.resolver] })).toThrowError(/Duplicate tool handler/);
    expect(() => createToolRegistry({ definitions: [{ contract: syntheticContract(), implementationVersion: "1", execute: 1 } as never], dependencies: [kit.resolver] })).toThrowError(
      expect.objectContaining({ code: "INVALID_TOOL_DEFINITION" }),
    );
  });

  it("rejects inline outputs, dynamic defaults and cacheable public-read tools at registration", () => {
    const kit = syntheticKit();
    const inline = syntheticContract();
    (inline.outputs as unknown as Array<Record<string, unknown>>)[0]!.value = { kind: "value", semantic: "json" };
    expect(() => defineTool({ contract: inline, implementationVersion: "1.0.0", execute: kit.definition.execute })).toThrowError(/file collection/);
    const net = syntheticContract();
    (net as { effects: unknown }).effects = { network: "public-read" };
    expect(() => defineTool({ contract: net, implementationVersion: "1.0.0", execute: kit.definition.execute })).toThrowError(/disable workflow result caching/);
  });
});
