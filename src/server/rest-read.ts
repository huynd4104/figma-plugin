/**
 * Reading a Figma file through the REST API when the file is not open in
 * Figma — compacted into the SAME shape the plugin's reads return.
 *
 * The REST JSON is the reason "link + token" was expensive: every node carries
 * every property (absoluteRenderBounds, constraints, blendMode, full paint
 * objects with defaults…), ~1–3 KB a node. Here a node becomes the plugin's
 * sparse/compact/design shape — x/y relative to the parent, colours as hex,
 * defaults dropped — so an agent reading through REST pays roughly what it
 * pays through the plugin.
 *
 * Supported: get_document_info, get_node, get_nodes, get_design_context,
 * generate_design_md (rest-features.ts), screenshot, export_node. Anything else needs the plugin and says so.
 */
import { describeMotion } from "../shared/motion.js";
import { ErrorCode, OpError } from "./errors.js";
import { restGenerateDesignMd } from "./rest-features.js";
import { restError, retryDelayMs } from "./rest-hub.js";

export type { RestFetch } from "./rest-hub.js";
import type { RestFetch } from "./rest-hub.js";
export type Detail = "sparse" | "compact" | "full" | "design";

const BASE = "https://api.figma.com/v1";
const CACHE_TTL_MS = 60_000;
export const REST_MAX_NODES = 3000;
const SCREENSHOT_MAX_SIDE = 4096;

export const REST_READ_OPS = new Set(["get_document_info", "get_node", "get_nodes", "get_design_context", "screenshot", "export_node", "generate_design_md"]);

type Json = Record<string, unknown>;

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((res, rej) => {
    const t = setTimeout(res, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        rej(new Error("cancelled"));
      },
      { once: true },
    );
  });
}

export class RestClient {
  private cache = new Map<string, { at: number; value: Promise<unknown> }>();
  constructor(
    private readonly token: string,
    private readonly fetchImpl: RestFetch = (u, i) => fetch(u, i),
  ) {}

  /** GET with the token; 429 retried with Retry-After; errors that say what to do. Cached 60 s. */
  get(path: string, signal?: AbortSignal, opts: { fresh?: boolean } = {}): Promise<unknown> {
    if (opts.fresh) return this.fetchJson(path, signal);
    const hit = this.cache.get(path);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
    const value = this.fetchJson(path, signal);
    this.cache.set(path, { at: Date.now(), value });
    value.catch(() => this.cache.delete(path));
    if (this.cache.size > 200) this.cache.delete(this.cache.keys().next().value as string);
    return value;
  }

  private async fetchJson(path: string, signal?: AbortSignal): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      const res = await this.fetchImpl(`${BASE}${path}`, { headers: { "X-Figma-Token": this.token }, ...(signal ? { signal } : {}) });
      if (res.status === 429) {
        const ms = retryDelayMs(res.headers, attempt);
        if (ms !== null) {
          await wait(ms, signal);
          continue;
        }
      }
      if (!res.ok) throw restError(res.status, await res.text().catch(() => ""), "read this file", res.headers);
      return res.json();
    }
  }
}

// ---------------------------------------------------------------------------
// Compaction: REST node → the plugin's serialized shape
// ---------------------------------------------------------------------------

const r2 = (n: number) => Math.round(n * 100) / 100;

function hex(c: { r: number; g: number; b: number; a?: number }, opacity = 1): string {
  const h = (v: number) =>
    Math.round(Math.min(1, Math.max(0, v)) * 255)
      .toString(16)
      .padStart(2, "0");
  const a = (c.a ?? 1) * opacity;
  return `#${h(c.r)}${h(c.g)}${h(c.b)}${a < 0.999 ? h(a) : ""}`;
}

/**
 * The TOP-most visible solid, opacity folded in as alpha — the same rule as
 * the plugin serializer (paints are stored bottom→top in both APIs).
 */
function firstSolid(paints: unknown): string | undefined {
  if (!Array.isArray(paints)) return undefined;
  for (let i = paints.length - 1; i >= 0; i--) {
    const p = paints[i] as Json;
    if (p.type === "SOLID" && p.visible !== false && p.color) return hex(p.color as { r: number; g: number; b: number; a?: number }, typeof p.opacity === "number" ? p.opacity : 1);
  }
  return undefined;
}

/** REST constraint values → the Plugin API's (what create/modify take back). */
const CONSTRAINT = { LEFT: "MIN", TOP: "MIN", RIGHT: "MAX", BOTTOM: "MAX", CENTER: "CENTER", LEFT_RIGHT: "STRETCH", TOP_BOTTOM: "STRETCH", SCALE: "SCALE" } as Record<string, string>;

/** A REST TypeStyle → the plugin's `typography` shape (units spelled out, defaults dropped). */
function typographyOf(st: Json): Json {
  const t: Json = {
    fontName: { family: st.fontFamily, style: typeof st.fontStyle === "string" && st.fontStyle ? st.fontStyle : weightStyle(st.fontWeight, st.italic === true) },
    fontSize: st.fontSize,
  };
  if (typeof st.fontWeight === "number") t.fontWeight = st.fontWeight; // CSS wants the number
  // lineHeightUnit: PIXELS | FONT_SIZE_% | INTRINSIC_% (= auto).
  if (st.lineHeightUnit === "FONT_SIZE_%" && typeof st.lineHeightPercentFontSize === "number") {
    t.lineHeight = { unit: "PERCENT", value: r2(st.lineHeightPercentFontSize) };
  } else if (st.lineHeightUnit !== "INTRINSIC_%" && typeof st.lineHeightPx === "number") {
    t.lineHeight = { unit: "PIXELS", value: r2(st.lineHeightPx) };
  }
  // REST letterSpacing is px.
  if (typeof st.letterSpacing === "number" && st.letterSpacing !== 0) t.letterSpacing = { unit: "PIXELS", value: r2(st.letterSpacing) };
  if (st.textCase && st.textCase !== "ORIGINAL") t.textCase = st.textCase;
  if (st.textDecoration && st.textDecoration !== "NONE") t.textDecoration = st.textDecoration;
  if (st.textAlignHorizontal && st.textAlignHorizontal !== "LEFT") t.textAlignHorizontal = st.textAlignHorizontal;
  if (st.textAlignVertical && st.textAlignVertical !== "TOP") t.textAlignVertical = st.textAlignVertical;
  if (typeof st.paragraphSpacing === "number" && st.paragraphSpacing !== 0) t.paragraphSpacing = st.paragraphSpacing;
  if (typeof st.paragraphIndent === "number" && st.paragraphIndent !== 0) t.paragraphIndent = st.paragraphIndent;
  if (st.textTruncation === "ENDING") {
    t.textTruncation = "ENDING";
    if (typeof st.maxLines === "number") t.maxLines = st.maxLines;
  }
  if (st.hyperlink) t.hyperlink = st.hyperlink;
  return t;
}

const WEIGHT_STYLE: Record<number, string> = { 100: "Thin", 200: "Extra Light", 300: "Light", 400: "Regular", 500: "Medium", 600: "Semi Bold", 700: "Bold", 800: "Extra Bold", 900: "Black" };
function weightStyle(w: unknown, italic: boolean): string {
  const base = WEIGHT_STYLE[typeof w === "number" ? Math.round(w / 100) * 100 : 400] ?? "Regular";
  return italic ? (base === "Regular" ? "Italic" : `${base} Italic`) : base;
}

/**
 * Style runs of a text node, from REST's characterStyleOverrides (one style
 * id per character, 0 = the node's own style) + styleOverrideTable — the
 * plugin's `segments` shape, so a link inside a sentence keeps its weight,
 * colour and URL on both paths.
 */
function segmentsOf(node: Json): Json[] | undefined {
  const per = node.characterStyleOverrides as number[] | undefined;
  const table = node.styleOverrideTable as Record<string, Json> | undefined;
  const chars = String(node.characters ?? "");
  if (!Array.isArray(per) || !per.some((v) => v) || !table) return undefined;
  const base = (node.style ?? {}) as Json;
  const baseFill = firstSolid(node.fills);
  const out: Json[] = [];
  let start = 0;
  for (let i = 1; i <= chars.length; i++) {
    const cur = per[i - 1] ?? 0;
    const next = i < chars.length ? (per[i] ?? 0) : NaN;
    if (next === cur) continue;
    const ov = cur ? (table[String(cur)] ?? {}) : {};
    const st = { ...base, ...ov } as Json;
    const seg: Json = {
      start,
      end: i,
      text: chars.slice(start, i).slice(0, 200),
      fontName: { family: st.fontFamily, style: typeof st.fontStyle === "string" && st.fontStyle ? st.fontStyle : weightStyle(st.fontWeight, st.italic === true) },
      fontSize: st.fontSize,
    };
    const fill = (ov.fills ? firstSolid(ov.fills) : undefined) ?? baseFill;
    if (fill) seg.fill = fill;
    if (st.textDecoration && st.textDecoration !== "NONE") seg.textDecoration = st.textDecoration;
    if (st.textCase && st.textCase !== "ORIGINAL") seg.textCase = st.textCase;
    if (st.hyperlink) seg.hyperlink = st.hyperlink;
    out.push(seg);
    start = i;
    if (out.length >= 60) break;
  }
  return out.length > 1 ? out : undefined;
}

/** REST effects → the plugin's compact effect shape (hex colour, invisible kept as visible:false). */
function effectsOf(effects: unknown): Json[] | undefined {
  if (!Array.isArray(effects) || !effects.length) return undefined;
  return (effects as Json[]).map((e) => {
    const o: Json = { type: e.type };
    if (e.visible === false) o.visible = false;
    if (typeof e.radius === "number") o.radius = r2(e.radius);
    if (e.color) o.hex = hex(e.color as { r: number; g: number; b: number; a?: number });
    if (e.offset) o.offset = { x: r2(Number((e.offset as Json).x)), y: r2(Number((e.offset as Json).y)) };
    if (typeof e.spread === "number" && e.spread) o.spread = r2(e.spread);
    if (e.blendMode && e.blendMode !== "NORMAL") o.blendMode = e.blendMode;
    if (e.showShadowBehindNode === true) o.showShadowBehindNode = true;
    return o;
  });
}

function compactPaints(paints: unknown): unknown[] | undefined {
  if (!Array.isArray(paints) || !paints.length) return undefined;
  const out: unknown[] = [];
  for (const p of paints as Json[]) {
    if (p.visible === false) continue;
    if (p.type === "SOLID" && p.color) out.push(hex(p.color as { r: number; g: number; b: number; a?: number }, typeof p.opacity === "number" ? p.opacity : 1));
    else if (p.type === "IMAGE") {
      out.push({
        type: "IMAGE",
        scaleMode: p.scaleMode,
        ...(p.imageRef ? { imageRef: p.imageRef } : {}),
        ...(typeof p.scalingFactor === "number" ? { scalingFactor: r2(p.scalingFactor) } : {}),
        ...(typeof p.rotation === "number" && p.rotation ? { rotation: p.rotation } : {}),
      });
    } else if (typeof p.type === "string" && p.type.startsWith("GRADIENT_")) {
      out.push({ type: p.type, stops: (p.gradientStops as Json[] | undefined)?.filter((s) => s && s.color).map((s) => ({ position: r2(Number(s.position)), color: hex(s.color as { r: number; g: number; b: number; a?: number }) })) });
    } else out.push({ type: p.type });
  }
  return out.length ? out : undefined;
}

interface Ctx {
  detail: Detail;
  components: Record<string, { name?: string; key?: string; componentSetId?: string; remote?: boolean }>;
  componentSets: Record<string, { name?: string; key?: string }>;
  styles: Record<string, { name?: string; styleType?: string }>;
  count: number;
  truncated: boolean;
}

function serialize(node: Json, parentBox: Json | undefined, c: Ctx): Json {
  const box = node.absoluteBoundingBox as Json | undefined;
  const out: Json = { id: node.id, name: node.name, type: node.type };
  if (box) {
    out.x = r2(Number(box.x) - (parentBox ? Number(parentBox.x) : 0));
    out.y = r2(Number(box.y) - (parentBox ? Number(parentBox.y) : 0));
    out.w = r2(Number(box.width));
    out.h = r2(Number(box.height));
  }
  if (c.detail === "sparse") return out;
  if (node.visible === false) out.visible = false;
  if (typeof node.opacity === "number" && node.opacity !== 1) out.opacity = r2(node.opacity);
  if (node.layoutMode && node.layoutMode !== "NONE") {
    out.layoutMode = node.layoutMode;
    out.itemSpacing = node.itemSpacing ?? 0;
    out.padding = { l: node.paddingLeft ?? 0, r: node.paddingRight ?? 0, t: node.paddingTop ?? 0, b: node.paddingBottom ?? 0 };
    if (node.primaryAxisSizingMode) out.primaryAxisSizingMode = node.primaryAxisSizingMode;
    if (node.counterAxisSizingMode) out.counterAxisSizingMode = node.counterAxisSizingMode;
    if (node.primaryAxisAlignItems && node.primaryAxisAlignItems !== "MIN") out.primaryAxisAlignItems = node.primaryAxisAlignItems;
    if (node.counterAxisAlignItems && node.counterAxisAlignItems !== "MIN") out.counterAxisAlignItems = node.counterAxisAlignItems;
    if (node.layoutWrap === "WRAP") {
      out.layoutWrap = "WRAP";
      if (typeof node.counterAxisSpacing === "number") out.counterAxisSpacing = node.counterAxisSpacing;
      if (node.counterAxisAlignContent && node.counterAxisAlignContent !== "AUTO") out.counterAxisAlignContent = node.counterAxisAlignContent;
    }
    if (node.strokesIncludedInLayout === true && Array.isArray(node.strokes) && node.strokes.length) out.strokesIncludedInLayout = true;
    if (node.itemReverseZIndex === true) out.itemReverseZIndex = true;
  }
  if (node.clipsContent) out.clipsContent = true;
  if (node.type === "TEXT") {
    const chars = String(node.characters ?? "");
    const cap = c.detail === "compact" ? 120 : 5000;
    out.characters = chars.length > cap ? `${chars.slice(0, cap)}…` : chars;
    if (chars.length > cap && c.detail !== "compact") out.charactersTotal = chars.length;
    const st = (node.style ?? {}) as Json;
    if (typeof st.fontSize === "number") out.fontSize = st.fontSize;
    if (c.detail !== "compact" && st.textAutoResize) out.textAutoResize = st.textAutoResize;
  }
  const fill = firstSolid(node.fills);
  if (fill) out.fill = fill;
  if (Array.isArray(node.children)) out.childCount = node.children.length;
  if (node.type === "INSTANCE" && typeof node.componentId === "string") {
    out.componentId = node.componentId;
    const comp = c.components[node.componentId];
    if (comp?.name) out.component = comp.name;
  }
  if (c.detail === "compact") return out;

  // Prototype motion of a closed file, the plugin's shape (full/design, as there).
  if (Array.isArray(node.interactions) && node.interactions.length) {
    const motion = describeMotion(node.interactions as unknown[], "ms");
    if (motion.length) out.motion = motion;
  }
  // --- full: the plugin serializer's full fields, from REST's names -------
  // Corners: rectangleCornerRadii is [top-left, top-right, bottom-right, bottom-left].
  if (typeof node.cornerRadius === "number" && node.cornerRadius !== 0 && !Array.isArray(node.rectangleCornerRadii)) out.cornerRadius = r2(node.cornerRadius);
  else if (Array.isArray(node.rectangleCornerRadii)) {
    const [tl, tr, br, bl] = (node.rectangleCornerRadii as number[]).map((v) => r2(Number(v) || 0));
    if (tl === tr && tr === br && br === bl) {
      if (tl) out.cornerRadius = tl;
    } else out.cornerRadii = { tl, tr, br, bl };
  }
  if (typeof node.cornerSmoothing === "number" && node.cornerSmoothing > 0) out.cornerSmoothing = r2(node.cornerSmoothing);
  // Strokes: colour, weight (per side from individualStrokeWeights), align, dash.
  const strokes = compactPaints(node.strokes);
  if (strokes) {
    out.strokes = strokes;
    out.strokeCount = (node.strokes as unknown[]).length;
    const sHex = firstSolid(node.strokes);
    if (sHex) out.stroke = sHex;
    const sides = node.individualStrokeWeights as Json | undefined;
    if (sides && typeof sides === "object") out.strokeWeights = { t: sides.top ?? 0, r: sides.right ?? 0, b: sides.bottom ?? 0, l: sides.left ?? 0 };
    else if (typeof node.strokeWeight === "number") out.strokeWeight = r2(node.strokeWeight);
    if (typeof node.strokeAlign === "string") out.strokeAlign = node.strokeAlign;
    if (Array.isArray(node.strokeDashes) && node.strokeDashes.length) out.dashPattern = (node.strokeDashes as number[]).map(r2);
    if (typeof node.strokeCap === "string" && node.strokeCap !== "NONE") out.strokeCap = node.strokeCap;
    if (typeof node.strokeJoin === "string" && node.strokeJoin !== "MITER") out.strokeJoin = node.strokeJoin;
  }
  // How the node sizes in its auto-layout parent (FIXED, the default, omitted).
  if (node.layoutSizingHorizontal && node.layoutSizingHorizontal !== "FIXED") out.layoutSizingHorizontal = node.layoutSizingHorizontal;
  if (node.layoutSizingVertical && node.layoutSizingVertical !== "FIXED") out.layoutSizingVertical = node.layoutSizingVertical;
  if (node.layoutPositioning === "ABSOLUTE") out.layoutPositioning = "ABSOLUTE";
  if (typeof node.layoutGrow === "number" && node.layoutGrow !== 0) out.layoutGrow = node.layoutGrow;
  if (node.layoutAlign === "STRETCH") out.layoutAlign = "STRETCH";
  for (const k of ["minWidth", "maxWidth", "minHeight", "maxHeight"]) if (typeof node[k] === "number") out[k] = r2(node[k] as number);
  const cons = node.constraints as Json | undefined;
  if (cons) {
    const h = CONSTRAINT[String(cons.horizontal)] ?? cons.horizontal;
    const v = CONSTRAINT[String(cons.vertical)] ?? cons.vertical;
    if (h !== "MIN" || v !== "MIN") out.constraints = { h, v };
  }
  const effects = effectsOf(node.effects);
  if (effects) out.effects = effects;
  if (typeof node.blendMode === "string" && node.blendMode !== "PASS_THROUGH" && node.blendMode !== "NORMAL") out.blendMode = node.blendMode;
  if (node.isMask === true) out.isMask = true;
  if (node.type === "TEXT") {
    out.typography = typographyOf((node.style ?? {}) as Json);
    const segs = segmentsOf(node);
    if (segs) out.segments = segs;
  }
  if (node.type === "INSTANCE" && typeof node.componentId === "string") {
    const comp = c.components[node.componentId];
    const mc: Json = { id: node.componentId };
    if (comp?.name) mc.name = comp.name;
    const set = comp?.componentSetId ? c.componentSets[comp.componentSetId] : undefined;
    if (set?.name) mc.set = set.name;
    if (comp?.key) mc.key = comp.key;
    if (comp?.remote) mc.remote = true;
    out.mainComponent = mc;
  }
  if (c.detail !== "design") return out;

  const fills = compactPaints(node.fills);
  if (fills && (fills.length > 1 || typeof fills[0] !== "string")) out.fills = fills;
  const styleRefs = node.styles as Record<string, string> | undefined;
  if (styleRefs) {
    const named: Json = {};
    for (const [k, id] of Object.entries(styleRefs)) named[k] = c.styles[id]?.name ?? id;
    out.styles = named;
  }
  // Field → alias (the plugin's shape). Keeping only the field names threw
  // away WHICH variable was bound.
  if (node.boundVariables && typeof node.boundVariables === "object" && Object.keys(node.boundVariables).length) {
    out.boundVariables = node.boundVariables;
  }
  if (node.componentProperties) {
    out.componentProperties = Object.fromEntries(Object.entries(node.componentProperties as Record<string, Json>).map(([k, v]) => [k, v.value]));
  }
  if (node.componentPropertyDefinitions) {
    out.componentPropertyDefinitions = Object.fromEntries(
      Object.entries(node.componentPropertyDefinitions as Record<string, Json>).map(([k, v]) => [k, { type: v.type, defaultValue: v.defaultValue, ...(v.variantOptions ? { variantOptions: v.variantOptions } : {}) }]),
    );
  }
  return out;
}

/**
 * Breadth-first, depth- and count-limited — the plugin's get_design_context
 * rules, truncation included: a child list is all or none (half a list reads
 * as the whole list), except the root's, which shows its first children with
 * `childrenShown` so a too-wide page is not an empty answer.
 */
export function compactTree(root: Json, detail: Detail, maxDepth: number, maxNodes: number, components: Ctx["components"] = {}, styles: Ctx["styles"] = {}, componentSets: Ctx["componentSets"] = {}): { tree: Json; count: number; truncated: boolean } {
  const c: Ctx = { detail, components, componentSets, styles, count: 0, truncated: false };
  const rootOut = serialize(root, undefined, c);
  c.count = 1;
  const queue: Array<{ node: Json; out: Json; depth: number }> = [{ node: root, out: rootOut, depth: 0 }];
  for (let head = 0; head < queue.length; head++) {
    const { node, out, depth } = queue[head]!;
    const kids = node.children as Json[] | undefined;
    if (!Array.isArray(kids) || !kids.length || depth >= maxDepth) continue;
    let take = kids.length;
    if (c.count + kids.length > maxNodes) {
      c.truncated = true;
      out.childrenTruncated = kids.length;
      if (head !== 0) continue;
      take = Math.max(0, maxNodes - c.count);
      out.childrenShown = take;
      if (!take) continue;
    }
    const childOut: Json[] = [];
    for (let i = 0; i < take; i++) {
      const k = kids[i]!;
      const so = serialize(k, node.absoluteBoundingBox as Json | undefined, c);
      childOut.push(so);
      queue.push({ node: k, out: so, depth: depth + 1 });
    }
    c.count += take;
    out.children = childOut;
  }
  return { tree: rootOut, count: c.count, truncated: c.truncated };
}

function detailOf(v: unknown, fallback: Detail): Detail {
  return v === "sparse" || v === "compact" || v === "full" || v === "design" ? v : fallback;
}

function depthOf(v: unknown, fallback: number): number {
  return typeof v === "number" && v >= 0 ? Math.min(12, Math.floor(v)) : fallback;
}

// ---------------------------------------------------------------------------
// Ops
// ---------------------------------------------------------------------------

export interface RestReadDeps {
  client: RestClient;
  /** Download an image URL the REST API handed back (SSRF-checked fetch). */
  download: (url: string) => Promise<Uint8Array>;
  signal?: AbortSignal;
}

async function nodesById(fileKey: string, ids: string[], depth: number | undefined, d: RestReadDeps): Promise<Json> {
  const q = new URLSearchParams({ ids: ids.join(",") });
  if (depth !== undefined) q.set("depth", String(depth));
  return (await d.client.get(`/files/${encodeURIComponent(fileKey)}/nodes?${q}`, d.signal)) as Json;
}

function docOf(res: Json, id: string): { document: Json; components: Ctx["components"]; styles: Ctx["styles"]; componentSets: Ctx["componentSets"] } {
  const n = (res.nodes as Record<string, Json | null> | undefined)?.[id];
  if (!n || !n.document) {
    throw new OpError(ErrorCode.NODE_NOT_FOUND, `Node "${id}" is not in this file.`, "Copy the link again from Figma (right-click → Copy link to selection).");
  }
  return { document: n.document as Json, components: (n.components ?? {}) as Ctx["components"], styles: (n.styles ?? {}) as Ctx["styles"], componentSets: (n.componentSets ?? {}) as Ctx["componentSets"] };
}

export async function restRead(op: string, params: Json, fileKey: string, d: RestReadDeps): Promise<unknown> {
  const source = { source: "rest", fileKey };
  if (op === "get_document_info") {
    const f = (await d.client.get(`/files/${encodeURIComponent(fileKey)}?depth=1`, d.signal)) as Json;
    const pages = (((f.document as Json | undefined)?.children ?? []) as Json[]).map((p) => ({ id: p.id, name: p.name }));
    return { fileName: f.name, lastModified: f.lastModified, version: f.version, pages, ...source };
  }
  if (op === "get_nodes") {
    const ids = (params.nodeIds as string[] | undefined) ?? [];
    const detail = detailOf(params.detail, "compact");
    const res = await nodesById(fileKey, ids, 1, d);
    return {
      nodes: ids.map((id) => {
        const n = (res.nodes as Record<string, Json | null> | undefined)?.[id];
        return n?.document ? compactTree(n.document as Json, detail, 0, 1, (n.components ?? {}) as Ctx["components"], (n.styles ?? {}) as Ctx["styles"], (n.componentSets ?? {}) as Ctx["componentSets"]).tree : { id, missing: true };
      }),
      ...source,
    };
  }
  const nodeId = String(params.nodeId ?? "");
  if (op === "get_node" || op === "get_design_context") {
    if (!nodeId) {
      throw new OpError(ErrorCode.INVALID_PARAMS, `Reading "${op}" through the REST API needs a node.`, "Use a link copied with Copy link to selection (it carries ?node-id=…), or pass nodeId.");
    }
    // The plugin path's defaults: get_node reads at full, get_design_context
    // at compact, three levels deep — so a read does not change shape
    // depending on whether the file happens to be open.
    const detail = detailOf(params.detail, op === "get_node" ? "full" : "compact");
    const depth = depthOf(params.depth, op === "get_node" ? (params.includeChildren ? 1 : 0) : 3);
    const maxNodes = typeof params.maxNodes === "number" && params.maxNodes > 0 ? Math.min(20_000, params.maxNodes) : REST_MAX_NODES;
    const res = await nodesById(fileKey, [nodeId], depth + 1, d);
    const { document, components, styles, componentSets } = docOf(res, nodeId);
    const t = compactTree(document, detail, depth, maxNodes, components, styles, componentSets);
    if (op === "get_node") {
      const { children, ...node } = t.tree;
      return { node, ...(children ? { children } : {}), ...source };
    }
    return { tree: t.tree, nodeCount: t.count, ...(t.truncated ? { truncated: true } : {}), ...source };
  }
  if (op === "generate_design_md") {
    return restGenerateDesignMd(d.client, fileKey, params, d.signal);
  }
  if (op === "screenshot" || op === "export_node") {
    if (!nodeId) throw new OpError(ErrorCode.INVALID_PARAMS, "A REST render needs a node.", "Use a link with ?node-id=…, or pass nodeId.");
    const format = op === "screenshot" ? "png" : String(params.format ?? "PNG").toLowerCase().replace("jpeg", "jpg");
    let scale = typeof params.scale === "number" ? params.scale : op === "screenshot" ? 0.6 : 1;
    const warnings: string[] = [];
    if (format === "png" || format === "jpg") {
      const res = await nodesById(fileKey, [nodeId], 0, d);
      const box = docOf(res, nodeId).document.absoluteBoundingBox as Json | undefined;
      const side = box ? Math.max(Number(box.width), Number(box.height)) : 0;
      if (side > 0 && side * scale > SCREENSHOT_MAX_SIDE) {
        scale = SCREENSHOT_MAX_SIDE / side;
        warnings.push(`Scaled to ${r2(scale)} to stay within ${SCREENSHOT_MAX_SIDE}px.`);
      }
    }
    const q = new URLSearchParams({ ids: nodeId, format, ...(format === "png" || format === "jpg" ? { scale: String(Math.max(0.01, Math.min(4, scale))) } : {}) });
    const img = (await d.client.get(`/images/${encodeURIComponent(fileKey)}?${q}`, d.signal)) as { err?: string | null; images?: Record<string, string | null> };
    if (img.err) throw new OpError(ErrorCode.INTERNAL, `Figma could not render: ${img.err}`);
    const url = img.images?.[nodeId];
    if (!url) throw new OpError(ErrorCode.NODE_NOT_FOUND, "Figma returned no image for this node.", "Hidden or empty nodes do not render.");
    const bytes = await d.download(url);
    const fmt = format.toUpperCase();
    const base = { format: fmt, nodeId, base64: Buffer.from(bytes).toString("base64"), ...source };
    const result = op === "screenshot" ? { ...base, scale } : base;
    return warnings.length ? { result, warnings } : result;
  }
  throw new OpError(
    ErrorCode.UNSUPPORTED_OPERATION,
    `"${op}" needs the file open in Figma with the plugin running; the REST fallback reads get_document_info, get_node, get_nodes, get_design_context, generate_design_md, screenshot and export_node.`,
    "Open the file in Figma Desktop and run Figma Plugin MCP, then call again with the same link.",
  );
}
