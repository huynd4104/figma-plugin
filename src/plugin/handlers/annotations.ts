/// <reference types="@figma/plugin-typings" />
import { HandlerContext, findNode, requireNode } from "../context.js";
import { err } from "../errors.js";
import { ErrorCode } from "../../shared/protocol.js";
import { checkAnnotations, CATEGORY_COLORS } from "../../shared/annotations.js";

/**
 * Dev Mode annotations: read them (get_annotations) and pin them
 * (set_annotations). Annotations live on the layer, so a spec / QA note
 * written by an agent shows up in Dev Mode next to the design it describes.
 */

type Annotated = SceneNode & { annotations: ReadonlyArray<Annotation> };

const hasAnnotations = (n: BaseNode): n is Annotated => "annotations" in n;

async function categories(): Promise<AnnotationCategory[]> {
  // Older runtimes (and FigJam) have no figma.annotations.
  const api = (figma as { annotations?: AnnotationsAPI }).annotations;
  return api ? api.getAnnotationCategoriesAsync() : [];
}

function plain(a: Annotation, byId: Map<string, AnnotationCategory>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (a.label) out.label = a.label;
  // Figma fills labelMarkdown from a plain label; echoing both doubles it.
  if (a.labelMarkdown && a.labelMarkdown !== a.label) out.labelMarkdown = a.labelMarkdown;
  if (a.properties?.length) out.properties = a.properties.map((p) => p.type);
  if (a.categoryId) out.category = byId.get(a.categoryId)?.label ?? a.categoryId;
  return out;
}

const MAX_NODES = 5000;

/** get_annotations { nodeId? } — that node's subtree, or the current page. */
export async function getAnnotations(ctx: HandlerContext): Promise<unknown> {
  const p = ctx.params;
  const root = p.nodeId !== undefined || p.id !== undefined ? await findNode(p.nodeId ?? p.id) : figma.currentPage;
  if (!root) {
    throw err(ErrorCode.NODE_NOT_FOUND, `Node "${String(p.nodeId ?? p.id)}" not found.`, "Pass a node id, or omit nodeId for the current page.");
  }
  const cats = await categories();
  const byId = new Map(cats.map((c) => [c.id, c]));
  const nodes: Array<Record<string, unknown>> = [];
  const stack: BaseNode[] = [root];
  let visited = 0;
  let truncated = false;
  while (stack.length > 0) {
    const n = stack.pop()!;
    if (++visited > MAX_NODES) {
      truncated = true;
      break;
    }
    if (hasAnnotations(n) && n.annotations.length > 0) {
      nodes.push({ nodeId: n.id, name: n.name, type: n.type, annotations: n.annotations.map((a) => plain(a, byId)) });
    }
    if ("children" in n) for (const c of (n as ChildrenMixin).children) stack.push(c);
  }
  return {
    count: nodes.length,
    nodes,
    categories: cats.map((c) => ({ id: c.id, label: c.label, color: c.color })),
    ...(truncated ? { truncated: true, hint: `Stopped after ${MAX_NODES} layers; pass a nodeId to read one subtree.` } : {}),
  };
}

/**
 * set_annotations { nodeId, annotations, append? } — replaces the layer's
 * annotations ([] clears them), or adds to them with append: true. A category
 * named that does not exist yet is created (color: categoryColor, default
 * blue) and reported.
 */
export async function setAnnotations(ctx: HandlerContext): Promise<unknown> {
  const p = ctx.params;
  const node = await requireNode(p.nodeId ?? p.id);
  if (!hasAnnotations(node)) {
    throw err(ErrorCode.INVALID_PARAMS, `A ${node.type} cannot carry annotations.`, "Annotate a frame, component, instance, text or shape layer.");
  }
  const checked = checkAnnotations(p.annotations);
  if (!checked.ok) throw err(ErrorCode.INVALID_PARAMS, checked.message, checked.hint);
  const color = (p.categoryColor ?? "blue") as AnnotationCategoryColor;
  if (!CATEGORY_COLORS.includes(color as (typeof CATEGORY_COLORS)[number])) {
    throw err(ErrorCode.INVALID_PARAMS, `categoryColor "${String(p.categoryColor)}" is not an annotation color.`, `Colors: ${CATEGORY_COLORS.join(", ")}.`);
  }

  // Resolve every category BEFORE the layer changes.
  const cats = await categories();
  const created: string[] = [];
  const resolve = async (ref: string): Promise<string> => {
    const hit = cats.find((c) => c.id === ref) ?? cats.find((c) => c.label.toLowerCase() === ref.toLowerCase());
    if (hit) return hit.id;
    const api = (figma as { annotations?: AnnotationsAPI }).annotations;
    if (!api) throw err(ErrorCode.UNSUPPORTED_OPERATION, "This Figma has no annotation categories.", "Drop `category`, or update Figma.");
    const made = await api.addAnnotationCategoryAsync({ label: ref, color });
    cats.push(made);
    created.push(ref);
    return made.id;
  };
  const next: Annotation[] = [];
  for (const a of checked.value) {
    const out: { label?: string; labelMarkdown?: string; properties?: AnnotationProperty[]; categoryId?: string } = {};
    if (a.label) out.label = a.label;
    if (a.labelMarkdown) out.labelMarkdown = a.labelMarkdown;
    if (a.properties) out.properties = a.properties.map((type) => ({ type: type as AnnotationPropertyType }));
    if (a.category) out.categoryId = await resolve(a.category);
    next.push(out);
  }
  const before = node.annotations.length;
  node.annotations = p.append === true ? [...node.annotations, ...next] : next;
  if (created.length > 0) ctx.warn(`Created annotation categor${created.length === 1 ? "y" : "ies"}: ${created.join(", ")} (${color}).`);
  const byId = new Map(cats.map((c) => [c.id, c]));
  return {
    nodeId: node.id,
    replaced: p.append === true ? 0 : before,
    annotations: node.annotations.map((a) => plain(a, byId)),
    ...(created.length > 0 ? { categoriesCreated: created } : {}),
  };
}
