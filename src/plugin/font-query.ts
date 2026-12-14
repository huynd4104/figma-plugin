/**
 * get_fonts `{ query }`: find installed families by name.
 *
 * Without it, the only way to ask "is Noteworthy installed?" was the bare
 * get_fonts, which returns every family on the machine — ~1,600 names,
 * ~31 KB, read once per question. The `query` param was passed (the agents
 * reached for it unprompted) and silently ignored.
 *
 * Matching ignores case, spaces, dashes and underscores, so "sf pro" finds
 * "SF Pro Display". Pure, so it is tested without a canvas.
 */
export const FONT_QUERY_LIMIT = 50;

const norm = (s: string): string => s.toLowerCase().replace(/[\s\-_]+/g, "");

export function matchFontFamilies(
  fonts: ReadonlyArray<{ family: string; style: string }>,
  query: string,
  limit = FONT_QUERY_LIMIT,
): { query: string; matches: Array<{ family: string; styles: string[] }>; totalMatched: number } {
  const q = norm(query);
  const byFamily = new Map<string, Set<string>>();
  for (const f of fonts) {
    if (!norm(f.family).includes(q)) continue;
    const set = byFamily.get(f.family) ?? new Set<string>();
    set.add(f.style);
    byFamily.set(f.family, set);
  }
  // An exact name first, then shorter names (closer to what was typed).
  const families = [...byFamily.keys()].sort(
    (a, b) => Number(norm(b) === q) - Number(norm(a) === q) || a.length - b.length || a.localeCompare(b),
  );
  return {
    query,
    matches: families.slice(0, limit).map((family) => ({ family, styles: [...byFamily.get(family)!] })),
    totalMatched: families.length,
  };
}
