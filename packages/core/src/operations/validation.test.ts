import { describe, expect, it } from "vitest";
import { BUILTIN_TOOL_OPERATION_CONTRACTS } from "./builtins.js";
import { operationContractCatalog } from "./registry.js";
import { validateOperationContract } from "./validation.js";

const clone = <T>(v: T): any => JSON.parse(JSON.stringify(v));
const model = () => clone(operationContractCatalog().find((c) => c.id === "moldesk/model/boltz@1"));
const tool = () => clone(BUILTIN_TOOL_OPERATION_CONTRACTS[1]);
const errs = (c: unknown) => validateOperationContract(c).join("\n");

describe("validateOperationContract", () => {
  it("accepts every real contract", () => {
    for (const c of operationContractCatalog()) expect(validateOperationContract(c)).toEqual([]);
  });

  it("accepts a synthetic tool with a future handler and inline values", () => {
    const t = tool();
    t.id = "acme/score-thing@3";
    t.execution.handler = "score_thing";
    t.inputs = [{ name: "sequence", value: { kind: "value", semantic: "protein_sequence" }, required: true }];
    t.outputs[0].value = { kind: "value", semantic: "json" };
    expect(validateOperationContract(t)).toEqual([]);
  });

  it("rejects unknown fields, versions and kinds", () => {
    const m = model(); m.extra = 1;
    expect(errs(m)).toContain('unknown field "extra"');
    const v = model(); v.schemaVersion = 2;
    expect(errs(v)).toContain("schemaVersion must be 1");
    const k = model(); k.kind = "other";
    expect(errs(k)).toContain("contract.kind");
    expect(errs(null)).toContain("plain object");
    expect(validateOperationContract("x").length).toBeGreaterThan(0);
  });

  it("validates operation ids", () => {
    for (const id of ["moldesk/model/boltz@0", "moldesk/model/boltz@01", "moldesk/model/boltz@1x", "moldesk model@1", "boltz@1", "moldesk/model/boltz@99999999999999999999"]) {
      const m = model(); m.id = id;
      expect(validateOperationContract(m).length, id).toBeGreaterThan(0);
    }
    const mismatch = model(); mismatch.id = "moldesk/model/other@1";
    expect(errs(mismatch)).toContain('must be "moldesk/model/boltz@1"');
  });

  it("validates value descriptors", () => {
    const a = model(); a.inputs[0].value.containsProtein = true;
    expect(errs(a)).toContain("containsProtein is only valid on structure files");
    const b = model(); b.inputs[0].value = { kind: "value", semantic: "protein_sequence", formats: [".a"] };
    expect(errs(b)).toContain('unknown field "formats"');
    const c = model(); c.inputs[0].value.formats = [".yaml", ".yaml"];
    expect(errs(c)).toContain("duplicated");
    const d = model(); d.inputs[0].value.formats = ["yaml"];
    expect(errs(d)).toContain("lower-case extension");
    const e = model(); e.inputs[0].value.semantic = "bogus";
    expect(errs(e)).toContain("semantic");
  });

  it("validates ports and cardinality", () => {
    const dup = model(); dup.outputs[1].name = dup.outputs[0].name;
    expect(errs(dup)).toContain("duplicated");
    const ok = model(); ok.inputs.push({ ...ok.inputs[0], name: "structures" }); // input and output namespaces may overlap
    expect(validateOperationContract(ok)).toEqual([]);
    for (const [min, max, msg] of [[-1, undefined, "minItems"], [1.5, undefined, "minItems"], [2, 1, "maxItems"], [0, 2 ** 60, "maxItems"]] as const) {
      const m = model(); m.outputs[0].minItems = min; if (max !== undefined) m.outputs[0].maxItems = max;
      expect(errs(m), String(min)).toContain(msg);
    }
    const none = model(); none.outputs = [];
    expect(errs(none)).toContain("nonempty array");
    for (const bad of ["constructor", "prototype", "__proto__", "Bad"]) {
      const m = model(); m.outputs[0].name = bad;
      expect(errs(m), bad).toContain("safe identifier");
    }
  });

  it("validates output sources and globs", () => {
    const m = model(); m.outputs[0].source = { kind: "tool-result" };
    expect(errs(m)).toContain('must be "model-output"');
    const t = tool(); t.outputs[0].source = { kind: "model-output", id: "report", glob: "a.json" };
    expect(errs(t)).toContain('must be "tool-result"');
    const mismatch = model(); mismatch.outputs[0].source.id = "other";
    expect(errs(mismatch)).toContain("must equal the collection name");
    for (const glob of ["/abs", "C:/x", "a\\b", "", "a//b", "./a", "a/../b", "a/.", "bad\0nul"]) {
      const g = model(); g.outputs[0].source.glob = glob;
      expect(validateOperationContract(g).length, JSON.stringify(glob)).toBeGreaterThan(0);
    }
    const bang = model(); bang.outputs[0].source.glob = "1_Trajectories/!_Trajectories.csv";
    expect(validateOperationContract(bang)).toEqual([]);
  });

  it("validates parameters and defaults consistency", () => {
    const a = model(); a.parameterDefaults.dynamic = ["nope"];
    expect(errs(a)).toContain("not a declared parameter");
    const b = model(); b.parameterDefaults.random = ["accelerator"];
    expect(errs(b)).toContain("randomDefault");
    const c = model(); c.parameters[0].min = 9; c.parameters[0].max = 1; c.parameters[0].type = "number";
    expect(errs(c)).toContain("must not exceed");
  });

  it("validates companions, policies, and variant fields", () => {
    const missing = model(); delete missing.model;
    expect(errs(missing)).toContain("contract.model is required");
    for (const [field, value] of [["modelVersion", "../unsafe"], ["adapterVersion", "not-semver"]]) {
      const invalid = model(); invalid.model[field] = value;
      expect(errs(invalid)).toContain(`contract.model.${field}`);
    }
    const a = model(); a.companions.scope = "all";
    expect(errs(a)).toContain("companions.scope");
    const p = model(); p.policies.recovery.retry = "auto";
    expect(errs(p)).toContain("recovery.retry");
    const cache = tool(); cache.policies.cache.identity = ["inputs"];
    expect(errs(cache)).toContain("missing");
    const dup = tool(); dup.policies.cache.identity.push("inputs");
    expect(errs(dup)).toContain("duplicated");
    const mp = model(); mp.policies.recovery.interruptedAttempt = "restart";
    expect(errs(mp)).toContain("must equal the model operation policies");
    const ex = model(); ex.execution.runtime = "node";
    expect(errs(ex)).toContain("execution.runtime");
    const req = model(); req.requirements.installation = "none";
    expect(errs(req)).toContain("installation");
    const th = tool(); th.execution.handler = "Bad Handler";
    expect(errs(th)).toContain("handler");
    const tm = tool(); tm.model = model().model;
    expect(errs(tm)).toContain("not allowed on a tool");
  });

  it("rejects non-JSON data and never throws", () => {
    const cyc = model(); cyc.self = cyc;
    expect(errs(cyc)).toContain("cycle");
    const arr = model(); arr.outputs[0].value.formats = [undefined];
    expect(errs(arr)).toContain("undefined");
    const nan = model(); nan.outputs[0].minItems = Number.NaN;
    expect(errs(nan)).toContain("finite");
    const fn = model(); fn.summary = () => 1;
    expect(errs(fn)).toContain("JSON-compatible");
    const proto = JSON.parse('{"__proto__": {"x": 1}}');
    const dang = model(); dang.parameters = [proto];
    expect(errs(dang)).toContain("dangerous");
    const undef = model(); undef.outputs[0].maxItems = undefined; undef.parameters[0].description = undefined;
    expect(validateOperationContract(undef)).toEqual([]);
  });

  it("is deterministic and names the operation and field", () => {
    const m = model(); m.summary = ""; m.outputs[0].minItems = -1;
    const first = validateOperationContract(m);
    expect(validateOperationContract(m)).toEqual(first);
    expect(first.every((e) => e.startsWith('Operation "moldesk/model/boltz@1": contract.'))).toBe(true);
  });

  describe("tool dependency, effects and parameter-rule extensions", () => {
    const extended = () => {
      const t = tool();
      t.id = "acme/ext@1";
      t.requirements = { installation: "tool-dependencies", dependencies: [{ id: "usalign" }] };
      t.effects = { network: "public-read" };
      t.parameters = [
        { name: "a", type: "string" },
        { name: "b", type: "string" },
        { name: "radius", type: "number", default: 5, min: 0, max: 30 },
        { name: "multimer", type: "boolean", default: false },
      ];
      t.parameterRules = [
        { kind: "nonempty", parameter: "a" },
        { kind: "distinct", parameters: ["a", "b"] },
        { kind: "exclusive-minimum", parameter: "radius", value: 0 },
        { kind: "forbids-when", parameter: "multimer", equals: true, forbidden: ["a", "b"] },
      ];
      return t;
    };
    it("accepts a fully extended tool and legacy tools without the new fields", () => {
      expect(validateOperationContract(extended())).toEqual([]);
      expect(validateOperationContract(tool())).toEqual([]);
    });
    it("rejects bad dependencies, effects and rules", () => {
      const empty = extended(); empty.requirements.dependencies = [];
      expect(errs(empty)).toContain("nonempty array");
      const dup = extended(); dup.requirements.dependencies = [{ id: "x" }, { id: "x" }];
      expect(errs(dup)).toContain("duplicated");
      const badId = extended(); badId.requirements.dependencies = [{ id: "Bad Id" }];
      expect(errs(badId)).toContain("dependencies[0].id");
      const extra = extended(); extra.requirements.dependencies = [{ id: "x", path: "/bin/x" }];
      expect(errs(extra)).toContain('unknown field "path"');
      const modelReq = extended(); modelReq.requirements = { installation: "ready" };
      expect(errs(modelReq)).toContain("installation");
      const net = extended(); net.effects = { network: "url", url: "http://x" };
      expect(errs(net)).toContain("contract.effects");
      const rule = extended(); rule.parameterRules = [{ kind: "nonempty", parameter: "missing" }];
      expect(errs(rule)).toContain("declared parameter");
      const kind = extended(); kind.parameterRules = [{ kind: "eval", code: "x" }];
      expect(errs(kind)).toContain("kind must be");
      const type = extended(); type.parameterRules = [{ kind: "exclusive-minimum", parameter: "a", value: 0 }];
      expect(errs(type)).toContain("number parameter");
      const model1 = model(); model1.effects = { network: "none" };
      expect(errs(model1)).toContain('unknown field "effects"');
    });
  });
});
