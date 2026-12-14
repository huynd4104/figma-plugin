/**
 * Resolve which Figma window an op should hit.
 *
 * Agents think in file + page names, not opaque channel ids. Several windows
 * may be connected at once — different files, or two windows of the same file
 * on different pages — and they run in parallel because each window is its
 * own plugin main thread. Several windows of the same file on the same page
 * (Window → New window) are separate multiplayer clients, so agents spread
 * across them: each session keeps the window it started on, and a new session
 * takes the twin with the fewest active agents. Within one window ops queue.
 *
 * Explicit `file`/`page`/`channel` always win. Otherwise the session's sticky
 * target (user Connect, or auto after the first successful route) wins. A
 * brand-new session with no hint follows the window the user last touched,
 * if that activity is fresh. Two different files and no hint at all still
 * refuse — guessing the wrong file is worse than asking the agent to pass
 * `file` from the conversation.
 */

import { ErrorCode } from "../shared/protocol.js";

/** A connected Figma window, as routing sees it. */
export interface RouteWindow {
  channel: string;
  fileName: string;
  pageName: string;
  /** 0 = the user has not touched this window since it connected. */
  lastUserActivityAt: number;
  queueLength: number;
  /** Other agent sessions that routed to this window recently. */
  activeSessions?: number;
}

export type RouteArg =
  | string
  | {
      channel?: string;
      file?: string;
      page?: string;
    };

/** A window that disconnected, as it looked when it left. */
export interface GoneWindow {
  channel: string;
  fileName: string;
  pageName: string;
  goneAt: number;
}

export interface RouteInput {
  channel?: string;
  file?: string;
  page?: string;
  sessionId?: string;
  sessionBoundChannel?: string;
  sessionBoundSource?: "user" | "auto";
  /** What the session's bound window showed when it was last connected. */
  sessionBoundLast?: { fileName: string; pageName: string };
  windows: RouteWindow[];
  /**
   * Windows that disconnected recently. One that left less than `graceMs` ago
   * is most likely reconnecting (plugin reload, server takeover, a sleeping
   * laptop): an op that would have gone there waits for it instead of landing
   * on whichever window happens to still be connected.
   */
  gone?: GoneWindow[];
  graceMs?: number;
  now?: number;
}

export type RouteReason =
  | "channel"
  | "file-page"
  | "session"
  | "single"
  | "same-file"
  | "focus";

export type RouteDecision =
  | {
      ok: true;
      channel: string;
      reason: RouteReason;
      /** Switch this window to `ensurePage` before the op, if it is not there. */
      ensurePage?: string;
      /** Write/update this session's sticky target after a successful route. */
      sticky?: "auto";
      notice?: string;
    }
  | {
      ok: false;
      code: typeof ErrorCode.AMBIGUOUS_CHANNEL | typeof ErrorCode.CHANNEL_NOT_FOUND;
      message: string;
      hint: string;
      /**
       * Not final: the window this op belongs to disconnected moments ago.
       * Hold the op until this time (epoch ms) and resolve again when a
       * window says hello; only then is the failure the answer.
       */
      waitUntil?: number;
    };

/** User activity older than this is not "the window they are working in". */
export const USER_ACTIVITY_FRESH_MS = 5 * 60 * 1000;

/**
 * How long a disconnected window keeps its claim on the ops meant for it. A
 * plugin reload, a server takeover or a woken laptop reconnects well inside
 * this; a window still missing after it has really gone.
 */
export const RECONNECT_GRACE_MS = 15_000;

export function parseRouteArg(route?: RouteArg): {
  channel?: string;
  file?: string;
  page?: string;
} {
  if (!route) return {};
  if (typeof route === "string") {
    const channel = route.trim();
    return channel ? { channel } : {};
  }
  const channel = typeof route.channel === "string" ? route.channel.trim() : "";
  const file = typeof route.file === "string" ? route.file.trim() : "";
  const page = typeof route.page === "string" ? route.page.trim() : "";
  return {
    ...(channel ? { channel } : {}),
    ...(file ? { file } : {}),
    ...(page ? { page } : {}),
  };
}

/**
 * A `channel` tool arg is often a file name, or "file · page". Split those
 * so the caller can try exact-id first and name-match second.
 */
export function parseTargetHint(raw: string): { file?: string; page?: string } {
  const s = raw.trim();
  if (!s) return {};
  for (const sep of [" · ", " / ", " | "]) {
    const at = s.indexOf(sep);
    if (at > 0) {
      return { file: s.slice(0, at).trim(), page: s.slice(at + sep.length).trim() };
    }
  }
  const slash = s.indexOf("/");
  if (slash > 0 && slash < s.length - 1 && !s.includes("://")) {
    return { file: s.slice(0, slash).trim(), page: s.slice(slash + 1).trim() };
  }
  return { file: s };
}

export function normalizeName(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[^a-z0-9]+/g, "");
}

export function namesMatch(have: string, want: string): boolean {
  const a = normalizeName(have);
  const b = normalizeName(want);
  if (!b) return true;
  if (!a) return false;
  return a === b || a.includes(b) || b.includes(a);
}

export function describeWindows(windows: RouteWindow[]): string {
  return windows
    .map((w) => `"${w.fileName || "untitled"}" · ${w.pageName || "?"} (${w.channel})`)
    .join(", ");
}

function uniqueMatch(windows: RouteWindow[], pred: (w: RouteWindow) => boolean): RouteWindow[] {
  return windows.filter(pred);
}

/**
 * Pick one of several windows showing the same file + page. Each is its own
 * multiplayer client with its own plugin thread, so different agents can draw
 * through different twins at once — like two people editing one page. One
 * agent must stay on ONE twin, though: its own reads then always see its own
 * writes, and a twin's queue keeps its ops in order. So the session's current
 * window wins; a new session takes the twin with the fewest active agents,
 * then the shortest queue, then the lowest channel id (stable).
 */
function pickTwin(windows: RouteWindow[], prefer?: string): RouteWindow {
  const mine = prefer ? windows.find((w) => w.channel === prefer) : undefined;
  if (mine) return mine;
  const ranked = [...windows].sort(
    (a, b) =>
      (a.activeSessions ?? 0) - (b.activeSessions ?? 0) ||
      a.queueLength - b.queueLength ||
      a.channel.localeCompare(b.channel),
  );
  return ranked[0]!;
}

function focusedWindow(windows: RouteWindow[], now: number): RouteWindow | undefined {
  let best: RouteWindow | undefined;
  for (const w of windows) {
    if (w.lastUserActivityAt <= 0) continue;
    if (now - w.lastUserActivityAt > USER_ACTIVITY_FRESH_MS) continue;
    if (!best || w.lastUserActivityAt > best.lastUserActivityAt) best = w;
  }
  return best;
}

function allSameFile(windows: RouteWindow[]): boolean {
  if (windows.length === 0) return false;
  const key = normalizeName(windows[0]!.fileName);
  if (!key) return false;
  return windows.every((w) => normalizeName(w.fileName) === key);
}

function pickAmongFile(
  windows: RouteWindow[],
  page: string | undefined,
  now: number,
  prefer?: string,
): { window: RouteWindow; ensurePage?: string } | { ambiguous: true } {
  if (windows.length === 0) return { ambiguous: true };
  if (page) {
    const onPage = uniqueMatch(windows, (w) => namesMatch(w.pageName, page));
    if (onPage.length === 1) return { window: onPage[0]! };
    if (onPage.length > 1) return { window: pickTwin(onPage, prefer) };
    // No window is on that page — use one window of the file and switch.
    return { window: pickTwin(windows, prefer), ensurePage: page };
  }
  if (windows.length === 1) return { window: windows[0]! };
  const byPage = new Map<string, RouteWindow[]>();
  for (const w of windows) {
    const k = normalizeName(w.pageName) || w.channel;
    const list = byPage.get(k) ?? [];
    list.push(w);
    byPage.set(k, list);
  }
  if (byPage.size === 1) return { window: pickTwin(windows, prefer) };
  const focused = focusedWindow(windows, now);
  if (focused) return { window: focused };
  return { ambiguous: true };
}

function filePageNotice(w: RouteWindow): string {
  return `This session now targets "${w.fileName || "untitled"}" · "${w.pageName || "?"}". Later calls stay here unless you pass a different file/page. Agents in other windows (other files, other pages, or a second window of this page) run in parallel.`;
}

/** The routing steps that guess rather than follow an instruction. */
const GUESSES = new Set<RouteReason>(["single", "same-file", "focus"]);

export function resolveRoute(input: RouteInput): RouteDecision {
  const now = input.now ?? Date.now();
  const grace = input.graceMs ?? RECONNECT_GRACE_MS;
  const live = new Set(input.windows.map((w) => w.channel));
  const recent = (input.gone ?? []).filter((g) => !live.has(g.channel) && now - g.goneAt < grace);
  const explicit = Boolean(input.channel?.trim() || input.file?.trim() || input.page?.trim());

  // A session pinned to a window that is reconnecting waits for THAT window.
  // Falling through to "single"/"focus" here silently re-pinned the session
  // to another file for good the moment its own window blinked.
  const bound = input.sessionBoundChannel;
  if (!explicit && bound && !live.has(bound)) {
    const g = recent.find((x) => x.channel === bound);
    if (g) {
      return {
        ok: false,
        code: ErrorCode.CHANNEL_NOT_FOUND,
        message: `This session's Figma window (${describeGone(g)}) is reconnecting.`,
        hint: "Wait a few seconds and retry; figma_status shows when it is back.",
        waitUntil: g.goneAt + grace,
      };
    }
  }

  const decision = resolveCore({ ...input, now });
  if (recent.length === 0) return decision;

  // Would a window that left moments ago have changed the answer? Then the
  // answer is not ready yet: an explicit target may be that window, and a
  // guess ("the only window", "the focused one") made while it is away may
  // be the wrong file.
  if (decision.ok && !GUESSES.has(decision.reason)) return decision;
  const withGone = resolveCore({
    ...input,
    now,
    windows: [
      ...input.windows,
      ...recent.map((g) => ({
        channel: g.channel,
        fileName: g.fileName,
        pageName: g.pageName,
        lastUserActivityAt: 0,
        queueLength: 0,
      })),
    ],
  });
  if (decision.ok) {
    if (withGone.ok && withGone.channel === decision.channel) return decision;
    return {
      ok: false,
      code: ErrorCode.AMBIGUOUS_CHANNEL,
      message: `A Figma window (${recent.map(describeGone).join("; ")}) disconnected moments ago — waiting for it before guessing which window this op is for.`,
      hint: "Pass file (and page) to target a window directly.",
      waitUntil: Math.max(...recent.map((g) => g.goneAt + grace)),
    };
  }
  if (withGone.ok) {
    const g = recent.find((x) => x.channel === withGone.channel);
    if (g) return { ...decision, waitUntil: g.goneAt + grace };
  }
  return decision;
}

function describeGone(g: GoneWindow): string {
  return `"${g.fileName || "untitled"}" · "${g.pageName || "?"}", channel ${g.channel}`;
}

function resolveCore(input: RouteInput & { now: number }): RouteDecision {
  const now = input.now;
  const windows = input.windows;
  const channel = input.channel?.trim() ?? "";
  const file = input.file?.trim() ?? "";
  const page = input.page?.trim() ?? "";
  const explicit = Boolean(channel || file || page);

  if (windows.length === 0) {
    return {
      ok: false,
      code: ErrorCode.CHANNEL_NOT_FOUND,
      message: "No Figma window is connected.",
      hint: "Open the Figma Plugin MCP plugin in the Figma file you want, then retry.",
    };
  }

  // 1. Exact channel id.
  if (channel && windows.some((w) => w.channel === channel)) {
    const w = windows.find((x) => x.channel === channel)!;
    const ensurePage = page && !namesMatch(w.pageName, page) ? page : undefined;
    return {
      ok: true,
      channel: w.channel,
      reason: "channel",
      ...(ensurePage ? { ensurePage } : {}),
      sticky: "auto",
      notice: filePageNotice(w),
    };
  }

  // 2. `channel` used as a file/page name (agents often pass the file there).
  let wantFile = file;
  let wantPage = page;
  if (channel && !wantFile) {
    const parsed = parseTargetHint(channel);
    wantFile = parsed.file ?? "";
    if (!wantPage && parsed.page) wantPage = parsed.page;
  }

  // 3. File / page match.
  if (wantFile || wantPage) {
    let matched = windows;
    if (wantFile) {
      matched = uniqueMatch(matched, (w) => namesMatch(w.fileName, wantFile));
      if (matched.length === 0) {
        return {
          ok: false,
          code: ErrorCode.CHANNEL_NOT_FOUND,
          message: `No connected Figma window matches file "${wantFile}".`,
          hint: `Connected: ${describeWindows(windows)}. Pass file as it appears there (fuzzy is fine: "klopop" matches "Klopop official").`,
        };
      }
      // Two different files both fuzzy-matched the query → refuse rather than guess.
      if (!allSameFile(matched) && matched.length > 1) {
        return {
          ok: false,
          code: ErrorCode.AMBIGUOUS_CHANNEL,
          message: `Several files match "${wantFile}".`,
          hint: `Matches: ${describeWindows(matched)}. Pass a more specific file name.`,
        };
      }
    }
    if (wantPage && wantFile) {
      const picked = pickAmongFile(matched, wantPage, now, input.sessionBoundChannel);
      if ("ambiguous" in picked) {
        return {
          ok: false,
          code: ErrorCode.AMBIGUOUS_CHANNEL,
          message: `Several windows of "${matched[0]?.fileName}" are connected and page "${wantPage}" is not unique.`,
          hint: `Connected: ${describeWindows(matched)}. Open one window on that page, or pass channel.`,
        };
      }
      return {
        ok: true,
        channel: picked.window.channel,
        reason: "file-page",
        ...(picked.ensurePage ? { ensurePage: picked.ensurePage } : {}),
        sticky: "auto",
        notice: filePageNotice(picked.window),
      };
    }
    if (wantPage && !wantFile) {
      const onPage = uniqueMatch(matched, (w) => namesMatch(w.pageName, wantPage));
      if (onPage.length === 0) {
        return {
          ok: false,
          code: ErrorCode.CHANNEL_NOT_FOUND,
          message: `No connected Figma window is on a page matching "${wantPage}".`,
          hint: `Connected: ${describeWindows(windows)}. Pass file as well if the page lives in a window that is currently showing something else — the window will switch.`,
        };
      }
      if (!allSameFile(onPage) && onPage.length > 1) {
        return {
          ok: false,
          code: ErrorCode.AMBIGUOUS_CHANNEL,
          message: `Several files have a page matching "${wantPage}".`,
          hint: `Matches: ${describeWindows(onPage)}. Pass file too.`,
        };
      }
      const picked = pickAmongFile(onPage, undefined, now, input.sessionBoundChannel);
      if ("ambiguous" in picked) {
        return {
          ok: false,
          code: ErrorCode.AMBIGUOUS_CHANNEL,
          message: `Several windows match page "${wantPage}".`,
          hint: `Connected: ${describeWindows(onPage)}. Pass file too.`,
        };
      }
      return {
        ok: true,
        channel: picked.window.channel,
        reason: "file-page",
        sticky: "auto",
        notice: filePageNotice(picked.window),
      };
    }
    // File only.
    const picked = pickAmongFile(matched, undefined, now, input.sessionBoundChannel);
    if ("ambiguous" in picked) {
      return {
        ok: false,
        code: ErrorCode.AMBIGUOUS_CHANNEL,
        message: `Several pages of "${matched[0]?.fileName}" are open in different windows.`,
        hint: `Connected: ${describeWindows(matched)}. Pass page (e.g. "Flows") so this session pins to one. Two agents on two pages run in parallel.`,
      };
    }
    return {
      ok: true,
      channel: picked.window.channel,
      reason: "file-page",
      ...(picked.ensurePage ? { ensurePage: picked.ensurePage } : {}),
      sticky: "auto",
      notice: filePageNotice(picked.window),
    };
  }

  // 4. Session sticky (user Connect, or auto from an earlier call).
  if (!explicit && input.sessionBoundChannel) {
    const w = windows.find((x) => x.channel === input.sessionBoundChannel);
    if (w) {
      return {
        ok: true,
        channel: w.channel,
        reason: "session",
        notice:
          input.sessionBoundSource === "user"
            ? `The user bound this session to channel "${w.channel}" (${w.fileName || "untitled"}) from the Figma plugin UI — operations now route to that window by default.`
            : undefined,
      };
    }
    // The bound window is gone (past the reconnect grace — resolveRoute
    // waits inside it). If it came back under a new channel — the only
    // window of that file, or the one on its page — follow it there.
    // Anything else would be a guess at another file: refuse, and say which
    // file the session was on.
    const last = input.sessionBoundLast;
    const fileKey = last ? normalizeName(last.fileName) : "";
    if (last && fileKey) {
      const sameFile = windows.filter((x) => normalizeName(x.fileName) === fileKey);
      const onPage = sameFile.filter((x) => normalizeName(x.pageName) === normalizeName(last.pageName));
      const back =
        sameFile.length === 1 ? sameFile[0] : onPage.length > 0 ? pickTwin(onPage) : undefined;
      if (back) {
        return {
          ok: true,
          channel: back.channel,
          reason: "session",
          notice: `This session's Figma window ("${last.fileName}") reconnected as channel "${back.channel}"; the session now targets "${back.fileName || "untitled"}" · "${back.pageName || "?"}".`,
        };
      }
    }
    return {
      ok: false,
      code: ErrorCode.CHANNEL_NOT_FOUND,
      message: last
        ? `The Figma window this session was working in ("${last.fileName || "untitled"}" · "${last.pageName || "?"}", channel ${input.sessionBoundChannel}) is no longer connected.`
        : `The Figma window this session was working in (channel ${input.sessionBoundChannel}) is no longer connected.`,
      hint: `Connected: ${describeWindows(windows) || "none"}. Reopen the plugin in that file, or pass file (and page) to point this session at another window — it will not guess a different file.`,
    };
  }

  // 5. Single window.
  if (windows.length === 1) {
    const w = windows[0]!;
    return {
      ok: true,
      channel: w.channel,
      reason: "single",
      sticky: "auto",
    };
  }

  // 6. Every window is the same file — the "page đang làm" case.
  if (allSameFile(windows)) {
    const picked = pickAmongFile(windows, undefined, now, input.sessionBoundChannel);
    if (!("ambiguous" in picked)) {
      return {
        ok: true,
        channel: picked.window.channel,
        reason: "same-file",
        sticky: "auto",
        notice: filePageNotice(picked.window),
      };
    }
  }

  // 7. Follow the window the user last touched.
  const focused = focusedWindow(windows, now);
  if (focused) {
    return {
      ok: true,
      channel: focused.channel,
      reason: "focus",
      sticky: "auto",
      notice: `This session followed the focused Figma window ("${focused.fileName || "untitled"}" · "${focused.pageName || "?"}"). Later calls stay here unless you pass file/page.`,
    };
  }

  // 8. Refuse rather than draw on the wrong file.
  return {
    ok: false,
    code: ErrorCode.AMBIGUOUS_CHANNEL,
    message: `${windows.length} Figma windows are connected — pass file (and page if the same file is open twice).`,
    hint: `Connected: ${describeWindows(windows)}. Pass file from the user's request or from figma_status.channels — do not ask them to click Connect. Different files run in parallel. Click a shape in the window you want and retry if you have no file name yet.`,
  };
}
