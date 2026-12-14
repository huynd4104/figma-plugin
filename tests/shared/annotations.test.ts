import { describe, expect, it } from "vitest";
import { checkAnnotations } from "../../src/shared/annotations.js";

describe("checkAnnotations", () => {
  it("a string is a plain label; properties are case-insensitive and deduped", () => {
    expect(checkAnnotations(["Tap opens checkout", { markdown: "**QA**: empty state", properties: ["Width", { type: "fills" }, "width"], category: " QA " }])).toEqual({
      ok: true,
      value: [
        { label: "Tap opens checkout" },
        { labelMarkdown: "**QA**: empty state", properties: ["width", "fills"], category: "QA" },
      ],
    });
  });
  it("[] is valid (clears)", () => {
    expect(checkAnnotations([])).toEqual({ ok: true, value: [] });
  });
  it("rejects label + labelMarkdown, unknown property, empty annotation, non-array", () => {
    expect(checkAnnotations([{ label: "a", labelMarkdown: "b" }]).ok).toBe(false);
    const bad = checkAnnotations([{ label: "a", properties: ["colour"] }]);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.hint).toMatch(/cornerRadius/);
    expect(checkAnnotations([{ category: "QA" }]).ok).toBe(false);
    expect(checkAnnotations({ label: "a" }).ok).toBe(false);
  });
});
