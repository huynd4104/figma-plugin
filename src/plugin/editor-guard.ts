import { READ_OPERATIONS, ErrorCode } from "../shared/protocol.js";
import { err } from "./errors.js";

/**
 * Dev Mode is read-only for plugins: Figma rejects document edits there, one
 * opaque error per op, halfway through a script. Refuse writes up front with
 * a next step instead, and keep everything a developer in Dev Mode actually
 * wants — reads, audits, rules, annotations, and moving the viewport.
 *
 * Writes are refused by default: a new write op is blocked in Dev Mode until
 * somebody decides it is safe there and adds it below.
 */
export const DEV_MODE_WRITES = new Set<string>([
  // Not document edits: what is selected / shown / which page.
  "set_selection",
  "zoom_to_fit",
  "set_current_page",
  // Annotations are Dev Mode's own feature.
  "set_annotations",
]);

const READS = new Set<string>(READ_OPERATIONS);

export function assertWritable(op: string, editorType: string): void {
  if (editorType !== "dev") return;
  // A batch is checked item by item: a batch of reads is fine in Dev Mode.
  if (op === "batch" || READS.has(op) || DEV_MODE_WRITES.has(op)) return;
  throw err(
    ErrorCode.UNSUPPORTED_OPERATION,
    `${op} changes the document, and this window is in Dev Mode, where the file is read-only.`,
    "Switch the file to Design mode (Shift+D) and re-run the plugin there, or pass file/page for a window that is in Design mode. Reads, audits and set_annotations work in Dev Mode.",
  );
}
