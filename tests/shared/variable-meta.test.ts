import { describe, expect, it } from "vitest";
import { normalizeScopes, resolveCodeSyntax, nameForms } from "../../src/shared/variable-meta.js";

describe("normalizeScopes", () => {
  it("[] is allowed — hides a primitive from every picker", () => {
    expect(normalizeScopes("COLOR", [])).toEqual({ ok: true, value: [] });
  });
  it("upper-cases and dedupes", () => {
    expect(normalizeScopes("FLOAT", ["gap", "GAP", "corner_radius"])).toEqual({ ok: true, value: ["GAP", "CORNER_RADIUS"] });
  });
  it("a scope that does not fit the type fails with the list that does", () => {
    const r = normalizeScopes("COLOR", ["FONT_SIZE"]);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.message).toMatch(/FONT_SIZE.*COLOR/);
      expect(r.hint).toMatch(/ALL_FILLS/);
    }
  });
  it("ALL_SCOPES alone; ALL_FILLS not mixed with the fills it covers", () => {
    expect(normalizeScopes("COLOR", ["ALL_SCOPES", "TEXT_FILL"]).ok).toBe(false);
    expect(normalizeScopes("COLOR", ["ALL_FILLS", "TEXT_FILL"]).ok).toBe(false);
    expect(normalizeScopes("COLOR", ["ALL_FILLS", "STROKE_COLOR"]).ok).toBe(true);
  });
  it("not an array of strings → error", () => {
    expect(normalizeScopes("STRING", "FONT_FAMILY").ok).toBe(false);
  });
});

describe("codeSyntax", () => {
  it("name forms from a slash/camel name", () => {
    expect(nameForms("color/primaryDark/500")).toEqual({ name: "color-primary-dark-500", kebab: "color-primary-dark-500", camel: "colorPrimaryDark500", snake: "color_primary_dark_500" });
  });
  it("fills templates per platform; keys are case-insensitive; null removes", () => {
    const r = resolveCodeSyntax({ web: "var(--{kebab})", Android: "{camel}", ios: null }, "space/4");
    expect(r).toEqual({ ok: true, value: [
      { platform: "WEB", value: "var(--space-4)" },
      { platform: "ANDROID", value: "space4" },
      { platform: "iOS", value: null },
    ] });
  });
  it("unknown platform and empty value fail", () => {
    expect(resolveCodeSyntax({ flutter: "x" }, "a").ok).toBe(false);
    expect(resolveCodeSyntax({ WEB: "" }, "a").ok).toBe(false);
    expect(resolveCodeSyntax("var(--x)", "a").ok).toBe(false);
  });
});
