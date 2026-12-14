import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TOOLS } from "../../src/server/index.js";
import { DOC_SECTION_NAMES } from "../../src/server/docs-content/index.js";
import { READ_OPERATIONS } from "../../src/shared/protocol.js";

/**
 * The shipped markdown makes claims about this codebase, and a claim that has
 * drifted is worse than no claim: a reader calls the tool the doc names, it
 * does not exist, and the failure reads as the tool's fault.
 *
 * It drifted exactly that way once. `figma_userflow` became `figma_diagram`
 * type:"userflow", and for nine commits README.md, ARCHITECTURE.md and
 * TOOLS.md went on advertising it as a seventh tool — with anchor links to a
 * section that had been renamed out from under them. Four `figma_read`
 * operations shipped with no row in the reference table at all.
 *
 * `docs/` had no guard, which is why it is what rotted. So the same rule the
 * kit preaches applies here: a sentence that says "call this" has to point at
 * something real, and a test has to say so.
 */

const ROOT = join(import.meta.dirname, "../..");
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

const TOOL_NAMES = TOOLS.map((t) => t.name).sort();
const tools = read("docs/TOOLS.md");
const readme = read("README.md");
const readmeEn = read("README.en.md");
const arch = read("ARCHITECTURE.md");

/** Tool names that once existed. Naming one as callable is the bug. */
// figma_diagram (and the nine diagram kinds behind it) was removed: this build
// is for UI work only, and its definition was two thirds of the tool list.
const RETIRED = ["figma_userflow", "figma_flowchart", "figma_diagram"];

/** First column of a `| \`figma_x\` | …` table row. */
function tableRows(body: string): string[] {
  return [...body.matchAll(/^\| `(figma_[a-z_]+)` \|/gm)].map((m) => m[1]!).sort();
}

describe("the shipped docs", () => {
  it("gives every tool — and only the tools that exist — a section in TOOLS.md", () => {
    const headings = [...tools.matchAll(/^## `(figma_[a-z_]+)`$/gm)].map((m) => m[1]!).sort();
    expect(headings).toEqual(TOOL_NAMES);
  });

  it("lists every tool — and only the tools that exist — in the README and ARCHITECTURE tables", () => {
    expect(tableRows(readme)).toEqual(TOOL_NAMES);
    expect(tableRows(arch)).toEqual(TOOL_NAMES);
  });

  it("lists exactly the figma_docs sections that exist, wherever it lists them", () => {
    // Three copies of one list, kept by hand. ARCHITECTURE.md had been
    // missing `demo` since that feature shipped, and both files were missing
    // `sitemap`; a reader following either one asks for a section that is
    // there and never learns about the ones that are.
    for (const [rel, body] of [
      ["README.md", readme],
      ["ARCHITECTURE.md", arch],
    ] as const) {
      for (const name of DOC_SECTION_NAMES) {
        expect(body, `${rel}'s figma_docs list is missing "${name}"`).toContain(`\`${name}\``);
      }
    }
  });

  it("never presents a retired tool as one to call", () => {
    for (const [rel, body] of [
      ["docs/TOOLS.md", tools],
      ["README.md", readme],
      ["ARCHITECTURE.md", arch],
      ["docs/RECIPES.md", read("docs/RECIPES.md")],
      ["docs/SETUP.md", read("docs/SETUP.md")],
      ["docs/INSTALL.md", read("docs/INSTALL.md")],
    ] as const) {
      for (const dead of RETIRED) {
        for (const line of body.split("\n")) {
          if (!line.includes(dead)) continue;
          // The one legitimate mention is a migration note that says so.
          expect(
            /\b0\.1\.0\b|was a separate tool|renamed?\b|removed\b/.test(line),
            `${rel} names the retired ${dead} without saying it is retired:\n  ${line.trim()}`,
          ).toBe(true);
        }
      }
    }
  });

  it("documents every figma_read operation", () => {
    const table = tools.slice(tools.indexOf("### Read operations"), tools.indexOf("### `layout_audit(nodeId)`"));
    const missing = READ_OPERATIONS.filter((op) => !table.includes(`\`${op}\``));
    expect(missing, "read operations with no row in the reference table").toEqual([]);
  });

  it("documents every figma_docs section", () => {
    for (const section of DOC_SECTION_NAMES) {
      expect(tools, `figma_docs section "${section}" is not listed`).toContain(`\`${section}\``);
    }
  });

  it("has no intra-page anchor link that points at a heading it does not have", () => {
    for (const [rel, body] of [
      ["docs/TOOLS.md", tools],
      ["README.md", readme],
      ["ARCHITECTURE.md", arch],
      ["docs/RECIPES.md", read("docs/RECIPES.md")],
    ] as const) {
      const slugs = new Set(
        [...body.matchAll(/^#{1,6} (.+)$/gm)].map((m) =>
          // GitHub's rule: lowercase, drop punctuation, then one hyphen per
          // remaining space — runs are NOT collapsed, which is why a heading
          // with an em-dash anchors with a double hyphen.
          m[1]!.trim().toLowerCase().replace(/[^\w\s-]/g, "").replace(/\s/g, "-"),
        ),
      );
      // Only same-file links: `](#…)`, not `](./OTHER.md#…)`.
      for (const m of body.matchAll(/\]\(#([^)]+)\)/g)) {
        expect(slugs, `${rel} links to #${m[1]}, which is not a heading in it`).toContain(m[1]!);
      }
    }
  });
});
