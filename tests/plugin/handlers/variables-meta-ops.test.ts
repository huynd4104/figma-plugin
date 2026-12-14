import { beforeEach, describe, expect, it, vi } from "vitest";
import { createVariable, updateVariable, setupTokens, setVariableMode } from "../../../src/plugin/handlers/tokens.js";
import { makeContext } from "../../../src/plugin/context.js";
import { HandlerError } from "../../../src/plugin/errors.js";

/** scopes + codeSyntax on create/update/setupTokens, and set_variable_mode. */

let collections: any[];
let vars: Map<string, any>;
let n = 0;
const ctx = (p: Record<string, unknown>) => makeContext(p, () => {});

function collection(name: string, modes = ["Mode 1"]): any {
  const c: any = {
    id: `VariableCollectionId:${collections.length + 1}`, name,
    modes: modes.map((m, i) => ({ modeId: `m${i}`, name: m })), defaultModeId: "m0", variableIds: [],
    addMode: vi.fn((m: string) => { const id = `m${c.modes.length}`; c.modes.push({ modeId: id, name: m }); return id; }),
    renameMode: vi.fn((id: string, m: string) => { c.modes.find((x: any) => x.modeId === id).name = m; }),
  };
  collections.push(c);
  return c;
}
function variable(name: string, col: any, type: string): any {
  const v: any = {
    id: `VariableID:${++n}`, name, resolvedType: type, variableCollectionId: col.id, description: "",
    valuesByMode: {}, scopes: ["ALL_SCOPES"], codeSyntax: {} as Record<string, string>,
    setValueForMode(m: string, val: unknown) { v.valuesByMode[m] = val; },
    setVariableCodeSyntax: vi.fn((p: string, s: string) => { v.codeSyntax[p] = s; }),
    removeVariableCodeSyntax: vi.fn((p: string) => { delete v.codeSyntax[p]; }),
  };
  vars.set(v.id, v);
  col.variableIds.push(v.id);
  return v;
}
let nodes: Record<string, any>;

beforeEach(() => {
  collections = []; vars = new Map(); nodes = {};
  (globalThis as any).figma = {
    mixed: Symbol("mixed"),
    root: { children: [] },
    getNodeByIdAsync: vi.fn(async (id: string) => nodes[id] ?? null),
    variables: {
      getLocalVariableCollectionsAsync: async () => collections,
      getLocalVariablesAsync: async () => [...vars.values()],
      getVariableCollectionByIdAsync: async (id: string) => collections.find((c) => c.id === id) ?? null,
      getVariableByIdAsync: async (id: string) => vars.get(id) ?? null,
      createVariableCollection: vi.fn((name: string) => collection(name)),
      createVariable: vi.fn((name: string, col: any, type: string) => variable(name, col, type)),
    },
  };
});

describe("scopes and codeSyntax", () => {
  it("create_variable writes scopes and fills the codeSyntax template from the name", async () => {
    const r: any = await createVariable(ctx({ name: "color/primary", value: "#2563eb", scopes: ["all_fills", "STROKE_COLOR"], codeSyntax: { WEB: "var(--{kebab})", iOS: "{camel}" } }));
    const v = [...vars.values()][0];
    expect(v.scopes).toEqual(["ALL_FILLS", "STROKE_COLOR"]);
    expect(v.codeSyntax).toEqual({ WEB: "var(--color-primary)", iOS: "colorPrimary" });
    expect(r.scopes).toEqual(["ALL_FILLS", "STROKE_COLOR"]);
  });

  it("a scope that does not fit the type fails BEFORE the variable is created", async () => {
    const e = await createVariable(ctx({ name: "space/4", value: 16, scopes: ["TEXT_FILL"] })).catch((x) => x);
    expect(e).toBeInstanceOf(HandlerError);
    expect((e as HandlerError).message).toMatch(/space\/4.*TEXT_FILL/);
    expect(vars.size).toBe(0);
  });

  it("update_variable: scopes [] hides a primitive; codeSyntax null removes a platform", async () => {
    const col = collection("Design Tokens");
    const v = variable("blue/500", col, "COLOR");
    v.codeSyntax.WEB = "old";
    const r: any = await updateVariable(ctx({ variable: v.id, scopes: [], codeSyntax: { WEB: null } }));
    expect(v.scopes).toEqual([]);
    expect(v.removeVariableCodeSyntax).toHaveBeenCalledWith("WEB");
    expect(r.changed).toEqual(["scopes", "codeSyntax"]);
  });

  it("setupTokens applies per-group scopes and one codeSyntax template to every token", async () => {
    await setupTokens(ctx({ colors: { "brand/blue": "#2563eb" }, numbers: { "space/4": 16 }, scopes: { colors: [], numbers: ["GAP"] }, codeSyntax: { WEB: "var(--{kebab})" } }));
    const byName = new Map([...vars.values()].map((v) => [v.name, v]));
    expect(byName.get("brand/blue").scopes).toEqual([]);
    expect(byName.get("space/4").scopes).toEqual(["GAP"]);
    expect(byName.get("space/4").codeSyntax.WEB).toBe("var(--space-4)");
  });

  it("setupTokens with a bad scope writes nothing", async () => {
    const e = await setupTokens(ctx({ numbers: { "space/4": 16 }, scopes: { numbers: ["ALL_FILLS"] } })).catch((x) => x);
    expect(e).toBeInstanceOf(HandlerError);
    expect(vars.size).toBe(0);
  });
});

describe("set_variable_mode", () => {
  function frame() {
    const f: any = {
      id: "1:1", type: "FRAME", name: "Screen", explicitVariableModes: {} as Record<string, string>,
      setExplicitVariableModeForCollection: vi.fn((c: any, m: string) => { f.explicitVariableModes[c.id] = m; }),
      clearExplicitVariableModeForCollection: vi.fn((c: any) => { delete f.explicitVariableModes[c.id]; }),
    };
    nodes["1:1"] = f;
    return f;
  }

  it("passes the collection OBJECT (the id form is deprecated under dynamic-page) and resolves names", async () => {
    const col = collection("Theme", ["Light", "Dark"]);
    const f = frame();
    const r: any = await setVariableMode(ctx({ nodeId: "1:1", collection: "theme", mode: "dark" }));
    expect(f.setExplicitVariableModeForCollection).toHaveBeenCalledWith(col, "m1");
    expect(r).toMatchObject({ collection: "Theme", mode: "Dark" });
  });

  it("mode: null clears the pin", async () => {
    const col = collection("Theme", ["Light", "Dark"]);
    const f = frame();
    f.explicitVariableModes[col.id] = "m1";
    await setVariableMode(ctx({ nodeId: "1:1", collection: col.id, mode: null }));
    expect(f.explicitVariableModes).toEqual({});
  });

  it("an unknown mode or collection names what exists", async () => {
    collection("Theme", ["Light", "Dark"]);
    frame();
    const e1 = (await setVariableMode(ctx({ nodeId: "1:1", collection: "Theme", mode: "Sepia" })).catch((x) => x)) as HandlerError;
    expect(e1.hint).toMatch(/Light, Dark/);
    const e2 = (await setVariableMode(ctx({ nodeId: "1:1", collection: "Brand", mode: "x" })).catch((x) => x)) as HandlerError;
    expect(e2.hint).toMatch(/Theme/);
  });
});

describe("live-Figma follow-ups (2026-12-01)", () => {
  it("create_variable is all or nothing: a refused mode removes the half-made variable", async () => {
    const col = collection("QA", ["Light"]);
    col.addMode = vi.fn(() => { throw new Error("in addMode: Limited to 1 modes only"); });
    const removed: string[] = [];
    (globalThis as any).figma.variables.createVariable = vi.fn((name: string, c: any, type: string) => {
      const v = variable(name, c, type);
      v.remove = () => { removed.push(v.name); vars.delete(v.id); };
      return v;
    });
    const e = await createVariable(ctx({ name: "qa/surface", collection: "QA", valuesByMode: { Light: "#fff", Dark: "#000" } })).catch((x) => x);
    expect(e).toBeTruthy();
    expect(removed).toEqual(["qa/surface"]);
    expect(vars.size).toBe(0);
  });
});
