import { describe, expect, it } from "vitest";
import { assertWritable } from "../../src/plugin/editor-guard.js";
import { HandlerError } from "../../src/plugin/errors.js";

describe("Dev Mode is read-only", () => {
  it("writes are refused in Dev Mode with a next step", () => {
    let e: unknown;
    try { assertWritable("create", "dev"); } catch (x) { e = x; }
    expect(e).toBeInstanceOf(HandlerError);
    expect((e as HandlerError).message).toMatch(/Dev Mode/);
    expect((e as HandlerError).hint).toMatch(/Design mode/);
  });
  it("reads, batch (checked per item), annotations and viewport ops pass", () => {
    for (const op of ["get_node", "layout_audit", "find_usages", "get_annotations", "batch", "set_annotations", "set_selection", "zoom_to_fit", "set_current_page"]) {
      expect(() => assertWritable(op, "dev"), op).not.toThrow();
    }
  });
  it("other editors are untouched", () => {
    expect(() => assertWritable("create", "figma")).not.toThrow();
    expect(() => assertWritable("create", "figjam")).not.toThrow();
  });
});
