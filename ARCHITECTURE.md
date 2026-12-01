# Figma Plugin MCP — Architecture

> MCP server that lets AI agents **read and draw** on the Figma canvas via a companion Figma plugin. Designed from the failure analysis of `figma-ui-mcp`, `figma-mcp-go`, and the market landscape (Framelink, cursor-talk-to-figma, claude-talk-to-figma, figma-console-mcp, Figma official Dev Mode MCP).

## Design goals

1. **Safe by default** — the server/plugin layer prevents the classic AI drawing mistakes (overflow, hidden overlays, unwrapped text, clipped content, wrong z-order) instead of relying on prompt-layer discipline.
2. **Structured verification** — agents verify with data (bounds, clip flags), not only screenshots.
3. **Session-stateful** — design tokens and variable maps are set up once per session, not re-declared per call.
4. **Resilient connection** — WebSocket + heartbeat + auto-reconnect + leader/follower for multi-window; `figma_status` returns actionable diagnostics, never just a boolean.
5. **Compatible** — tool names (`figma_status`, `figma_read`, `figma_write`, `figma_rules`, `figma_docs`) are a superset of `figma-ui-mcp`, so existing orchestration code and prompts that call these tools migrate with minimal changes.
6. **A drawing that remembers its model** — every diagram frame stores the model it was drawn from, so a diagram can be patched rather than re-authored, and the diagrams in a file can be checked against *each other* — the one thing text-to-image diagramming cannot do, because there every diagram is an island.

## Topology

```
MCP clients (N × Claude Code / Codex / Cursor — one server process each)
      │ stdio (MCP)
      ▼
 Figma Plugin MCP servers: 1 LEADER + N-1 followers (forward over /rpc)
      │  leader owns HTTP+WS server on localhost:38470 (fallback +9)
      │    GET  /health          → diagnostics JSON (channels included)
      │    POST /rpc             → follower → leader forwarding (auth token)
      │    WS   /ws              → Figma plugin connections, ONE PER CHANNEL
      ▼
 Figma Desktop plugin — MULTIPLE windows, each joined to its own channel
   ├── ui.html   (iframe: WS client, heartbeat, reconnect, channel chip +
   │              agent-session picker)
   └── code.js   (main thread: Plugin API executor, safe-default handlers,
                  channel persistence via clientStorage)
```

- **Leader/follower** (from `figma-mcp-go`): first server process binds the port → leader. Later processes (other IDE windows) detect `EADDRINUSE`, verify leader via `/health`, and forward all operations via `POST /rpc`. Auth: leader writes a random token to `$TMPDIR/figma-plugin/leader-<port>.json` (`{port, token, pid, startedAt}`); followers read it and send `Authorization: Bearer <token>`. `/rpc` without valid token → 401; on 401 the follower re-reads the discovery file and retries once (leader restarted with a fresh token). Discovery is per-port so several legitimate leaders (custom `FIGMA_MCP_PORT` cohorts) never contend for one file; the legacy global `leader.json` is still written best-effort for old-version followers, deferring to a live incumbent on another port. Health monitor: followers poll `/health` every 3–5 s (jittered); a refused connection is leader death and triggers takeover at once, and a forward refused by the leader takes over immediately and sends the op again (a reset connection repeats only reads — a write may have started). A port that accepts but answers late is a *busy* leader when its discovery file names a live pid: it is followed, never stepped around — moving to port+1 there made a second leader with no plugin. A takeover contends only for the dead leader's port (fresh bounded election-attempt budget each time). Whenever a process starts following a leader — at start, after a takeover, after a token change — it registers its session (synthetic `__register__` op) so the plugin UI picker keeps listing it. stdio connects before the election finishes; tool calls wait for it.
- **Validation choke point**: every operation — leader-direct or follower-forwarded — passes through one `validateOperation()` before hitting the bridge (fixes the figma-mcp-go bypass bug).
- **Local threat model**: the bridge binds `127.0.0.1` only. Same-OS-user processes that can read `$TMPDIR/figma-plugin/leader-*.json` (mode `0600`) may call `/rpc` — that is how followers work. Unauthenticated `GET /health` is intentionally minimal (no channel/file names). Reclaiming a live WS channel requires the `resumeToken` from `assigned` (stops name-only hijacks). `loadImage` only fetches public `https` URLs.
- **WebSocket bridge, multi-channel**: each plugin window connects to `/ws` and joins a **channel** (requested in `hello`, or generated and confirmed with an `assigned` message). Connections live in a per-channel map — multiple Figma windows stay connected simultaneously. A resume `hello` (channel + token) on an existing channel replaces THAT channel's connection only when the old socket no longer answers a ping — the plugin keys its stored channel by file name, so a second window of the same file offers the same channel and token, and must get a fresh channel rather than steal a live one. On a replace, requests already on the wire fail (a write's hint says it may have completed — check before retrying), requests still queued move to the new connection; other channels are untouched. The replaced window does not auto-rejoin its old channel (no tug-of-war) — it reconnects and gets a fresh one. Heartbeat ping/pong every 10 s per connection. The plugin UI connects once the main thread's hello (stored channel + token) is in, retries the port it lost every 0.5 s for 10 s before walking the range with backoff (0.5 s → 8 s cap), gives up on a port whose handshake stalls for 2.5 s, and ignores every event from a socket it has already replaced. The plugin main thread runs requests one at a time, so an op from a new connection never overlaps one still running from the old.

### Channel routing (multi-window, multi-agent)

`dispatch(op, params, {channel?, file?, page?, sessionId?})` resolves the target window:

1. **Explicit `channel`** (id, or a file name stuffed in that field) → that window, or `CHANNEL_NOT_FOUND`.
2. **`file` / `page`** (fuzzy) → the matching window. Two windows of the same file+page collapse onto one thread. A page the file is not currently showing is switched via `set_current_page` first.
3. **Session sticky** — user Connect, or auto after the first successful file/page/focus route. Later calls from that session omit file/page.
4. **Single window** → auto-route.
5. **All windows the same file** → the focused page, or the only page.
6. **Focused window** — last user selection/page change within 5 minutes.
7. **Several different files, none of the above** → `AMBIGUOUS_CHANNEL` listing **file · page**, telling the agent to pass `file` (never to ask the user to click Connect).

Different channels (different files, or different pages with their own windows) run **in parallel**. Same page serialises. A page switch is queued directly ahead of its op, so two sessions on different pages of one window never run on each other's page.

**Reconnect gap.** A window that disconnected less than 15 s ago (`RECONNECT_GRACE_MS`) keeps its claim: an op that would have gone there — its session is bound to it, or its `file`/`page`/`channel` matches it, or a guess (single window / focus) that it would have changed — waits for it instead of landing on another file. Waiting ops are routed again one by one on every `hello`. Past the grace, a bound session follows its window if it came back under a new channel (same file), otherwise fails `CHANNEL_NOT_FOUND` naming the file and page it was on. A dropped MCP call (client cancel, or a follower's `/rpc` request closing) removes its op from the queue.

The plugin UI shows: the window's channel chip (copy/change/join), and an **agent-session picker** ("AI agents connected — pick one to drive this window") fed by server pushes (`channels` message on every join/leave/bind + heartbeat piggyback). `figma_read {op:"list_channels"}` returns the same list to agents (server-answered; never a plugin round-trip).

### Sessions (multi-agent isolation)

Each MCP server process generates a private default sessionId (`s-xxxxxxxx`) for its one stdio client, so N parallel Claude Code / Codex instances get isolated vm `state` automatically — no more accidental sharing through the old global `"default"` session. Passing an explicit `sessionId` remains the opt-in for deliberate state sharing. `figma_status` reports `mySessionId`.

## The REST token and the hybrid REST path

Some things only the Figma REST API can do — comments, version history, reading a file nobody has open — and they need a personal access token. The token's whole lifecycle is designed around one rule: **it is a request header and nothing else.**

```
plugin panel (REST Token field, password input)
   │ postMessage
   ▼
code.js ── figma.clientStorage (per user, every file; never the document)
   │ set_rest_token {token|null, expiresAt, savedAt} — after `assigned`, never in the hello
   ▼  WS
LEADER bridge ──► rest-hub.ts (RAM) ──► GET /v1/me  ──► rest_status ──► every window's badge
   ▲                    │ fetch(): injects X-Figma-Token, times, classifies 401/403/429
   │ __rest_fetch__     └──────────────────────────────► rest_event ──► READS/WRITES/ERRORS + [REST] log
FOLLOWER (no token; its requests run on the leader)
```

- `src/server/rest-hub.ts` holds the token (plugin's first, then `FIGMA_TOKEN`) and is the only `fetch` every REST caller uses (`rest-read.ts`, `assets-export.ts`, `rest-features.ts`). It checks a new token with `/v1/me` **from Node**, so the plugin's `networkAccess` stays localhost-only. Real requests move the state too: 401 (or a 403 that names the token) → invalid at once, and back to valid on the next 2xx or a re-save; a plain 403 → re-check (at most once per 5 min), because no access to one file is not a bad token; a missing-scope 403 → still valid, `missingScopes` named; 429 → rate-limited with `retryAt`, aging out by itself. The scope probe runs once per token (again only if it got no answer); while a known rate limit lasts that token is not re-checked, but a newly saved token is checked at once. A 429 without `Retry-After` assumes 60 s, and the end of a limit is broadcast on a timer. A follower caches REST reads per LEADER token generation. Every request has a timeout and refuses redirects. A check started for a token that has since been replaced is discarded.
- A follower holds no plugin token: its requests are forwarded to the leader as `__rest_fetch__` (api.figma.com only; `GET`, and `POST …/comments`) and run with the leader's token, so the token stays in one process; with none there — or a leader too old to forward — the follower uses its own `FIGMA_TOKEN`. Its read cache is keyed by the leader's token, so a change there is not served stale.
- The token travels only in `set_rest_token`, after the server has assigned the window its channel, and again after every reconnect (read fresh from clientStorage) so an offline Clear arrives. Each Save / Clear carries `savedAt`; the server keeps the newest, so a window that missed a later Save or Clear cannot bring back what it cached.
- `figma_status.restToken` reports state, source, handle and a masked preview; hints say what the USER must do when it is rejected.

On top of it: `get_comments` / `get_versions` (server-answered `figma_read` ops, never sent to the plugin), `figma.postComment` / `getComments` / `getVersions` in the sandbox, and REST reads of closed files — `get_node`, `get_design_context`, `generate_design_md` (a `DesignSystemKit` built from `/files`, `/styles` + the style nodes' values, `/components`, `/component_sets`, rendered by the same `renderDesignMarkdown`), `screenshot`, `export_node` — with `{ url }` or `{ fileKey }`, and `source: "rest"` to force REST.

## FigJam, Slides, motion

The manifest runs in `figma`, `figjam` and `slides`. In a FigJam window `figma_diagram` draws userflow / activity / state / sitemap / usecase as FigJam shapes and connectors (placed with dagre) and persona / journey as grids of stickies: `src/shared/figjam/` turns the kind's model into that graph; the plugin op `create_figjam_diagram` creates shapes-with-text, stickies and connectors in a section. Connectors follow their shapes natively, so none of the Design path's live re-routing is needed — and the kind's checker still runs first (a dry run), because proof-reading the model is the point. Sequence and ERD keep the Design drawing: lifelines need a strict vertical order that self-routing connectors scramble, and FigJam connectors have no crow's-foot ends. The section stores the model under its own key (`figma-plugin.figjam`, deliberately not one of the markers the arrow re-router watches), so `get_diagram_spec`, `get_page_model`, the cross-check and `update` + `patch` (a redraw into the same section) work exactly as for a Design frame. A redraw builds the new drawing first and only then removes the nodes the previous one made (tagged `figjam-id`) — content the user added to the section stays, and a failure leaves the previous drawing and its model as they were. Slides get `get_slides` / `create_slide`. Reads at `full`/`design` detail add `motion` per node with reactions (`src/shared/motion.ts`): trigger, transition type, duration, easing as bezier or spring, and a CSS timing string — the units are the trap (trigger delays are ms, transition durations s in the Plugin API but ms in REST, so `rest-read.ts` passes `"ms"` when it reads a closed file's `interactions`).

## Code Connect, the local design index, html → Figma, BYOK

- `src/shared/code-connect.ts` writes `<Component>.figma.tsx` (Figma's Code Connect format) from the component map and reads it back; `figma.exportCodeConnect` / `readCodeConnect` do the file I/O on the server (absolute dirs only, existing files kept).
- `src/server/design-index.ts` keeps component / style / variable METADATA of every file this machine has read in `.figma-cache/` (self-gitignored; `FIGMA_CACHE=off`), recorded off the response path of the reads that return them; `search_design_index` searches across files, `index_design_file` indexes a closed file through REST.
- `src/server/html-capture.ts` (optional Playwright, resolved at call time) captures boxes + computed CSS of an http(s) page; `src/shared/html-to-figma.ts` turns that into one `create()` tree with flex → auto-layout.
- `src/server/byok.ts`: `generateImage` (OpenAI Images, Gemini, Black Forest Labs Flux) and `generateSvg` (Anthropic Messages, output sanitised to an inert SVG). Keys per provider: the plugin panel's **AI Image Key** field first (`src/plugin/ai-key-store.ts` keeps them in clientStorage; the panel sends `set_ai_keys` after `assigned`, like the PAT; `src/server/ai-keys.ts` holds them in RAM, merged per provider by `savedAtBy` — Figma in a browser and Figma Desktop have separate storages, so a panel must not erase what it never touched; a future time is clamped to now — and answers `ai_status` with masked previews), then the environment, then `FIGMA_MCP_BYOK_CONFIG`. `figma_write` always runs on the leader (a follower forwards `__write__`), so only the leader needs the keys. Like the Figma token, a key is only a header, and provider error text is scrubbed of it.

## Images without base64 in the agent's context

Claude Desktop pays for every byte that passes through the chat, so image bytes travel only between the server and the plugin:

- `figma.loadImage({ filePath })` — `src/server/image-file.ts` reads the file on the server's disk, after checking its first bytes are PNG / JPEG / GIF (what `figma.createImage` decodes; a `.env` or key file is refused without being quoted); `{ imageUrl }` is fetched with the same public-https checks as before.
- `load_image` / `load_icon` straight onto a page now go through `keepClearOnCanvas` like `create`, so a picture dropped without coordinates never covers a frame.

## One rule about the tests

A check is only worth trusting when it can go RED at the moment the thing it
asserts becomes false. Before writing an assertion, ask whether the mechanism
would fail if the behaviour inverted — and if the answer is no, the assertion is
decoration.

Two failures in this codebase were exactly that shape, and both are worth
knowing because neither looked like a testing problem at the time.

- A build-skew hint reported any mismatch as "re-run the plugin", which is the
  wrong half of the advice whenever the SERVER is the stale one. It was checked
  by a test that only ever supplied a stale plugin, so the backwards case had no
  way to fail. The hint then stayed on screen after the reader followed it,
  and the tool looked confused rather than wrong.
- An argument shim silently dropped the second argument of
  override" — and returning `ok`. Nothing caught it because the natural thing
  to assert is the return value, and the return value was never what broke. The
  test that does catch it asserts the PARAMS THE OP RECEIVED.

So: assert the thing the bug would touch, and prove the assertion bites by
breaking the fix and watching it go red. Several comments in this repo record
having done exactly that, because a green test nobody has seen fail is a claim,
not evidence.

## MCP tool surface

| Tool | Purpose |
|---|---|
| `figma_status` | Rich diagnostics (see below). |
| `figma_read` | Read operations (enum), token-frugal responses. |
| `figma_write` | Execute modern-ES JS in a Node `vm` sandbox against the `figma.*` proxy API. |
| `figma_rules` | One-call design-system rule sheet: styles + variables + components, as markdown. |
| `figma_diagram` | Draw an activity diagram (with or without swimlanes), a sequence diagram, a state machine, an ERD, a userflow, a sitemap, a use case diagram, a journey map or a persona set from a model the agent derived from the spec, and report the holes in that model. Nine kinds behind one `type`, because a tool description is paid for in every session. Takes the arrays or the compact `text` form, draws a placed set from `diagrams: [...]`, and redraws a frame in place from `update` + `patch`. Each draw is cross-checked against the other diagrams on its page. |
| `figma_docs` | On-demand docs: `rules` \| `layout` \| `api` \| `tokens` \| `icons` \| `recipes` \| `style` \| `userflow` \| `activity` \| `erd` \| `sequence` \| `sitemap` \| `state` \| `usecase` \| `journey` \| `persona`. |

### `figma_status` — diagnostics, not a boolean

Returns JSON: `{ pluginConnected, statusSource, statusError?, mode: "leader"|"follower", port, bridgeAuth: "ok"|"missing", plugin: {version, apiVersionMatch, fileName, pageName, editorType}, channels: [{channel, fileName, pageName, queueLength, lastHeartbeatMs, boundSessions?}], lastHeartbeatMs, queueLength, pendingCount, sessions: [...], mySessionId, myBoundChannel?, restToken: {state, source, handle?, masked?} | null, hints: [...] }`.

**Plugin state on a follower is measured, not guessed.** A follower holds no bridge, so it forwards a synthetic `__status__` op over `/rpc` (short 2 s timeout — a diagnostic must not inherit the 130 s drawing-op timeout) and reports whatever the leader actually sees. `statusSource` says where the numbers came from: `"local"` (own bridge), `"leader"` (read over `/rpc`), or `"unknown"`.

`pluginConnected` is therefore **tri-state**: `true`/`false` are measured; `null` means the leader could not be queried. `lastHeartbeatMs` and `channels` are likewise `null` when unknown, never `-1`/`[]`. This distinction is load-bearing: the follower branch used to hardcode `pluginConnected:false`, and clients that gate on it walked users through plugin restarts while the plugin was connected and writing normally. Never collapse "no data" into `false`.
`hints` is an ordered list of concrete next steps when something is off (e.g. "Plugin version 1.x < server 2.x — reinstall plugin from plugin/manifest.json", "No heartbeat for 30s — the Figma window may be minimized", "2 Figma windows are connected — pass file from channels above; do not ask the user to click Connect").

### `figma_read` operations


At `design` detail, paints/effects/typography are compacted for token economy: a solid fill serializes as `{type:"SOLID", hex:"#101827"}` instead of raw full-precision float channels, Figma-default fields (`visible:true`, `opacity:1`, `blendMode:"NORMAL"`, AUTO line-height, zero letter-spacing, …) are omitted, and empty `strokes`/`effects` arrays are dropped.

**`layout_audit(nodeId)`** is the structured verify tool: walks the subtree and returns per-node `{id, name, declared: {x,y,w,h}, rendered: absoluteBoundingBox, overflowsParent: bool, clippedBy: parentId|null, textTruncated: bool, zIndexWarnings: [...], styleWarnings: [...]}` plus a summary `{issues, styleHints}`. Token-frugal by default: only records that carry a finding are returned (`nodeCount`/`reportedCount` make the filtering visible; `verbose: true` restores the full per-node dump). Agents call this after drawing instead of eyeballing screenshots; screenshots remain for final human review.



### `figma_write` — code execution model

- Payload `{ code, sessionId?, file?, page?, channel? }`. Code runs in `vm.createContext` with: `figma` proxy, `console` (captured), standard globals. Banned: `require/process/fetch/setTimeout/eval`. Node's vm supports full modern syntax (`?.`, `??`, spread) — no ES restrictions. `file`/`page` (fuzzy) pin the whole call to one Figma window (see Channel routing); omitted, the session stickies after the first route. `channel` ids still work.
- **Persistent session state**: `session.state` (a plain object) survives across `figma_write` calls in the same session — token maps, node id registries, constants. Exposed as global `state` in the sandbox. Sessions default to a per-process private id (see Sessions above).
- Every `figma.*` method is a Promise → one bridge round-trip, except `figma.batch(ops)` which ships N ops in one round-trip with **chunked streaming**: server splits into chunks of 20, plugin reports progress per chunk (resets timeout), per-item try/catch, partial results are committed (no rollback), response lists exactly which index failed and why. No hard cap: 200 ops are fine, they stream.

### Edit-in-place lifecycle (selection-first editing)

Figma Plugin MCP supports two workflows, not just create-from-scratch:



### Per-connection write serialization

The Figma Plugin API races and times out when two mutations overlap. The leader's bridge dispatches operations to the plugin through a **single in-flight gate per plugin connection (per channel)** — at most one op is being executed by a given plugin window at a time; the rest queue FIFO on that channel. Different channels are different Figma windows (separate main threads), so they run **in parallel**. Per-op timeouts start at dispatch (dequeue), not while queued. `figma_status.queueLength`/`pendingCount` aggregate across channels; per-channel numbers are in `figma_status.channels[]`. This makes concurrent `figma_write` calls (multiple sub-agents, follower→leader forwards) safe without the caller having to coordinate.

### Proxy API (what the sandbox `figma.*` exposes)

Creation/mutation: `create(spec)`, `modify(nodeId, props)`, `delete(nodeId, {force})`, `clone(nodeId, {parentId, insertAt})` → **returns `{id, childMap}`** mapping original child ids → cloned child ids, `move`, `resize`, `group`, `ungroup`, `flatten`, `batch(ops)`.
Edit-in-place: `readSelection({detail, depth})` (deep-read the current selection), `setSelectionColors(nodeId?, {from?, to, includeStrokes?})` (recursive recolor), `setGradient(nodeId, {type, stops, transform?, target?})`, `setEffects(nodeId, effects[])`.
Tokens: `setupTokens(tokensJson)` (DTCG-ish `{colors, numbers, strings}` → Figma Variables; idempotent; stores map in `session.state.tokens`), `applyVariable(nodeId, field, tokenName)`, variable CRUD — `createVariable(name, {value|valuesByMode, type?, collection?})` (value → all modes explicitly), `updateVariable`, `renameVariable` (bindings follow the id), `deleteVariable(nameOrId, {replaceWith?, force?})` (replace-gated: scans document usages, rebinds via `replaceWith` before removal), `exportTokens({format: "dtcg"|"css"|"tailwind", mode?, allModes?})` / `importTokens(dtcgTree | {modes})` (two-way tokens; pure serialization in `shared/token-format.ts`).
Text/assets: `setText(nodeId, content)`, `loadIcon(name, {library, size, color, parentId})`, `searchIcons(query)` → candidates with canonical names (server-side alias map: material→ionicons→lucide synonyms; results cached on disk), `loadImage(url|base64|path|{ filePath }|{ imageUrl })`; a cut-out subject comes from `generateImage(prompt, { transparent: true })`.
Userflow: `userflow(spec)` — the agent supplies the graph (screens, happy path, error and edge cases, or a `mermaid` source); the SERVER lays it out (dagre + one-port-per-edge orthogonal routing, return edges in outer gutters) and the plugin only draws it, the same split as `loadIcon`. Returns the flow-id → node-id map plus `warnings` about the graph's shape (a decision with one way out, a dead end, an unreachable node, a screen with no `screenId`). `create` in turn warns when a page-level screen is drawn while the page has no userflow, or has one that does not contain it — so the agent asks the user instead of quietly letting flow and design drift apart.

The other eight kinds share that split. The graph kinds (activity, sequence, state, ERD, sitemap) also share most of the routing code below; the three board kinds — `usecase`, `journey`, `persona` — are laid out entirely on the server (`src/shared/<kind>/`) and drawn by one generic `create_board` plugin op, with no live re-routing. `src/shared/diagram/` holds what every diagram needs (text metrics, the (along, cross) axis projection, the palette, arrow emission, graph checks); each kind adds only what is genuinely its own — lane-constrained placement for an activity, columns and rows for a sequence, — and `src/plugin/diagram-reflow.ts` is the one door the live watcher and the `reflow_diagram` op come through, so adding a kind means adding it in one place rather than teaching every caller a new marker.

The orthogonal router in `src/shared/activity/route.ts` is the shared one: it is a pure function of WHERE THE BOXES ARE, with no dagre in it, so re-running it over canvas positions reproduces the layout exactly and needs no stored waypoints. With `lanes: []` it is simply a graph router, which is why the state machine gets self-loops, branch spreading and hand-dragged connection points for almost no new code. What each kind tunes is which compromises it will accept: an activity sends an unroutable arrow around the outside of every lane, because cutting back across three lanes is unreadable; a use case diagram forbids that gutter and threads between two rows instead, because there an association that crosses another line is normal and a detour around the whole picture reads as a mistake.

Every kind is a **proof-reader first**. The checkers report the model, not the drawing — a use case nobody can start, two state transitions racing on one event, a call nobody answers — and the use case checker goes further and drops a link UML has no meaning for, because a diagram that shows one is lying. The bar, learned by shipping a checker that cried wolf: a proof-reader is only worth having if it is silent when the model is right, so every rule carries the exemption that makes its silence deliberate.

**The frame stores the model it was drawn from**, and that one decision is what the rest of the diagram layer is built on. It buys three things no text-to-image diagram tool can offer:

- **Patching instead of re-authoring.** `figma_read get_diagram_spec` hands the model back, and `figma_diagram { update, patch }` changes it in place — the frame keeps its id, so comments, prototype links and wherever the user dragged it all survive. `src/server/patch.ts` is deliberately kind-agnostic: a collection is just an array on the spec, so `messages`, `entities`, `transitions` and `links` all work without that module knowing what any of them mean. A patch may only produce a spec — the rebuild and the checker then run exactly as they would on a fresh call, so there is no path that skips proof-reading. On the ticket-booking set, 73% of the JSON an agent emitted was spec it had already emitted once; that number is what this measures.
- **Asking whether the diagrams agree with each other.** Every checker above reads ONE model. The mistake none of them can see is two views of the same business that are each perfectly well-formed and say different things — the sequence retries three times and the state machine guards on `n < 5`; the ERD stores `cancelled` and the lifecycle cannot reach it. `src/shared/model/facts.ts` reads the models back off the frames (`get_page_model`) and answers only two questions per kind — who appears, and what values an entity can hold — so a seventh kind costs one `case`, not a redesign; `check.ts` compares them. The findings are advisory and never block a draw, because a page mid-way through being drawn is *supposed* to disagree with itself.
- **A business rule that cannot drift.** `options.policies` holds the numbers (`{"hold-minutes": 10}`) and labels reference them (`"Giữ ghế @hold-minutes phút"`). Substitution happens on the way to the LAYOUT, never on the way to the model, so the reference survives into what the frame stores: the page can be asked which frames depend on `hold-minutes`, and two diagrams quoting one rule differently is a finding rather than a thing nobody notices.

Since a frame remembers its model, a Figma file is already a machine-readable record of everything anybody has drawn in it — no glossary to maintain by hand, and no dependence on one chat session remembering what another one did last week.

Figma Design has no connector node (`figma.createConnector()` is FigJam-only), so the arrows are plain vectors and something has to move them when a box moves. The orthogonal router therefore lives in `src/shared/userflow/route.ts`, free of dagre, and runs in BOTH places: on the server after dagre has placed the ranks, and in the plugin — from a `PageNode.on("nodechange")` listener — with the box positions read straight off the canvas. The drawn frame stores its own graph in plugin data, which is what makes the second pass possible; `reflow_diagram` is the same pass on demand, for a flow rearranged while the plugin was closed. A reflow re-routes lines only: re-running the layout would undo the drag it is answering.
Misc: `getNodeById`, `getChildren`, `currentPage()`, `createPage(name)` (preflights plan limit; on failure returns `{fallback: "current-page", reason}` instead of throwing mid-flow), `zoomToFit(nodeId)`, `overlay(spec)`.

### Safe defaults & validations (the 15 root-cause fixes)

Implemented in **plugin handlers** (single source of truth), documented in `figma_docs`:

1. **Sizing**: a child auto-layout frame under a fixed-size parent defaults to `counterAxisSizingMode: FIXED` on the constrained axis unless explicitly set. Creating a node whose `x + w > parent.w` (or y/h) while parent `clipsContent` → operation succeeds but response carries `warnings: ["will be clipped …"]`.
2. **Overlay**: `figma.overlay({color, opacity, parentId})` creates a RECTANGLE (never a FRAME) sized to parent, inserted at the right layer. Passing `opacity < 1` on a FRAME create emits a warning ("opacity applies to entire subtree — use overlay()").
3. **Text wrap**: `create({type:"TEXT", wrap:true, …})` sets `layoutAlign: STRETCH` + `textAutoResize: HEIGHT` + default `lineHeight` (≈1.45 × fontSize) and verifies parent has a fixed width (else warning).
4. **Relative layout**: `inset: {left, right, top, bottom}` and `align: "center-x"|"center-y"|"center"` on create — plugin computes x/y/w/h from parent, no manual math.
6. **Variants/clone**: `clone` always available (native `node.clone()`), returns child id mapping so callers edit the right descendant without name-based search.
7. **Batch**: chunked streaming + partial commit, described above.
8. **Connection**: heartbeat + reconnect + handshake + rich `figma_status`.
9. **Verify**: `layout_audit` structured readback.
10. **Z-order**: `insertAt: "top"|"bottom"|{above|below: nodeId}|index` on create/move.
11. **Icons**: `searchIcons` + cross-library alias resolution + disk cache of fetched SVGs.
12. **Fonts**: every text create/modify preflights `listAvailableFontsAsync`; unavailable family resolves through fallback chain (requested → Inter → system) and the response reports `{requestedFont, resolvedFont, reason}` — never a cryptic crash, never a silent swap.
13. **Tokens**: `setupTokens` creates/updates Figma Variables and caches the token map into `state.tokens` (name → value) for reuse across `figma_write` calls in the session. Multi-mode variables set values for **all modes** explicitly (light/dark bug in figma-ui-mcp).
14. **Modern ES**: Node vm, no syntax bans.
15. **Page limit**: `createPage` preflight + graceful fallback.

## Shared protocol (`src/shared/protocol.ts`)

Single module imported by both server and plugin build:

- `BridgeRequest { id, op, params, chunk? }` / `BridgeResponse { id, ok, result?, error?: {code, message, hint?}, warnings?: string[], progress? }`
- `ErrorCode` enum: `NOT_CONNECTED`, `NODE_NOT_FOUND`, `FONT_UNAVAILABLE`, `INVALID_PARAMS`, `PLUGIN_TIMEOUT`, `QUEUE_FULL`, `PAGE_LIMIT`, `COMPONENT_IN_USE`, `UNAUTHORIZED`, `SANDBOX_ERROR`, `INTERNAL`.
- `OPERATIONS` const: the full op name list (read + write) — the executor proxy, validator, and plugin handler registry are all generated from this list so the three layers can never drift.
- Zod schemas per op for `validateOperation()` (server side only; plugin trusts validated input but still try/catches).

## Timeouts

Single table in `src/shared/protocol.ts` (`OP_TIMEOUTS`): default 30 s; `screenshot`/`export_node` 90 s; `batch` = the sum of its items' budgets per chunk (progress resets it). The `figma_write` vm budget is a flat 120 s (+3 s grace), so a single call cannot outlast it however its ops stream — long work is split across calls, and the termination hint says what may have landed. A timed-out op keeps its channel's in-flight slot until the plugin's late answer (or 60 s): the plugin runs one request at a time and is not cancelled, so the next op is not put on the wire behind it.

## Repo layout

```
figma-plugin/
├── src/
│   ├── server/          # MCP server: index.ts, bridge.ts, leader.ts, follower.ts,
│   │                    # executor.ts, session.ts, validate.ts, tools.ts, icons.ts,
│   │                    # rest-hub.ts (token), rest-read.ts, rest-features.ts,
│   │                    # design-index.ts, html-capture.ts, byok.ts, ai-keys.ts,
│   │                    # image-file.ts,
│   │                    # errors.ts, paths.ts, version.ts, docs-content/*.md.ts
│   ├── plugin/          # main.ts, serialize.ts, layout-math.ts, fonts.ts, paints.ts,
│   │                    # structure-sig.ts, …, handlers/{read,write,create,components,
│   │                    # design-system,tokens,text,audit,assets,export,
│   │                    # instance-overrides,paint-edit,surfaces,registry}.ts
│   └── shared/          # protocol.ts, design-system.ts, token-format.ts, rest-token.ts,
│                        # code-connect.ts, html-to-figma.ts, figjam/ — imported by both
├── plugin/              # manifest.json, ui.html, code.js (built artifact)
├── scripts/build.mjs    # esbuild: server → dist/, plugin → plugin/code.js (target es2017, iife)
├── tests/               # vitest: server/ (executor, validate, tools, bridge, leader/follower),
│                        # plugin/ (handlers + pure units: layout math, color, serialize,
│                        # font fallback, structure-sig), shared/ (design-system, protocol)
└── docs/                # INSTALL.md, TOOLS.md, MIGRATION.md (from figma-ui-mcp), RECIPES.md
```

## Engineering rules

- TypeScript strict everywhere; `@figma/plugin-typings` for plugin code.
- One version number: `package.json` is the single source; server, `/health`, and plugin handshake all read it (build injects into plugin).
- Every error returned to the agent carries `code` + `message` + `hint` (the "error messages teach the AI" philosophy from figma-ui-mcp, made systematic).
- Tests run in CI before any release; `npm test` must exist and pass.
- No `lsof`/`kill -9` process management — stale leader detection is done via `/health` + token file staleness only.
- External fetches (icon CDNs) are cached under `$TMPDIR/figma-plugin/cache/` and documented — the "localhost-only" claim applies to the Figma bridge, not icon/image loading.
- **Audit the node builder that cannot use the shared one, first.** Almost everything that
  creates a node goes through `createTree`, which applies the whole pipeline — geometry,
  paints, text, tokens, and the keys `create()` knows. A handful of things cannot: SVG has no
  node type, so an avatar or an icon must go through `figma.createNodeFromSvg`, and variants
  must go through `figma.combineAsVariants`. Every bypass found so far has carried the same
  defect, and it is not the obvious one. The node is not missing a value — it is wearing a
  value **some other code picked**: an 88.91px group inside the 88px clipping frame the SVG
  import returns, `cornerRadius: 5` on the set `combineAsVariants` creates. Nothing in the
  generator chose either, nothing in the generator can see either, and `layout_audit` /
  as false positives right up until somebody checks. Two independent finds (an SVG import's clipping group,\n  a component set's corner radius) and in both cases the bypass list was two entries long, so the
  check is cheap: grep the handler for `figma.create*` / `figma.combine*`, and look at what
  came back with defaults nobody asked for.
- **Both halves go stale independently, and the symptom is identical.** The server process
  loads `dist/server/index.js` once at startup and the plugin keeps the `plugin/code.js` it
  was launched with, so after `npm run build` there are four possible states and all four look
  like "I fixed it and nothing changed". The cycle is: build → restart the MCP server (a
  reconnect in the client) → re-run the plugin from Figma's Plugins → Development → then draw.
  A reconnect rotates the bridge channel, so a new channel id is NOT evidence that the plugin
  restarted. When a new op comes back `UNSUPPORTED_OPERATION`, the hint discriminates: it
  lists `list_channels` when the SERVER's operation set is old, and omits it when the PLUGIN's
  handler registry is.
