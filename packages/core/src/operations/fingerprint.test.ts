import { describe, expect, it, vi } from "vitest";
import type { OperationContract } from "@moldesk/adapters";
import { operationContractFingerprint } from "./fingerprint.js";
import { getModelOperationContract, operationContractCatalog } from "./registry.js";

const clone = (v: unknown): any => JSON.parse(JSON.stringify(v));
const rfd4 = () => getModelOperationContract("rfd4-proteina")!;
const fp = (c: unknown) => operationContractFingerprint(c as OperationContract);

describe("operationContractFingerprint", () => {
  it("is a stable 64-char digest, including random-default contracts", () => {
    expect(fp(rfd4())).toMatch(/^[0-9a-f]{64}$/);
    expect(fp(rfd4())).toBe(fp(rfd4()));
    expect(new Set(operationContractCatalog().map(fp)).size).toBe(29);
  });

  it("ignores object key order but preserves array order", () => {
    const base = clone(rfd4());
    const reordered = Object.fromEntries(Object.entries(base).reverse());
    expect(fp(reordered)).toBe(fp(base));
    const swapped = clone(base);
    swapped.outputs.reverse();
    expect(fp(swapped)).not.toBe(fp(base));
  });

  it("covers declarative platform defaults, and omitting them leaves the fingerprint of a contract unchanged", () => {
    const boltz = () => getModelOperationContract("boltz")!;
    const base = fp(boltz());
    const edited = clone(boltz());
    edited.parameterDefaults.byPlatform["linux-x64"].accelerator = "cpu";
    expect(fp(edited)).not.toBe(base);
    const stripped = clone(boltz());
    delete stripped.parameterDefaults.byPlatform;
    expect(fp(stripped)).not.toBe(base);
    const mpnn = clone(getModelOperationContract("proteinmpnn")!);
    expect(mpnn.parameterDefaults).not.toHaveProperty("byPlatform");
    expect(fp(mpnn)).toBe(fp(getModelOperationContract("proteinmpnn")!));
  });

  it("changes for every significant field", () => {
    const base = fp(rfd4());
    const change = (mut: (c: any) => void) => { const c = clone(rfd4()); mut(c); return fp(c); };
    for (const mut of [
      (c: any) => c.inputs[0].value.formats.push(".zzz"),
      (c: any) => { c.outputs[0].maxItems = 2; },
      (c: any) => { c.outputs[0].source.glob = "other.json"; },
      (c: any) => { c.parameters[0].min = (c.parameters[0].min ?? 0) + 1; },
      (c: any) => { c.parameters[0].max = 12345; },
      (c: any) => { c.parameterDefaults.dynamic = ["seed", c.parameters.find((p: any) => p.name !== "seed").name]; },
      (c: any) => { c.model.adapterVersion = "9.9.9"; },
      (c: any) => { c.model.modelVersion = "9.9.9"; },
    ]) expect(change(mut)).not.toBe(base);
    const tool = clone(operationContractCatalog().find((c) => c.kind === "tool"));
    const toolBase = fp(tool);
    tool.policies.recovery.interruptedAttempt = "block";
    expect(fp(tool)).not.toBe(toolBase);
  });

  it("treats absent and undefined optional properties identically", () => {
    const a = clone(rfd4());
    const b = clone(rfd4());
    b.outputs[0].maxItems = undefined;
    a.outputs[0].maxItems = undefined;
    delete a.outputs[0].maxItems;
    expect(fp(a)).toBe(fp(b));
  });

  it("rejects invalid contracts and does not mutate input", () => {
    const bad = clone(rfd4());
    bad.schemaVersion = 7;
    expect(() => fp(bad)).toThrow(/INVALID|invalid/i);
    try { fp(bad); } catch (e) { expect((e as { code: string }).code).toBe("INVALID_OPERATION_CONTRACT"); }
    const good = clone(rfd4());
    const snapshot = JSON.stringify(good);
    fp(good);
    expect(JSON.stringify(good)).toBe(snapshot);
  });

  it("is independent of cwd and time", () => {
    const before = fp(rfd4());
    const cwd = vi.spyOn(process, "cwd").mockReturnValue("/elsewhere");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2001-01-01"));
    expect(fp(rfd4())).toBe(before);
    vi.useRealTimers();
    cwd.mockRestore();
  });
});
