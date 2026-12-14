import { beforeEach, describe, expect, it, vi } from "vitest";
import { getAnnotations, setAnnotations } from "../../../src/plugin/handlers/annotations.js";
import { findUsages } from "../../../src/plugin/handlers/usages.js";
import { makeContext } from "../../../src/plugin/context.js";
import { HandlerError } from "../../../src/plugin/errors.js";

const ctx = (p: Record<string, unknown>) => makeContext(p, () => {});
let nodes: Record<string, any>;
let cats: any[];
let page: any;

function node(id: string, type: string, parent: any, extra: Record<string, unknown> = {}): any {
  const n: any = { id, type, name: id, parent, children: [], annotations: [], ...extra };
  parent?.children.push(n);
  nodes[id] = n;
  return n;
}

beforeEach(() => {
  nodes = {};
  cats = [{ id: "cat:1", label: "Interaction", color: "violet", isPreset: true }];
  page = { id: "0:1", type: "PAGE", name: "Page 1", children: [], parent: null };
  (globalThis as any).figma = {
    mixed: Symbol("mixed"),
    currentPage: page,
    root: { children: [page] },
    loadAllPagesAsync: async () => {},
    getNodeByIdAsync: vi.fn(async (id: string) => nodes[id] ?? (id === page.id ? page : null)),
    annotations: {
      getAnnotationCategoriesAsync: async () => cats,
      addAnnotationCategoryAsync: vi.fn(async ({ label, color }: any) => {
        const c = { id: `cat:${cats.length + 1}`, label, color, isPreset: false };
        cats.push(c);
        return c;
      }),
    },
    variables: { getVariableByIdAsync: async () => null, getLocalVariablesAsync: async () => [], getLocalVariableCollectionsAsync: async () => [] },
  };
});

describe("annotations", () => {
  it("set: resolves an existing category by label, creates a missing one (with a warning), pins properties", async () => {
    const f = node("1:1", "FRAME", page);
    const c = ctx({ nodeId: "1:1", annotations: [{ label: "Tap → checkout", category: "interaction" }, { labelMarkdown: "**QA**", category: "QA", properties: ["width"] }] });
    const r: any = await setAnnotations(c);
    expect(f.annotations).toEqual([
      { label: "Tap → checkout", categoryId: "cat:1" },
      { labelMarkdown: "**QA**", properties: [{ type: "width" }], categoryId: "cat:2" },
    ]);
    expect(r.categoriesCreated).toEqual(["QA"]);
    expect(c.warnings.join(" ")).toMatch(/Created annotation category: QA/);
  });

  it("set: append keeps what was there; [] clears", async () => {
    const f = node("1:1", "FRAME", page, { annotations: [{ label: "old" }] });
    await setAnnotations(ctx({ nodeId: "1:1", annotations: ["new"], append: true }));
    expect(f.annotations.map((a: any) => a.label)).toEqual(["old", "new"]);
    await setAnnotations(ctx({ nodeId: "1:1", annotations: [] }));
    expect(f.annotations).toEqual([]);
  });

  it("set: a bad property fails before the layer changes", async () => {
    const f = node("1:1", "FRAME", page, { annotations: [{ label: "keep" }] });
    const e = await setAnnotations(ctx({ nodeId: "1:1", annotations: [{ label: "x", properties: ["colour"] }] })).catch((x) => x);
    expect(e).toBeInstanceOf(HandlerError);
    expect(f.annotations).toEqual([{ label: "keep" }]);
  });

  it("get: the page's annotated layers with category labels, plus the categories", async () => {
    const f = node("1:1", "FRAME", page);
    node("1:2", "TEXT", f, { annotations: [{ label: "Copy from CMS", categoryId: "cat:1", properties: [{ type: "fontSize" }] }] });
    node("1:3", "RECTANGLE", f);
    const r: any = await getAnnotations(ctx({}));
    expect(r.count).toBe(1);
    expect(r.nodes[0]).toMatchObject({ nodeId: "1:2", annotations: [{ label: "Copy from CMS", category: "Interaction", properties: ["fontSize"] }] });
    expect(r.categories[0]).toMatchObject({ label: "Interaction" });
  });
});

describe("annotation readback (live Figma, 2026-12-01)", () => {
  it("Figma fills labelMarkdown from a plain label — it is not echoed twice", async () => {
    node("1:1", "FRAME", page, { annotations: [{ label: "Plain note", labelMarkdown: "Plain note" }, { label: "a", labelMarkdown: "**a**" }] });
    const r: any = await getAnnotations(ctx({ nodeId: "1:1" }));
    expect(r.nodes[0].annotations).toEqual([{ label: "Plain note" }, { label: "a", labelMarkdown: "**a**" }]);
  });
});

describe("find_usages", () => {
  it("component set: instances of every variant, grouped per page", async () => {
    const set = node("2:0", "COMPONENT_SET", page, { name: "Button" });
    const a = node("2:1", "COMPONENT", set, { name: "State=Default" });
    const b = node("2:2", "COMPONENT", set, { name: "State=Hover" });
    const i1 = node("3:1", "INSTANCE", page);
    const i2 = node("3:2", "INSTANCE", page);
    a.getInstancesAsync = async () => [i1];
    b.getInstancesAsync = async () => [i2];
    const r: any = await findUsages(ctx({ component: "2:0" }));
    expect(r).toMatchObject({ component: "Button", layers: 2, usages: 2, byPage: { "Page 1": 2 } });
    expect(r.nodes.map((n: any) => n.fields[0])).toEqual(["instance of State=Default", "instance of State=Hover"]);
  });

  it("variable: field and paint bindings, one entry per layer", async () => {
    const v = { id: "VariableID:1", name: "color/primary", resolvedType: "COLOR" };
    (globalThis as any).figma.variables.getVariableByIdAsync = async (id: string) => (id === v.id ? v : null);
    node("4:1", "RECTANGLE", page, {
      boundVariables: { topLeftRadius: { id: "VariableID:9" } },
      fills: [{ type: "SOLID", boundVariables: { color: { id: v.id } } }],
      strokes: [{ type: "SOLID", boundVariables: { color: { id: v.id } } }],
    });
    node("4:2", "RECTANGLE", page, { fills: [], strokes: [] });
    const r: any = await findUsages(ctx({ variable: v.id }));
    expect(r).toMatchObject({ variable: "color/primary", layers: 1, usages: 2 });
    expect(r.nodes[0].fields.sort()).toEqual(["fills", "strokes"]);
  });

  it("exactly one target", async () => {
    const e = (await findUsages(ctx({ variable: "a", style: "b" })).catch((x) => x)) as HandlerError;
    expect(e.message).toMatch(/ONE of/);
  });
});
