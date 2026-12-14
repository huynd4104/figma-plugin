/// <reference types="@figma/plugin-typings" />
import { HandlerContext } from "../context.js";
import { err } from "../errors.js";
import { ErrorCode } from "../../shared/protocol.js";
import { resolveVariableRef, scanVariableUsages } from "./tokens.js";
import { resolveStyle, scanStyleUsages } from "./cleanup.js";
import { requireComponent } from "./components.js";

/**
 * find_usages — who depends on this variable / style / component, BEFORE you
 * change or delete it. The scans already existed inside delete_variable and
 * delete_style (as their in-use gate); this is the same walk as a read, so
 * the impact is visible without attempting the delete.
 *
 * Returns layers grouped per page, capped at `limit` (default 200) layers,
 * with the full count.
 */

interface Hit {
  nodeId: string;
  name: string;
  type: string;
  page?: string;
  fields: string[];
}

function pageOf(n: BaseNode): string | undefined {
  let cur: BaseNode | null = n;
  while (cur && cur.type !== "PAGE") cur = cur.parent;
  return cur?.name;
}

function collect(list: Array<{ node: SceneNode; field: string }>): Hit[] {
  const byNode = new Map<string, Hit>();
  for (const u of list) {
    const hit = byNode.get(u.node.id) ?? { nodeId: u.node.id, name: u.node.name, type: u.node.type, page: pageOf(u.node), fields: [] };
    if (!hit.fields.includes(u.field)) hit.fields.push(u.field);
    byNode.set(u.node.id, hit);
  }
  return [...byNode.values()];
}

function shape(target: Record<string, unknown>, hits: Hit[], limit: number, totalUsages: number): unknown {
  const pages: Record<string, number> = {};
  for (const h of hits) pages[h.page ?? "?"] = (pages[h.page ?? "?"] ?? 0) + 1;
  return {
    ...target,
    layers: hits.length,
    usages: totalUsages,
    byPage: pages,
    nodes: hits.slice(0, limit),
    ...(hits.length > limit ? { truncated: true, hint: `Showing ${limit} of ${hits.length} layers; pass limit to see more.` } : {}),
  };
}

export async function findUsages(ctx: HandlerContext): Promise<unknown> {
  const p = ctx.params;
  const limit = typeof p.limit === "number" && p.limit > 0 ? Math.min(Math.floor(p.limit), 5000) : 200;
  const given = ["variable", "style", "component"].filter((k) => p[k] !== undefined);
  if (given.length !== 1) {
    throw err(
      ErrorCode.INVALID_PARAMS,
      given.length === 0 ? "find_usages needs one of variable, style or component." : `find_usages takes ONE of variable/style/component (got ${given.join(", ")}).`,
      'Examples: { variable: "color/primary" }, { style: "Heading/H1" }, { component: "Button" } — names or ids.',
    );
  }

  if (p.variable !== undefined) {
    const v = await resolveVariableRef(p.variable);
    if (!v) throw err(ErrorCode.NODE_NOT_FOUND, `No variable "${String(p.variable)}".`, "figma_read get_variables lists them.");
    const usages = await scanVariableUsages(v.id, ctx);
    // A paint binding names the paint list; the index is noise for impact.
    const hits = collect(usages.map((u) => ({ node: u.node, field: u.field })));
    return shape({ variable: v.name, id: v.id, type: v.resolvedType }, hits, limit, usages.length);
  }

  if (p.style !== undefined) {
    const ref = String(p.style).trim();
    // A library style used here resolves by id; resolveStyle covers local ones by name.
    const lib = ref.startsWith("S:") ? await figma.getStyleByIdAsync(ref) : null;
    const style = lib ?? (await resolveStyle(ref, p.type));
    const usages = (await scanStyleUsages(ctx)).get(style.id) ?? [];
    const hits = collect(usages.map((u) => ({ node: u.node, field: u.field })));
    return shape({ style: style.name, id: style.id, type: style.type, ...(style.remote ? { remote: true } : {}) }, hits, limit, usages.length);
  }

  const component = await requireComponent(p.component, ctx);
  const variants = component.type === "COMPONENT_SET"
    ? component.children.filter((c): c is ComponentNode => c.type === "COMPONENT")
    : [component as ComponentNode];
  const lists = await Promise.all(variants.map((v) => v.getInstancesAsync()));
  const usages: Array<{ node: SceneNode; field: string }> = [];
  lists.forEach((list, i) => {
    for (const inst of list) usages.push({ node: inst, field: component.type === "COMPONENT_SET" ? `instance of ${variants[i]!.name}` : "instance" });
  });
  return shape({ component: component.name, id: component.id, type: component.type }, collect(usages), limit, usages.length);
}
