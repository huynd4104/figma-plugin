import { beforeEach, describe, expect, it, vi } from "vitest";
import { serializeNode, newRefCollector, resolveRefs } from "../../src/plugin/serialize.js";
import {
  getDesignContext,
  getNode,
  readSelection,
  serializeTreeCapped,
} from "../../src/plugin/handlers/read.js";
import { makeContext } from "../../src/plugin/context.js";

/**
 * Design-to-code fidelity of figma_read (review 2026-12-01). `full` is what
 * get_node / read_selection return by default, and it used to drop everything
 * below — so code generated from a read came out top-left-aligned, borderless,
 * square-cornered, unrotated, with paragraphs cut at 120 characters, link
 * styling collapsed to "mixed", and instances that never said which component
 * they were.
 */

const MIXED = Symbol("mixed");
const SOLID = (r: number, g: number, b: number, extra: Record<string, unknown> = {}) => ({
  type: "SOLID",
  visible: true,
  opacity: 1,
  blendMode: "NORMAL",
  color: { r, g, b },
  ...extra,
});

let byId: Map<string, any>;

beforeEach(() => {
  byId = new Map();
  (globalThis as any).figma = {
    mixed: MIXED,
    getNodeByIdAsync: vi.fn(async (id: string) => byId.get(id) ?? null),
    getStyleByIdAsync: vi.fn(async (id: string) => (id === "S:fill" ? { id, name: "Color/Primary" } : null)),
    variables: {
      getVariableByIdAsync: vi.fn(async (id: string) =>
        id === "VariableID:1:1"
          ? { id, name: "space/4", resolvedType: "FLOAT", variableCollectionId: "C:1", codeSyntax: { WEB: "var(--space-4)" } }
          : null,
      ),
      getVariableCollectionByIdAsync: vi.fn(async () => ({ name: "Spacing" })),
    },
    currentPage: { id: "0:1", type: "PAGE", selection: [], children: [] },
  };
});

function frame(over: Record<string, unknown> = {}): any {
  return {
    id: "1:1",
    name: "Row",
    type: "FRAME",
    x: 0,
    y: 0,
    width: 300,
    height: 48,
    rotation: 0,
    visible: true,
    opacity: 1,
    blendMode: "PASS_THROUGH",
    fills: [],
    strokes: [],
    effects: [],
    cornerRadius: 0,
    layoutMode: "NONE",
    clipsContent: false,
    constraints: { horizontal: "MIN", vertical: "MIN" },
    layoutSizingHorizontal: "FIXED",
    layoutSizingVertical: "FIXED",
    minWidth: null,
    maxWidth: null,
    minHeight: null,
    maxHeight: null,
    children: [],
    ...over,
  };
}

describe("full detail: auto-layout, sizing, strokes, radii, rotation", () => {
  it("emits justify / align / wrap of an auto-layout frame (defaults omitted)", () => {
    const out = serializeNode(
      frame({
        layoutMode: "HORIZONTAL",
        itemSpacing: 8,
        paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 8,
        primaryAxisSizingMode: "FIXED",
        counterAxisSizingMode: "AUTO",
        primaryAxisAlignItems: "SPACE_BETWEEN",
        counterAxisAlignItems: "CENTER",
        layoutWrap: "WRAP",
        counterAxisSpacing: 12,
        counterAxisAlignContent: "AUTO",
      }),
      "full",
    );
    expect(out).toMatchObject({
      primaryAxisAlignItems: "SPACE_BETWEEN",
      counterAxisAlignItems: "CENTER",
      layoutWrap: "WRAP",
      counterAxisSpacing: 12,
    });
    expect(out).not.toHaveProperty("counterAxisAlignContent");
    // Defaults stay out of the response.
    const plain = serializeNode(frame({ layoutMode: "VERTICAL", primaryAxisAlignItems: "MIN", counterAxisAlignItems: "MIN", layoutWrap: "NO_WRAP" }), "full");
    expect(plain).not.toHaveProperty("primaryAxisAlignItems");
    expect(plain).not.toHaveProperty("layoutWrap");
  });

  it("says how a child sizes in its parent: FILL / HUG / ABSOLUTE / min-max", () => {
    const out = serializeNode(
      frame({ layoutSizingHorizontal: "FILL", layoutSizingVertical: "HUG", layoutPositioning: "ABSOLUTE", minWidth: 120, maxWidth: 480 }),
      "full",
    );
    expect(out).toMatchObject({
      layoutSizingHorizontal: "FILL",
      layoutSizingVertical: "HUG",
      layoutPositioning: "ABSOLUTE",
      minWidth: 120,
      maxWidth: 480,
    });
    expect(out).not.toHaveProperty("minHeight");
    expect(serializeNode(frame(), "full")).not.toHaveProperty("layoutSizingHorizontal");
  });

  it("stroke colour, weight per side, align and dash — not just a count", () => {
    const out = serializeNode(
      frame({
        strokes: [SOLID(0.9, 0.9, 0.9)],
        strokeWeight: MIXED,
        strokeTopWeight: 0, strokeRightWeight: 0, strokeBottomWeight: 1, strokeLeftWeight: 0,
        strokeAlign: "INSIDE",
        dashPattern: [4, 2],
      }),
      "full",
    );
    expect(out).toMatchObject({
      stroke: "#e6e6e6",
      strokeWeights: { t: 0, r: 0, b: 1, l: 0 },
      strokeAlign: "INSIDE",
      dashPattern: [4, 2],
    });
  });

  it("per-corner radii when they differ; rotation when non-zero", () => {
    const out = serializeNode(
      frame({ cornerRadius: MIXED, topLeftRadius: 16, topRightRadius: 16, bottomRightRadius: 0, bottomLeftRadius: 0, rotation: -45 }),
      "full",
    );
    expect(out.cornerRadii).toEqual({ tl: 16, tr: 16, br: 0, bl: 0 });
    expect(out.rotation).toBe(-45);
    expect(serializeNode(frame(), "compact")).not.toHaveProperty("rotation");
  });

  it("`fill` is the TOP-most visible solid with its paint opacity as alpha", () => {
    const out = serializeNode(
      frame({ fills: [SOLID(1, 1, 1), SOLID(0, 0, 0, { opacity: 0.1 })] }),
      "compact",
    );
    // Before: "#ffffff" (bottom paint) — a 10% scrim read as solid white.
    expect(out.fill).toBe("#0000001a");
  });

  it("non-default constraints and effects reach full detail", () => {
    const out = serializeNode(
      frame({
        constraints: { horizontal: "STRETCH", vertical: "MIN" },
        effects: [{ type: "DROP_SHADOW", visible: true, blendMode: "NORMAL", color: { r: 0, g: 0, b: 0, a: 0.25 }, offset: { x: 0, y: 4 }, radius: 8, spread: 0 }],
      }),
      "full",
    );
    expect(out.constraints).toEqual({ h: "STRETCH", v: "MIN" });
    expect(out.effects).toEqual([{ type: "DROP_SHADOW", radius: 8, hex: "#00000040", offset: { x: 0, y: 4 } }]);
    expect(serializeNode(frame(), "full")).not.toHaveProperty("constraints");
  });
});

describe("full detail: text", () => {
  function text(over: Record<string, unknown> = {}): any {
    return {
      ...frame(),
      id: "2:1",
      type: "TEXT",
      name: "Body",
      characters: "x".repeat(400),
      textAutoResize: "HEIGHT",
      fontSize: 16,
      fontName: { family: "Inter", style: "Regular" },
      lineHeight: { unit: "PIXELS", value: 24 },
      letterSpacing: { unit: "PERCENT", value: 0 },
      textCase: "ORIGINAL",
      textDecoration: "NONE",
      textAlignHorizontal: "LEFT",
      textAlignVertical: "TOP",
      paragraphSpacing: 0,
      textTruncation: "DISABLED",
      hyperlink: null,
      fills: [SOLID(0.1, 0.1, 0.1)],
      ...over,
    };
  }

  it("keeps the whole copy at full; compact stays a 120-character preview", () => {
    expect(serializeNode(text(), "full").characters).toHaveLength(400);
    expect(String(serializeNode(text(), "compact").characters)).toHaveLength(121);
  });

  it("typography is part of full (it used to be design-only)", () => {
    const out = serializeNode(text({ textTruncation: "ENDING", maxLines: 2, paragraphSpacing: 12 }), "full");
    expect(out.typography).toMatchObject({
      fontName: { family: "Inter", style: "Regular" },
      lineHeight: { unit: "PIXELS", value: 24 },
      textTruncation: "ENDING",
      maxLines: 2,
      paragraphSpacing: 12,
    });
  });

  it("mixed-style text comes back as style runs, not 'mixed'", () => {
    const segs = [
      { start: 0, end: 25, characters: "By continuing you agree ", fontName: { family: "Inter", style: "Regular" }, fontSize: 14, fills: [SOLID(0.4, 0.4, 0.4)], textDecoration: "NONE", textCase: "ORIGINAL", lineHeight: { unit: "AUTO" }, letterSpacing: { unit: "PERCENT", value: 0 }, hyperlink: null },
      { start: 25, end: 30, characters: "Terms", fontName: { family: "Inter", style: "Semi Bold" }, fontSize: 14, fills: [SOLID(0, 0.4, 1)], textDecoration: "UNDERLINE", textCase: "ORIGINAL", lineHeight: { unit: "AUTO" }, letterSpacing: { unit: "PERCENT", value: 0 }, hyperlink: { type: "URL", value: "https://x.test/terms" } },
    ];
    const getStyledTextSegments = vi.fn(() => segs);
    const out = serializeNode(
      text({ characters: "By continuing you agree Terms", fontName: MIXED, fills: MIXED, textDecoration: MIXED, getStyledTextSegments }),
      "full",
    );
    expect(out.segments).toEqual([
      { start: 0, end: 25, text: "By continuing you agree ", fontName: { family: "Inter", style: "Regular" }, fontSize: 14, fill: "#666666" },
      { start: 25, end: 30, text: "Terms", fontName: { family: "Inter", style: "Semi Bold" }, fontSize: 14, fill: "#0066ff", textDecoration: "UNDERLINE", hyperlink: { type: "URL", value: "https://x.test/terms" } },
    ]);
    // Uniform text never pays for the call.
    getStyledTextSegments.mockClear();
    serializeNode(text({ getStyledTextSegments }), "full");
    expect(getStyledTextSegments).not.toHaveBeenCalled();
  });
});

describe("refs: instance → main component, style and variable names", () => {
  it("names an instance's main component and set, and every style/variable id once", async () => {
    const set = { type: "COMPONENT_SET", name: "Button" };
    const main = { id: "5:1", name: "Size=md, State=default", key: "abc", parent: set, remote: false };
    const inst = frame({
      id: "3:1",
      type: "INSTANCE",
      name: "renamed layer",
      componentProperties: {},
      exposedInstances: [],
      fillStyleId: "S:fill",
      boundVariables: { itemSpacing: { type: "VARIABLE_ALIAS", id: "VariableID:1:1" } },
      getMainComponentAsync: vi.fn(async () => main),
    });
    const refs = newRefCollector();
    const out = serializeNode(inst, "design", refs);
    const resolved = await resolveRefs([out], refs);
    expect(out.mainComponent).toEqual({ id: "5:1", name: "Size=md, State=default", set: "Button", key: "abc" });
    expect(resolved).toEqual({
      styles: { "S:fill": "Color/Primary" },
      variables: { "VariableID:1:1": { name: "space/4", type: "FLOAT", web: "var(--space-4)", collection: "Spacing" } },
    });
  });

  it("get_node at full attaches mainComponent and the parent's auto-layout", async () => {
    const parent = frame({ id: "9:1", name: "Card", layoutMode: "VERTICAL", itemSpacing: 12, paddingLeft: 24, paddingRight: 24, paddingTop: 24, paddingBottom: 24, counterAxisAlignItems: "CENTER" });
    const inst = frame({
      id: "3:2",
      type: "INSTANCE",
      parent,
      componentProperties: {},
      getMainComponentAsync: vi.fn(async () => ({ id: "5:2", name: "Chip", parent: { type: "PAGE" } })),
    });
    byId.set("3:2", inst);
    const res = (await getNode(makeContext({ nodeId: "3:2" }, () => {}))) as any;
    expect(res.node.mainComponent).toEqual({ id: "5:2", name: "Chip" });
    expect(res.parentLayout).toMatchObject({ id: "9:1", layoutMode: "VERTICAL", itemSpacing: 12, counterAxisAlignItems: "CENTER" });
  });

  it("compact reads stay lean: no lookups at all", async () => {
    const getMainComponentAsync = vi.fn();
    byId.set("3:3", frame({ id: "3:3", type: "INSTANCE", componentProperties: {}, getMainComponentAsync }));
    await getNode(makeContext({ nodeId: "3:3", detail: "compact" }, () => {}));
    expect(getMainComponentAsync).not.toHaveBeenCalled();
  });
});

describe("read budgets (review 2026-12-01)", () => {
  function wide(n: number): any {
    return frame({ id: "0:9", type: "FRAME", children: Array.from({ length: n }, (_, i) => frame({ id: `7:${i}` })) });
  }

  it("a root with more children than maxNodes shows the first ones and says how many", () => {
    const { tree, truncated } = serializeTreeCapped(wide(50), "sparse", 3, 11);
    expect(truncated).toBe(true);
    expect(tree.children).toHaveLength(10);
    expect(tree).toMatchObject({ childrenTruncated: 50, childrenShown: 10 });
  });

  it("a non-root child list is still all-or-none", () => {
    const root = frame({ id: "0:8", children: [wide(50)] });
    const { tree } = serializeTreeCapped(root, "sparse", 3, 11);
    const inner = (tree.children as any[])[0];
    expect(inner.children).toBeUndefined();
    expect(inner.childrenTruncated).toBe(50);
  });

  it("read_selection is capped (it used to serialize every node of the selection)", async () => {
    (globalThis as any).figma.currentPage.selection = [wide(5000)];
    const res = (await readSelection(makeContext({ detail: "sparse" }, () => {}))) as any;
    expect(res.truncated).toBe(true);
    expect(res.nodeCount).toBeLessThanOrEqual(3000);
  });

  it("get_design_context scoped to a node carries parentLayout", async () => {
    const parent = frame({ id: "9:2", layoutMode: "HORIZONTAL", itemSpacing: 4, paddingLeft: 0, paddingRight: 0, paddingTop: 0, paddingBottom: 0 });
    byId.set("4:1", frame({ id: "4:1", parent }));
    const res = (await getDesignContext(makeContext({ nodeId: "4:1" }, () => {}))) as any;
    expect(res.parentLayout).toMatchObject({ id: "9:2", layoutMode: "HORIZONTAL", itemSpacing: 4 });
  });
});

describe("design detail stays lean (live read 2026-12-01)", () => {
  it("does not repeat default layout fields on every node; rounds Figma's float typography", () => {
    const out = serializeNode(frame({ layoutAlign: "INHERIT", layoutGrow: 0, layoutPositioning: "AUTO" }), "design");
    expect(out).not.toHaveProperty("constraints");
    expect(out).not.toHaveProperty("layoutAlign");
    expect(out).not.toHaveProperty("layoutGrow");
    expect(out).not.toHaveProperty("layoutPositioning");
    const t = serializeNode(
      { ...frame(), type: "TEXT", characters: "x", textAutoResize: "HEIGHT", fontSize: 9, fontName: { family: "Inter", style: "Regular" }, lineHeight: { unit: "PIXELS", value: 13.050000190734863 }, letterSpacing: { unit: "PERCENT", value: 0 }, textCase: "ORIGINAL", textDecoration: "NONE", textAlignHorizontal: "LEFT", textAlignVertical: "TOP" },
      "full",
    );
    expect((t.typography as any).lineHeight).toEqual({ unit: "PIXELS", value: 13.05 });
  });

  it("strokesIncludedInLayout only when there is a stroke to include", () => {
    const base = { layoutMode: "VERTICAL", strokesIncludedInLayout: true, primaryAxisAlignItems: "MIN", counterAxisAlignItems: "MIN", layoutWrap: "NO_WRAP" };
    expect(serializeNode(frame(base), "compact")).not.toHaveProperty("strokesIncludedInLayout");
    expect(serializeNode(frame({ ...base, strokes: [SOLID(0, 0, 0)] }), "compact").strokesIncludedInLayout).toBe(true);
  });
});
