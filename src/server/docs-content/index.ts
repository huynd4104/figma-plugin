/**
 * figma_docs content. Each section is real, concise markdown that teaches the
 * calling AI the new API surface + the safe-by-default semantics. These are
 * the "error messages teach the AI" philosophy applied to documentation.
 */
import { RULES } from "./rules.md.js";
import { LAYOUT } from "./layout.md.js";
import { API } from "./api.md.js";
import { TOKENS } from "./tokens.md.js";
import { ICONS } from "./icons.md.js";
import { RECIPES } from "./recipes.md.js";
import { STYLE } from "./style.md.js";
import { USERFLOW } from "./userflow.md.js";
import { ACTIVITY } from "./activity.md.js";
import { ERD } from "./erd.md.js";
import { SEQUENCE } from "./sequence.md.js";
import { SITEMAP } from "./sitemap.md.js";
import { STATE } from "./state.md.js";
import { USECASE } from "./usecase.md.js";
import { JOURNEY } from "./journey.md.js";
import { PERSONA } from "./persona.md.js";

export const DOC_SECTIONS = {
  rules: RULES,
  layout: LAYOUT,
  api: API,
  tokens: TOKENS,
  icons: ICONS,
  recipes: RECIPES,
  style: STYLE,
  userflow: USERFLOW,
  activity: ACTIVITY,
  erd: ERD,
  sequence: SEQUENCE,
  sitemap: SITEMAP,
  state: STATE,
  usecase: USECASE,
  journey: JOURNEY,
  persona: PERSONA,
} as const;

export type DocSection = keyof typeof DOC_SECTIONS;
export const DOC_SECTION_NAMES = Object.keys(DOC_SECTIONS) as DocSection[];

export type DocLevel = "full" | "cheat";

export function getDoc(section: string, level: DocLevel = "full"): string {
  const known = DOC_SECTIONS[section as DocSection];
  if (!known) {
    return (
      `# Unknown docs section "${section}"\n\n` +
      `Available sections: ${DOC_SECTION_NAMES.join(", ")}.\n`
    );
  }
  const text = stripEditionMarkers(known);
  return level === "cheat" ? cheatSheet(section, text) : text;
}

/** Edition markers are for the open-source export, not for the reader. */
function stripEditionMarkers(md: string): string {
  return md.replace(new RegExp("^<!-- @" + "pro:(begin|end) -->\\n", "gm"), "");
}

/**
 * The call shape and nothing else: the `## Shape` block plus the field tables
 * under it, which is all an agent needs when it already knows what it is
 * drawing. Sliced out of the same markdown rather than written twice — a
 * second copy of the field list is a second copy to drift.
 *
 * A section with no `## Shape` heading (the prose ones: rules, style) has no
 * short form, so it comes back whole with a line saying so.
 */
function cheatSheet(section: string, full: string): string {
  const start = full.indexOf("\n## Shape");
  if (start < 0) {
    const index = signatureIndex(section, full);
    if (index) return index;
    return `${full}\n\n> (No short form for "${section}" — this section is prose, not a call shape.)\n`;
  }
  const head = full.slice(0, full.indexOf("\n", 1) + 1);
  const rest = full.slice(start + 1);
  // Keep `## Shape` and the `### field` tables that follow it; stop at the
  // next top-level heading, which is where the prose starts again.
  const nextTop = rest.indexOf("\n## ", 1);
  const body = nextTop < 0 ? rest : rest.slice(0, nextTop + 1);
  return (
    `${head}\n${body}\n` +
    `> Short form (\`level:"cheat"\`). The findings this kind reports, the notation traps and ` +
    `the layout notes are in the full section: figma_docs({ section: "${section}" }).\n`
  );
}

/**
 * The short form of a REFERENCE section with no `## Shape` (api): every
 * heading, and each bullet cut to its call signature — the bullet's text up
 * to its first ` — ` / `. ` / `; ` outside code, capped at ~200 characters.
 * Prose between the bullets is dropped; the intro before the first heading is
 * kept. Sliced from the same markdown, so a new op shows up here the moment
 * it is documented.
 *
 * `level:"cheat"` on api used to return the whole 28 KB section (it has no
 * `## Shape`), and api is the section agents read before their first
 * figma_write — 43 such reads cost ~25 KB each in the session logs.
 *
 * Returns null for prose sections (few bullets that open with code): those
 * have no signatures to index and keep the "No short form" answer.
 */
const MIN_INDEXED_BULLETS = 20;
const BULLET_CAP = 200;

function signatureIndex(section: string, full: string): string | null {
  const lines = full.split("\n");
  const codeBullets = lines.filter((l) => l.startsWith("- `")).length;
  if (codeBullets < MIN_INDEXED_BULLETS) return null;

  const out: string[] = [];
  const firstHeading = lines.findIndex((l) => l.startsWith("## "));
  out.push(...lines.slice(0, firstHeading).filter((l, i, a) => !(l === "" && a[i - 1] === "")));

  let bullet: string[] | null = null;
  let paragraph: string[] = [];
  let sectionHasBullet = false;
  const flushBullet = () => {
    if (bullet) {
      const text = bullet.join(" ");
      const short = shorten(text);
      out.push(`- ${short}${alsoCalls(short, text.slice(short.replace(/ …$/, "").length))}`);
    }
    bullet = null;
  };
  const flushParagraph = () => {
    // A section that is only prose (Colors, Errors, …) keeps its first sentence.
    if (paragraph.length && !sectionHasBullet) out.push(shorten(paragraph.join(" ")));
    paragraph = [];
  };
  for (const line of lines.slice(firstHeading)) {
    if (line.startsWith("## ")) {
      flushBullet();
      flushParagraph();
      sectionHasBullet = false;
      out.push("", line);
    } else if (line.startsWith("- ")) {
      flushBullet();
      flushParagraph();
      sectionHasBullet = true;
      bullet = [line.slice(2).trim()];
    } else if (bullet && line.startsWith(" ")) {
      bullet.push(line.trim());
    } else if (line.trim() === "") {
      flushBullet();
      flushParagraph();
    } else {
      flushBullet();
      paragraph.push(line.trim());
    }
  }
  flushBullet();
  flushParagraph();
  return (
    `${out.join("\n")}\n\n` +
    `> Short form (\`level:"cheat"\`): each entry cut to its signature. Options, ` +
    `return shapes and caveats are in the full section: figma_docs({ section: "${section}" }).\n`
  );
}

/**
 * Cut at the first sentence break outside code spans and parentheses, then at
 * the cap.
 */
function shorten(text: string): string {
  let inCode = false;
  let depth = 0;
  let lastSpace = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "`") inCode = !inCode;
    if (inCode) continue;
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && i > 0) {
      if (text.startsWith(" — ", i) || text.startsWith("; ", i)) return text.slice(0, i);
      // "1. " opens a numbered step, not the end of a sentence.
      if (text.startsWith(". ", i) && !/\d/.test(text[i - 1]!)) return text.slice(0, i + 1);
    }
    if (ch === " ") lastSpace = i;
    if (i >= BULLET_CAP && lastSpace > 0) return `${text.slice(0, lastSpace)} …`;
  }
  return text;
}

/**
 * The calls a bullet names after the cut (`resize(…)` inside move's bullet,
 * `deleteVariable(…)` inside "Rename / delete") — listed by name so the index
 * still says they exist. A name already in the kept part is not repeated.
 */
function alsoCalls(kept: string, rest: string): string {
  const seen = new Set(callNames(kept));
  const extra: string[] = [];
  for (const name of callNames(rest)) {
    if (seen.has(name)) continue;
    seen.add(name);
    extra.push(`\`${name}()\``);
  }
  return extra.length ? ` · also ${extra.join(", ")}` : "";
}

function callNames(text: string): string[] {
  return [...text.matchAll(/`(?:figma\.)?([a-z][A-Za-z0-9]*)\(/g)].map((m) => m[1]!);
}
