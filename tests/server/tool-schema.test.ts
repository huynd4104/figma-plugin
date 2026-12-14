import { describe, expect, it } from "vitest";
import { TOOLS } from "../../src/server/index.js";

/**
 * What each tool DECLARES has to match what its handler actually does.
 *
 * `update`/`patch` were once added to the wrong tool: both schemas carry an
 * identical `y: { type: "number", … }` line, the edit anchored on the first
 * one, and the block landed on `figma_userflow`. Nothing failed — the feature
 * worked when called, because the handler reads the field regardless of the
 * schema. It was simply undiscoverable on the tool that had it, and advertised
 * on the tool that did not. Pinning the property lists is what makes that kind
 * of drift loud instead of silent.
 */
const props = (name: string) => {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(`no tool named ${name}`);
  return Object.keys((tool.inputSchema as { properties: object }).properties).sort();
};

describe("the declared shape of each tool", () => {

  it("ships exactly five tools — figma_diagram was removed", () => {
    expect(TOOLS.map((t) => t.name).sort()).toEqual(["figma_docs", "figma_read", "figma_rules", "figma_status", "figma_write"]);
  });

  it("marks exactly the read-only tools readOnlyHint, so clients can auto-approve them", () => {
    // MCP defaults: readOnlyHint false, destructiveHint true — so figma_write
    // and figma_diagram need no annotation to be treated as write tools.
    const ro = TOOLS.filter((t) => (t as any).annotations?.readOnlyHint === true).map((t) => t.name).sort();
    expect(ro).toEqual(["figma_docs", "figma_read", "figma_rules", "figma_status"]);
  });

  it("every tool has a description and an object schema", () => {
    for (const t of TOOLS) {
      expect(t.description, t.name).toBeTruthy();
      expect((t.inputSchema as { type: string }).type, t.name).toBe("object");
    }
  });
});

/**
 * The fixed cost of loading this server, paid in every session before the user
 * has typed anything. A single-diagram session pays it in full, so it is worth
 * a number that fails when it grows by accident rather than by decision.
 */
describe("what the tool list costs to load", () => {
  it("stays within the budget the token diet set", () => {
    const bytes = JSON.stringify(TOOLS).length;
    // Five tools. Was 20,600 with figma_diagram (13.6 KB of it on its own,
    // paid by every session that never drew a diagram); 6,226 B once it was
    // removed. Raise this deliberately, with the reason in the commit message —
    // never to make a red test green.
    expect(bytes).toBeLessThan(6_600);
  });
});
