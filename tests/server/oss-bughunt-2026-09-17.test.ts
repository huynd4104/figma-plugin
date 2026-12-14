import { describe, expect, it, vi } from "vitest";
import { loadIconSvg } from "../../src/server/icons.js";
import { validateOperation } from "../../src/server/validate.js";

/**
 * Silent-wrong answers a bug hunt on the open-source export found. Each one
 * returned ok (or a plausible model) while doing something other than what
 * was asked.
 */

describe("load_icon contract", () => {
  it("the schema requires what the plugin draws — svg — and not name", () => {
    expect(() => validateOperation("load_icon", { svg: "<svg/>" })).not.toThrow();
    expect(() => validateOperation("load_icon", { name: "home" })).toThrow();
  });

  it("an unknown library is INVALID_PARAMS, not a bare TypeError", async () => {
    await expect(
      loadIconSvg("home", { library: "nope" as any, fetcher: async () => ({ ok: true, status: 200, text: async () => "<svg/>" }) as any }),
    ).rejects.toMatchObject({ code: "INVALID_PARAMS" });
  });
});
