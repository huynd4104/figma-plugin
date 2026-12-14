/**
 * Dev Mode annotations — the notes a designer pins on a layer for the people
 * who build it (spec, QA note, behaviour), optionally with "pinned"
 * properties Dev Mode prints live (width, fills, padding…).
 *
 * Pure: checks and normalizes what set_annotations writes, so a typo fails
 * before anything on the layer changes, with the list that would have worked.
 */

/** The properties Figma can pin on an annotation (plugin typings, 2026-12). */
export const ANNOTATION_PROPERTIES = [
  "width", "height", "maxWidth", "minWidth", "maxHeight", "minHeight", "fills", "strokes", "effects",
  "strokeWeight", "cornerRadius", "textStyleId", "textAlignHorizontal", "fontFamily", "fontStyle",
  "fontSize", "fontWeight", "lineHeight", "letterSpacing", "itemSpacing", "padding", "layoutMode",
  "alignItems", "opacity", "mainComponent", "gridRowGap", "gridColumnGap", "gridRowCount",
  "gridColumnCount", "gridRowAnchorIndex", "gridColumnAnchorIndex", "gridRowSpan", "gridColumnSpan",
] as const;

export const CATEGORY_COLORS = ["yellow", "orange", "red", "pink", "violet", "blue", "teal", "green"] as const;

export interface AnnotationInput {
  label?: string;
  labelMarkdown?: string;
  properties?: string[];
  /** Category label (case-insensitive) or id. */
  category?: string;
}

export type Checked =
  | { ok: true; value: AnnotationInput[] }
  | { ok: false; message: string; hint: string };

const PROPS = new Map(ANNOTATION_PROPERTIES.map((p) => [p.toLowerCase(), p as string]));

/**
 * Accepts a string (a plain label), or { label | labelMarkdown | markdown,
 * properties: ["width", {type:"fills"}], category }. Property names are
 * case-insensitive; Figma's spelling is written.
 */
export function checkAnnotations(raw: unknown): Checked {
  if (!Array.isArray(raw)) {
    return { ok: false, message: "annotations must be an array.", hint: 'Example: [{ label: "Tap → opens checkout", category: "Interaction", properties: ["width"] }]. [] clears them.' };
  }
  const out: AnnotationInput[] = [];
  for (let i = 0; i < raw.length; i++) {
    const a = raw[i];
    if (typeof a === "string") {
      if (!a.trim()) return { ok: false, message: `annotations[${i}] is empty.`, hint: "Give it a label or properties." };
      out.push({ label: a });
      continue;
    }
    if (!a || typeof a !== "object") {
      return { ok: false, message: `annotations[${i}] must be a string or an object.`, hint: "{ label, labelMarkdown, properties, category }" };
    }
    const o = a as Record<string, unknown>;
    const md = o.labelMarkdown ?? o.markdown;
    if (o.label !== undefined && md !== undefined) {
      return { ok: false, message: `annotations[${i}] has both label and labelMarkdown.`, hint: "Figma takes one: label (plain) or labelMarkdown." };
    }
    const item: AnnotationInput = {};
    if (typeof o.label === "string" && o.label.trim()) item.label = o.label;
    if (typeof md === "string" && md.trim()) item.labelMarkdown = md;
    if (o.properties !== undefined) {
      if (!Array.isArray(o.properties)) {
        return { ok: false, message: `annotations[${i}].properties must be an array.`, hint: `Names: ${ANNOTATION_PROPERTIES.join(", ")}.` };
      }
      const props: string[] = [];
      for (const p of o.properties) {
        const name = typeof p === "string" ? p : (p as { type?: unknown })?.type;
        const known = typeof name === "string" ? PROPS.get(name.toLowerCase()) : undefined;
        if (!known) {
          return { ok: false, message: `annotations[${i}]: "${String(name)}" is not a property Figma can pin.`, hint: `Names: ${ANNOTATION_PROPERTIES.join(", ")}.` };
        }
        if (!props.includes(known)) props.push(known);
      }
      if (props.length > 0) item.properties = props;
    }
    if (o.category !== undefined) {
      if (typeof o.category !== "string" || !o.category.trim()) {
        return { ok: false, message: `annotations[${i}].category must be a category label or id.`, hint: "get_annotations lists the file's categories." };
      }
      item.category = o.category.trim();
    }
    if (!item.label && !item.labelMarkdown && !item.properties) {
      return { ok: false, message: `annotations[${i}] has no label, labelMarkdown or properties.`, hint: "An annotation needs text, pinned properties, or both." };
    }
    out.push(item);
  }
  return { ok: true, value: out };
}
