/// <reference types="@figma/plugin-typings" />
/**
 * Figma Slides: the editor whose native nodes Figma Design does not have.
 * get_slides / create_slide read and extend the slide grid of a Slides file.
 *
 * Each op refuses with a next step in the wrong editor, rather than failing
 * deep inside a create call Figma Design does not have.
 */
import { ErrorCode } from "../../shared/protocol.js";
import { err } from "../errors.js";
import type { HandlerContext } from "../context.js";
import { hexToRgb } from "../color-util.js";

function requireSlides(op: string): void {
  if (figma.editorType !== "slides") {
    throw err(
      ErrorCode.UNSUPPORTED_OPERATION,
      `${op} needs a Figma Slides deck; this window is "${figma.editorType}".`,
      "Open a Figma Slides file and run Figma Plugin MCP there (pass file:\"<deck name>\").",
    );
  }
}

function solid(color: string): SolidPaint {
  const { r, g, b } = hexToRgb(color);
  return { type: "SOLID", color: { r, g, b } };
}

/** get_slides: the deck as rows of slides (the slide grid). */
export async function getSlides(_ctx: HandlerContext): Promise<unknown> {
  requireSlides("get_slides");
  const grid = figma.getSlideGrid();
  const rows = grid.map((row, r) =>
    row.map((slide, c) => ({
      id: slide.id,
      name: slide.name,
      row: r,
      col: c,
      ...((slide as unknown as { isSkippedSlide?: boolean }).isSkippedSlide ? { skipped: true } : {}),
      childCount: slide.children.length,
    })),
  );
  return { rows, slideCount: rows.reduce((n, r) => n + r.length, 0), currentPage: figma.currentPage.name };
}

/** create_slide: { name?, row?, col? } → a new slide; draw into it with create({ parentId }). */
export async function createSlide(ctx: HandlerContext): Promise<unknown> {
  requireSlides("create_slide");
  const p = ctx.params;
  const col = typeof p.col === "number" ? Math.max(0, Math.floor(p.col)) : undefined;
  // figma.createSlide(row, col): a column alone has no meaning — it was
  // silently ignored. Put it in the first row and say so.
  let row = typeof p.row === "number" ? Math.max(0, Math.floor(p.row)) : undefined;
  if (row === undefined && col !== undefined) {
    row = 0;
    ctx.warn("createSlide: `col` without `row` — placed in row 0.");
  }
  const slide = row !== undefined ? figma.createSlide(row, col) : figma.createSlide();
  if (typeof p.name === "string" && p.name) slide.name = p.name;
  if (typeof p.fill === "string") slide.fills = [solid(p.fill)];
  if (p.focus === true) figma.viewport.slidesView = "single-slide";
  return { id: slide.id, name: slide.name, width: slide.width, height: slide.height };
}
