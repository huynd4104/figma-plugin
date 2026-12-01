/// <reference types="@figma/plugin-typings" />

/**
 * The modern child-sizing props — `layoutSizingHorizontal/Vertical`
 * (FIXED | HUG | FILL), `layoutPositioning` (AUTO | ABSOLUTE), min/max
 * width/height and `constraints` — shared by create and modify so the two
 * never drift.
 *
 * Until this existed neither handler read any of them: `create({ ...,
 * layoutSizingHorizontal: "FILL" })` returned ok and the button kept hugging
 * its label, and a badge meant to float over a card's corner landed in the
 * flow. Every one of these is something Figma REJECTS in the wrong context
 * (FILL outside an auto-layout parent, HUG on a frame that is not itself an
 * auto-layout, min/max off auto-layout), so each is checked first and the
 * caller is told what was skipped and why — never a silent drop, never an
 * INTERNAL error halfway through a node.
 *
 * Order matters and is the caller's: run AFTER the node is in its parent and
 * after its own layoutMode is set (FILL needs the parent, HUG needs the mode).
 * Duck-typed so it is unit-testable outside Figma.
 */

type Warn = (msg: string) => void;
type Sizing = "FIXED" | "HUG" | "FILL";

const SIZING: readonly Sizing[] = ["FIXED", "HUG", "FILL"];
const CONSTRAINT_VALUES = ["MIN", "MAX", "CENTER", "STRETCH", "SCALE"] as const;
const MIN_MAX_KEYS = ["minWidth", "maxWidth", "minHeight", "maxHeight"] as const;

/** Every key this module consumes — create/modify use it for unknown-key checks. */
export const SIZING_KEYS: readonly string[] = [
  "layoutSizingHorizontal",
  "layoutSizingVertical",
  "layoutPositioning",
  "constraints",
  ...MIN_MAX_KEYS,
];

function isAutoLayout(n: unknown): boolean {
  if (!n || typeof n !== "object" || !("layoutMode" in n)) return false;
  const mode = (n as { layoutMode?: string }).layoutMode;
  return mode === "HORIZONTAL" || mode === "VERTICAL" || mode === "GRID";
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function applySizingProps(
  node: SceneNode,
  props: Record<string, unknown>,
  parent: BaseNode | null | undefined,
  warn: Warn,
): void {
  const n = node as unknown as Record<string, unknown>;
  const parentAuto = isAutoLayout(parent);

  // Positioning first: an ABSOLUTE child cannot FILL, and leaving the flow
  // changes which sizing values are legal.
  if (typeof props.layoutPositioning === "string") {
    const pos = props.layoutPositioning.toUpperCase();
    if (pos !== "AUTO" && pos !== "ABSOLUTE") {
      warn(`layoutPositioning must be "AUTO" or "ABSOLUTE"; got ${JSON.stringify(props.layoutPositioning)} — ignored.`);
    } else if (!("layoutPositioning" in node)) {
      warn(`layoutPositioning does not apply to a ${node.type}; ignored.`);
    } else if (!parentAuto) {
      if (pos === "ABSOLUTE") {
        warn("layoutPositioning:\"ABSOLUTE\" only means something inside an auto-layout parent — this parent is not one, so the node is already freely positioned (x/y). Ignored.");
      }
    } else {
      try {
        n.layoutPositioning = pos;
        // Leaving the flow keeps the position auto-layout gave it; the x/y the
        // caller asked for is what they meant.
        if (pos === "ABSOLUTE") {
          if (typeof props.x === "number") n.x = props.x;
          if (typeof props.y === "number") n.y = props.y;
          warnIfOverhangClipped(n, parent, warn);
        }
      } catch (e) {
        warn(`layoutPositioning:${pos} was rejected by Figma (${message(e)}); ignored.`);
      }
    }
  }

  for (const [key, axis] of [
    ["layoutSizingHorizontal", "width"],
    ["layoutSizingVertical", "height"],
  ] as const) {
    const raw = props[key];
    if (raw === undefined) continue;
    const v = typeof raw === "string" ? (raw.toUpperCase() as Sizing) : undefined;
    if (!v || !SIZING.includes(v)) {
      warn(`${key} must be "FIXED", "HUG" or "FILL"; got ${JSON.stringify(raw)} — ignored.`);
      continue;
    }
    if (!(key in node)) {
      warn(`${key} does not apply to a ${node.type}; ignored.`);
      continue;
    }
    if (v === "FILL" && (!parentAuto || n.layoutPositioning === "ABSOLUTE")) {
      warn(
        `${key}:"FILL" needs an auto-layout parent (and the node in its flow) — ${
          parentAuto ? "this node is ABSOLUTE" : "this parent has no layoutMode"
        }. Ignored; set the parent's layoutMode, or give an explicit ${axis}.`,
      );
      continue;
    }
    if (v === "HUG" && !isAutoLayout(node) && node.type !== "TEXT") {
      warn(`${key}:"HUG" only works on an auto-layout frame or TEXT — this ${node.type} has nothing to hug. Ignored; give it a layoutMode or an explicit ${axis}.`);
      continue;
    }
    try {
      n[key] = v;
    } catch (e) {
      warn(`${key}:${v} was rejected by Figma (${message(e)}); ignored.`);
    }
  }

  for (const key of MIN_MAX_KEYS) {
    const v = props[key];
    if (v === undefined) continue;
    if (v !== null && (typeof v !== "number" || !isFinite(v) || v < 0)) {
      warn(`${key} must be a non-negative number or null; got ${JSON.stringify(v)} — ignored.`);
      continue;
    }
    if (!(key in node)) {
      warn(`${key} does not apply to a ${node.type}; ignored.`);
      continue;
    }
    if (!isAutoLayout(node) && !parentAuto) {
      warn(`${key} only applies to an auto-layout frame or a child of one; ignored.`);
      continue;
    }
    try {
      n[key] = v;
    } catch (e) {
      warn(`${key} was rejected by Figma (${message(e)}); ignored.`);
    }
  }

  const c = props.constraints;
  if (c !== undefined) {
    const o = c && typeof c === "object" ? (c as Record<string, unknown>) : null;
    const h = String(o?.horizontal ?? o?.h ?? "").toUpperCase();
    const v = String(o?.vertical ?? o?.v ?? "").toUpperCase();
    const ok = (s: string) => (CONSTRAINT_VALUES as readonly string[]).includes(s);
    if (!o || (!ok(h) && !ok(v))) {
      warn(`constraints must be { horizontal, vertical } with MIN|MAX|CENTER|STRETCH|SCALE; got ${JSON.stringify(c)} — ignored.`);
    } else if (!("constraints" in node)) {
      warn(`constraints do not apply to a ${node.type}; ignored.`);
    } else {
      if (parentAuto && n.layoutPositioning !== "ABSOLUTE") {
        warn("constraints only take effect on a node outside auto-layout flow (an ABSOLUTE child, or a child of a plain frame); stored but inactive here.");
      }
      const cur = (n.constraints as { horizontal?: string; vertical?: string } | undefined) ?? {};
      try {
        n.constraints = {
          horizontal: ok(h) ? h : (cur.horizontal ?? "MIN"),
          vertical: ok(v) ? v : (cur.vertical ?? "MIN"),
        };
      } catch (e) {
        warn(`constraints were rejected by Figma (${message(e)}); ignored.`);
      }
    }
  }
}

/**
 * An ABSOLUTE child is usually there to overhang (a badge on a card's corner)
 * — and Figma creates frames with clipsContent on, so the overhang silently
 * disappeared (seen on live Figma 2026-12-01).
 */
function warnIfOverhangClipped(n: Record<string, unknown>, parent: BaseNode | null | undefined, warn: Warn): void {
  const p = parent as unknown as { clipsContent?: boolean; width?: number; height?: number; name?: string } | null;
  if (!p || p.clipsContent !== true || typeof p.width !== "number" || typeof p.height !== "number") return;
  const x = Number(n.x), y = Number(n.y), w = Number(n.width), h = Number(n.height);
  if (![x, y, w, h].every(isFinite)) return;
  if (x < 0 || y < 0 || x + w > p.width || y + h > p.height) {
    warn(
      `This ABSOLUTE node reaches outside its parent${p.name ? ` "${p.name}"` : ""}, which clips its content — the overhang is cut off. Set clipsContent:false on the parent (modify) if it should show.`,
    );
  }
}
