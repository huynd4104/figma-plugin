/**
 * Figma links — what "Copy link to selection" puts on the clipboard.
 *
 *   https://www.figma.com/design/<fileKey>/<File-Name>?node-id=12-345&t=…
 *   https://www.figma.com/file/<fileKey>/<File-Name>?node-id=12%3A345
 *   https://www.figma.com/design/<fileKey>/branch/<branchKey>/<File-Name>
 *   https://www.figma.com/proto/<fileKey>/…  ·  /board/<fileKey>/… (FigJam)
 *
 * Teams already hand these to agents; parsing them here means the agent never
 * has to translate "12-345" to "12:345" or guess which window the link means.
 * Pure: no fs, no network.
 */

export interface FigmaLink {
  /** The key the REST API takes (the branch key for a branch link). */
  fileKey: string;
  /** "12:345", when the link points at a node. */
  nodeId?: string;
  /** The file-name slug from the path ("Glass-Liquid---ArtMate-IOS-Copy"), when present. */
  slug?: string;
  /** The raw node-id when one was present but not a node id. */
  invalidNodeId?: string;
}

/**
 * "12-345" / "12:345" / "I12-345;6-7" → the Plugin API's "12:345" form;
 * null when it is not a node id. Only the LEADING id counts, so trailing junk
 * from a pasted link ("12-345)", "12-345,13-1") still names the node.
 */
export function normalizeNodeId(value: string): string | null {
  const m = value.trim().match(/^(I?\d+[-:]\d+(?:;\d+[-:]\d+)*)/);
  if (!m) return null;
  return m[1]!.replace(/(\d)-(\d)/g, "$1:$2");
}

const KINDS = new Set(["file", "design", "proto", "board", "slides", "make", "site", "buzz"]);

/** Parse a Figma link; null when the string is not one. */
export function parseFigmaLink(input: unknown): FigmaLink | null {
  if (typeof input !== "string") return null;
  // A link pasted from markdown or prose: <…>, (…), a trailing "." or ")".
  const raw = input.trim().replace(/^<(.*)>$/, "$1").replace(/[)\].,;:!?'">]+$/, "");
  if (!/^https?:\/\//i.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (!/(^|\.)figma\.com$/i.test(url.hostname)) return null;
  const parts = url.pathname.split("/").filter(Boolean);
  const kind = parts[0]?.toLowerCase();
  if (!kind || !KINDS.has(kind) || !parts[1]) return null;
  let fileKey = parts[1];
  let rest = parts.slice(2);
  if (rest[0] === "branch" && rest[1]) {
    fileKey = rest[1];
    rest = rest.slice(2);
  }
  if (!/^[A-Za-z0-9]+$/.test(fileKey)) return null;
  const out: FigmaLink = { fileKey };
  if (rest[0]) {
    try {
      out.slug = decodeURIComponent(rest[0]);
    } catch {
      out.slug = rest[0]; // malformed %-escape in the name: keep it raw
    }
  }
  const node = url.searchParams.get("node-id") ?? url.searchParams.get("starting-point-node-id");
  if (node) {
    const id = normalizeNodeId(node);
    if (id) out.nodeId = id;
    // A node-id that is there but unreadable must not silently become "the
    // whole page": the caller asked about ONE node.
    else out.invalidNodeId = node;
  }
  return out;
}

/**
 * A comparable form of a file name: accents and punctuation gone, lowercase.
 * "Glass Liquid - ArtMate IOS (Copy)" and the slug "Glass-Liquid---ArtMate-IOS-Copy"
 * both become "glassliquidartmateioscopy".
 */
export function fileNameKey(name: string): string {
  return name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}
