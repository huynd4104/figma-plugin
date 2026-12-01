import { beforeEach, describe, expect, it, vi } from "vitest";
import { applySizingProps } from "../../../src/plugin/layout-sizing.js";
import { modify } from "../../../src/plugin/handlers/write.js";
import { parseLineHeight, parseLetterSpacing } from "../../../src/plugin/handlers/styles.js";
import { makeContext } from "../../../src/plugin/context.js";
import { HandlerError } from "../../../src/plugin/errors.js";
import { ErrorCode } from "../../../src/shared/protocol.js";

/**
 * Write-side design fidelity (review 2026-12-01). Neither create nor modify
 * read `layoutSizingHorizontal/Vertical`, `layoutPositioning`, min/max or
 * `constraints` — the call returned ok and the button kept hugging its label.
 * They are now applied with the context checks Figma enforces, and every skip
 * is a warning rather than a silent drop or a mid-node INTERNAL error.
 */

const MIXED = Symbol("mixed");

function node(over: Record<string, unknown> = {}): any {
  return {
    id: "1:1",
    type: "FRAME",
    name: "n",
    x: 0,
    y: 0,
    width: 100,
    height: 40,
    layoutMode: "NONE",
    layoutSizingHorizontal: "FIXED",
    layoutSizingVertical: "FIXED",
    layoutPositioning: "AUTO",
    layoutAlign: "INHERIT",
    layoutGrow: 0,
    primaryAxisSizingMode: "AUTO",
    counterAxisSizingMode: "AUTO",
    minWidth: null,
    maxWidth: null,
    minHeight: null,
    maxHeight: null,
    constraints: { horizontal: "MIN", vertical: "MIN" },
    fills: [],
    strokes: [],
    parent: null,
    resize(w: number, h: number) {
      this.width = w;
      this.height = h;
      // Figma: a resize pins both axes to FIXED.
      this.layoutSizingHorizontal = "FIXED";
      this.layoutSizingVertical = "FIXED";
    },
    ...over,
  };
}

const autoParent = (mode = "VERTICAL") => node({ id: "0:2", layoutMode: mode });

describe("applySizingProps", () => {
  it("FILL inside an auto-layout parent is applied", () => {
    const n = node();
    const warns: string[] = [];
    applySizingProps(n, { layoutSizingHorizontal: "fill" }, autoParent(), (m) => warns.push(m));
    expect(n.layoutSizingHorizontal).toBe("FILL");
    expect(warns).toEqual([]);
  });

  it("FILL with no auto-layout parent is skipped with a reason, not thrown", () => {
    const n = node();
    const warns: string[] = [];
    applySizingProps(n, { layoutSizingHorizontal: "FILL" }, node({ id: "0:3" }), (m) => warns.push(m));
    expect(n.layoutSizingHorizontal).toBe("FIXED");
    expect(warns[0]).toMatch(/needs an auto-layout parent/);
  });

  it("HUG on a node with nothing to hug is skipped; on an auto-layout frame it applies", () => {
    const rect = node({ type: "RECTANGLE" });
    const warns: string[] = [];
    applySizingProps(rect, { layoutSizingVertical: "HUG" }, autoParent(), (m) => warns.push(m));
    expect(rect.layoutSizingVertical).toBe("FIXED");
    expect(warns[0]).toMatch(/HUG/);
    const al = node({ layoutMode: "HORIZONTAL" });
    applySizingProps(al, { layoutSizingVertical: "HUG" }, autoParent(), () => {});
    expect(al.layoutSizingVertical).toBe("HUG");
  });

  it("ABSOLUTE leaves the flow and lands at the x/y asked for", () => {
    const n = node({ x: 12, y: 0 });
    applySizingProps(n, { layoutPositioning: "ABSOLUTE", x: 280, y: -8 }, autoParent(), () => {});
    expect(n.layoutPositioning).toBe("ABSOLUTE");
    expect([n.x, n.y]).toEqual([280, -8]);
  });

  it("an ABSOLUTE overhang inside a clipping parent is reported (it was silently cut off on live Figma)", () => {
    const parent = { ...autoParent(), clipsContent: true, width: 342, height: 244, name: "Card" };
    const warns: string[] = [];
    applySizingProps(node({ width: 20, height: 20 }), { layoutPositioning: "ABSOLUTE", x: 310, y: -6 }, parent, (m) => warns.push(m));
    expect(warns[0]).toMatch(/clips its content/);
    const inside: string[] = [];
    applySizingProps(node({ width: 20, height: 20 }), { layoutPositioning: "ABSOLUTE", x: 10, y: 10 }, parent, (m) => inside.push(m));
    expect(inside).toEqual([]);
  });

  it("min/max apply in auto-layout context and are refused outside it", () => {
    const n = node();
    applySizingProps(n, { minWidth: 120, maxWidth: 480 }, autoParent(), () => {});
    expect([n.minWidth, n.maxWidth]).toEqual([120, 480]);
    const free = node();
    const warns: string[] = [];
    applySizingProps(free, { minWidth: 120 }, node({ id: "0:4" }), (m) => warns.push(m));
    expect(free.minWidth).toBeNull();
    expect(warns[0]).toMatch(/auto-layout/);
  });

  it("constraints accept {horizontal, vertical} and the short {h, v}", () => {
    const n = node();
    applySizingProps(n, { constraints: { h: "stretch", v: "max" } }, node({ id: "0:5" }), () => {});
    expect(n.constraints).toEqual({ horizontal: "STRETCH", vertical: "MAX" });
  });

  it("a value Figma rejects becomes a warning, not a half-applied node", () => {
    const n = node();
    Object.defineProperty(n, "layoutSizingHorizontal", {
      get: () => "FIXED",
      set: () => {
        throw new Error("in an unsupported context");
      },
    });
    const warns: string[] = [];
    applySizingProps(n, { layoutSizingHorizontal: "FILL" }, autoParent(), (m) => warns.push(m));
    expect(warns[0]).toMatch(/rejected by Figma/);
  });
});

describe("modify", () => {
  let nodes: Record<string, any>;
  beforeEach(() => {
    nodes = {};
    (globalThis as any).figma = {
      mixed: MIXED,
      getNodeByIdAsync: vi.fn(async (id: string) => nodes[id] ?? null),
      loadFontAsync: vi.fn(async () => {}),
      variables: {
        getLocalVariablesAsync: vi.fn(async () => [{ id: "VariableID:9", name: "color/primary", resolvedType: "COLOR", variableCollectionId: "C:1" }]),
        getLocalVariableCollectionsAsync: vi.fn(async () => [{ id: "C:1", name: "Colors", variableIds: ["VariableID:9"], modes: [] }]),
        setBoundVariableForPaint: vi.fn((p: any, _f: string, v: any) => ({ ...p, boundVariables: { color: { type: "VARIABLE_ALIAS", id: v.id } } })),
      },
      currentPage: { id: "0:1", type: "PAGE", selection: [], children: [] },
    };
  });
  const ctx = (params: Record<string, unknown>) => makeContext(params, () => {});

  it("layoutSizingHorizontal:FILL in the same call as a resize wins over the resize", async () => {
    const parent = autoParent();
    nodes["1:1"] = node({ parent });
    await modify(ctx({ nodeId: "1:1", props: { h: 56, layoutSizingHorizontal: "FILL" } }));
    expect(nodes["1:1"].layoutSizingHorizontal).toBe("FILL");
    expect(nodes["1:1"].height).toBe(56);
  });

  it("fill:\"$token\" binds the variable (it returned ok and changed nothing)", async () => {
    nodes["1:1"] = node();
    await modify(ctx({ nodeId: "1:1", props: { fill: "$color/primary" } }));
    expect(nodes["1:1"].fills[0].boundVariables.color.id).toBe("VariableID:9");
  });

  it("fill:\"transparent\" clears the fills; an unreadable colour is reported", async () => {
    nodes["1:1"] = node({ fills: [{ type: "SOLID", color: { r: 1, g: 1, b: 1 } }] });
    await modify(ctx({ nodeId: "1:1", props: { fill: "transparent" } }));
    expect(nodes["1:1"].fills).toEqual([]);
    const c = ctx({ nodeId: "1:1", props: { fill: "white" } });
    await modify(c);
    expect(c.warnings.some((w) => /not a colour this tool reads/.test(w))).toBe(true);
  });

  it("layoutWrap on a VERTICAL frame is a warning, not a throw halfway through", async () => {
    nodes["1:1"] = node({ layoutMode: "VERTICAL", layoutWrap: "NO_WRAP" });
    Object.defineProperty(nodes["1:1"], "layoutWrap", {
      get: () => "NO_WRAP",
      set: () => {
        throw new Error("layoutWrap requires HORIZONTAL");
      },
    });
    const c = ctx({ nodeId: "1:1", props: { layoutWrap: "WRAP", name: "kept" } });
    await modify(c);
    expect(nodes["1:1"].name).toBe("kept");
    expect(c.warnings.some((w) => /only valid on a HORIZONTAL/.test(w))).toBe(true);
  });

  it("STRETCH on a hugging HORIZONTAL button under a VERTICAL parent pins its width axis FIXED", async () => {
    // child-layout.ts existed for exactly this and was never imported.
    nodes["1:1"] = node({ layoutMode: "HORIZONTAL", primaryAxisSizingMode: "AUTO", parent: autoParent("VERTICAL") });
    await modify(ctx({ nodeId: "1:1", props: { layoutAlign: "STRETCH" } }));
    expect(nodes["1:1"].layoutAlign).toBe("STRETCH");
    expect(nodes["1:1"].primaryAxisSizingMode).toBe("FIXED");
  });
});

describe("lineHeight / letterSpacing spellings", () => {
  it("a CSS multiplier is a percentage, not 1.5px", () => {
    expect(parseLineHeight(1.5)).toEqual({ unit: "PERCENT", value: 150 });
    expect(parseLineHeight("1.25")).toEqual({ unit: "PERCENT", value: 125 });
    expect(parseLineHeight(24)).toEqual({ unit: "PIXELS", value: 24 });
    expect(parseLineHeight("24px")).toEqual({ unit: "PIXELS", value: 24 });
  });

  it("em letter-spacing is a percentage of the font size; px strings are accepted", () => {
    expect(parseLetterSpacing("0.02em")).toEqual({ unit: "PERCENT", value: 2 });
    expect(parseLetterSpacing("-0.5px")).toEqual({ unit: "PIXELS", value: -0.5 });
  });

  it("a bad value is INVALID_PARAMS with a hint (it was a bare Error → INTERNAL)", () => {
    const e = (() => {
      try {
        parseLineHeight("tall");
      } catch (x) {
        return x;
      }
    })() as HandlerError;
    expect(e).toBeInstanceOf(HandlerError);
    expect(e.code).toBe(ErrorCode.INVALID_PARAMS);
    expect(e.hint).toMatch(/multiplier/);
  });
});
