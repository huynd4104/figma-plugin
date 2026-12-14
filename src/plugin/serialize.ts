/// <reference types="@figma/plugin-typings" />
import { describeMotion } from "./motion-util.js";
import { r2 } from "./num.js";
import { rgbToHex, rgbaToHex } from "./color-util.js";

export type Detail = "sparse" | "compact" | "full" | "design";

/** Longest text copy a full/design read returns verbatim (a safety cap, not a preview). */
const TEXT_MAX_CHARS = 5000;

export interface SerializedNode {
  id: string;
  name: string;
  type: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  [k: string]: unknown;
}

/** Rounded {x,y,w,h} from a node, when it has geometry. */
function geom(node: BaseNode): Partial<SerializedNode> {
  const out: Partial<SerializedNode> = {};
  if ("x" in node) out.x = r2((node as LayoutMixin).x);
  if ("y" in node) out.y = r2((node as LayoutMixin).y);
  if ("width" in node) out.w = r2((node as LayoutMixin).width);
  if ("height" in node) out.h = r2((node as LayoutMixin).height);
  return out;
}

/**
 * The TOP-MOST visible solid of a paint list as hex, with the paint's own
 * opacity folded in as alpha (`#00000019` for a 10% black overlay). Figma
 * stores paints bottom→top, so the last visible solid is the one you see;
 * reading the first one and dropping its opacity reported a 10% scrim as
 * solid black.
 */
function topSolidHex(paints: unknown): string | undefined {
  if (paints === figma.mixed || !Array.isArray(paints)) return undefined;
  for (let i = paints.length - 1; i >= 0; i--) {
    const f = paints[i] as Paint;
    if (f && f.type === "SOLID" && f.visible !== false) {
      const a = f.opacity ?? 1;
      return a < 1 ? rgbaToHex({ ...f.color, a }) : rgbToHex(f.color);
    }
  }
  return undefined;
}

function primaryFillHex(node: BaseNode): string | undefined {
  if (!("fills" in node)) return undefined;
  return topSolidHex((node as GeometryMixin).fills);
}

/** Read a property that may throw (unsupported on this node type) → undefined. */
function safe<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

/**
 * Collects what a synchronous walk cannot resolve — an instance's main
 * component is only reachable through `getMainComponentAsync` under
 * documentAccess:"dynamic-page". `resolveRefs` fills them in afterwards.
 */
export interface RefCollector {
  instances: Array<{ node: InstanceNode; out: SerializedNode }>;
}

export function newRefCollector(): RefCollector {
  return { instances: [] };
}

/**
 * Serialize a single node at the requested detail level. Sparse keeps only
 * id/name/type/x/y/w/h; compact adds a few meaningful fields; full adds fills,
 * layout, text props. `design` is the rich mode used for design.md/component
 * intelligence: styles, variables, component props, constraints and effects.
 */
export function serializeNode(
  node: BaseNode,
  detail: Detail = "compact",
  refs?: RefCollector,
): SerializedNode {
  const base: SerializedNode = {
    id: node.id,
    name: node.name,
    type: node.type,
    ...geom(node),
  };
  // A variant's own name ("Size=sm, State=hover") does not say WHICH component
  // it is; the set's name does. Cheap, and every reader wants it.
  if (node.type === "COMPONENT" && node.parent?.type === "COMPONENT_SET") base.set = node.parent.name;
  if (detail === "sparse") return base;

  // x/y/w/h are the UNROTATED box; without the angle a 45° badge reads as an
  // axis-aligned box in the wrong place.
  if ("rotation" in node) {
    const rot = (node as LayoutMixin).rotation;
    if (typeof rot === "number" && Math.abs(rot) > 0.01) base.rotation = r2(rot);
  }
  if ("visible" in node && !(node as SceneNode).visible) base.visible = false;
  if ("opacity" in node) {
    const o = (node as BlendMixin).opacity;
    if (o !== 1) base.opacity = r2(o);
  }
  // A VECTOR's own geometry, in PARENT coordinates — the same `points` shape
  // create and modify take. Without it an agent asked to move an arrow's
  // connection point has no way to see where the arrow currently is.
  if (node.type === "VECTOR") {
    const pts = polylinePoints(node as VectorNode);
    if (pts) base.points = pts;
  }

  if ("layoutMode" in node) {
    const f = node as FrameNode;
    if (f.layoutMode !== "NONE") {
      base.layoutMode = f.layoutMode;
      base.itemSpacing = f.itemSpacing;
      base.padding = {
        l: f.paddingLeft,
        r: f.paddingRight,
        t: f.paddingTop,
        b: f.paddingBottom,
      };
      base.primaryAxisSizingMode = f.primaryAxisSizingMode;
      base.counterAxisSizingMode = f.counterAxisSizingMode;
      // justify-content / align-items / flex-wrap. Without them a centred,
      // space-between, wrapping row read as a top-left stack. Defaults
      // (MIN, NO_WRAP) are omitted.
      if (f.primaryAxisAlignItems && f.primaryAxisAlignItems !== "MIN") base.primaryAxisAlignItems = f.primaryAxisAlignItems;
      if (f.counterAxisAlignItems && f.counterAxisAlignItems !== "MIN") base.counterAxisAlignItems = f.counterAxisAlignItems;
      if (f.layoutWrap === "WRAP") {
        base.layoutWrap = "WRAP";
        if (typeof f.counterAxisSpacing === "number") base.counterAxisSpacing = f.counterAxisSpacing;
        if (f.counterAxisAlignContent && f.counterAxisAlignContent !== "AUTO") base.counterAxisAlignContent = f.counterAxisAlignContent;
      }
      // Only meaningful with a stroke to include (Figma reports true on most frames).
      if (f.strokesIncludedInLayout === true && Array.isArray(f.strokes) && f.strokes.length > 0) base.strokesIncludedInLayout = true;
      if (f.itemReverseZIndex === true) base.itemReverseZIndex = true;
    }
    if (f.clipsContent) base.clipsContent = true;
  }
  if (node.type === "TEXT") {
    const t = node as TextNode;
    // compact is an outline (and every write's echo): a preview is enough.
    // full/design are what code is generated from — the copy must be whole.
    const cap = detail === "compact" ? 120 : TEXT_MAX_CHARS;
    const chars = t.characters;
    base.characters = chars.length > cap ? chars.slice(0, cap) + "…" : chars;
    if (chars.length > cap && detail !== "compact") base.charactersTotal = chars.length;
    base.textAutoResize = t.textAutoResize;
    const fs = t.fontSize;
    if (fs !== figma.mixed) base.fontSize = fs;
  }

  if (detail === "compact") {
    const hex = primaryFillHex(node);
    if (hex) base.fill = hex;
    if ("children" in node) {
      base.childCount = (node as ChildrenMixin).children.length;
    }
    return base;
  }

  // full / design
  const hex = primaryFillHex(node);
  if (hex) base.fill = hex;
  addFullFields(base, node);
  if ("children" in node) {
    base.childCount = (node as ChildrenMixin).children.length;
  }
  if (node.type === "INSTANCE" && refs) refs.instances.push({ node: node as InstanceNode, out: base });
  const reactions = summarizeReactions(node);
  if (reactions) {
    base.reactions = reactions;
    // HOW each link animates — trigger, transition (SMART_ANIMATE…), duration,
    // easing curve or spring, a CSS timing string — for code that has to
    // reproduce the prototype. Only nodes with reactions pay for it.
    base.motion = describeMotion((node as SceneNode & { reactions?: readonly Reaction[] }).reactions);
  }
  if (detail !== "design") {
    return base;
  }

  addDesignFields(base, node);
  return base;
}

/**
 * What `full` adds over `compact`: everything code generation needs to
 * reproduce a node — stroke geometry, per-corner radii, how the node sizes
 * inside its auto-layout parent, min/max, constraints, effects and complete
 * typography. Defaults are omitted, so a plain rectangle pays nothing.
 * `design` then adds paint arrays, style/variable references and component
 * internals on top.
 */
function addFullFields(base: SerializedNode, node: BaseNode): void {
  const n = node as Partial<FrameNode> & Partial<TextNode> & Record<string, unknown>;

  // Strokes: colour + weight (per side when they differ) + align + dash.
  if ("strokes" in node && Array.isArray(n.strokes) && n.strokes.length > 0) {
    const strokes = n.strokes as readonly Paint[];
    base.strokeCount = strokes.length;
    const sHex = topSolidHex(strokes);
    if (sHex) base.stroke = sHex;
    const w = n.strokeWeight;
    if (w === figma.mixed || w === undefined) {
      const sides = {
        t: safe(() => n.strokeTopWeight as number),
        r: safe(() => n.strokeRightWeight as number),
        b: safe(() => n.strokeBottomWeight as number),
        l: safe(() => n.strokeLeftWeight as number),
      };
      if (sides.t !== undefined) base.strokeWeights = sides;
    } else if (typeof w === "number") {
      base.strokeWeight = r2(w);
    }
    if (typeof n.strokeAlign === "string") base.strokeAlign = n.strokeAlign;
    const dash = n.dashPattern as readonly number[] | undefined;
    if (Array.isArray(dash) && dash.length > 0) base.dashPattern = dash.map(r2);
    const cap = n.strokeCap;
    if (typeof cap === "string" && cap !== "NONE") base.strokeCap = cap;
    const join = n.strokeJoin;
    if (typeof join === "string" && join !== "MITER") base.strokeJoin = join;
  }

  // Corner radius — per corner when they differ (a 16/16/0/0 sheet read as
  // square before).
  if ("cornerRadius" in node) {
    const cr = n.cornerRadius;
    if (cr === figma.mixed) {
      base.cornerRadii = {
        tl: r2((n.topLeftRadius as number) ?? 0),
        tr: r2((n.topRightRadius as number) ?? 0),
        br: r2((n.bottomRightRadius as number) ?? 0),
        bl: r2((n.bottomLeftRadius as number) ?? 0),
      };
    } else if (typeof cr === "number" && cr !== 0) {
      base.cornerRadius = r2(cr);
    }
    const sm = n.cornerSmoothing;
    if (typeof sm === "number" && sm > 0) base.cornerSmoothing = r2(sm);
  }

  // How the node sizes and sits inside an auto-layout parent: FILL vs HUG vs
  // FIXED is the difference between `flex: 1`, `width: fit-content` and a
  // pixel width. FIXED (the default) is omitted.
  const sh = safe(() => n.layoutSizingHorizontal);
  if (sh && sh !== "FIXED") base.layoutSizingHorizontal = sh;
  const sv = safe(() => n.layoutSizingVertical);
  if (sv && sv !== "FIXED") base.layoutSizingVertical = sv;
  if (n.layoutPositioning === "ABSOLUTE") base.layoutPositioning = "ABSOLUTE";
  if (typeof n.layoutGrow === "number" && n.layoutGrow !== 0) base.layoutGrow = n.layoutGrow;
  if (n.layoutAlign === "STRETCH") base.layoutAlign = "STRETCH";
  for (const k of ["minWidth", "maxWidth", "minHeight", "maxHeight"] as const) {
    const v = safe(() => n[k]);
    if (typeof v === "number") base[k] = r2(v);
  }

  if ("constraints" in node) {
    const c = n.constraints as Constraints | undefined;
    if (c && (c.horizontal !== "MIN" || c.vertical !== "MIN")) base.constraints = { h: c.horizontal, v: c.vertical };
  }
  if ("effects" in node) {
    const effects = compactEffects(n.effects);
    if (!Array.isArray(effects) || effects.length > 0) base.effects = effects;
  }
  const blend = n.blendMode;
  if (typeof blend === "string" && blend !== "PASS_THROUGH" && blend !== "NORMAL") base.blendMode = blend;
  if (n.isMask === true) base.isMask = true;

  if (node.type === "TEXT") {
    const t = node as TextNode;
    base.typography = compactTypography(t);
    const segments = styledSegments(t);
    if (segments) base.segments = segments;
  }
}

/** Most style runs one text node reports; past it the node says how many it had. */
const MAX_TEXT_SEGMENTS = 60;

/**
 * Style runs of a text node whose font, size, colour or decoration varies
 * ("By continuing you agree to the **Terms**"). Without them every one of
 * those reads as the string "mixed" and the link's weight and colour are
 * lost. Only mixed nodes pay for the call.
 */
function styledSegments(t: TextNode): Array<Record<string, unknown>> | Record<string, unknown> | undefined {
  const m = figma.mixed;
  const varies =
    t.fontName === m || t.fontSize === m || t.fills === m || t.textDecoration === m ||
    t.textCase === m || t.lineHeight === m || t.letterSpacing === m ||
    (t as { hyperlink?: unknown }).hyperlink === m;
  if (!varies || typeof t.getStyledTextSegments !== "function") return undefined;
  const raw = safe(() =>
    t.getStyledTextSegments([
      "fontName", "fontSize", "fills", "textDecoration", "textCase", "lineHeight", "letterSpacing", "hyperlink",
    ]),
  );
  if (!raw) return undefined;
  const out = raw.slice(0, MAX_TEXT_SEGMENTS).map((seg) => {
    const o: Record<string, unknown> = {
      start: seg.start,
      end: seg.end,
      text: seg.characters.length > 200 ? seg.characters.slice(0, 200) + "…" : seg.characters,
      fontName: plainValue(seg.fontName),
      fontSize: seg.fontSize,
    };
    const hex = topSolidHex(seg.fills);
    if (hex) o.fill = hex;
    if (seg.textDecoration && seg.textDecoration !== "NONE") o.textDecoration = seg.textDecoration;
    if (seg.textCase && seg.textCase !== "ORIGINAL") o.textCase = seg.textCase;
    if (seg.lineHeight && (seg.lineHeight as { unit?: string }).unit !== "AUTO") o.lineHeight = roundUnitValue(plainValue(seg.lineHeight));
    if (seg.letterSpacing && (seg.letterSpacing as { value?: number }).value !== 0) o.letterSpacing = roundUnitValue(plainValue(seg.letterSpacing));
    if (seg.hyperlink) o.hyperlink = plainValue(seg.hyperlink);
    return o;
  });
  return raw.length > MAX_TEXT_SEGMENTS ? { runs: out, total: raw.length } : out;
}

/**
 * Prototype links, compactly — `"AFTER_TIMEOUT 2s → 12:34 NAVIGATE"`.
 *
 * `set_reactions` could write a prototype link and nothing could read one
 * back, which made a wiring bug invisible to everything except playing the
 * prototype by hand. Only nodes that actually have reactions pay for this
 * (they are a handful in any file), the same rule empty strokes and effects
 * already follow.
 */
function summarizeReactions(node: BaseNode): string[] | null {
  if (!("reactions" in node)) return null;
  const list = (node as SceneNode & { reactions?: readonly Reaction[] }).reactions;
  if (!list || list.length === 0) return null;
  const out: string[] = [];
  for (const reaction of list) {
    const trigger = reaction.trigger as
      | (Record<string, unknown> & { type?: string; timeout?: number; delay?: number })
      | null;
    let when = String(trigger?.type ?? "?");
    const wait = trigger?.timeout ?? trigger?.delay;
    // Figma stores timeout/delay in MILLISECONDS as a 32-bit float — 1800 can
    // come back as 1799.9999…. Shown in seconds like every other duration
    // this tool reports, rounded so Figma's storage noise reads as the value
    // we wrote.
    if (typeof wait === "number") when += ` ${Math.round((wait / 1000) * 100) / 100}s`;
    const actions = [
      ...(reaction.action ? [reaction.action] : []),
      ...((reaction as Reaction & { actions?: readonly Action[] }).actions ?? []),
    ];
    const seen = new Set<string>();
    for (const action of actions) {
      const a = action as Record<string, unknown> | null;
      if (!a) continue;
      const type = String(a.type ?? "?");
      const where =
        type === "NODE"
          ? `${String(a.destinationId ?? "?")} ${String(a.navigation ?? "NAVIGATE")}`
          : type === "URL"
            ? String(a.url ?? "")
            : type;
      const transition = a.transition as { type?: string } | null | undefined;
      const how = transition?.type ? ` ${transition.type}` : "";
      const line = `${when} → ${where}${how}`;
      if (seen.has(line)) continue; // action and actions[0] are the same link
      seen.add(line);
      out.push(line);
    }
  }
  return out.length > 0 ? out : null;
}

/**
 * Iterative (NOT recursive) depth-limited subtree serialization. Returns a
 * tree of nodes each with a `children` array up to `maxDepth`.
 */
export function serializeTree(
  root: BaseNode,
  detail: Detail,
  maxDepth: number,
  refs?: RefCollector,
): SerializedNode {
  interface Frame {
    node: BaseNode;
    depth: number;
    out: SerializedNode;
  }
  const rootOut = serializeNode(root, detail, refs);
  const stack: Frame[] = [{ node: root, depth: 0, out: rootOut }];
  while (stack.length > 0) {
    const frame = stack.pop() as Frame;
    if (frame.depth >= maxDepth) continue;
    if (!("children" in frame.node)) continue;
    const kids = (frame.node as ChildrenMixin).children;
    const childOut: SerializedNode[] = [];
    for (const kid of kids) {
      const so = serializeNode(kid, detail, refs);
      childOut.push(so);
      stack.push({ node: kid, depth: frame.depth + 1, out: so });
    }
    if (childOut.length > 0) frame.out.children = childOut;
  }
  return rootOut;
}

export function normalizeDetail(v: unknown): Detail {
  return v === "sparse" || v === "full" || v === "design" ? v : "compact";
}

/**
 * Read `componentPropertyDefinitions` without throwing.
 *
 * The Figma getter is only valid on a COMPONENT_SET or a *non-variant*
 * COMPONENT. On a variant COMPONENT (one whose parent is a COMPONENT_SET) the
 * getter throws — a variant has no definitions of its own; they live on the
 * parent set. So for a variant we read the field off the parent SET instead of
 * returning nothing, so callers still surface the component's real property
 * keys. Returns `null` only for non-component nodes. The property-key `in`
 * check is not enough on its own: the key exists on every COMPONENT, but
 * *reading* it throws for variants.
 */
export function readComponentPropertyDefinitions(node: BaseNode): Record<string, unknown> | null {
  const type = (node as { type?: string }).type;
  if (type !== "COMPONENT" && type !== "COMPONENT_SET") return null;
  let source: BaseNode = node;
  if (type === "COMPONENT") {
    const parent = (node as { parent?: BaseNode | null }).parent;
    if (parent?.type === "COMPONENT_SET") source = parent;
  }
  return plainValue(
    (source as { componentPropertyDefinitions?: unknown }).componentPropertyDefinitions,
  ) as Record<string, unknown>;
}

function addDesignFields(base: SerializedNode, node: BaseNode): void {
  const styleRefs = styleReferences(node);
  if (Object.keys(styleRefs).length > 0) base.styleRefs = styleRefs;

  const bound = plainBoundVariables((node as { boundVariables?: unknown }).boundVariables);
  if (bound && Object.keys(bound).length > 0) base.boundVariables = bound;

  // A frame/page pinned to a mode (set_variable_mode): collection id → mode id.
  const modes = (node as { explicitVariableModes?: Record<string, string> }).explicitVariableModes;
  if (modes && typeof modes === "object" && Object.keys(modes).length > 0) base.explicitVariableModes = { ...modes };

  if ("fills" in node) {
    const fills = compactPaints((node as GeometryMixin).fills);
    if (!Array.isArray(fills) || fills.length > 0) base.fills = fills;
  }
  if ("strokes" in node) {
    const strokes = compactPaints((node as GeometryMixin).strokes);
    if (!Array.isArray(strokes) || strokes.length > 0) base.strokes = strokes;
  }
  // constraints / layoutAlign / layoutGrow / layoutPositioning come from
  // addFullFields, defaults omitted — design used to repeat them raw on every
  // node ("MIN/MIN", "INHERIT", 0, "AUTO"), pure token cost.
  if ("layoutGrids" in node) {
    const grids = (node as FrameNode).layoutGrids;
    if (Array.isArray(grids) && grids.length > 0) base.layoutGrids = plainValue(grids);
  }

  if ("componentPropertyReferences" in node) {
    const refs = (node as { componentPropertyReferences?: unknown }).componentPropertyReferences;
    if (refs) base.componentPropertyReferences = plainValue(refs);
  }

  const propDefs = safe(() => readComponentPropertyDefinitions(node));
  if (propDefs) {
    base.componentPropertyDefinitions = propDefs;
  }
  if ("variantProperties" in node) {
    const variantProperties = (node as { variantProperties?: unknown }).variantProperties;
    if (variantProperties) base.variantProperties = plainValue(variantProperties);
  }
  if ("variantGroupProperties" in node) {
    // Throws on a set whose variants conflict; one bad set must not fail the read.
    const groups = safe(() => (node as { variantGroupProperties?: unknown }).variantGroupProperties);
    if (groups !== undefined) base.variantGroupProperties = plainValue(groups);
  }
  if (node.type === "INSTANCE") {
    const inst = node as InstanceNode;
    base.componentProperties = plainValue(inst.componentProperties);
    base.exposedInstances = inst.exposedInstances?.map((n) => ({ id: n.id, name: n.name }));
  }

}

/**
 * Typography with Figma's defaults omitted: AUTO line-height, zero letter-
 * spacing, ORIGINAL case, NONE decoration, LEFT/TOP alignment. `mixed`
 * values survive as "mixed" (never equal to a default).
 */
function compactTypography(t: TextNode): Record<string, unknown> {
  const out: Record<string, unknown> = {
    fontName: plainValue(t.fontName),
    fontSize: plainValue(t.fontSize),
  };
  // Figma stores these as 32-bit floats: 13.05 comes back 13.050000190734863.
  const lh = roundUnitValue(plainValue(t.lineHeight)) as { unit?: string } | string;
  if (typeof lh === "string" || lh?.unit !== "AUTO") out.lineHeight = lh;
  const ls = roundUnitValue(plainValue(t.letterSpacing)) as { value?: number } | string;
  if (typeof ls === "string" || ls?.value !== 0) out.letterSpacing = ls;
  if (t.textCase !== "ORIGINAL") out.textCase = plainValue(t.textCase);
  if (t.textDecoration !== "NONE") out.textDecoration = plainValue(t.textDecoration);
  if (t.textAlignHorizontal !== "LEFT") out.textAlignHorizontal = t.textAlignHorizontal;
  if (t.textAlignVertical !== "TOP") out.textAlignVertical = t.textAlignVertical;
  const x = t as TextNode & Record<string, unknown>;
  if (typeof x.paragraphSpacing === "number" && x.paragraphSpacing !== 0) out.paragraphSpacing = x.paragraphSpacing;
  if (typeof x.paragraphIndent === "number" && x.paragraphIndent !== 0) out.paragraphIndent = x.paragraphIndent;
  if (x.textTruncation === "ENDING") {
    out.textTruncation = "ENDING";
    if (typeof x.maxLines === "number") out.maxLines = x.maxLines;
  }
  if (typeof x.leadingTrim === "string" && x.leadingTrim !== "NONE") out.leadingTrim = x.leadingTrim;
  const link = x.hyperlink;
  if (link && link !== figma.mixed) out.hyperlink = plainValue(link);
  return out;
}

function roundUnitValue(v: unknown): unknown {
  if (v && typeof v === "object" && typeof (v as { value?: unknown }).value === "number") {
    return { ...(v as object), value: r2((v as { value: number }).value) };
  }
  return v;
}

/**
 * Compact one Paint for serialization: colors as hex, defaults omitted
 * (visible:true, opacity:1, blendMode NORMAL). Raw Paint objects carry
 * full-precision floats per channel (~10x the tokens of a hex string).
 * Unknown paint types fall back to plainValue so nothing is silently lost.
 */
function compactPaint(p: Paint): Record<string, unknown> {
  const out: Record<string, unknown> = { type: p.type };
  if (p.visible === false) out.visible = false;
  if (p.opacity !== undefined && p.opacity !== 1) out.opacity = r2(p.opacity);
  if (p.blendMode && p.blendMode !== "NORMAL") out.blendMode = p.blendMode;
  const bound = plainBoundVariables((p as { boundVariables?: unknown }).boundVariables);
  if (bound && Object.keys(bound).length > 0) out.boundVariables = bound;
  if (p.type === "SOLID") {
    out.hex = rgbToHex(p.color);
    return out;
  }
  if (
    p.type === "GRADIENT_LINEAR" ||
    p.type === "GRADIENT_RADIAL" ||
    p.type === "GRADIENT_ANGULAR" ||
    p.type === "GRADIENT_DIAMOND"
  ) {
    out.stops = p.gradientStops.map((s) => ({ hex: rgbaToHex(s.color), pos: r2(s.position) }));
    out.gradientTransform = p.gradientTransform.map((row) => row.map(r2));
    return out;
  }
  if (p.type === "IMAGE") {
    out.scaleMode = p.scaleMode;
    if (p.imageHash) out.imageHash = p.imageHash;
    // CROP's transform and TILE's factor are the crop / tile size — without
    // them an image reads as plain FILL.
    if (p.scaleMode === "CROP" && p.imageTransform) out.imageTransform = p.imageTransform.map((row) => row.map(r2));
    if (p.scaleMode === "TILE" && typeof p.scalingFactor === "number") out.scalingFactor = r2(p.scalingFactor);
    if (typeof p.rotation === "number" && p.rotation !== 0) out.rotation = p.rotation;
    if (p.filters) {
      const f = Object.entries(p.filters).filter(([, v]) => typeof v === "number" && v !== 0);
      if (f.length > 0) out.filters = Object.fromEntries(f);
    }
    return out;
  }
  return { ...(plainValue(p) as Record<string, unknown>), ...out };
}

function compactPaints(value: unknown): unknown {
  if (!Array.isArray(value)) return plainValue(value);
  return value.map((p) => compactPaint(p as Paint));
}

function compactEffects(value: unknown): unknown {
  if (!Array.isArray(value)) return plainValue(value);
  return (value as Effect[]).map((e) => {
    const out: Record<string, unknown> = { type: e.type };
    if (e.visible === false) out.visible = false;
    if ("radius" in e && e.radius !== undefined) out.radius = r2(e.radius);
    if ("color" in e && e.color) out.hex = rgbaToHex(e.color);
    if ("offset" in e && e.offset) out.offset = { x: r2(e.offset.x), y: r2(e.offset.y) };
    if ("spread" in e && e.spread) out.spread = r2(e.spread);
    if ("blendMode" in e && e.blendMode !== "NORMAL") out.blendMode = e.blendMode;
    if ("showShadowBehindNode" in e && e.showShadowBehindNode === true) out.showShadowBehindNode = true;
    const bound = plainBoundVariables((e as { boundVariables?: unknown }).boundVariables);
    if (bound && Object.keys(bound).length > 0) out.boundVariables = bound;
    return out;
  });
}

function styleReferences(node: BaseNode): Record<string, unknown> {
  const refs: Record<string, unknown> = {};
  const o = node as {
    fillStyleId?: unknown;
    strokeStyleId?: unknown;
    textStyleId?: unknown;
    effectStyleId?: unknown;
    gridStyleId?: unknown;
  };
  for (const key of ["fillStyleId", "strokeStyleId", "textStyleId", "effectStyleId", "gridStyleId"] as const) {
    const value = plainValue(o[key]);
    if (value !== undefined && value !== "" && value !== "mixed") refs[key] = value;
  }
  return refs;
}

function plainBoundVariables(value: unknown): Record<string, unknown> | undefined {
  const out = plainValue(value);
  return out && typeof out === "object" && !Array.isArray(out) ? (out as Record<string, unknown>) : undefined;
}

export function plainValue(value: unknown, depth = 0): unknown {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (value === figma.mixed) return "mixed";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (depth > 5) return "[Object]";
  if (Array.isArray(value)) return value.map((v) => plainValue(v, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (typeof v === "function") continue;
      const pv = plainValue(v, depth + 1);
      if (pv !== undefined) out[k] = pv;
    }
    return out;
  }
  return String(value);
}

/**
 * `[[x,y], ...]` in parent space when the vector is a plain polyline (which is
 * what every diagram arrow is). Curves and multi-part paths are left out
 * rather than half-described.
 */
function polylinePoints(node: VectorNode): Array<[number, number]> | null {
  const paths = node.vectorPaths;
  if (paths.length !== 1) return null;
  const data = paths[0]!.data;
  if (/[CQAScqas]/.test(data)) return null;
  const out: Array<[number, number]> = [];
  const re = /([ML])\s*(-?[\d.]+)[\s,]+(-?[\d.]+)/g;
  let m: RegExpExecArray | null;
  let moves = 0;
  while ((m = re.exec(data))) {
    if (m[1] === "M" && ++moves > 1) return null;
    out.push([r2(Number(m[2]) + node.x), r2(Number(m[3]) + node.y)]);
  }
  return out.length >= 2 ? out : null;
}

/** Instances whose main component one read resolves; past it they say so. */
const MAX_INSTANCE_LOOKUPS = 1000;
const LOOKUP_CHUNK = 50;

/**
 * Resolve what the synchronous walk could only point at, so a targeted read
 * is self-contained for code generation:
 *  - every collected INSTANCE gets `mainComponent: { id, name, key?, set?,
 *    remote? }` — layer names are routinely renamed, the component is what
 *    maps to a code component;
 *  - every style id (`styleRefs`) and variable id (`boundVariables`, also
 *    inside paints and effects) found in `trees` is named once in the
 *    returned dictionary — `{ styles: { "S:…": "Color/Primary" },
 *    variables: { "VariableID:…": { name, collection?, web? } } }` — instead
 *    of leaving the agent to join raw ids against get_styles/get_variables
 *    (which list LOCAL ones only, so library tokens were unresolvable).
 * Lookups run in parallel chunks and never throw: an id that cannot be
 * resolved is simply left out.
 */
export async function resolveRefs(
  trees: unknown[],
  refs: RefCollector,
): Promise<Record<string, unknown> | undefined> {
  const instances = refs.instances.slice(0, MAX_INSTANCE_LOOKUPS);
  for (let i = 0; i < instances.length; i += LOOKUP_CHUNK) {
    await Promise.all(
      instances.slice(i, i + LOOKUP_CHUNK).map(async ({ node, out }) => {
        try {
          const main = await node.getMainComponentAsync();
          if (!main) return;
          const info: Record<string, unknown> = { id: main.id, name: main.name };
          if (main.parent?.type === "COMPONENT_SET") info.set = main.parent.name;
          const key = safe(() => main.key);
          if (key) info.key = key;
          if (main.remote) info.remote = true;
          out.mainComponent = info;
        } catch {
          /* unresolvable — leave it out */
        }
      }),
    );
  }

  const styleIds = new Set<string>();
  const variableIds = new Set<string>();
  collectIds(trees, styleIds, variableIds, 0);
  const result: Record<string, unknown> = {};
  if (refs.instances.length > MAX_INSTANCE_LOOKUPS) {
    result.unresolvedInstances = refs.instances.length - MAX_INSTANCE_LOOKUPS;
  }

  if (styleIds.size > 0 && typeof figma.getStyleByIdAsync === "function") {
    const styles: Record<string, string> = {};
    await Promise.all(
      [...styleIds].map(async (id) => {
        const st = await figma.getStyleByIdAsync(id).catch(() => null);
        if (st) styles[id] = st.name;
      }),
    );
    if (Object.keys(styles).length > 0) result.styles = styles;
  }

  const vars = figma.variables as Partial<VariablesAPI> | undefined;
  if (variableIds.size > 0 && vars && typeof vars.getVariableByIdAsync === "function") {
    const variables: Record<string, unknown> = {};
    const collections = new Map<string, Promise<VariableCollection | null>>();
    await Promise.all(
      [...variableIds].map(async (id) => {
        const v = await vars.getVariableByIdAsync!(id).catch(() => null);
        if (!v) return;
        const info: Record<string, unknown> = { name: v.name, type: v.resolvedType };
        const web = v.codeSyntax?.WEB;
        if (web) info.web = web;
        if (typeof vars.getVariableCollectionByIdAsync === "function" && v.variableCollectionId) {
          let p = collections.get(v.variableCollectionId);
          if (!p) {
            p = vars.getVariableCollectionByIdAsync(v.variableCollectionId).catch(() => null);
            collections.set(v.variableCollectionId, p);
          }
          const c = await p;
          if (c) info.collection = c.name;
        }
        if (v.remote) info.remote = true;
        variables[id] = info;
      }),
    );
    if (Object.keys(variables).length > 0) result.variables = variables;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function collectIds(value: unknown, styles: Set<string>, variables: Set<string>, depth: number): void {
  if (depth > 64 || value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const v of value) collectIds(v, styles, variables, depth + 1);
    return;
  }
  const o = value as Record<string, unknown>;
  if (o.type === "VARIABLE_ALIAS" && typeof o.id === "string") variables.add(o.id);
  const sr = o.styleRefs as Record<string, unknown> | undefined;
  if (sr && typeof sr === "object") {
    for (const id of Object.values(sr)) if (typeof id === "string" && id) styles.add(id);
  }
  for (const [k, v] of Object.entries(o)) {
    if (k === "styleRefs") continue;
    if (v && typeof v === "object") collectIds(v, styles, variables, depth + 1);
  }
}
