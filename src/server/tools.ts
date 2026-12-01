/**
 * MCP tool handlers. These sit above the coordinator: each handler shapes user
 * input, runs ops through the single validate+dispatch choke point
 * (`runValidated`, provided by index.ts) and formats a token-frugal result.
 *
 * figma_status assembles rich diagnostics + an ordered `hints` list of
 * concrete next steps (never a bare boolean). figma_rules runs the three
 * design-system reads in parallel and formats a markdown rule sheet.
 */
import type { AiStatusWire } from "../shared/ai-key.js";
import {
  HEARTBEAT_DEAD_MS,
  PROTOCOL_VERSION,
  type LeaderInfo,
} from "../shared/protocol.js";
import { BUILD, VERSION } from "./version.js";
import { ErrorCode, OpError } from "./errors.js";
import type { RouteArg } from "./route.js";
import { validateOperation, isReadOp } from "./validate.js";
import { runUserflow } from "./userflow.js";
import { runActivity, type OpCall } from "./activity.js";
import { runBoard, BOARD_KINDS, type BoardKind } from "./board.js";
import { runErd } from "./erd.js";
import { runSequence } from "./sequence.js";
import { runState } from "./state.js";
import { runSitemap } from "./sitemap.js";
import { applyPatch } from "./patch.js";
import { checkConsistency, type ConsistencyFinding } from "../shared/model/check.js";
import { checkCoverage, type ArtboardRef } from "../shared/model/coverage.js";
import { indexPage, type StoredDiagram } from "../shared/model/facts.js";
import { getDoc, DOC_SECTION_NAMES, type DocLevel } from "./docs-content/index.js";
import type { SessionRegistry } from "./session.js";
import { fileNameKey, parseFigmaLink, type FigmaLink } from "../shared/figma-url.js";
import { RestClient, restRead, type RestFetch } from "./rest-read.js";
import { restHub, type TokenStatus } from "./rest-hub.js";
import { DesignIndex, itemsFromResult, type IndexedItem } from "./design-index.js";
import { isFigjamNativeKind, layoutFigjam, toFigjamGraph, type FigjamNativeKind } from "../shared/figjam/index.js";
import { isRestOnlyReadOp, getComments, getVersions, restComponentsAndStyles, type RestOnlyReadOp } from "./rest-features.js";
import { fetchImageFollowingSafeRedirects } from "./executor.js";

/** Everything the tool handlers need from the running server. */
export interface ToolContext {
  /** validate → dispatch (leader) OR validate → forward (follower). */
  runValidated: (op: string, params: Record<string, unknown>, sessionId?: string, route?: RouteArg) => Promise<unknown>;
  /** figma_write executor (leader only; followers forward a "write" pseudo-op). */
  runWrite: (code: string, sessionId?: string, route?: RouteArg) => Promise<unknown>;
  sessions: SessionRegistry;
  diagnostics: () => Promise<Diagnostics>;
  /**
   * The local multi-file design-system index (.figma-cache/). Absent in
   * tests unless injected; createServer() supplies one unless FIGMA_CACHE=off.
   */
  designIndex?: DesignIndex | null;
  /** Injectable for tests — the REST fallback for Figma links (default: FIGMA_TOKEN + global fetch). */
  rest?: { token?: string; fetch?: RestFetch; download?: (url: string) => Promise<Uint8Array> };
}

export interface ChannelDiagnostics {
  channel: string;
  plugin: {
    version: string;
    /** Build stamp of the bundle Figma is running; absent on an older plugin. */
    build?: string;
    protocolVersion: number;
    fileKey: string | null;
    fileName: string;
    pageName: string;
    editorType: string;
    connectedAt: number;
  };
  queueLength: number;
  pendingCount: number;
  lastHeartbeatMs: number;
  /** Agent sessions bound to this window (Connect, or auto-sticky). */
  boundSessions?: string[];
  lastUserActivityMs?: number | null;
  focused?: boolean;
}

export interface Diagnostics {
  mode: "leader" | "follower";
  port: number;
  bridgeAuth: "ok" | "missing";
  /**
   * true/false = MEASURED. null = UNKNOWN — we could not reach the leader to
   * ask, so we do not know. Never collapse null to false: a follower that
   * reported a momentary "leader unreachable" as pluginConnected:false sent
   * users off to restart a plugin that was running fine the whole time.
   */
  pluginConnected: boolean | null;
  /**
   * Where the plugin state came from: this process's own bridge ("local"),
   * the leader answering /rpc ("leader"), or nowhere ("unknown").
   */
  statusSource: "local" | "leader" | "unknown";
  /** Why statusSource is "unknown" (follower could not query the leader). */
  statusError?: string;
  plugin?: {
    version: string;
    protocolVersion: number;
    fileName: string;
    pageName: string;
    editorType: string;
  };
  /** One entry per connected Figma window. undefined when unknown. */
  channels?: ChannelDiagnostics[];
  /** -1 = no heartbeat yet; null = unknown (leader unreachable). */
  lastHeartbeatMs: number | null;
  queueLength: number;
  pendingCount: number;
  leader?: LeaderInfo | undefined;
  /** This MCP connection's own (private) session id. */
  defaultSessionId?: string;
  /** Channel this process's session is bound to via the plugin UI, if any. */
  boundChannel?: string;
  /** Leader-side session summaries (followers read these over /rpc). */
  sessions?: Array<{ id: string; writeCount: number; stateKeys: number; lastUsedMs: number }>;
  /** The Figma REST token's state — never the token (see rest-hub.ts). */
  restToken?: TokenStatus;
  /** Which AI providers have a key (masked) — never a key (see ai-keys.ts). */
  aiKeys?: AiStatusWire;
}

// ---- figma_status ----

export async function handleStatus(ctx: ToolContext): Promise<Record<string, unknown>> {
  const d = await ctx.diagnostics();
  const apiVersionMatch = d.plugin ? d.plugin.protocolVersion === PROTOCOL_VERSION : null;
  const hints = buildHints(d, apiVersionMatch);

  return {
    // null (not false) when we could not measure — see Diagnostics.pluginConnected.
    pluginConnected: d.pluginConnected,
    statusSource: d.statusSource,
    ...(d.statusError ? { statusError: d.statusError } : {}),
    mode: d.mode,
    port: d.port,
    serverVersion: VERSION,
    serverBuild: BUILD,
    protocolVersion: PROTOCOL_VERSION,
    bridgeAuth: d.bridgeAuth,
    plugin: d.plugin
      ? {
          version: d.plugin.version,
          apiVersionMatch,
          fileName: d.plugin.fileName,
          pageName: d.plugin.pageName,
          editorType: d.plugin.editorType,
        }
      : null,
    // null, not [], when unknown — an empty array reads as "measured: none".
    channels:
      d.channels === undefined
        ? null
        : d.channels.map((c) => ({
            channel: c.channel,
            fileName: c.plugin.fileName,
            pageName: c.plugin.pageName,
            queueLength: c.queueLength,
            lastHeartbeatMs: c.lastHeartbeatMs,
            ...(c.plugin.build ? { pluginBuild: c.plugin.build } : {}),
            ...(c.boundSessions?.length ? { boundSessions: c.boundSessions } : {}),
            ...(c.lastUserActivityMs != null ? { lastUserActivityMs: c.lastUserActivityMs } : {}),
            ...(c.focused ? { focused: true } : {}),
          })),
    lastHeartbeatMs: d.lastHeartbeatMs,
    queueLength: d.queueLength,
    pendingCount: d.pendingCount,
    sessions: d.sessions ?? ctx.sessions.summaries(),
    ...(d.defaultSessionId ? { mySessionId: d.defaultSessionId } : {}),
    ...(d.boundChannel ? { myBoundChannel: d.boundChannel } : {}),
    restToken: d.restToken ?? null,
    // generateImage / generateSvg: provider, where the key came from, a masked preview.
    aiKeys: d.aiKeys ? d.aiKeys.providers : null,
    hints,
  };
}

/**
 * The question that has cost this project the most time, answered without
 * anybody having to reason about it.
 *
 * Figma keeps the bundle a plugin was launched with, so a rebuild never
 * reaches a window that is already open — and the symptom is a fix that
 * visibly did not apply, which is indistinguishable from a fix that does not
 * work. Worse, the obvious remedy makes it look solved: reconnecting restarts
 * the SERVER and rotates the bridge channel id, so the plugin appears to have
 * restarted too.
 *
 * A stamp on each half turns that deduction into a comparison. Two silences
 * are deliberate: a plugin too old to report a stamp says nothing (an absent
 * value is not evidence), and a server running unbundled — `dev`, i.e. vitest
 * or tsx — compares nothing, because it has no build of its own to compare
 * against.
 *
 * WHICH SIDE is stale decides the remedy, and they are opposite remedies. This
 * used to report any mismatch as "re-run the plugin", which is wrong half the
 * time and expensively wrong: when the SERVER is the old half, re-running the
 * plugin changes nothing, the hint still says the same thing afterwards, and
 * the reader concludes the tool is confused rather than that they restarted
 * the wrong half. It cost a session real time before it was noticed — by a
 * reader who compared the two timestamps by hand and saw the hint naming the
 * newer one.
 *
 * The stamps are `YYYY-MM-DDTHH:mm`, so ordering them is a string compare.
 */
export function staleBundleHints(
  channels: ChannelDiagnostics[] | undefined,
  serverBuild: string,
): string[] {
  if (serverBuild === "dev") return [];
  const out: string[] = [];
  for (const c of channels ?? []) {
    const build = c.plugin.build;
    if (!build || build === serverBuild) continue;
    if (build < serverBuild) {
      // The plugin is the old half: Figma keeps the bundle a window launched
      // with, and no amount of reconnecting reloads it.
      out.push(
        `The plugin open in "${c.plugin.fileName}" is running a bundle built ${build}, but this server is running ${serverBuild}. Anything fixed in between is NOT loaded in that WINDOW — re-run the plugin from Figma's Plugins → Development. (A reconnect restarts the SERVER and rotates the channel id; it does not reload the plugin.)`,
      );
    } else {
      // The SERVER is the old half. Re-running the plugin is a no-op here and
      // leaves this same hint on screen, so the hint has to say so.
      out.push(
        `This SERVER is the stale half: it is running a build from ${serverBuild}, while the plugin open in "${c.plugin.fileName}" is already on ${build}. Re-running the plugin will change nothing — restart this MCP server instead (reconnect it, or start a fresh one from the current dist). If it reports mode:"follower", the process that VALIDATES operations is the leader holding the port, and a new operation stays rejected until that leader is the fresh one too.`,
      );
    }
  }
  return out;
}

/** Ordered, concrete next steps — the most actionable first. */
function buildHints(d: Diagnostics, apiVersionMatch: boolean | null): string[] {
  const hints: string[] = [];

  for (const hint of staleBundleHints(d.channels, BUILD)) hints.push(hint);

  if (d.mode === "follower") {
    hints.push(
      "This process is a FOLLOWER; operations forward to the leader over /rpc. This is normal with multiple IDE windows." +
        (d.statusSource === "leader" ? " Plugin state below was read from the leader and is live." : ""),
    );
  }
  if (d.bridgeAuth === "missing") {
    hints.push(
      "Bridge auth token is missing — the discovery file (leader-<port>.json) was not written or is unreadable. Restart the server.",
    );
  }
  if (d.pluginConnected === null) {
    // UNKNOWN, not disconnected. Telling the user to restart a plugin we never
    // managed to ask about is exactly the wasted-turns bug this branch exists
    // to prevent — say what we could not do, and let ops speak for themselves.
    hints.push(
      `Plugin connection is UNKNOWN — this follower could not query the leader for status${
        d.statusError ? ` (${d.statusError})` : ""
      }. This does NOT mean the plugin is disconnected; do not ask the user to restart it on this basis. Ops still forward to the leader — try figma_read {op:"list_channels"}, and only if that fails treat the bridge as down.`,
    );
  } else if (!d.pluginConnected) {
    hints.push(
      "No Figma plugin connected. Open Figma Desktop → Plugins → Figma Plugin MCP, and keep the plugin window open.",
    );
  } else {
    if ((d.channels?.length ?? 0) > 1 && !d.boundChannel) {
      hints.push(
        `${d.channels?.length} Figma windows are connected. Pass file (and page if the same file is open twice) from channels above — do not ask the user to click Connect. This session stickies after the first call. Different files run in parallel.`,
      );
    }
    if (d.boundChannel) {
      hints.push(
        `This session is bound to channel "${d.boundChannel}" — operations route there by default. Pass file/page to switch.`,
      );
    }
    if (apiVersionMatch === false) {
      hints.push(
        `Plugin protocol v${d.plugin?.protocolVersion} ≠ server v${PROTOCOL_VERSION} — reinstall the plugin from plugin/manifest.json.`,
      );
    }
    if (d.lastHeartbeatMs !== null && d.lastHeartbeatMs >= 0 && d.lastHeartbeatMs > HEARTBEAT_DEAD_MS) {
      hints.push(
        `No heartbeat for ${Math.round(d.lastHeartbeatMs / 1000)}s — the Figma window may be minimized or the machine asleep.`,
      );
    }
    if (d.queueLength > 0) {
      hints.push(`${d.queueLength} operation(s) queued — the plugin is busy; batch related ops to reduce round-trips.`);
    }
  }
  const rt = d.restToken;
  if (rt?.state === "invalid") {
    hints.push(
      `The Figma REST token${rt.source === "plugin" ? " saved in the plugin panel" : " (FIGMA_TOKEN)"} was rejected${rt.httpStatus ? ` (${rt.httpStatus})` : ""} — links to files that are not open, comments and versions will fail. Ask the user to paste a fresh personal access token into the plugin panel (REST Token → Save).`,
    );
  } else if (rt?.state === "rate_limited") {
    hints.push(`Figma's REST quota for this token is used up (429)${rt.retryAt ? ` until ${new Date(rt.retryAt).toISOString()}` : ""}. Do NOT retry REST calls before then — Figma will answer 429 again and they fail with RATE_LIMITED. Read through the plugin instead: ask the user to open the file in Figma Desktop with the plugin running.`);
  }
  if (rt && rt.state !== "invalid" && rt.state !== "not_set") {
    for (const h of restTokenHints(rt, Date.now())) hints.push(h);
  }
  if (hints.length === 0) {
    hints.push("All systems nominal. Draw with figma_write; verify with figma_read layout_audit.");
  }
  return hints;
}

/** What each REST feature needs, by Figma's scope names. */
export const REST_FEATURE_SCOPES: Array<{ feature: string; scope: string }> = [
  { feature: "reading closed files / renders (get_node, get_design_context, screenshot, exportAssets)", scope: "file_content:read" },
  { feature: "get_comments", scope: "file_comments:read" },
  { feature: "postComment", scope: "file_comments:write" },
  { feature: "get_versions", scope: "file_versions:read" },
  { feature: "published components/styles of a closed file (generate_design_md, index_design_file)", scope: "library_content:read" },
];

/** Pre-granular scope names that grant every *:read the features use. */
export const LEGACY_READ_SCOPES = ["files:read", "file_read"];

/** Expiry and scope hints for a token that works (state not invalid/not_set). */
export function restTokenHints(rt: TokenStatus, now: number): string[] {
  const out: string[] = [];
  if (rt.expiresAt) {
    const left = rt.expiresAt - now;
    if (left <= 0) {
      out.push("The REST token's expiry date (as the user entered it at Save) has passed. Figma will start answering 401/403 — ask the user to generate a new personal access token and save it in the plugin panel.");
    } else if (left < 86_400_000) {
      out.push(`The REST token expires in about ${Math.max(1, Math.round(left / 3_600_000))}h (the date the user entered at Save). Long REST work may fail midway; mention it to the user.`);
    }
  }
  if (rt.missingScopes?.length) {
    out.push(`The REST token was refused for missing scope(s) ${rt.missingScopes.join(", ")}. Features needing them fail until the user creates a token with them checked and saves it in the plugin panel.`);
  }
  if (rt.scopes?.length) {
    // Older tokens carry broad scopes (files:read, file_read) that cover the
    // granular read scopes; only a real 403 says one of those is missing.
    const broadRead = rt.scopes.some((x) => LEGACY_READ_SCOPES.includes(x));
    const lacking = REST_FEATURE_SCOPES.filter(
      (f) => !rt.scopes!.includes(f.scope) && !(rt.missingScopes ?? []).includes(f.scope) && !(broadRead && f.scope.endsWith(":read")),
    );
    if (lacking.length) out.push(`The REST token lacks ${lacking.map((f) => `${f.scope} (${f.feature})`).join("; ")}.`);
  }
  return out;
}

// ---- figma_read ----

export async function handleRead(
  ctx: ToolContext,
  op: string,
  params: Record<string, unknown>,
  route?: RouteArg,
): Promise<unknown> {
  // Comments and versions exist only in the REST API: answered here, on
  // whichever process got the call (a follower's requests run on the leader's
  // token through restHub).
  if (isRestOnlyReadOp(op)) return handleRestOnlyRead(ctx, op, params, route);
  if (op === "search_design_index" || op === "index_design_file") return handleIndexOp(ctx, op, params, route);
  if (!isReadOp(op)) {
    throw new OpError(
      ErrorCode.INVALID_PARAMS,
      `"${op}" is not a read operation.`,
      "Use figma_write for mutations. Read ops: see figma_docs(section=\"api\").",
    );
  }
  // `fileKey` (+ nodeId) is a link without the URL: same path.
  if (params.url === undefined && params.link === undefined && typeof params.fileKey === "string" && params.fileKey) {
    const { fileKey, ...rest } = params;
    params = { ...rest, url: linkFor(fileKey as string, typeof rest.nodeId === "string" ? rest.nodeId : undefined) };
  }
  // A Figma link ("Copy link to selection") in params: read the node it names,
  // in whichever place has the file — the open window, else the REST API.
  if (params.url !== undefined || params.link !== undefined) {
    const viaLink = await readViaLink(ctx, op, params, route);
    if (viaLink.done) return viaLink.result;
    params = viaLink.params;
    route = viaLink.route;
  }
  // validateOperation is applied inside runValidated (the choke point).
  const result = await ctx.runValidated(op, params, undefined, route);
  if (ctx.designIndex && INDEXED_OPS.has(op)) void recordIntoIndex(ctx, op, resultOf(result), route);

  // The plugin hands back what each frame stores; deriving what the PAGE knows
  // from it is the server's job, and it is what makes "the hold becomes 15
  // minutes — what has to change?" a lookup instead of five diagrams read by
  // hand. The frames an entry names are the frames to patch.
  if (op === "get_page_model" && resultOf(result) && typeof resultOf(result) === "object") {
    const page = resultOf(result) as { diagrams?: Array<StoredDiagram & { unreadable?: boolean }> };
    const all = page.diagrams ?? [];
    const usable = all.filter((d) => d && d.spec !== undefined);

    // Frames that are diagrams but cannot be read are counted, not buried. A
    // caller acting on this index needs to know the picture is incomplete.
    const unreadable = all.filter((d) => d?.unreadable);
    const artboards = readArtboards(resultOf(result));
    const coverage = checkCoverage(usable, artboards);
    return {
      ...page,
      index: indexPage(usable),
      consistency: checkConsistency(usable),
      ...(coverage ? { coverage } : {}),
      ...(unreadable.length
        ? {
            unreadable: unreadable.length,
            hint: `${unreadable.length} frame(s) were drawn before the model was stored on the frame, so they are in no index and no check here. Redraw each once (figma_diagram with its spec, or \`update\` its frameId) and it joins in.`,
          }
        : {}),
    };
  }
  return result;
}

// ---- Figma links ----

const restClients = new Map<string, RestClient>();
/** How long a link read waits for its file's window when there is no REST fallback. */
export let LINK_WINDOW_GRACE_MS = 15_000;
const LINK_POLL_MS = 500;
/** Test seam. */
export function setLinkWindowGraceMs(ms: number): void {
  LINK_WINDOW_GRACE_MS = ms;
}

/**
 * The REST client for this call, or null when no token is reachable. The
 * token is the plugin panel's (held by the leader) else FIGMA_TOKEN; requests
 * go through restHub.fetch, which injects it and reports each call to the
 * plugin panel. Tests inject `ctx.rest`.
 */
export async function restFor(ctx: ToolContext): Promise<{ client: RestClient; download: (url: string) => Promise<Uint8Array> } | null> {
  let client: RestClient;
  if (ctx.rest?.fetch || ctx.rest?.token !== undefined) {
    const token = ctx.rest?.token ?? restHub.token();
    if (!token) return null;
    client = new RestClient(token, ctx.rest?.fetch);
  } else {
    if (!(await restHub.available())) return null;
    // One cache per token: a new token may see files the old one could not.
    const id = await restHub.cacheKey();
    const key = id === null ? null : `hub|${id}`;
    const cached = key === null ? undefined : restClients.get(key);
    if (cached) client = cached;
    else if (key === null) {
      // The leader's token is unknown right now: a client of its own, uncached.
      client = new RestClient("", restHub.fetch);
    } else {
      restClients.clear();
      client = new RestClient("", restHub.fetch);
      restClients.set(key, client);
    }
  }
  const download =
    ctx.rest?.download ??
    (async (url: string) => {
      const res = await fetchImageFollowingSafeRedirects(url);
      if (!res.ok) throw new OpError(ErrorCode.INTERNAL, `Downloading the render failed: HTTP ${res.status}.`);
      return new Uint8Array(await res.arrayBuffer());
    });
  return { client, download };
}

type ListedWindow = { channel?: string; plugin?: { fileName?: string; fileKey?: string | null }; fileName?: string; fileKey?: string | null };

function listedWindows(channels: unknown): ListedWindow[] {
  return (Array.isArray(channels) ? channels : (channels as { channels?: unknown[] } | null)?.channels ?? []) as ListedWindow[];
}

/**
 * The open window whose file the link names, if any. By the window's own
 * fileKey first: matching by NAME read the other file's node whenever two
 * open files shared a name ("Untitled", a team's duplicated file) — and node
 * ids collide across files often enough that the answer looked right. A name
 * is only trusted for a window that reports no key at all.
 */
function windowFor(link: FigmaLink, channels: unknown, name?: string): string | undefined {
  const list = listedWindows(channels);
  const keyOf = (c: ListedWindow) => c.plugin?.fileKey ?? c.fileKey ?? null;
  const byKey = list.find((c) => keyOf(c) === link.fileKey);
  if (byKey) return byKey.channel;
  const want = fileNameKey(name ?? link.slug ?? "");
  if (!want) return undefined;
  return list.find((c) => !keyOf(c) && fileNameKey(c.plugin?.fileName ?? c.fileName ?? "") === want)?.channel;
}

async function readViaLink(
  ctx: ToolContext,
  op: string,
  raw: Record<string, unknown>,
  route?: RouteArg,
): Promise<{ done: true; result: unknown } | { done: false; params: Record<string, unknown>; route?: RouteArg }> {
  const { url, link: linkParam, source: wantSource, ...params } = raw;
  const link = parseFigmaLink(url ?? linkParam);
  if (!link) {
    throw new OpError(
      ErrorCode.INVALID_PARAMS,
      "`url` is not a Figma link.",
      "Pass the link from Figma's right-click → Copy link to selection, e.g. https://www.figma.com/design/<fileKey>/<name>?node-id=12-345.",
    );
  }
  if (link.invalidNodeId !== undefined && !link.nodeId) {
    throw new OpError(
      ErrorCode.INVALID_PARAMS,
      `The link's node-id ${JSON.stringify(link.invalidNodeId)} is not a node id.`,
      "Copy the link again from Figma (right-click the layer → Copy link to selection); a node-id looks like 12-345. Drop node-id to read the whole file.",
    );
  }
  if (link.nodeId) {
    if (op === "get_nodes" && params.nodeIds === undefined) params.nodeIds = [link.nodeId];
    else if (op !== "get_nodes" && op !== "get_document_info" && params.nodeId === undefined) params.nodeId = link.nodeId;
  }
  const rest = await restFor(ctx);
  // source:"rest" reads through the API even when the file is open (what a
  // teammate without the file open would see; the last SAVED version).
  if (wantSource === "rest") {
    if (!rest) {
      throw new OpError(
        ErrorCode.UNAUTHORIZED,
        'source: "rest" needs a Figma REST token.',
        "Save a personal access token in the plugin panel (REST Token), or set FIGMA_TOKEN on the MCP server.",
      );
    }
    return { done: true, result: await restReadIndexed(ctx, op, params, link.fileKey, rest) };
  }
  const listed = await ctx.runValidated("list_channels", {}).catch(() => []);
  // A link without the name slug can still be matched by asking REST for the
  // name — but only when no window already reports this file's key: that
  // lookup is a Tier-1 request, and on a Starter token it can be the one that
  // gets a 429 while the file is open right here.
  let name = link.slug;
  if (!name && rest && !windowFor(link, listed)) {
    try {
      name = ((await restRead("get_document_info", {}, link.fileKey, rest)) as { fileName?: string }).fileName;
    } catch {
      /* fall through to REST reads below, which report properly */
    }
  }
  let channel = windowFor(link, listed, name);
  // No token to fall back on: the window may simply be reconnecting (a server
  // restart, a plugin reload) — give it the same grace a file-hinted op gets
  // instead of failing in 0 ms.
  for (let waited = 0; !channel && !rest && waited < LINK_WINDOW_GRACE_MS; waited += LINK_POLL_MS) {
    await new Promise((r) => setTimeout(r, LINK_POLL_MS));
    channel = windowFor(link, await ctx.runValidated("list_channels", {}).catch(() => []), name);
  }
  if (channel) {
    // Same file is open: the plugin path is faster, cheaper and sees more.
    const base = route && typeof route === "object" ? route : {};
    return { done: false, params, route: { ...base, channel, file: undefined } as RouteArg };
  }
  if (!rest) {
    throw new OpError(
      ErrorCode.NOT_CONNECTED,
      `The file in this link${name ? ` ("${name}")` : ""} is not open in any connected Figma window.`,
      "Open it in Figma Desktop and run Figma Plugin MCP (then call again with the same link) — or save a personal access token in the plugin panel (REST Token) / set FIGMA_TOKEN on the MCP server so links can be read through the REST API without the file open.",
    );
  }
  // Ops REST cannot answer throw from restRead with a "needs the plugin" hint.
  return { done: true, result: await restReadIndexed(ctx, op, params, link.fileKey, rest) };
}

/**
 * restRead, and — for generate_design_md, which reads the file's components
 * and styles anyway — the design index learns them too, so a closed file read
 * through REST is searchable afterwards like an open one.
 */
async function restReadIndexed(ctx: ToolContext, op: string, params: Record<string, unknown>, fileKey: string, rest: NonNullable<Awaited<ReturnType<typeof restFor>>>): Promise<unknown> {
  if (op !== "generate_design_md" || !ctx.designIndex) return restRead(op, params, fileKey, rest);
  const out = (await restRead(op, { ...params, includeJson: true }, fileKey, rest)) as Record<string, unknown> & { kit?: Record<string, unknown> };
  try {
    const kit = out.kit as { file?: { name?: string }; extraction?: { omittedComponents?: number; incomplete?: boolean } } | undefined;
    // A kit with a sub-read that failed (missing scope, …) is not the whole list.
    const partial = !!kit?.extraction?.omittedComponents || kit?.extraction?.incomplete === true;
    if (kit) await ctx.designIndex.record({ fileKey, fileName: kit.file?.name ?? fileKey, source: "rest" }, itemsFromResult("get_design_system_kit", kit), partial ? "merge" : "replace");
  } catch {
    /* the cache is a convenience */
  }
  if (params.includeJson === true) return out;
  const { kit: _kit, ...rest2 } = out;
  return rest2;
}

function linkFor(fileKey: string, nodeId?: string): string {
  return `https://www.figma.com/design/${encodeURIComponent(fileKey)}/${nodeId ? `?node-id=${encodeURIComponent(nodeId.replace(/:/g, "-"))}` : ""}`;
}

/**
 * The file a REST-only op is about: the link / fileKey in params, else the
 * open window this call routes to (its plugin knows its own file key).
 */
async function fileKeyFor(ctx: ToolContext, params: Record<string, unknown>, route?: RouteArg): Promise<{ fileKey: string; nodeId?: string }> {
  const raw = params.url ?? params.link;
  if (raw !== undefined) {
    const link = parseFigmaLink(raw);
    if (!link) {
      throw new OpError(ErrorCode.INVALID_PARAMS, "`url` is not a Figma link.", "Pass the file's link, e.g. https://www.figma.com/design/<fileKey>/<name>.");
    }
    return { fileKey: link.fileKey, ...(link.nodeId ? { nodeId: link.nodeId } : {}) };
  }
  if (typeof params.fileKey === "string" && params.fileKey.trim()) return { fileKey: params.fileKey.trim() };
  const listed = await ctx.runValidated("list_channels", {}).catch(() => []);
  const list = (Array.isArray(listed) ? listed : []) as Array<{ channel?: string; plugin?: { fileKey?: string | null; fileName?: string }; focused?: boolean }>;
  const pick = await pickWindow(ctx, list, route);
  const key = pick?.plugin?.fileKey;
  if (key) return { fileKey: key };
  throw new OpError(
    ErrorCode.INVALID_PARAMS,
    "Which file? Comments and versions are read through the REST API and need the file's key.",
    "Pass { url: <the file's Figma link> } or { fileKey }. (An open window whose plugin reports its fileKey is used automatically when it is the only one.)",
  );
}

async function handleRestOnlyRead(ctx: ToolContext, op: RestOnlyReadOp, params: Record<string, unknown>, route?: RouteArg): Promise<unknown> {
  const { fileKey, nodeId } = await fileKeyFor(ctx, params, route);
  const rest = await restFor(ctx);
  if (!rest) {
    throw new OpError(
      ErrorCode.UNAUTHORIZED,
      `"${op}" reads the Figma REST API, and no token is set.`,
      "Ask the user to paste a personal access token into the plugin panel (REST Token → Save), or set FIGMA_TOKEN on the MCP server.",
    );
  }
  // The link's node-id is NOT a filter (see getComments): it is reported back.
  return op === "get_comments" ? getComments(rest.client, fileKey, params, undefined, nodeId) : getVersions(rest.client, fileKey, params);
}

// ---- which window a call is about ----

/**
 * The window an op with this route would run on — in the bridge's own order:
 * explicit channel, then file, then a single window, then the window this
 * SESSION is bound to (Connect, or auto-sticky after its first routed call),
 * and only then the focused one. Skipping the binding sent a bound session's
 * comments, index entries and FigJam check to whichever file had focus.
 */
async function pickWindow<T extends { channel?: string; plugin?: { fileName?: string }; focused?: boolean }>(ctx: ToolContext, list: T[], route?: RouteArg): Promise<T | undefined> {
  const r = route && typeof route === "object" ? (route as { channel?: string; file?: string }) : typeof route === "string" ? { channel: route } : {};
  if (r.channel) return list.find((c) => c.channel === r.channel);
  if (r.file) return list.find((c) => fileNameKey(c.plugin?.fileName ?? "") === fileNameKey(r.file!));
  if (list.length <= 1) return list[0];
  const bound = (await ctx.diagnostics().catch(() => undefined))?.boundChannel;
  return (bound && list.find((c) => c.channel === bound)) || list.find((c) => c.focused);
}

// ---- local design-system index ----

/** Reads whose answer is worth remembering across files. */
const INDEXED_OPS = new Set(["get_components", "get_styles", "get_variables", "get_design_system_kit", "find_component"]);

/** Which open window a call routed to (file name + key), from list_channels. */
async function routedWindow(ctx: ToolContext, route?: RouteArg): Promise<{ fileKey: string | null; fileName: string } | null> {
  const listed = await ctx.runValidated("list_channels", {}).catch(() => []);
  const list = (Array.isArray(listed) ? listed : []) as Array<{ channel?: string; plugin?: { fileName?: string; fileKey?: string | null }; focused?: boolean }>;
  const pick = await pickWindow(ctx, list, route);
  return pick?.plugin?.fileName ? { fileKey: pick.plugin.fileKey ?? null, fileName: pick.plugin.fileName } : null;
}

/** Best effort and off the response path: an index that cannot be written must never fail a read. */
async function recordIntoIndex(ctx: ToolContext, op: string, result: unknown, route?: RouteArg): Promise<void> {
  try {
    const items = itemsFromResult(op, result);
    if (!items.length) return;
    const win = await routedWindow(ctx, route);
    if (!win) return;
    // Full lists replace what was indexed; a search or a capped read only adds.
    const r = (result ?? {}) as { extraction?: { omittedComponents?: number }; hasMore?: boolean; omittedCount?: number; count?: number; total?: number };
    // Anything short of the whole list only adds: a search, a capped kit,
    // `hasMore`, or get_components with maxComponents (omittedCount / count < total).
    const partial =
      op === "find_component" ||
      !!r.extraction?.omittedComponents ||
      r.hasMore === true ||
      (typeof r.omittedCount === "number" && r.omittedCount > 0) ||
      (typeof r.count === "number" && typeof r.total === "number" && r.count < r.total);
    await ctx.designIndex?.record({ ...win, source: "plugin" }, items, partial ? "merge" : "replace");
  } catch {
    /* the cache is a convenience */
  }
}

async function handleIndexOp(ctx: ToolContext, op: "search_design_index" | "index_design_file", params: Record<string, unknown>, route?: RouteArg): Promise<unknown> {
  const index = ctx.designIndex;
  if (!index) {
    throw new OpError(ErrorCode.UNSUPPORTED_OPERATION, "The local design index is off.", "Unset FIGMA_CACHE=off on the MCP server to turn it on.");
  }
  if (op === "search_design_index") {
    const query = typeof params.query === "string" ? params.query : "";
    const kinds = Array.isArray(params.kinds) ? (params.kinds as unknown[]).map(String) : typeof params.kind === "string" ? [params.kind] : undefined;
    const res = await index.search(query, {
      ...(kinds ? { kinds } : {}),
      ...(typeof params.limit === "number" ? { limit: params.limit } : {}),
      ...(typeof params.file === "string" ? { file: params.file } : {}),
    });
    return {
      query,
      ...res,
      cacheDir: index.dir,
      ...(res.files.length === 0
        ? { hint: 'Nothing indexed yet. Read a file\'s components/styles (figma_read get_components / get_styles / get_design_system_kit), or index one that is not open with figma_read index_design_file { url }.' }
        : {}),
    };
  }
  // index_design_file: a closed file through REST, else the open window through the plugin.
  const named = params.url !== undefined || params.link !== undefined || typeof params.fileKey === "string";
  if (named) {
    const { fileKey } = await fileKeyFor(ctx, params, route);
    const rest = await restFor(ctx);
    if (!rest) {
      throw new OpError(ErrorCode.UNAUTHORIZED, "Indexing a file that is not open reads the REST API, and no token is set.", "Save a personal access token in the plugin panel (REST Token), or open the file with the plugin running and call without url.");
    }
    const r = await restComponentsAndStyles(rest.client, fileKey);
    // A kit with a sub-read that failed is not the whole list: add, never replace.
    const mode = r.incomplete ? "merge" : "replace";
    const items: IndexedItem[] = [
      ...r.components.map((c) => ({ kind: (c.type === "COMPONENT_SET" ? "component_set" : "component") as IndexedItem["kind"], name: c.name, id: c.id, ...(c.key ? { key: c.key } : {}), type: c.type, ...(c.description ? { description: c.description } : {}) })),
      ...r.styles.map((st) => ({ kind: "style" as const, name: st.name, type: st.type.toUpperCase(), ...(st.description ? { description: st.description } : {}) })),
    ];
    const entry = await index.record({ fileKey, fileName: r.fileName, source: "rest" }, items, mode);
    return { fileKey, fileName: r.fileName, indexed: entry?.items.length ?? 0, source: "rest", cacheDir: index.dir, ...(r.incomplete ? { incomplete: true, notes: r.notes } : {}) };
  }
  const kit = resultOf(await ctx.runValidated("get_design_system_kit", { includeScreens: false, includeComponentUsage: false, includeInstances: false }, undefined, route));
  const win = await routedWindow(ctx, route);
  const k = (kit ?? {}) as { file?: { name?: string; key?: string | null } };
  const file = { fileKey: win?.fileKey ?? k.file?.key ?? null, fileName: win?.fileName ?? k.file?.name ?? "untitled" };
  const entry = await index.record({ ...file, source: "plugin" }, itemsFromResult("get_design_system_kit", kit));
  return { ...file, indexed: entry?.items.length ?? 0, source: "plugin", cacheDir: index.dir };
}

// ---- figma_write ----

export async function handleWrite(
  ctx: ToolContext,
  code: string,
  sessionId?: string,
  route?: RouteArg,
): Promise<unknown> {
  if (typeof code !== "string" || code.trim().length === 0) {
    throw new OpError(
      ErrorCode.INVALID_PARAMS,
      "figma_write requires non-empty `code`.",
      "Pass JavaScript that uses the figma.* proxy, e.g. await figma.create({type:'FRAME'}).",
    );
  }
  return ctx.runWrite(code, sessionId, route);
}

// ---- figma_diagram ----

/**
 * Draw a diagram that is NOT a userflow. One tool with a `type` rather than one
 * tool per diagram: every tool description is paid for in tokens in every
 * session, and the shapes differ far more than the call does.
 */
export async function handleDiagram(
  ctx: ToolContext,
  type: unknown,
  spec: unknown,
  channel?: RouteArg,
): Promise<unknown> {
  const batch = (spec as { diagrams?: unknown })?.diagrams;
  if (Array.isArray(batch)) return handleDiagramBatch(ctx, spec as BatchSpec, channel);
  if (batch !== undefined) {
    throw new OpError(
      ErrorCode.INVALID_PARAMS,
      "`diagrams` must be an array of diagram specs.",
      'Either one diagram at the top level ({ type, title, ... }) or several in `diagrams: [{ type: "erd", title, ... }, ...]`.',
    );
  }
  const update = (spec as { update?: unknown })?.update;
  if (update !== undefined) {
    if (typeof update !== "string" || !update.trim()) {
      throw new OpError(
        ErrorCode.INVALID_PARAMS,
        "`update` must be the id of the frame to redraw.",
        'It is the `frameId` a diagram tool returned, e.g. update: "140:5914".',
      );
    }
    return handleDiagramUpdate(ctx, update.trim(), type, spec as Record<string, unknown>, channel);
  }
  if ((spec as { patch?: unknown })?.patch !== undefined) {
    throw new OpError(
      ErrorCode.INVALID_PARAMS,
      "`patch` needs an `update` saying which frame to patch.",
      'e.g. { update: "140:5914", patch: [{ collection: "messages", id: "m7", set: { label: "200 paid" } }] }.',
    );
  }
  if (type === undefined) {
    throw new OpError(
      ErrorCode.INVALID_PARAMS,
      "figma_diagram needs a `type` (or a `diagrams` array).",
      'One diagram: { type: "sequence", title, ... }. Several at once: { diagrams: [{ type: "erd", ... }, { type: "state", ... }], place: "column", x, y }.',
    );
  }
  // In a FigJam window the graph kinds are drawn with FigJam's own shapes and
  // connectors (which follow their shapes natively). The model is still
  // proof-read by the kind's checker first.
  if (isFigjamNativeKind(type) && (await targetEditor(ctx, channel)) === "figjam") {
    return drawFigjamNative(ctx, type, spec, channel);
  }
  return drawWithChecks(ctx, spec, channel, (s) => runDiagramType(ctx, type, s, channel));
}

/** editorType of the window this call routes to ("figma" | "figjam" | "slides"), if known. */
export async function targetEditor(ctx: ToolContext, route?: RouteArg): Promise<string | undefined> {
  const listed = await ctx.runValidated("list_channels", {}).catch(() => []);
  const list = (Array.isArray(listed) ? listed : []) as Array<{ channel?: string; plugin?: { fileName?: string; editorType?: string }; focused?: boolean }>;
  if (!list.length) return undefined;
  const pick = await pickWindow(ctx, list, route);
  return pick?.plugin?.editorType;
}

async function drawFigjamNative(ctx: ToolContext, type: FigjamNativeKind, spec: unknown, channel?: RouteArg, intoSectionId?: string): Promise<unknown> {
  const options = readOptions(spec);
  const checked = (await runDiagramType(ctx, type, withOptions(spec, { dryRun: true }), channel)) as DiagramResult;
  if (options.dryRun === true) return { ...checked, native: "figjam" };
  const findings = checked.warnings ?? [];
  if (options.checkFirst === true && findings.length) {
    return { ...checked, dryRun: undefined, checkedOnly: true, native: "figjam", hint: "Nothing was drawn: checkFirst was set and the model has findings. Fix them (or drop checkFirst to draw anyway) and call again." };
  }
  const model = (spec && typeof spec === "object" ? spec : {}) as Record<string, unknown>;
  // What the section STORES: the model with draw-only options removed — the
  // same rule as a Figma Design frame, so patches and cross-checks read it alike.
  const { update: _u, patch: _p, ...stored } = isPlainObject(model.options) ? { ...model, options: mergeOptionLayers(withoutDrawOnlyOptions(model.options)) } : model;
  // Positions are relative to the section; the plugin places the section.
  const laid = layoutFigjam(toFigjamGraph(type, model));
  const drawn = resultOf(
    await ctx.runValidated(
      "create_figjam_diagram",
      {
        kind: type,
        title: laid.graph.title,
        nodes: laid.graph.nodes,
        edges: laid.graph.edges,
        width: laid.width,
        height: laid.height,
        source: stored,
        ...(intoSectionId ? { intoSectionId } : {}),
        ...(!intoSectionId && typeof model.x === "number" ? { x: model.x } : {}),
        ...(!intoSectionId && typeof model.y === "number" ? { y: model.y } : {}),
      },
      undefined,
      channel,
    ),
  ) as Record<string, unknown>;
  const warnings = [...findings, ...laid.warnings];
  // The plugin handed back the page's other diagrams: the same cross-check a
  // Figma Design draw gets.
  const { pageModel: onPage, ...clean } = drawn as Record<string, unknown> & { pageModel?: StoredDiagram[] };
  const consistency = options.crossCheck === false ? [] : crossCheckAgainst(onPage);
  return { native: "figjam", ...clean, ...(checked.stats ? { stats: checked.stats } : {}), ...(warnings.length ? { warnings } : {}), ...(consistency.length ? { consistency } : {}) };
}

/**
 * Change a diagram that is already on the canvas.
 *
 * `update` is the frame to redraw. It keeps its id, so comments pinned to it,
 * prototype links into it and wherever the user dragged it all survive — which
 * is the difference between editing a diagram and replacing it.
 *
 * With `patch`, the spec does not have to be sent at all: the frame carries the
 * model it was drawn from, so the change is expressed against that. Without
 * `patch`, the spec in the call is drawn into the frame as-is.
 */
async function handleDiagramUpdate(
  ctx: ToolContext,
  update: string,
  type: unknown,
  spec: Record<string, unknown>,
  channel?: RouteArg,
): Promise<unknown> {
  // `update` is where the drawing goes, not part of what is drawn.
  const { patch, update: _target, ...rest } = spec;
  let next: unknown = rest;
  let kind = type;
  let applied: string[] | undefined;

  // Is the target a FigJam-native section? Then it is redrawn as one — a
  // Figma Design drawing of the new model would land beside it.
  let storedMark: { kind?: string; spec?: unknown; native?: string } | undefined;
  if (patch !== undefined) {
    storedMark = resultOf(await ctx.runValidated("get_diagram_spec", { nodeId: update }, undefined, channel)) as typeof storedMark;
    if (storedMark?.native === "figjam" && (storedMark.spec === null || storedMark.spec === undefined)) {
      throw new OpError(
        ErrorCode.INVALID_PARAMS,
        `${update} is a FigJam section drawn before its model was stored, so there is nothing to patch.`,
        "Send the full spec with `type` and `update` (no patch) to redraw it in place — it can be patched from then on.",
      );
    }
  } else if (isFigjamNativeKind(type)) {
    // Only a kind that HAS a FigJam drawing can be a FigJam section: other
    // kinds skip the round trip. A FigJam section always ANSWERS (with
    // `native`), so an INVALID_PARAMS here is a Design frame without a stored
    // model — fine to redraw from this full spec (unless an older plugin's
    // message names FigJam). Anything else (a missing node, a timeout) must
    // not fall through to a Design drawing.
    storedMark = (await ctx.runValidated("get_diagram_spec", { nodeId: update }, undefined, channel)
      .then(resultOf)
      .catch((e: unknown) => {
        if ((e as { code?: string }).code !== ErrorCode.INVALID_PARAMS) throw e;
        // A plugin built before FigJam sections answered with `native` says
        // so in words: still a FigJam section, never a Design frame to draw over.
        // Matched on its sentence, ending the message or followed by more
        // text — never on a mere mention of FigJam in a frame's NAME.
        if (/" is a FigJam section drawn before the model was stored on it\.(\s|$)/.test(String((e as Error).message ?? ""))) return { native: "figjam", spec: null };
        return undefined;
      })) as typeof storedMark;
  }
  const nativeFigjam = storedMark?.native === "figjam";

  if (patch !== undefined) {
    const stored = storedMark ?? {};
    const result = applyPatch(withoutStoredDrawOnlyOptions(stored.spec), patch);
    // Anything else in the call would be a second, contradictory source for
    // the same fields, and silently picking one of them is how a patch stops
    // meaning what it says.
    const extra = Object.keys(rest).filter((k) => !PATCH_CALL_FIELDS.has(k));
    if (extra.length) {
      throw new OpError(
        ErrorCode.INVALID_PARAMS,
        `A patch changes the model the frame already holds, so it cannot also carry ${extra.join(", ")}.`,
        "Either patch the stored model, or send a whole spec with `update` and no `patch` to redraw the frame from scratch.",
      );
    }
    next = withCallOptions(result.spec, rest.options);
    applied = result.applied;
    if (kind === undefined) kind = stored.kind;
  }

  if (kind === undefined) {
    throw new OpError(
      ErrorCode.INVALID_PARAMS,
      "figma_diagram needs a `type` to redraw a frame from a full spec.",
      'e.g. { type: "sequence", update: "140:5914", title, messages: [...] }. A `patch` does not need one — the frame remembers its kind.',
    );
  }

  if (nativeFigjam) {
    if (!isFigjamNativeKind(kind)) {
      throw new OpError(ErrorCode.INVALID_PARAMS, `"${String(kind)}" has no FigJam-native drawing, and ${update} is a FigJam section.`, "Redraw it without `update` (a new diagram), or update it with its own kind.");
    }
    const drawn = (await drawFigjamNative(ctx, kind, next, channel, update)) as Record<string, unknown>;
    return applied ? { ...drawn, patched: applied } : drawn;
  }
  const drawn = (await drawWithChecks(ctx, next, channel, (s) =>
    runDiagramType(ctx, kind, s, channel, update),
  )) as Record<string, unknown>;
  return applied ? { ...drawn, patched: applied } : drawn;
}

/** What may accompany a `patch` — placement and options, never model fields. */
const PATCH_CALL_FIELDS = new Set(["type", "options"]);

/**
 * `options` beside a patch apply to THIS draw, over the ones the frame stored.
 * PATCH_CALL_FIELDS always allowed them, but the patched spec replaced the
 * call, so `{ update, patch, options: { verify: false } }` was silently ignored.
 *
 * `layers` go on in order, later ones winning: a batch passes its shared
 * options and then the entry's own, so the frame's stored options are the
 * floor and never outvote what this call asked for.
 *
 * The spec here is already patched, and its stored draw-only options were
 * dropped BEFORE the patch ran (withoutStoredDrawOnlyOptions) — so any that
 * are left came from the patch itself, `set: { "options.verify": false }`,
 * and steer this draw like the same flag beside the patch would. Stripping
 * them here instead meant that spelling was quietly ignored. They still never
 * reach the stored model: drawWithChecks takes them out before the draw.
 */
function withCallOptions(spec: unknown, ...layers: unknown[]): unknown {
  const base = (spec ?? {}) as Record<string, unknown>;
  const hasLayer = layers.some((l) => l && typeof l === "object" && !Array.isArray(l));
  if (!hasLayer) return spec;
  return { ...base, options: mergeOptionLayers(readOptions(base), ...layers) };
}

/**
 * The model a frame gave back, minus any draw-only option an older build
 * persisted — it belonged to the call that set it, and carried forward it
 * would silently skip the audit of every later patch of that frame.
 */
function withoutStoredDrawOnlyOptions(spec: unknown): unknown {
  if (!isPlainObject(spec) || !isPlainObject(spec.options)) return spec;
  return { ...spec, options: withoutDrawOnlyOptions(spec.options) };
}

/**
 * Options that steer one draw — whether to proof-read first, audit after,
 * cross-check the page, or not draw at all. They are not part of the model:
 * stored with it, `{ update, patch, options: { verify: false } }` once meant
 * every later plain patch of that frame silently skipped its audit.
 */
const DRAW_ONLY_OPTIONS = ["verify", "checkFirst", "dryRun", "crossCheck"];

function withoutDrawOnlyOptions(options: Record<string, unknown>): Record<string, unknown> {
  const out = { ...options };
  for (const k of DRAW_ONLY_OPTIONS) delete out[k];
  return out;
}

/**
 * Merge option objects left to right. `policies` is a map of named rules, and
 * sending one rule means "change this one", not "these are now all the
 * rules" — a shallow merge dropped every stored rule the call did not repeat.
 *
 * That makes `policies: {}` a no-op, so removal needs its own spelling, the
 * same one a patch's `set` uses: `null`. A rule set to null is removed
 * (`policies: { "hold-minutes": null }`), and `policies: null` removes every
 * stored rule. Nulls never survive the merge — the spec validator only admits
 * string and number values.
 */
function mergeOptionLayers(...layers: unknown[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const layer of layers) {
    if (!layer || typeof layer !== "object" || Array.isArray(layer)) continue;
    for (const [k, v] of Object.entries(layer as Record<string, unknown>)) {
      if (k !== "policies") {
        out[k] = v;
        continue;
      }
      if (v === null) {
        delete out[k];
        continue;
      }
      const prev = out[k];
      if (!isPlainObject(v)) {
        out[k] = v;
        continue;
      }
      const rules: Record<string, unknown> = isPlainObject(prev) ? { ...prev } : {};
      for (const [name, value] of Object.entries(v)) {
        if (value === null) delete rules[name];
        else rules[name] = value;
      }
      out[k] = rules;
    }
  }
  return out;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

interface BatchSpec {
  diagrams: unknown[];
  /** How to lay the frames out relative to each other. */
  place?: "column" | "row" | "none";
  /** Gap between frames, px. Defaults to the 250 the shared rules ask for. */
  gap?: number;
  x?: number;
  y?: number;
  parentId?: string;
  options?: Record<string, unknown>;
}

/**
 * Draw a whole set of diagrams in ONE call, placing them for the caller.
 *
 * Two things this removes, both of which were the agent's job before: a round
 * trip per diagram, and the arithmetic of stacking frames from the `box` each
 * previous draw returned (get it wrong and the frames land on top of each
 * other, because everything defaults to 0,0).
 *
 * Sizing comes from a dry build per item — the layout is deterministic and
 * costs single-digit milliseconds, so the placement is known before the first
 * frame is drawn.
 */
async function handleDiagramBatch(
  ctx: ToolContext,
  spec: BatchSpec,
  channel?: RouteArg,
): Promise<unknown> {
  const items = spec.diagrams;
  if (!items.length) {
    throw new OpError(
      ErrorCode.INVALID_PARAMS,
      "`diagrams` is empty — nothing to draw.",
      'Pass one entry per diagram: diagrams: [{ type: "erd", title, entities, relations }, ...].',
    );
  }
  const place = spec.place ?? "column";
  const gap = typeof spec.gap === "number" ? spec.gap : 250;
  const shared = spec.options ?? {};
  const checkFirst = shared.checkFirst === true;
  const dryRun = shared.dryRun === true;

  // 1. Build every item dry: the findings and the size of each frame, with
  //    nothing on the canvas yet.
  // Vet every entry's shape before any frame is read. Every patch reads its
  // frame's model up front, so two entries naming the same frame would both
  // start from the model as it was and the second draw would silently erase
  // the first. And an `update` that is not a frame id must be refused here
  // exactly as the single-diagram call refuses it — ignoring it drew a brand
  // new frame beside the one the caller meant to change.
  const targets = new Map<string, number>();
  for (const [i, raw] of items.entries()) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new OpError(
        ErrorCode.INVALID_PARAMS,
        "Every entry in `diagrams` must be a diagram spec object.",
        'Each entry carries its own `type` and `title`, e.g. { type: "state", title: "Booking lifecycle", states, transitions }.',
      );
    }
    const entry = raw as Record<string, unknown>;
    const rawUpdate = entry.update;
    if (rawUpdate === undefined) continue;
    if (typeof rawUpdate !== "string" || !rawUpdate.trim()) {
      throw new OpError(
        ErrorCode.INVALID_PARAMS,
        `"${titleOf(entry, i)}": \`update\` must be the id of the frame to redraw.`,
        'It is the `frameId` a diagram tool returned, e.g. update: "140:5914".',
      );
    }
    // Compared trimmed: "1:2" and "1:2 " name one frame, and letting both
    // through is exactly the double-draw this check exists to refuse.
    const update = rawUpdate.trim();
    const first = targets.get(update);
    if (first !== undefined) {
      throw new OpError(
        ErrorCode.INVALID_PARAMS,
        `Entries #${first + 1} and #${i + 1} both update frame "${update}" — the second would overwrite the first.`,
        "Put every change to one frame in a single entry (one `patch` list can hold several changes).",
      );
    }
    targets.set(update, i);
  }

  const prepared: Array<{
    type: unknown;
    spec: Record<string, unknown>;
    sized: DiagramResult;
    /** An existing frame to redraw into, keeping its id and its position. */
    into?: string;
    applied?: string[];
  }> = [];
  for (const raw of items) {
    const item = { ...(raw as Record<string, unknown>) };
    const { type: rawType, update: rawUpdate, patch, ...rest } = item;
    // The same trimmed id the duplicate check compared is the one read and
    // drawn into — a stray space must not reach get_diagram_spec either.
    const update = typeof rawUpdate === "string" ? rawUpdate.trim() : rawUpdate;
    let type = rawType;

    // An entry can redraw a frame that already exists, and can express the
    // change as a patch against the model that frame holds — the same two
    // things a single-diagram call can do. Without this, re-running a set is
    // the fastest way to end up with every diagram on the page twice.
    // Options, lowest to highest: what the frame stored (patch only), the
    // batch's shared options, then the entry's own.
    let merged = { ...rest, options: mergeOptionLayers(shared, readOptions(rest)) } as Record<string, unknown>;
    let applied: string[] | undefined;
    if (patch !== undefined) {
      if (update === undefined) {
        throw new OpError(
          ErrorCode.INVALID_PARAMS,
          `"${titleOf(rest, prepared.length)}": \`patch\` needs an \`update\` saying which frame to patch.`,
          'Each entry patches its own frame: { update: "140:5914", patch: [...] }.',
        );
      }
      const stored = resultOf(
        await ctx.runValidated("get_diagram_spec", { nodeId: update }, undefined, channel),
      ) as { kind?: string; spec?: unknown };
      const result = applyPatch(withoutStoredDrawOnlyOptions(stored.spec), patch);
      const extra = Object.keys(rest).filter((k) => !PATCH_CALL_FIELDS.has(k));
      if (extra.length) {
        throw new OpError(
          ErrorCode.INVALID_PARAMS,
          `"${titleOf(rest, prepared.length)}": a patch changes the model the frame already holds, so it cannot also carry ${extra.join(", ")}.`,
          "Either patch the stored model, or send a whole spec with `update` and no `patch`.",
        );
      }
      merged = withCallOptions(result.spec, shared, rest.options) as Record<string, unknown>;
      applied = result.applied;
      if (type === undefined) type = stored.kind;
    }

    if (spec.parentId !== undefined && merged.parentId === undefined) merged.parentId = spec.parentId;
    const sized = (await runDiagramType(
      ctx,
      type,
      withOptions(merged, { dryRun: true }),
      channel,
    )) as DiagramResult;
    prepared.push({
      type,
      spec: merged,
      sized,
      ...(typeof update === "string" ? { into: update } : {}),
      ...(applied ? { applied } : {}),
    });
  }

  // 2. One verdict for the set: proof-reading a set and then drawing half of
  //    it is worse than drawing none, because the half tells you it passed.
  const findings = prepared.flatMap((p, i) =>
    (p.sized.warnings ?? []).map((w) => `[${titleOf(p.spec, i)}] ${w}`),
  );
  if (dryRun || (checkFirst && findings.length)) {
    return {
      ...(dryRun ? { dryRun: true } : { checkedOnly: true }),
      diagrams: prepared.map((p, i) => ({
        type: p.type,
        title: titleOf(p.spec, i),
        warnings: p.sized.warnings ?? [],
        stats: p.sized.stats,
      })),
      warnings: findings,
      ...(checkFirst && findings.length
        ? {
            hint: "Nothing was drawn: checkFirst was set and the set has findings. Fix them (or drop checkFirst to draw anyway) and call again.",
          }
        : {}),
    };
  }

  // 3. Place and draw. An explicit x/y on an entry always wins — a caller who
  //    positioned a frame meant it.
  let cursorX = typeof spec.x === "number" ? spec.x : 0;
  let cursorY = typeof spec.y === "number" ? spec.y : 0;
  const results: Array<Record<string, unknown>> = [];
  let setConsistency: unknown[] = [];
  for (const [i, p] of prepared.entries()) {
    const stats = (p.sized.stats ?? {}) as { w?: number; h?: number };
    const w = stats.w ?? 0;
    const h = stats.h ?? 0;
    const at: Record<string, unknown> = { ...p.spec };
    // A frame being redrawn keeps where the user put it, so it neither takes
    // its x/y from the cursor nor moves the cursor on for the next one.
    if (place !== "none" && !p.into) {
      if (at.x === undefined) at.x = cursorX;
      if (at.y === undefined) at.y = cursorY;
    }
    try {
      const drawn = (await drawWithChecks(ctx, withOptions(at, { checkFirst: false }), channel, (s) =>
        runDiagramType(ctx, p.type, s, channel, p.into),
      )) as Record<string, unknown>;
      // Each entry sees the diagrams drawn BEFORE it, so the last one sees the
      // whole set — and every earlier entry's findings are a prefix of its.
      // Keeping them per entry would report the same disagreement once for
      // every diagram drawn after it.
      //
      // ALWAYS the last one, empty included. Keeping the last non-empty result
      // meant that a set which FIXED the last disagreement still reported it,
      // because the final entry's clean answer was discarded in favour of a
      // stale one — a findings feature that cries wolf at the moment you fix
      // something is worse than no findings feature.
      const { consistency, ...entry } = drawn;
      setConsistency = Array.isArray(consistency) ? consistency : [];
      results.push({ type: p.type, ...entry, ...(p.applied ? { patched: p.applied } : {}) });
    } catch (err) {
      // Partial commit, said out loud: the frames before this one are on the
      // canvas and the caller has to know which.
      return {
        diagrams: results,
        failedAt: { index: i, title: titleOf(p.spec, i), error: String(err instanceof Error ? err.message : err) },
        warnings: findings,
        hint: "The frames listed in `diagrams` were drawn; the set stopped at `failedAt`. Fix that entry and re-send the rest.",
      };
    }
    if (p.into) continue;
    // Advance from where the frame ACTUALLY landed, not from where it was
    // asked to go. The plugin slides a frame clear of work already on the
    // page, and a cursor that ignored that put the next diagram back on top
    // of the thing the first one had just been moved off.
    const box = (results[results.length - 1] as { box?: { x: number; y: number; w: number; h: number } })
      ?.box;
    const landed = box ?? { x: cursorX, y: cursorY, w, h };
    if (place === "column") cursorY = landed.y + landed.h + gap;
    if (place === "row") cursorX = landed.x + landed.w + gap;
  }

  return {
    diagrams: results,
    warnings: findings,
    ...(setConsistency.length ? { consistency: setConsistency } : {}),
    stats: {
      diagrams: results.length,
      place,
      gap,
      ...(place === "column" ? { nextY: cursorY } : {}),
      ...(place === "row" ? { nextX: cursorX } : {}),
    },
  };
}

function titleOf(spec: Record<string, unknown>, i: number): string {
  const t = spec.title;
  return typeof t === "string" && t.trim() ? t : `#${i + 1}`;
}

/**
 * The one-call draw shared by every diagram tool: proof-read, draw, verify.
 *
 * It exists because each of those used to be a separate MCP call, and a call
 * is a model generation — the expensive part by three orders of magnitude
 * (the server side of all three is milliseconds).
 */
async function drawWithChecks(
  ctx: ToolContext,
  spec: unknown,
  channel: RouteArg | undefined,
  run: (spec: unknown) => Promise<unknown>,
): Promise<unknown> {
  const options = readOptions(spec);
  const dryRun = options.dryRun === true;
  // What reaches the draw — and so becomes the model the frame stores — keeps
  // no draw-only option. They are read from `options` above and steer only
  // this call; a dry run still needs its flag to know not to draw.
  // Merged as a single layer too, so `policies: null` / `{ rule: null }` mean
  // "no rule" on a fresh draw exactly as they do beside a patch — the schema
  // advertises null everywhere, and only the patch path used to strip it.
  const model = isPlainObject(spec) && isPlainObject(spec.options)
    ? { ...spec, options: mergeOptionLayers(withoutDrawOnlyOptions(spec.options)) }
    : spec;

  // `checkFirst` collapses the two-call dry-run ritual into one: the checker
  // and the layout run here (single-digit ms, no canvas write), and the draw
  // only happens when the model came back clean. A dry run does NOT prove the
  // write path — it returns before the create op is dispatched — so this is
  // about proof-reading, not about probing the bridge.
  if (!dryRun && options.checkFirst === true) {
    const checked = (await run(withOptions(model, { dryRun: true }))) as DiagramResult;
    if (checked.warnings?.length) {
      return {
        ...checked,
        dryRun: undefined,
        checkedOnly: true,
        hint: "Nothing was drawn: checkFirst was set and the model has findings. Fix them (or drop checkFirst to draw anyway) and call again.",
      };
    }
  }

  const result = (await run(dryRun ? withOptions(model, { dryRun: true }) : model)) as DiagramResult;
  if (dryRun || !result.frameId) return result;

  // Fold the render-side check into the draw. `warnings` are SEMANTIC (the
  // model, checked before drawing); `audit` is STRUCTURAL (overflow, clipping,
  // truncation, measured on the canvas after). Two different questions, so
  // they stay two different fields.
  const audit = options.verify === false ? undefined : await auditFrame(ctx, result.frameId, channel);

  // The plugin handed the other diagrams' models back WITH the drawing, so
  // asking whether they agree costs no round trip. Fetching them separately
  // would have cost one per diagram, and five per `diagrams` batch.
  const { pageModel, artboards, ...clean } = result as DiagramResult & {
    pageModel?: StoredDiagram[];
    artboards?: ArtboardRef[];
  };
  const consistency = options.crossCheck === false ? [] : crossCheckAgainst(pageModel);

  // A fourth question, and a fourth field: `warnings` is the model,
  // `audit` the drawing, `consistency` the other diagrams, and this one the
  // ARTBOARDS. Only a sitemap draw sends them back, and `checkCoverage`
  // returns null unless the author is actually naming artboards — so no other
  // kind grows a field it has nothing to say in.
  const coverage =
    options.crossCheck === false || !Array.isArray(artboards) || !Array.isArray(pageModel)
      ? null
      : checkCoverage(pageModel.filter((d) => d && d.spec !== undefined), artboards);

  return {
    ...clean,
    ...(audit ? { audit } : {}),
    ...(consistency.length ? { consistency } : {}),
    ...(coverage ? { coverage } : {}),
  };
}

/**
 * Does the frame just drawn agree with the diagrams already beside it?
 *
 * A THIRD question, so a third field. `warnings` ask whether this model is a
 * legal diagram of its kind; `audit` asks whether the drawing came out
 * legible; `consistency` asks whether it contradicts its neighbours — which no
 * checker reading a single model can see, and which a page of mermaid diagrams
 * can never be asked at all, because there each diagram is an island.
 */
function crossCheckAgainst(
  onPage: StoredDiagram[] | undefined,
): ConsistencyFinding[] {
  if (!Array.isArray(onPage)) return [];
  const usable = onPage.filter((d) => d && d.spec !== undefined);
  // One diagram cannot disagree with anything, so say nothing rather than
  // making every first draw carry an empty field.
  if (usable.length < 2) return [];
  return checkConsistency(usable);
}

/** The artboard list the plugin sends back, defended against an old build. */
function readArtboards(result: unknown): ArtboardRef[] {
  const raw = (result as { artboards?: unknown } | undefined)?.artboards;
  if (!Array.isArray(raw)) return [];
  const out: ArtboardRef[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const a = item as { nodeId?: unknown; name?: unknown };
    if (typeof a.nodeId === "string" && typeof a.name === "string") {
      out.push({ nodeId: a.nodeId, name: a.name });
    }
  }
  return out;
}

interface DiagramResult {
  frameId?: string;
  warnings?: string[];
  [k: string]: unknown;
}

function runDiagramType(
  ctx: ToolContext,
  type: unknown,
  spec: unknown,
  channel?: RouteArg,
  /** Redraw into this existing frame, keeping its id, instead of a new one. */
  into?: string,
): Promise<unknown> {
  const call: OpCall = (op, params) =>
    ctx.runValidated(op, params, undefined, channel);
  if (type === "activity") return runActivity(spec, call, undefined, into);
  if (type === "erd") return runErd(spec, call, undefined, into);
  if (type === "sequence") return runSequence(spec, call, undefined, into);
  if (type === "state") return runState(spec, call, undefined, into);
  if (type === "sitemap") return runSitemap(spec, call, undefined, into);
  if (type === "userflow") return runUserflow(spec, call, undefined, into);
  if (typeof type === "string" && (BOARD_KINDS as readonly string[]).includes(type)) {
    return runBoard(type as BoardKind, spec, call, undefined, into);
  }
  const supported = [
    'type:"activity" (a business process)',
    'type:"erd" (a data model)',
    'type:"sequence" (an exchange between systems, over time)',
    'type:"sitemap" (the product\'s pages and which one contains which)',
    'type:"state" (the lifecycle of one entity)',
    'type:"userflow" (the screens a user moves through)',
    'type:"usecase" (who uses the system for what)',
    'type:"journey" (one persona through one scenario, with an emotion curve)',
    'type:"persona" (the people the product is for)',
  ];
  throw new OpError(
    ErrorCode.INVALID_PARAMS,
    `Unknown diagram type ${JSON.stringify(type)}.`,
    `Supported: ${supported.join(", ")}.`,
  );
}

function readOptions(spec: unknown): Record<string, unknown> {
  if (!spec || typeof spec !== "object") return {};
  const o = (spec as Record<string, unknown>).options;
  return o && typeof o === "object" ? (o as Record<string, unknown>) : {};
}

function withOptions(spec: unknown, extra: Record<string, unknown>): unknown {
  const base = spec && typeof spec === "object" ? (spec as Record<string, unknown>) : {};
  return { ...base, options: { ...readOptions(spec), ...extra } };
}

/**
 * layout_audit on the frame just drawn, reduced to what an agent acts on. A
 * clean frame costs one line instead of a records array — the whole point of
 * folding it in is that it stops being a round trip, not that it gets chatty.
 */
export async function auditFrame(
  ctx: ToolContext,
  frameId: string,
  channel?: RouteArg,
): Promise<Record<string, unknown>> {
  try {
    const raw = resultOf(await ctx.runValidated("layout_audit", { nodeId: frameId }, undefined, channel)) as
      | { nodeCount?: number; summary?: { issues?: unknown[]; styleHints?: unknown[] } }
      | undefined;
    const issues = (raw?.summary?.issues ?? []).map(String);
    const styleHints = (raw?.summary?.styleHints ?? []).map(String);
    const nodeCount = raw?.nodeCount ?? 0;
    if (!issues.length && !styleHints.length) return { nodeCount, clean: true };
    return {
      nodeCount,
      ...(issues.length ? { issues } : {}),
      ...(styleHints.length ? { styleHints } : {}),
    };
  } catch (err) {
    // A failed verification must not sink a drawing that already landed.
    return { skipped: String(err instanceof Error ? err.message : err) };
  }
}

/**
 * The value of a plugin op, whether or not it came wrapped with warnings.
 * An op that calls ctx.warn answers `{ result, warnings }` instead of the bare
 * value; these readers looked for `spec` / `summary` on the wrapper, so a
 * single warning would have made a patch read no model and an audit read no
 * issues — silently.
 */
function resultOf(raw: unknown): unknown {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const o = raw as Record<string, unknown>;
    if ("result" in o && Array.isArray(o.warnings)) return o.result;
  }
  return raw;
}

// ---- figma_rules ----

export async function handleRules(ctx: ToolContext, channel?: RouteArg): Promise<string> {
  const [styles, variables, components] = await Promise.allSettled([
    ctx.runValidated("get_styles", {}, undefined, channel),
    ctx.runValidated("get_variables", {}, undefined, channel),
    ctx.runValidated("get_components", {}, undefined, channel),
  ]);

  const lines: string[] = ["# Design-system rule sheet", ""];

  const stylesMd = formatSection(styles, formatStyles);
  const variablesMd = formatSection(variables, formatVariables);
  const componentsMd = formatSection(components, formatComponents);

  lines.push("## Styles");
  lines.push(stylesMd);
  lines.push("");
  lines.push("## Variables");
  lines.push(variablesMd);
  lines.push("");
  lines.push("## Components");
  lines.push(componentsMd);
  lines.push("");

  // An empty rule sheet is a decision point, not a shrug: without this, agents
  // proceed to hardcode a guessed palette (observed live). Tell them exactly
  // what to do instead.
  const empty = (s: string) => s === "_none_";
  if (empty(stylesMd) && empty(variablesMd) && empty(componentsMd)) {
    lines.push("## No design system in this file — set one up BEFORE drawing");
    lines.push(
      [
        "There are no styles, variables or components to reuse. Do NOT silently invent values — that is what makes AI-drawn UI look generic and lifeless (arbitrary font sizes, flat surfaces, dead greys, one harsh shadow). Instead:",
        "1. If the codebase has a `design.md` (or the user gave brand/type/spacing earlier), use THOSE values — they always win.",
        "2. Otherwise DON'T guess. Read `figma_docs(section=\"style\")` — a ready default type scale, 4px spacing grid, tinted palette and layered-elevation ramp, plus the anti-lifeless rules (hierarchy via size+weight+color, in-group < between-group spacing, no #000/#FFF, line-height that shrinks as size grows). It is brand-neutral: change one `color/primary` and the rest still looks right.",
        "3. Apply it once (setupTokens + setupTextStyles from that section), confirm the primary color with the user, then draw by NAME (`textStyle:`, `$color/...`, `tokens:`) — never re-hardcode.",
        "4. After the first screens exist, `figma.generateDesignMd()` produces a `design.md` to save for future sessions.",
      ].join("\n"),
    );
    lines.push("");
  }

  lines.push(
    "> Reuse the above before creating new nodes: figma.applyVariable for colors/numbers.",
  );
  lines.push(
    "> Drawing a multi-screen flow (login/signup, onboarding, checkout…)? The screen list is almost always underspecified. Ask the user first: exact screens & order, the states each needs (empty/loading/error/success), entry variations (social/SSO/OTP/verify-email), platform & frame size, light/dark. One round of questions now beats redrawing every screen. See figma_docs(section=\"rules\") → \"Scope a flow before drawing it\".",
  );

  return lines.join("\n");
}

function formatSection(
  settled: PromiseSettledResult<unknown>,
  fmt: (v: unknown) => string,
): string {
  if (settled.status === "rejected") {
    const err = settled.reason;
    const msg = err instanceof OpError ? `${err.message}${err.hint ? ` (${err.hint})` : ""}` : String(err);
    return `_Could not load: ${msg}_`;
  }
  try {
    return fmt(resultOf(settled.value));
  } catch {
    return "_none_";
  }
}

function formatStyles(v: unknown): string {
  const groups = v as { paint?: unknown[]; text?: unknown[]; effect?: unknown[] } | unknown[] | undefined;
  if (Array.isArray(groups)) {
    return groups.length ? groups.map((s) => `- ${nameOf(s)}`).join("\n") : "_none_";
  }
  const parts: string[] = [];
  for (const key of ["paint", "text", "effect"] as const) {
    const arr = groups?.[key];
    if (Array.isArray(arr) && arr.length) {
      parts.push(`**${key}**: ${arr.map(nameOf).join(", ")}`);
    }
  }
  return parts.length ? parts.join("\n\n") : "_none_";
}

interface WireVariable {
  name?: string;
  type?: string;
  values?: Record<string, unknown>;
}

/**
 * Render each variable as `name: value` (value from the FIRST/default mode)
 * rather than just its name. get_variables already serializes every mode's
 * value, so printing it here costs a few hundred tokens but saves the agent an
 * entire second get_variables round-trip (a much larger payload) just to learn
 * the hex/number behind a token name it's about to reuse.
 */
function formatVariables(v: unknown): string {
  const collections = (v as { collections?: Array<{ name?: string; modes?: Array<{ name?: string }>; variables?: WireVariable[] }> } | undefined)?.collections;
  if (!Array.isArray(collections) || collections.length === 0) {
    if (Array.isArray(v) && v.length) return v.map((x) => `- ${nameOf(x)}`).join("\n");
    return "_none_";
  }
  return collections
    .map((c) => {
      const modeNames = Array.isArray(c.modes) ? c.modes.map((m) => m?.name).filter(Boolean) : [];
      const modesLabel = modeNames.length ? modeNames.join(", ") : "default";
      const vars = Array.isArray(c.variables) ? c.variables : [];
      if (vars.length === 0) {
        return `- **${c.name ?? "collection"}** (modes: ${modesLabel}): _no variables_`;
      }
      const lines = vars.map((variable) => {
        const value = defaultModeValue(variable, modeNames[0]);
        return value !== undefined
          ? `  - ${variable.name ?? "?"}: ${value}`
          : `  - ${variable.name ?? "?"}`;
      });
      return `- **${c.name ?? "collection"}** (modes: ${modesLabel}):\n${lines.join("\n")}`;
    })
    .join("\n");
}

/** The variable's value in the default (first) mode, formatted for one line. */
function defaultModeValue(variable: WireVariable, firstMode?: string): string | undefined {
  const values = variable.values;
  if (!values || typeof values !== "object") return undefined;
  const key = firstMode && firstMode in values ? firstMode : Object.keys(values)[0];
  if (key === undefined) return undefined;
  const raw = values[key];
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === "object") {
    // alias reference from get_variables: { alias: "VariableID:..." }
    const alias = (raw as { alias?: unknown }).alias;
    return alias ? `→ ${String(alias)}` : JSON.stringify(raw);
  }
  return String(raw);
}

function formatComponents(v: unknown): string {
  const arr = Array.isArray(v) ? v : (v as { components?: unknown[] } | undefined)?.components;
  if (!Array.isArray(arr) || arr.length === 0) return "_none_";
  return arr.map((c) => `- ${nameOf(c)}`).join("\n");
}

function nameOf(v: unknown): string {
  if (typeof v === "string") return v;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return String(o["name"] ?? o["key"] ?? o["id"] ?? JSON.stringify(o));
  }
  return String(v);
}

// ---- figma_docs ----

export function handleDocs(section: string, level: DocLevel = "full"): string {
  if (!section) {
    return `# figma_docs\n\nAvailable sections: ${DOC_SECTION_NAMES.join(", ")}.\nCall figma_docs({ section: "api" }) etc. Add level:"cheat" for just the call shape.`;
  }
  return getDoc(section, level);
}


export { validateOperation };
