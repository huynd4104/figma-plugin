import { describe, expect, it } from "vitest";
import { matchFontFamilies, FONT_QUERY_LIMIT } from "../../src/plugin/font-query.js";

/**
 * get_fonts used to ignore `query` and answer every lookup with all ~1,600
 * installed families (~31 KB). These pin the search that replaced it.
 */
const fonts = [
  { family: "Inter", style: "Regular" },
  { family: "Inter", style: "Bold" },
  { family: "Inter Tight", style: "Regular" },
  { family: "SF Pro Display", style: "Regular" },
  { family: "SF Pro Text", style: "Medium" },
  { family: "Noteworthy", style: "Light" },
  { family: "Noteworthy", style: "Bold" },
];

describe("get_fonts { query }", () => {
  it("finds a family by part of its name, with its styles", () => {
    const r = matchFontFamilies(fonts, "noteworthy");
    expect(r.matches).toEqual([{ family: "Noteworthy", styles: ["Light", "Bold"] }]);
    expect(r.totalMatched).toBe(1);
  });

  it("ignores case, spaces and dashes", () => {
    expect(matchFontFamilies(fonts, "sf-pro").matches.map((m) => m.family)).toEqual(["SF Pro Text", "SF Pro Display"]);
  });

  it("puts the exact name first, then the shorter names", () => {
    expect(matchFontFamilies(fonts, "inter").matches.map((m) => m.family)).toEqual(["Inter", "Inter Tight"]);
  });

  it("says nothing matched instead of falling back to the full list", () => {
    expect(matchFontFamilies(fonts, "Comic Sans")).toEqual({ query: "Comic Sans", matches: [], totalMatched: 0 });
  });

  it("caps the list and reports how many matched", () => {
    const many = Array.from({ length: 120 }, (_, i) => ({ family: `Noto Sans ${i}`, style: "Regular" }));
    const r = matchFontFamilies(many, "noto");
    expect(r.matches).toHaveLength(FONT_QUERY_LIMIT);
    expect(r.totalMatched).toBe(120);
  });
});
