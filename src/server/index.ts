/**
 * Figma Plugin MCP server entry point.
 *
 * - Speaks MCP over stdio (@modelcontextprotocol/sdk low-level Server, so we
 *   own the exact JSON schemas and the {code,message,hint} error shape).
 * - Registers the tools: figma_status, figma_read, figma_write, figma_rules,
 *   figma_docs.
 * - Elects leader/follower via the Coordinator. Every operation — a direct
 *   tool call on the leader, a figma.* call from the vm executor, or a
 *   follower forward arriving on /rpc — funnels through `runValidated()`, the
 *   single validateOperation choke point.
 */
import { randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { VERSION } from "./version.js";
import { ErrorCode, OpError, toBridgeError } from "./errors.js";
import { validateOperation } from "./validate.js";
import { SessionRegistry } from "./session.js";
import { Coordinator } from "./leader.js";
import { Follower, STATUS_RPC_TIMEOUT_MS } from "./follower.js";
import { executeWrite, type WriteResult } from "./executor.js";
import { isDirectRun } from "./is-main.js";
import { installShutdown } from "./shutdown.js";
import {
  handleDocs,
  handleRead,
  handleRules,
  handleStatus,
  handleWrite,
  type Diagnostics,
  type ToolContext,
} from "./tools.js";
import type { Bridge } from "./bridge.js";
import type { AnyOperation, BridgeResponse } from "../shared/protocol.js";
import { DOC_SECTION_NAMES } from "./docs-content/index.js";
import { READ_OPERATIONS, DEFAULT_PORT, PORT_RANGE } from "../shared/protocol.js";
import { parseRouteArg, type RouteArg } from "./route.js";
import { REST_ONLY_READ_OPS } from "./rest-features.js";
import { DesignIndex, LOCAL_INDEX_OPS } from "./design-index.js";
import { aiKeys } from "./ai-keys.js";
import { envAiKeys, readByokFile } from "./byok.js";
import type { AiStatusWire } from "../shared/ai-key.js";
import { restHub, mergeFollowerRestStatus, type ForwardedRequest, type ForwardedResponse, type TokenStatus } from "./rest-hub.js";

// ---- JSON tool schemas (match ARCHITECTURE.md) ----

/** Exported so a test can hold the advertised surface to what actually exists. */
/** Shared by every canvas tool so agents route by file/page, not channel ids. */
const ROUTE_TARGET = {
  file: {
    type: "string" as const,
    description:
      'File name, fuzzy ("klopop"). Session remembers it. Different files run in parallel.',
  },
  page: {
    type: "string" as const,
    description: 'Page name, fuzzy ("ui"). Pins to that window or switches. Same page queues.',
  },
  channel: {
    type: "string" as const,
    description: "Window id. Optional — prefer file/page, or omit to follow this session's last target / the focused window.",
  },
};

export const TOOLS: Tool[] = [
  {
    name: "figma_status",
    annotations: { readOnlyHint: true },
    description:
      "Rich connection diagnostics for the Figma bridge (never a bare boolean): plugin connection, leader/follower mode, port, heartbeat, queue, sessions, and an ordered list of concrete next-step hints when something is off. `pluginConnected` is TRI-STATE: true/false are measured, null means UNKNOWN (this follower could not query the leader — see `statusSource`/`statusError`). Do NOT treat null as disconnected and do NOT ask the user to reopen the plugin on that basis; ops may still be forwarding fine. `channels[]` lists file, page, focused — pass those as file/page on later tools; this session stickies. Different files run in parallel.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "figma_read",
    annotations: { readOnlyHint: true },
    description:
      "Read the Figma canvas with a token-frugal response. Choose an operation and pass its params. layout_audit is the structured verify tool: blocking issues cover bounds/clipping/truncation, while styleHints flag tight padding, inconsistent radius and low contrast. read_selection deep-reads the current selection in one call — the entry point of the selection-first edit-in-place lifecycle (read_selection → figma_write modify → layout_audit).",
    inputSchema: {
      type: "object",
      properties: {
        op: {
          type: "string",
          enum: [...READ_OPERATIONS, "list_channels", ...REST_ONLY_READ_OPS, ...LOCAL_INDEX_OPS],
          description: "The read operation to run. list_channels lists connected Figma windows (file, page, focused) — pass those names as file/page on later tools; channel ids are optional.",
        },
        params: {
          type: "object",
          description: "Operation parameters (e.g. { nodeId }, { nodeIds }, { detail: 'sparse'|'compact'|'full' }, read_selection: { detail?, depth? }). { url } takes a Figma link (Copy link to selection) instead of nodeId; { fileKey } too; source:'rest' reads via the REST token.",
          additionalProperties: true,
        },
        ...ROUTE_TARGET,
      },
      required: ["op"],
      additionalProperties: false,
    },
  },
  {
    name: "figma_write",
    description:
      "Execute modern-ES JavaScript in a sandbox against the figma.* proxy to draw/modify the canvas. NOT the official Figma Plugin API — read figma_docs(section=\"api\") before first use. Key rules: FRAME/COMPONENT without fill/fills is transparent (structural wrapper); visible cards/controls need an explicit fill, design-system radius and 12–24px padding. create() takes ONE spec object with parentId INSIDE it (omitting parentId drops the node at page level). Colors are \"#rrggbb\" or {r,g,b} 0..1. Repeated UI → components: instantiate(name, {variant, properties}). `state` persists across calls. Banned: require/process/fetch/timers/eval. Returns { ok, result, logs, warnings }.",
    inputSchema: {
      type: "object",
      properties: {
        code: {
          type: "string",
          description: "JavaScript body. Use await figma.create({...}), figma.batch([...]), figma.layoutAudit(id), etc. Return a value to receive it as `result`.",
        },
        sessionId: {
          type: "string",
          description: "Optional session key. Omit for this MCP connection's own private session (each Claude Code / Codex instance gets isolated `state` automatically). Pass an explicit shared key only to deliberately share state across agents.",
        },
        ...ROUTE_TARGET,
      },
      required: ["code"],
      additionalProperties: false,
    },
  },
  {
    name: "figma_rules",
    annotations: { readOnlyHint: true },
    description:
      "One-call design-system rule sheet as markdown: styles + variables + components, fetched in parallel. Read before drawing so you reuse tokens/components instead of hardcoding.",
    inputSchema: {
      type: "object",
      properties: {
        channel: ROUTE_TARGET.channel,
        file: ROUTE_TARGET.file,
        page: ROUTE_TARGET.page,
      },
      additionalProperties: false,
    },
  },
  {
    name: "figma_docs",
    annotations: { readOnlyHint: true },
    description:
      "On-demand documentation for this API and its safe-by-default rules. Sections: rules | layout | api | tokens | icons | recipes | style. Read `style` when drawing a screen with NO design.md / no existing design system — it is the default type scale, spacing grid, color palette and elevation to fall back on instead of inventing values (which reads as generic/lifeless).",
    inputSchema: {
      type: "object",
      properties: {
        section: {
          type: "string",
          enum: [...DOC_SECTION_NAMES],
          description: "Which doc section to return.",
        },
        level: {
          type: "string",
          enum: ["full", "cheat"],
          description: "\"cheat\" (api only): one signature per call, about a third of the tokens. \"full\" (default): options, return shapes and caveats.",
        },
      },
      required: ["section"],
      additionalProperties: false,
    },
  },
];

// ---- port configuration ----

/**
 * Resolve the bridge start port from FIGMA_MCP_PORT.
 *
 * This env var was referenced in an error hint ("Set FIGMA_MCP_PORT to a free
 * port") long before anything read it — following that advice did nothing.
 * It is honoured here, with two guards, because the plugin cannot be
 * configured to match:
 *
 *   - A malformed/out-of-range value is REJECTED loudly rather than silently
 *     falling back, so a typo can't look like it worked.
 *   - plugin/ui.html scans a hardcoded DEFAULT_PORT..+PORT_RANGE-1 window. A
 *     port outside it binds fine but the plugin will never find the server, so
 *     we warn on stderr instead of leaving the user with a silent no-connect.
 */
export function resolveStartPort(
  env: NodeJS.ProcessEnv = process.env,
  warn: (msg: string) => void = (msg) => process.stderr.write(msg),
): number {
  const raw = env["FIGMA_MCP_PORT"];
  if (raw === undefined || raw.trim() === "") return DEFAULT_PORT;

  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `FIGMA_MCP_PORT must be an integer between 1 and 65535 (got "${raw}").`,
    );
  }
  // Ports below 1024 need root on Unix; the bridge is loopback-only tooling.
  if (port < 1024) {
    throw new Error(
      `FIGMA_MCP_PORT=${port} is a privileged port (<1024). Use 1024–65535, ideally ${DEFAULT_PORT}.`,
    );
  }
  if (port < DEFAULT_PORT || port > DEFAULT_PORT + PORT_RANGE - 1) {
    warn(
      `[figma-plugin] warning: FIGMA_MCP_PORT=${port} is outside the range the Figma plugin scans ` +
        `(${DEFAULT_PORT}-${DEFAULT_PORT + PORT_RANGE - 1}). The server will bind it, but the plugin cannot ` +
        `discover it and will never connect. Use a port in that range unless you are proxying.\n`,
    );
  }
  return port;
}

// ---- server assembly ----

export interface ServerHandle {
  server: Server;
  coordinator: Coordinator;
  /** Settles when leader election finishes; tool calls wait on it. */
  ready: Promise<"leader" | "follower">;
  /** Live status snapshot (exposed for tests + the figma_status tool path). */
  diagnostics: () => Promise<Diagnostics>;
  close: () => Promise<void>;
}

/** Which AI providers have a key — panel first, then env / FIGMA_MCP_BYOK_CONFIG. Masked only. */
function aiStatus(): AiStatusWire {
  let file = {};
  try {
    file = readByokFile();
  } catch {
    /* a broken config file is reported by the generation call itself */
  }
  return aiKeys.status(envAiKeys(process.env, file));
}

export async function createServer(): Promise<ServerHandle> {
  const sessions = new SessionRegistry();

  // Each server process serves exactly ONE MCP client (stdio). Give that
  // client its own default session so parallel Claude Code / Codex instances
  // never share mutable vm `state` by accident. An explicit sessionId still
  // opts into deliberate sharing across agents.
  const defaultSessionId = `s-${randomUUID().slice(0, 8)}`;
  const resolveSession = (sessionId?: string): string =>
    sessionId && sessionId.length > 0 ? sessionId : defaultSessionId;

  // ALWAYS read the bridge live from the coordinator — never capture it. A
  // follower that takes over leadership creates a NEW Bridge; a captured
  // local went stale and every op after the takeover died NOT_CONNECTED
  // while figma_status simultaneously misreported "follower" (real bug).
  const liveBridge = (): Bridge | undefined => coordinator.bridge;

  const coordinator: Coordinator = new Coordinator({
    startPort: resolveStartPort(),
    // THE single choke point. Called for leader-direct ops AND /rpc forwards —
    // wired by leader.ts onto EVERY bridge it creates, so the synthetic ops
    // below keep working across takeovers (no post-hoc router to forget).
    runValidated: async (op, params, sessionId, route, signal) => {
      const hint = parseRouteArg(route);
      // Synthetic /rpc ops from followers (never sent to the plugin, so they
      // must be intercepted before validateOperation rejects them):
      // __register__ makes the follower's session visible in the plugin UI
      // picker; __write__ runs its figma_write on the leader's vm executor.
      if (op === "__register__") {
        if (sessionId) sessions.get(sessionId);
        return { registered: true };
      }
      // __status__ lets a follower read the leader's REAL plugin state instead
      // of guessing. Before this existed the follower reported a hardcoded
      // pluginConnected:false and sent users to restart a live plugin.
      if (op === "__status__") {
        const b = liveBridge();
        if (!b) throw new OpError(ErrorCode.NOT_CONNECTED, "Bridge unavailable on leader.", "Restart the leader.");
        return leaderPluginState(b);
      }
      // __rest_fetch__ runs a follower's Figma REST request with THIS
      // process's token, so the plugin's token never leaves the leader.
      if (op === "__rest_fetch__") {
        return restHub.serveForwarded(params as unknown as ForwardedRequest);
      }
      if (op === "__write__") {
        const code = typeof params["code"] === "string" ? (params["code"] as string) : "";
        return executeWrite(code, sessions.get(sessionId), {
          runOp: async (subOp, subParams, ctx): Promise<BridgeResponse> => {
            const { op: v, params: p } = validateOperation(subOp, subParams);
            const b = liveBridge();
            if (!b) throw new OpError(ErrorCode.NOT_CONNECTED, "Bridge unavailable.", "Restart the leader.");
            if (v === "list_channels") {
              return { id: "server", ok: true, result: b.channelSummaries() };
            }
            return b.dispatch(v, p, {
              ...hint,
              ...(sessionId ? { sessionId } : {}),
              ...(ctx?.signal ? { signal: ctx.signal } : {}),
              ...(ctx?.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
            });
          },
        }, signal ? { signal } : undefined);
      }
      const { op: validOp, params: validParams } = validateOperation(op, params);
      return dispatchLeader(validOp, validParams, sessionId, hint, signal);
    },
    // Every time this process starts following a leader — including a new
    // one after a takeover — tell it about this session, so the plugin's
    // picker keeps listing it. Best-effort: a failure only delays visibility
    // until the first write.
    onFollowerCreated: () => {
      void coordinator.forward("__register__", {}, defaultSessionId).catch(() => {});
    },
    // The plugin panel's REST Token field. Held in RAM by the hub, never
    // written anywhere; a takeover leader learns it again from the next hello.
    onRestToken: (token, _channel, meta) => {
      restHub.setPluginToken(token, meta ?? {});
    },
    // The panel's AI Image Key field: RAM only, used by generateImage /
    // generateSvg (figma_write runs on the leader, so only its copy matters).
    onAiKeys: (keys, savedAt, savedAtBy) => {
      aiKeys.set(keys, savedAt, savedAtBy);
    },
    // Runs for the initial bridge AND any takeover replacement.
    onBridgeCreated: (bridge) => {
      bridge.setRestStatusProvider(() => restHub.getStatus());
      bridge.setAiStatusProvider(aiStatus);
      // Feed agent-session summaries to the bridge so plugin UIs can render
      // the "which agent drives this window?" picker. Sessions idle for over
      // an hour are hidden: a dead MCP process leaves no disconnect signal,
      // so without this the picker fills up with ghosts across restarts.
      const PICKER_IDLE_MS = 60 * 60 * 1000;
      bridge.setSessionsProvider(() =>
        sessions
          .summaries()
          .filter((s) => s.lastUsedMs < PICKER_IDLE_MS)
          .map((s) => ({
            id: s.id,
            writeCount: s.writeCount,
            lastUsedMs: s.lastUsedMs,
          })),
      );
      // Make this (leader) process's own session visible in the picker even
      // before its first write.
      sessions.get(defaultSessionId);
    },
  });

  /**
   * Leader-side dispatch of an already-validated op. Unwraps BridgeResponse to
   * a plain result or throws an OpError. This is only reachable on the leader
   * (the coordinator only calls runValidated when it owns the bridge, and /rpc
   * only exists on the leader). Server ops (list_channels) are answered from
   * bridge state — they never round-trip to the plugin.
   */
  async function dispatchLeader(
    op: AnyOperation,
    params: Record<string, unknown>,
    sessionId?: string,
    route?: { channel?: string; file?: string; page?: string },
    signal?: AbortSignal,
  ): Promise<unknown> {
    const bridge = liveBridge();
    if (!bridge) {
      throw new OpError(
        ErrorCode.NOT_CONNECTED,
        "No bridge on this process (it is a follower or not yet started).",
        "This should be unreachable; report as a bug.",
      );
    }
    if (op === "list_channels") {
      return bridge.channelSummaries();
    }
    const res: BridgeResponse = await bridge.dispatch(op, params, {
      ...parseRouteArg(route),
      ...(sessionId ? { sessionId } : {}),
      ...(signal ? { signal } : {}),
    });
    return unwrap(res);
  }

  /**
   * validate → (leader: dispatch | follower: forward). Used by tool handlers.
   * `signal` is the MCP request's: when the client cancels the call (or goes
   * away), an op still queued is dropped instead of running for nobody.
   */
  async function runValidated(
    op: string,
    params: Record<string, unknown>,
    sessionId?: string,
    route?: RouteArg,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const { op: validOp, params: validParams } = validateOperation(op, params);
    const sid = resolveSession(sessionId);
    const hint = parseRouteArg(route);
    if (coordinator.role === "leader") {
      return dispatchLeader(validOp, validParams, sid, hint, signal);
    }
    // Follower: local validation already done; leader validates again on /rpc.
    return coordinator.forward(validOp, validParams, sid, hint.channel, undefined, {
      file: hint.file,
      page: hint.page,
      ...(signal ? { signal } : {}),
    });
  }

  /** figma_write execution. On a follower, forward the whole code to the leader. */
  async function runWrite(code: string, sessionId?: string, route?: RouteArg, signal?: AbortSignal): Promise<WriteResult | unknown> {
    const sid = resolveSession(sessionId);
    const hint = parseRouteArg(route);
    if (coordinator.role === "follower") {
      // The executor lives on the leader (it owns sessions + bridge). Forward a
      // synthetic op so the leader runs the vm; the leader's onRpc maps it.
      // The resolved (per-process) session id is sent explicitly so parallel
      // followers never collapse onto the leader's default session.
      return coordinator.forward("__write__", { code }, sid, hint.channel, undefined, {
        file: hint.file,
        page: hint.page,
        ...(signal ? { signal } : {}),
      });
    }
    const session = sessions.get(sid);
    return executeWrite(code, session, {
      // Executor's per-op runner IS validate+dispatch — no figma.* call skips
      // validation.
      runOp: async (op, params, ctx): Promise<BridgeResponse> => {
        const { op: validOp, params: validParams } = validateOperation(op, params);
        const bridge = liveBridge();
        if (!bridge) {
          throw new OpError(ErrorCode.NOT_CONNECTED, "Bridge unavailable.", "Restart the server.");
        }
        if (validOp === "list_channels") {
          return { id: "server", ok: true, result: bridge.channelSummaries() };
        }
        return bridge.dispatch(validOp, validParams, {
          ...hint,
          sessionId: sid,
          ...(ctx?.signal ? { signal: ctx.signal } : {}),
          ...(ctx?.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
        });
      },
    }, signal ? { signal } : undefined);
  }

  /**
   * The plugin-state half of diagnostics, measured from a bridge this process
   * owns. Serialised verbatim over /rpc for followers (plain JSON — every field
   * is a string/number/array), so a follower sees exactly what the leader sees.
   */
  type LeaderPluginState = Pick<
    Diagnostics,
    "pluginConnected" | "plugin" | "channels" | "lastHeartbeatMs" | "queueLength" | "pendingCount"
  > & { sessions?: Diagnostics["sessions"]; restToken?: TokenStatus; aiKeys?: AiStatusWire };

  function leaderPluginState(bridge: Bridge): LeaderPluginState {
    return {
      pluginConnected: bridge.pluginConnected,
      ...(bridge.plugin
        ? {
            plugin: {
              version: bridge.plugin.version,
              protocolVersion: bridge.plugin.protocolVersion,
              fileName: bridge.plugin.fileName,
              pageName: bridge.plugin.pageName,
              editorType: bridge.plugin.editorType,
            },
          }
        : {}),
      channels: bridge.channelSummaries().map((c) => ({
        ...c,
        boundSessions: sessions
          .summaries()
          .filter((s) => bridge.sessionBinding(s.id) === c.channel)
          .map((s) => s.id),
      })),
      lastHeartbeatMs: bridge.lastHeartbeatMs,
      queueLength: bridge.queueLength,
      pendingCount: bridge.pendingCount,
      sessions: sessions.summaries(),
      restToken: restHub.getStatus(),
      aiKeys: aiStatus(),
    };
  }

  const diagnostics = async (): Promise<Diagnostics> => {
    const info = coordinator.info();
    const bridge = liveBridge();
    if (coordinator.role === "leader" && bridge) {
      restHub.ensureChecked();
      return {
        mode: "leader",
        port: bridge.port,
        bridgeAuth: info?.token ? "ok" : "missing",
        statusSource: "local",
        ...leaderPluginState(bridge),
        leader: info,
        defaultSessionId,
        ...(bridge.sessionBinding(defaultSessionId)
          ? { boundChannel: bridge.sessionBinding(defaultSessionId) }
          : {}),
      };
    }
    // Follower: ask the LEADER for real plugin state. It must never invent one.
    const base = {
      mode: "follower" as const,
      port: info?.port ?? 0,
      bridgeAuth: (info?.token ? "ok" : "missing") as "ok" | "missing",
      leader: info,
      defaultSessionId,
    };
    try {
      const state = (await coordinator.forward(
        "__status__",
        {},
        defaultSessionId,
        undefined,
        STATUS_RPC_TIMEOUT_MS,
      )) as LeaderPluginState;
      const boundChannel = state.channels?.find((c) =>
        c.boundSessions?.includes(defaultSessionId),
      )?.channel;
      // The leader's token wins; with none there, this process's own
      // FIGMA_TOKEN is what its requests fall back to.
      const ownRest = restHub.getStatus();
      const restToken = mergeFollowerRestStatus(state.restToken, ownRest);
      return {
        ...base,
        statusSource: "leader",
        ...state,
        restToken,
        ...(boundChannel ? { boundChannel } : {}),
      };
    } catch (err) {
      // __status__ failed. Before giving up, try GET /health — it carries the
      // same plugin state, needs no token, and exists in EVERY server version,
      // so a leader too old to know __status__ (mixed-version rollout) still
      // yields real state instead of a permanent "unknown".
      const health = info ? await Follower.fetchHealth(info.port, STATUS_RPC_TIMEOUT_MS) : undefined;
      if (health && typeof health.pluginConnected === "boolean") {
        return {
          ...base,
          statusSource: "leader",
          pluginConnected: health.pluginConnected,
          ...(health.plugin ? { plugin: health.plugin } : {}),
          channels: (health.channels ?? []).map((c) => ({ ...c, boundSessions: [] })),
          lastHeartbeatMs: health.lastHeartbeatMs ?? null,
          queueLength: health.queueLength ?? 0,
          pendingCount: health.pendingCount ?? 0,
        };
      }
      // UNKNOWN — NOT false. Reporting false here (the original bug) made
      // clients gate on pluginConnected and march users through pointless
      // plugin restarts while the plugin was connected and writing fine.
      return {
        ...base,
        statusSource: "unknown",
        statusError: err instanceof Error ? err.message : String(err),
        pluginConnected: null,
        lastHeartbeatMs: null,
        queueLength: 0,
        pendingCount: 0,
      };
    }
  };

  // REST token plumbing. Status changes and every REST request reach every
  // plugin window of THIS process's bridge (only a leader has one); a
  // follower's requests run on the leader, so the leader reports them.
  restHub.setRemote(
    () =>
      coordinator.role === "follower"
        ? (req: ForwardedRequest) => coordinator.forward("__rest_fetch__", req as unknown as Record<string, unknown>, defaultSessionId) as Promise<ForwardedResponse>
        : undefined,
    async () => {
      if (coordinator.role !== "follower") return undefined;
      const state = (await coordinator.forward("__status__", {}, defaultSessionId, undefined, STATUS_RPC_TIMEOUT_MS)) as LeaderPluginState;
      return state.restToken;
    },
  );
  const offRestStatus = restHub.onStatus((status) => liveBridge()?.broadcast({ type: "rest_status", status }));
  const offRestEvent = restHub.onEvent((e) => liveBridge()?.broadcast(e));
  const offAiKeys = aiKeys.onChange(() => {
    try {
      liveBridge()?.broadcast({ type: "ai_status", status: aiStatus() });
    } catch {
      /* best effort: never let a status broadcast throw into the caller */
    }
  });

  const ctx: ToolContext = { runValidated, runWrite, sessions, diagnostics, designIndex: DesignIndex.fromEnv() };

  // Elect role + start bridge/forwarding. Bridge wiring (rpc routing, session
  // provider, follower registration) happens inside the coordinator deps
  // (runValidated / onBridgeCreated / onFollowerCreated) so it applies to
  // takeover bridges too.
  //
  // NOT awaited here: an election can take seconds (a busy incumbent, a
  // startup race), and the MCP client times out the handshake meanwhile —
  // "connection closed" / 0 tools. stdio connects first; tool calls wait for
  // the election instead.
  const ready = coordinator.start();
  ready.catch((err: unknown) => {
    process.stderr.write(
      `[figma-plugin] election failed: ${err instanceof Error ? err.message : String(err)}\n`,
    );
  });

  const server = new Server(
    { name: "figma-plugin", version: VERSION },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

  server.setRequestHandler(CallToolRequestSchema, async (req, extra): Promise<CallToolResult> => {
    const { name, arguments: args = {} } = req.params;
    try {
      await ready.catch((err: unknown) => {
        throw new OpError(
          ErrorCode.NOT_CONNECTED,
          `This MCP server could not join the Figma bridge: ${err instanceof Error ? err.message : String(err)}`,
          "Free the port named above (or set FIGMA_MCP_PORT inside the plugin's range), then restart this MCP server.",
        );
      });
      // Per-call context: the client's cancellation reaches the op queue.
      const callCtx: ToolContext = {
        ...ctx,
        runValidated: (op, params, sessionId, route) => runValidated(op, params, sessionId, route, extra.signal),
        runWrite: (code, sessionId, route) => runWrite(code, sessionId, route, extra.signal),
      };
      const result = await callTool(callCtx, name, args as Record<string, unknown>);
      return toToolResult(result);
    } catch (err) {
      return toToolError(err);
    }
  });

  return {
    server,
    coordinator,
    ready,
    diagnostics,
    close: async () => {
      offRestStatus();
      offRestEvent();
      offAiKeys();
      await ready.catch(() => undefined);
      await coordinator.close();
    },
  };
}

function pickRoute(args: Record<string, unknown>): RouteArg {
  return parseRouteArg({
    channel: typeof args["channel"] === "string" ? args["channel"] : undefined,
    file: typeof args["file"] === "string" ? args["file"] : undefined,
    page: typeof args["page"] === "string" ? args["page"] : undefined,
  });
}

async function callTool(ctx: ToolContext, name: string, args: Record<string, unknown>): Promise<unknown> {
  switch (name) {
    case "figma_status":
      return handleStatus(ctx);
    case "figma_read":
      return handleRead(
        ctx,
        String(args["op"] ?? ""),
        (args["params"] as Record<string, unknown>) ?? {},
        pickRoute(args),
      );
    case "figma_write":
      return handleWrite(
        ctx,
        String(args["code"] ?? ""),
        args["sessionId"] as string | undefined,
        pickRoute(args),
      );
    case "figma_rules":
      return handleRules(ctx, pickRoute(args));
    case "figma_docs":
      return handleDocs(String(args["section"] ?? ""), args["level"] === "cheat" ? "cheat" : "full");
    default:
      throw new OpError(ErrorCode.INVALID_PARAMS, `Unknown tool "${name}".`, "Tools: figma_status, figma_read, figma_write, figma_rules, figma_docs.");
  }
}

function unwrap(res: BridgeResponse): unknown {
  if (!res.ok) {
    const e = res.error ?? { code: ErrorCode.INTERNAL, message: "Operation failed with no error detail." };
    throw new OpError(e.code, e.message, e.hint);
  }
  if (res.warnings?.length) {
    return { result: res.result, warnings: res.warnings };
  }
  return res.result;
}

/** MIME types for the raster formats screenshot/export_node can return. */
const IMAGE_MIME: Record<string, string> = {
  PNG: "image/png",
  JPG: "image/jpeg",
  JPEG: "image/jpeg",
};

/**
 * When a result carries a base64 raster image (screenshot / export_node PNG|JPG),
 * hand it to the client as a real MCP `image` content block instead of dumping
 * the base64 into a text block. Two wins: the model actually SEES the pixels
 * (a base64 text blob is invisible to it), and an image block is billed as
 * image tokens (~1.1–1.6k) rather than the 6–15k a base64 string costs as text.
 * SVG/PDF stay as data — they are not previewable image blocks — so those keep
 * the base64 in text. Returns null when the result is not a previewable image.
 */
function imageResult(result: unknown): CallToolResult | null {
  if (!result || typeof result !== "object") return null;
  const r = result as Record<string, unknown>;
  const base64 = r["base64"];
  const format = typeof r["format"] === "string" ? (r["format"] as string).toUpperCase() : "";
  const mime = IMAGE_MIME[format];
  if (typeof base64 !== "string" || base64.length === 0 || !mime) return null;

  // A compact metadata line so the model still gets nodeId/scale/format without
  // the base64 payload. The image block carries the actual pixels.
  const meta: Record<string, unknown> = { format };
  if (r["nodeId"] !== undefined) meta["nodeId"] = r["nodeId"];
  if (r["scale"] !== undefined) meta["scale"] = r["scale"];
  return {
    content: [
      { type: "text", text: JSON.stringify(meta) },
      { type: "image", data: base64, mimeType: mime },
    ],
  };
}

/**
 * An SVG export handed to the agent as the markup itself. As base64 it was a
 * third bigger and unreadable — and the markup is exactly what design-to-code
 * wants (paths, viewBox, fills) to inline an icon.
 */
function svgText(result: unknown): Record<string, unknown> | null {
  if (!result || typeof result !== "object") return null;
  const r = result as Record<string, unknown>;
  if (String(r["format"] ?? "").toUpperCase() !== "SVG" || typeof r["base64"] !== "string") return null;
  const { base64, ...rest } = r;
  return { ...rest, svg: Buffer.from(base64 as string, "base64").toString("utf8") };
}

/** Wrap a successful result as an MCP tool result (markdown string, image, or JSON). */
export function toToolResult(result: unknown): CallToolResult {
  const img = imageResult(result);
  if (img) return img;
  const svg = svgText(result);
  if (svg) return { content: [{ type: "text", text: JSON.stringify(svg) }] };
  // A warnings-wrapped result ({ result, warnings }) can still hold an image.
  if (result && typeof result === "object" && "result" in (result as object) && "warnings" in (result as object)) {
    const inner = imageResult((result as { result: unknown }).result);
    if (inner) {
      inner.content.unshift({
        type: "text",
        text: JSON.stringify({ warnings: (result as { warnings: unknown }).warnings }),
      });
      return inner;
    }
  }
  // Compact JSON — the pretty-print indent was pure whitespace tax (~20–35% of
  // every JSON response). Agents read minified JSON just as well.
  const text = typeof result === "string" ? result : JSON.stringify(result);
  return { content: [{ type: "text", text }] };
}

/** Every error to the MCP client carries {code, message, hint}. */
function toToolError(err: unknown): CallToolResult {
  const be = toBridgeError(err);
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ code: be.code, message: be.message, hint: be.hint }) }],
  };
}

// ---- run as a binary ----

async function main(): Promise<void> {
  const handle = await createServer();
  const transport = new StdioServerTransport();
  await handle.server.connect(transport);

  installShutdown({ close: () => handle.close() });
}

// Only auto-run when executed directly (not when imported by tests). The
// string-compare form (`import.meta.url === "file://" + argv[1]`) silently
// failed on paths with spaces and on any launch through a symlink — including
// the npm `bin` entry — exiting 0 with no tools. isDirectRun realpaths both
// sides; see is-main.ts.
const isMain = isDirectRun(import.meta.url, process.argv[1]);

if (isMain) {
  main().catch((err) => {
    // Last-resort: report on stderr (stdout is the MCP channel).
    process.stderr.write(`[figma-plugin] fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
    process.exit(1);
  });
}
