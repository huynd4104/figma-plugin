# Tool Reference

Figma Plugin MCP exposes exactly 5 MCP tools. This document is the full reference for each — parameters, every `figma_read` operation, the entire `figma.*` sandbox API used by `figma_write`, error codes, warnings, batch behavior, and session state.

- [Which tool, when](#which-tool-when)
- [`figma_status`](#figma_status)
- [`figma_read`](#figma_read)
- [`figma_write`](#figma_write)
- [`figma_rules`](#figma_rules)
- [`figma_docs`](#figma_docs)
- [Error codes](#error-codes)
- [Warnings](#warnings)
- [Batch streaming](#batch-streaming)
- [Session state](#session-state)

## Which tool, when

The five tools split by *intent* — diagnose, read, write, learn:

| You want to… | Call |
|---|---|
| Check the connection, or anything behaves oddly | `figma_status` — read `hints` first; it names the next concrete step. |
| Draw **in a file that has a design system** | `figma_rules` first (one-call rule sheet), so you bind existing variables/components instead of hardcoding hexes and lookalikes. |
| Produce a **durable spec** of an existing design system (for a codebase, or before a big build) | `figma_read` op `generate_design_md` → save the markdown as **`design-kit.md`** (machine-generated; `design.md` is the human-authored intent file and is never overwritten — see the [two-file workflow](./RECIPES.md#the-two-file-design-system-workflow)). For structured JSON, `get_design_system_kit`. |
| Assemble a design system **by hand**, piece by piece | `figma_write` with `setupTokens` / `setupTextStyles` / `setupEffectStyles`, then `generate_design_md` to snapshot it. |
| Check whether a cached `design-kit.md` is still valid | `figma_write` → `designFingerprint()`, compare `hash` to the `<!-- dsfp:… -->` in the file. |
| See what's on the canvas | `figma_read`: `get_design_context` (page map — sparse by default, then drill into a `nodeId`), `read_selection` (what the user selected, deep), `search_nodes` (find by name/type/text), `get_node`/`get_nodes` (known ids). |
| Create or modify anything on the canvas | `figma_write` — one call can mix reads and writes; use `figma.batch()` for many sibling ops. |
| **Verify** what you just drew | `figma_read` op `layout_audit` (structural facts: overflow, clipping, truncation) — then `screenshot` once for human review. |
| Move tokens in/out of the file | `export_tokens` (read) / `importTokens`, `setupTokens` (write). |
| Learn the safe-default semantics, layout math, or recipes | `figma_docs` (`rules` \| `layout` \| `api` \| `tokens` \| `icons` \| `recipes` \| `style`). |

The typical session: `figma_status` → `figma_rules` → `figma_write` (draw, reusing what the rule sheet showed) → `layout_audit` → fix → `screenshot` for the human.

---

## `figma_status`

No parameters.

Returns rich diagnostics — never a bare boolean:

```jsonc
{
  "pluginConnected": true,        // true | false = measured; null = UNKNOWN (see statusSource)
  "statusSource": "local",        // "local" (own bridge) | "leader" (read over /rpc) | "unknown"
  "statusError": "…",             // only when statusSource === "unknown": why the leader query failed
  "mode": "leader",              // "leader" | "follower"
  "port": 38470,
  "serverVersion": "0.3.0",
  "protocolVersion": 3,
  "bridgeAuth": "ok",             // "ok" | "missing"
  "plugin": {
    "version": "0.3.0",
    "apiVersionMatch": true,      // plugin protocolVersion === server PROTOCOL_VERSION
    "fileName": "My File",
    "pageName": "Page 1",
    "editorType": "figma"
  },
  "lastHeartbeatMs": 1200,
  "queueLength": 0,
  "pendingCount": 0,
  "sessions": [ /* session summaries */ ],
  // The Figma REST token's STATE — never the token. null on an old server.
  "restToken": { "state": "valid", "source": "plugin", "handle": "ngoc", "masked": "figd_…a1b2", "checkedAt": 1764200000000 },
  // Which BYOK providers have a key (plugin panel or env) — masked, never a key.
  "aiKeys": [{ "provider": "gemini", "source": "plugin", "masked": "AIz…x9Qk" }],
  "hints": [
    "All systems nominal. Draw with figma_write; verify with figma_read layout_audit."
  ]
}
```

`hints` is an ordered list, most actionable first. It surfaces (in order of how they're evaluated): follower mode, missing bridge auth, no plugin connected, protocol version mismatch, stale heartbeat, non-empty queue, a rejected or rate-limited REST token. If none apply, it returns a single "all nominal" hint.

`restToken` also carries `scopes`, `missingScopes` and `expiresAt` when known. `restToken.state` is one of `not_set` · `unverified` (FIGMA_TOKEN not checked yet) · `checking` · `valid` (with `handle`) · `invalid` (Figma answered 401/403 for the token) · `rate_limited` (429) · `error` (the check could not run). `source` is `"plugin"` (saved in the plugin panel) or `"env"` (`FIGMA_TOKEN`). See [The REST token (PAT)](#the-rest-token-pat).

`aiKeys` lists the providers `generateImage` (`openai`, `gemini`, `flux`) and `generateSvg` (`anthropic`) can use, each with `source` `"plugin"` (the panel's **AI Image Key** field — clientStorage on that machine, held in the server's RAM; each provider merged on its own by when it was saved or cleared, so Figma in a browser and Figma Desktop — separate storages — never erase each other's keys, and a save time from the future is clamped to now) or `"env"` and a masked preview. A panel key beats the environment for its provider. Like the PAT, a key is sent only on a connection that has received `assigned` (`set_ai_keys`), never in the hello, never logged, never returned to the agent.

### The REST token (PAT)

The plugin panel has a **REST Token (PAT)** field under *Channel*: a password input, **Save** and **Clear**, and a live badge — `Not set` · `Checking…` · `Valid (@handle)` · `Expired / Invalid (401/403)` · `Rate-limited (429)`.

- **Stored on the user's machine only**: `figma.clientStorage` (shared by every file, never in the document), as `{ token, expiresAt, savedAt }`; a Clear is stored too, as a dated tombstone.
- **Sent with `set_rest_token { token | null, expiresAt, savedAt }`** on a connection that has received `assigned` — not in the `hello`. The panel re-reads clientStorage and sends again after every reconnect, so a Clear made while offline still arrives. The server keeps the **newest `savedAt`**: a second window that missed a later Save or Clear cannot bring back the token it cached. Input that is not a token (spaces, zero-width or non-ASCII characters) is refused in the panel and changes nothing — the token in use and its badge stay.
- **Held in RAM by the server** that owns the bridge (the leader). Priority: the plugin's token, else `FIGMA_TOKEN`. A follower never holds it: its REST requests are forwarded to the leader (`__rest_fetch__` over the authenticated `/rpc`) and run there; with no token on the leader, the follower falls back to its own `FIGMA_TOKEN`.
- **Checked from Node** with `GET https://api.figma.com/v1/me` (15 s timeout; the plugin's `networkAccess` stays localhost-only). Every real REST request also updates the state: a 401, or a 403 that names the token, flips it to *invalid* at once — and any later 2xx, or saving the same token again, brings it back; a 403 for one file triggers a re-check instead (no access to a file is not a bad token), at most once per 5 minutes so the check itself does not spend quota; a 429 shows *rate-limited* with `retryAt` (60 s when Figma sends no `Retry-After`), which ages out by itself — the panels are told when it does — and no check of THAT token is spent before then; saving a different token checks it at once. Every `set_rest_token` gets a `rest_status` answer, even when nothing changed (a re-save, or an older save from a stale window), and a panel that hears nothing for 12 s shows *No answer from server* — usually an MCP server older than the plugin, to restart. Requests carry a timeout and refuse redirects (the token is a custom header a redirect would carry along).
- **Followers.** A follower whose leader is an older build (no `__rest_fetch__`) falls back to its own `FIGMA_TOKEN`; so does a READ whose forward failed. A POST (a comment) is never re-sent with the follower's token after a failed forward — the leader may already have posted it. Without a token of its own the error names the version skew. A leader that is slow to answer the status RPC is not taken to mean "no token". The leader forwards only `GET` requests and `POST …/comments` — nothing else runs with the user's token on an `/rpc` caller's behalf.
- **Expiry.** Figma's API cannot report when a PAT expires (`/v1/me` has no such field, and there is no introspection endpoint). The panel's **Exp** picker (1 / 7 / 30 / 90 days — the choices Figma offers) records it at Save; it is stored with the token, travels as `expiresAt`, the badge counts down (`Valid (@handle) · 23h left`, amber under a day, `Expired? (date passed)` after), and `figma_status` hints under 24 h. Without it, an expired token is still caught the moment Figma answers 401/403 — the badge turns *Expired / Invalid* and errors say to generate a new token.
- **Scopes.** A 403 for a missing scope is *not* a bad token: Figma answers `"Invalid scope: [<the token's scopes>]. This endpoint requires the X scope."`, so the badge stays *Valid* (amber), `restToken.missingScopes` records X, and the error names the scope to add and the scopes the token has. Each check also learns the token's scopes up front (`restToken.scopes`, read from that same 403 on an endpoint PATs rarely have) and `figma_status` lists the features a token cannot do: `file_content:read` (closed-file reads, renders), `file_comments:read` / `:write`, `file_versions:read`, `library_content:read` (components/styles of a closed file). A token with a broad legacy scope (`files:read`) is not told it lacks the granular read scopes. The probe runs once per token (again only if it got no answer) and shows in ACTIVITY as `scope_probe` (its 403 is the expected answer, not an error).
- **Never written to disk, logged, or returned to an agent** — `figma_status` carries the state, the handle and a masked preview (`figd_…a1b2`) only.
- **Every REST request is reported** to every plugin window (`rest_event`): it counts in READS / WRITES / ERRORS and shows in ACTIVITY as `[REST] REST · get_nodes (fileKey) · 142ms` or `[REST] REST · 403 Token expired / invalid`.

---

## `figma_read`

```json
{ "op": "<operation name>", "params": { /* op-specific */ } }
```

`op` must be one of the read operations below. `params` is passed through to the plugin; unknown/extra keys are tolerated (schemas are permissive on shape, strict on identity fields like `nodeId`).

#### Reading from a Figma link

Pass `params.url` — the link from Figma's right-click → **Copy link to selection** — instead of a `nodeId`:

```json
{ "op": "get_design_context", "params": { "url": "https://www.figma.com/design/AbC123/My-App?node-id=12-345", "detail": "compact" } }
```

- The node id comes from the link (`12-345` → `12:345`).
- **The file is open in a connected window** (matched by the file name in the link): the read goes through the plugin, as any other read, and the session moves to that window.
- **It is not open** and the MCP server has `FIGMA_TOKEN` (a personal access token in its environment — never paste a token into the chat): the read goes through the REST API and comes back in the plugin's **compact shape** (x/y relative to the parent, colours as hex, defaults dropped, `maxNodes` 3000), not the raw REST JSON. At `full`/`design` it carries the same fields as the plugin path (alignment, wrap, FILL/HUG/ABSOLUTE, min/max, per-side strokes, per-corner radii, typography with units, text `segments`, `mainComponent` with its set, bound variable aliases); still plugin-only: `rotation`, `refs` (REST has no variable names on most plans), and the root's x/y are canvas coordinates. `get_node` reads at `full`, `get_design_context` three levels deep, as on the plugin path. Responses are cached for 60 s; `429` is retried. REST answers `get_document_info`, `get_node`, `get_nodes`, `get_design_context`, `screenshot` and `export_node`; every other op says it needs the plugin.
- Neither: the error says which file the link names and how to open it or set the token.

`figma.exportAssets(link, { dir })` takes a link too: the plugin renders when this call's window is that file, otherwise the REST API does (with `FIGMA_TOKEN`).

### Read operations

| Operation | Required params | Notes |
|---|---|---|
| `get_document_info` | — | Root document metadata. |
| `get_selection` | — | Currently selected node(s) in Figma (shallow — id/name/type). |
| `read_selection` | — (optional `detail`, `depth`, `maxNodes`) | **Deep**-read the current selection in one call — the selection-first editing entry point. Returns `{ count, nodes }`, capped at `maxNodes` (default 3000, shared across the selection; a capped read sets `truncated`). At `detail: "full"`/`"design"` a node with prototype reactions also carries `motion`: `[{ trigger: { type, delay?, timeout? (s) }, actions: [{ type, destinationId, navigation, transition: { type (SMART_ANIMATE, MOVE_IN, DISSOLVE…), duration (s), easing: { type, bezier?: [x1,y1,x2,y2], spring?: { mass, stiffness, damping } }, direction?, matchLayers?, css?: "300ms cubic-bezier(…)" } }] }]` — the same on `get_design_context`, and on `get_design_context` / `get_node` of a **closed file read through REST** (`url` / `fileKey`, detail `full`/`design`): Figma's REST `interactions` give transition durations in ms, converted here, so both paths report seconds. |
| `get_design_context` | — (optional `nodeId`, `detail`, `depth` ≤ 12, `maxNodes` ≤ 20000) | `detail: "sparse" \| "compact" \| "full" \| "design"`. A whole-page read (no `nodeId`) defaults to `sparse` since a page can be huge; a scoped read (with `nodeId`) defaults to `compact` — **pass `detail: "full"` (or `"design"`) to generate code**. Depth-limited traversal. At `design` detail, paints/effects/typography are compacted (solid fills as hex, Figma-default fields omitted, empty arrays dropped). At most `maxNodes` nodes (default 3000, breadth-first); a capped read sets `truncated` and marks the cut nodes `childrenTruncated` (the root alone may show its first children, with `childrenShown`). A scoped read adds `parentLayout` (the auto-layout the node sits in). |
| *(what each detail carries)* | | `sparse`: id, name, type, x/y/w/h. `compact` (also every write's echo): + `rotation`, `visible:false`, `opacity`, auto-layout (`layoutMode`, `itemSpacing`, `padding`, sizing modes, `primaryAxisAlignItems` / `counterAxisAlignItems` / `layoutWrap` / `counterAxisSpacing` when not default), `clipsContent`, text `characters` (120-char preview) and `fontSize`, `fill` = the top-most visible solid as hex (alpha = paint opacity), `childCount`. **`full`** (default of `get_node` / `read_selection`): + `stroke` / `strokeWeight` or per-side `strokeWeights` / `strokeAlign` / `dashPattern`, `cornerRadius` or per-corner `cornerRadii`, `layoutSizingHorizontal/Vertical` (FILL / HUG), `layoutPositioning:"ABSOLUTE"`, `layoutGrow`, min/max width/height, non-default `constraints`, `effects`, `blendMode`, `isMask`, the whole text (to 5000 chars) with `typography` (font, line height, letter spacing, case, decoration, alignment, paragraph spacing, truncation / `maxLines`, hyperlink) and, for text whose style varies, `segments` (style runs: text, font, size, fill, decoration, link); instances get `mainComponent: { id, name, set?, key?, remote? }`; `reactions` / `motion`. **`design`**: + paint arrays (`fills` / `strokes`, gradients, image crop/tile), `styleRefs`, `boundVariables`, `layoutGrids`, component property definitions / variants. `full` / `design` responses carry a `refs` dictionary naming every style id (`styles: { "S:…": "Color/Primary" }`) and variable id (`variables: { "VariableID:…": { name, type, collection, web? } }`) used in the tree, library ones included. |
| `get_node` | `nodeId` (non-empty string; `12:345`, or the `12-345` form from a link) | Single node by id, `full` detail by default, with `parentLayout` and `refs` (see the detail row above). |
| `get_nodes` | `nodeIds` (array, min 1) | Batch node fetch. |
| `search_nodes` | `query`, optional `nodeId`, `types`, `limit` | Search by name/type/text. Default `limit` is `50`; when more matched, the result carries `hasMore`/`totalMatched`. |
| `scan_text_nodes` | — | Enumerate text nodes (e.g. for i18n or QA sweeps). |
| `scan_nodes_by_types` | `types` (optional `nodeId`, `limit`) | Enumerate nodes matching given types. Default `limit` 200; `hasMore` / `totalMatched` say when more matched. |
| `get_styles` | — | Paint/text/effect styles. |
| `get_variables` | — | Variable collections, modes, and variables. |
| `get_components` | — (optional `detail`, `depth`, `includeAnatomy`) | Local components / component sets. Default keeps a compact `id/name/type/key` shape; `detail:"design"` includes properties, variants and text layers. Add `includeAnatomy:true` for bounded subtree anatomy. |
| `get_component` | `componentId` or `nodeId` or `key` | Rich single-component read: component property definitions, variants, text layers, slots, usage hints and anatomy by default. |
| `find_component` | — (optional `query`, `limit`, `scope`, `includeVariants`) | Rank local components and component sets by name (case/separator-insensitive, then prefix, contains, shared words). Each match carries `id`, `key`, `variantOptions`, non-variant `properties` and `page`. No `query` lists them all. Variants are searched as `"<Set>/<Size=sm, State=default>"`. |
| `get_instance_overrides` | `nodeId` (an INSTANCE) | What an instance changed: `mainComponent`, `componentProperties` (name → value), `propertyTypes`, `overrides` (`[{id, fields}]`) and `exposedInstanceIds`. Feed it to `setInstanceOverrides(other, {from})` to copy the look. |
| `a11y_audit` | — (optional `nodeId`, `minTouch` (44), `minFontSize` (11), `maxFindings`) | Accessibility findings per node: text contrast below WCAG AA, tap targets under `minTouch`×`minTouch` (controls are recognised by a tap reaction, or by their layer name — button, tab, toggle, chip, field… — when at most 120 px tall, so a "Tab bar" or "Search results" panel is a container), text below `minFontSize`, and controls with no accessible name (a default layer name, or an icon-only control called just "Button"). Text inside a control is still checked for contrast and size; layers nested in a control are not reported as more tap targets. The background behind text is the nearest earlier sibling that covers it (a card's Rectangle) or else the nearest filled ancestor. Scope: `nodeId`, else the selection, else the page. |
| `audit_design_system` | — (optional `nodeId`, `kinds` (`color`/`text`/`radius`/`spacing`), `includeInstances`, `maxFindings`) | Which fills/strokes, text, corner radii and auto-layout spacing are bound to a token, which literally **equal** one (auto-fixable), which are within a hair of one (`near`), and which are off-system. Returns `compliance` (% bound), `autoFixable`, counts per kind, the most-used off-palette colours (candidates for new tokens) and the findings. Instance internals are skipped by default — fix the main component. |
| `export_component_map` | — (optional `query`, `names`, `limit`, `scope`) | A starting **code ↔ Figma component map** from the file's components: one entry per component (PascalCase code name → Figma name), variant properties as code props with value maps, TEXT/BOOLEAN/INSTANCE_SWAP properties, and the label property as `children`. Also returns matching TypeScript prop interfaces. Save the map in the codebase and edit the names to match your code. Code names are ASCII: accents are dropped ("Nút bấm" → `NutBam`), two values that fold to the same word are kept apart (`nho`, `nho-2`), and a name starting with a digit gets a `_` (`_2FABanner`). |
| `check_component_map` | `map` | Does the map still describe the file? Errors for a missing component, variant, value or property, and for a `fixed` key or value Figma does not have; warnings for Figma values with no code value, Figma properties the map never sets, and a mapped name that several components share (the first in the file is checked). |
| `get_library_component` | `key` | Import a component from a **published shared library** by key and read it richly — the serialization doubles as a reconstruction spec. The import races an internal timeout, with a hint pointing at library publish/permission issues. |
| `get_design_system_kit` | — (same evidence/depth limits as `generate_design_md`) | Structured JSON source: file/pages, rich styles/variables, local and external components, usage, screen summaries, observed patterns and extraction coverage. |
| `screenshot` | optional `nodeId`, `scale` | PNG returned as a real MCP **image block** the model can see (not a base64 text dump), so it counts as image tokens, not thousands of text tokens. `scale` defaults to `0.6` — tuned for cheap verification renders, not pixel-perfect export. The scale is lowered so the longest side stays within 4096px (a warning says so) — a whole-page capture of a large canvas no longer runs out of memory. |
| `export_node` | `nodeId` | Export as PNG/SVG/JPG/PDF (format passed in params). PNG/JPG come back as an image (longest side capped at 8192 px — use `figma.exportAssets` for bigger files); SVG comes back as the markup itself (`svg`), ready to inline. |
| `get_fonts` | `{ families }` or `{ query }` | `families`: availability + styles for each named family — use before assuming a font will render. `query`: installed families whose name contains it (case/space-insensitive, up to 50, with `totalMatched`). No params: every installed family (~1,600 names — prefer `query`). |
| `export_tokens` | — (optional `format`, `collection`, `mode`) | Export Figma Variables as design tokens: `format: "dtcg"` (default) \| `"css"` \| `"tailwind"`. The write-side twin is `import_tokens` (two-way tokens). |
| `layout_audit` | `nodeId` | **The structured verify tool** — see below. |
| `design_fingerprint` | — | A hash of the file's design system, for checking whether a cached `design-kit.md` is still valid: compare it to the `<!-- dsfp:… -->` in the file. |
| `get_annotations` | — (optional `nodeId`) | Dev Mode annotations in a subtree (default: the current page): `{ count, nodes: [{ nodeId, name, type, annotations: [{ label \| labelMarkdown, properties?, category? }] }], categories }`. Category ids are resolved to their labels. Works in Dev Mode. |
| `find_usages` | `{ variable \| style \| component }` (a name or id; optional `limit`, 200) | Who depends on it, before you change or delete it: `{ layers, usages, byPage, nodes: [{ nodeId, name, type, page, fields }] }`. Variables: field and paint bindings across every page. Styles: local by name, a library style by its `S:` id. Components: instances of the component, or of every variant of a set. |
| `get_slides` | — | **Figma Slides only.** The deck's slide grid: `{ rows: [[{ id, name, row, col, skipped?, childCount }]], slideCount }`. Draw on a slide with `create({ parentId: <slide id> })`; add one with `figma.createSlide({ name, row?, col?, fill? })`. Refuses with a next step in Design/FigJam. |
| `get_comments` | `url` or `fileKey` (else the open window's file) | **REST, needs the token** (plugin panel → REST Token, or `FIGMA_TOKEN`). Comment threads, newest first: `{ threads: [{ id, message, author, createdAt, resolvedAt?, nodeId?, replies }], total, returned }`. All threads of the file by default — a copied link nearly always carries a `node-id` (the page or the selection), so it is NOT used as a filter: it comes back as `linkNodeId` with a hint. Pass `nodeId` to keep only the threads pinned to a node (the result then says `nodeFilter`). `unresolved: true`, `limit` (50). Never served from the read cache. Reply or post with `figma.postComment(...)` in `figma_write`. |
| `get_versions` | `url` or `fileKey` (else the open window's file) | **REST, needs the token.** Version history: `{ versions: [{ id, label?, description?, createdAt, author }], hasMore }`. `limit` (30), `namedOnly: true` for labelled versions only. |
| `search_design_index` | `query` (optional `kinds`: `component`/`style`/`variable`, `file`, `limit` (30)) | **Local, server-answered.** Searches every file whose components / styles / variables this machine has read — through the plugin or REST — kept as metadata in `.figma-cache/` (or `$FIGMA_CACHE_DIR`; `FIGMA_CACHE=off` disables it). Hits carry `fileKey`, `fileName`, `id`, `key`, so the result can be read or instantiated. Accent-insensitive (`nut bam` finds "Nút bấm"). |
| `index_design_file` | — or `url` / `fileKey` | Index one file now: with a link, a CLOSED file through REST (components, component sets, styles); without, the open window via `get_design_system_kit`. `get_components` / `get_styles` / `get_variables` / `get_design_system_kit` / `find_component` reads are indexed automatically. A full list (unfiltered `get_components`, `get_styles`, …) replaces what was indexed for that file; anything less — a search (`find_component`), a capped read (`maxComponents`, `hasMore`), a REST kit with a sub-read that failed — only adds. Items are matched by node id, so a rename does not leave the old name behind; components of other libraries (`remote`) are not counted as the file's; two files that share a name stay two entries. A closed file read with `generate_design_md` through REST is indexed too. Writes from several MCP processes take a lock file (best effort: the index is a cache). It holds the writer's pid, written whole and then hard-linked into place (an exclusive create where the disk has no hard links — there a just-created lock is briefly empty, so the 3 s no-pid rule can misfire on a share with a skewed clock); a dead writer's lock is broken at once, as is one carrying this process's own pid that it does not hold (a crashed predecessor with the same pid, e.g. pid 1 in a container); one naming no pid after 3 s, a live writer's only after 30 s; a lock broken by mistake is put back (link, else rename); a lock is released only while it still carries our pid and, where inode numbers are reliable, our inode. A cache folder shared by several machines is not covered (pids are per machine). The index is a cache: if the lock cannot be had within 5 s — or cannot be created at all, e.g. a read-only folder — the write goes ahead without it rather than stall the read that triggered it. Names in any script are words (`ボタン`, `Кнопка`; accents and `đ` folded). |

### `layout_audit(nodeId)` — the structured verify tool

Walks the subtree rooted at `nodeId` and returns, per node:

```jsonc
{
  "id": "12:34",
  "name": "Card",
  "declared": { "x": 0, "y": 0, "w": 320, "h": 200 },
  "rendered": { /* absoluteBoundingBox */ },
  "overflowsParent": false,
  "clippedBy": null,          // parentId, or null
  "textTruncated": false,
  "zIndexWarnings": [],
  "styleWarnings": []         // non-blocking padding/radius/contrast hints
}
```

Plus a top-level `summary: { issues: [...], styleHints: [...] }`.

**Token-frugal by default**: only records that carry a finding are returned — a clean subtree comes back as just the summary plus `nodeCount`/`reportedCount` (a clean 22-node audit is a few hundred tokens instead of ~2.7k). Pass `verbose: true` for the full per-node dump.

**Use this after every non-trivial draw**, instead of eyeballing a screenshot. Screenshots remain useful for a final human-facing review, but `layout_audit` is the objective, data-driven check that layout is actually correct — overflow, clipping, and text truncation are structural facts, not visual judgment calls.

## `figma_write`

```json
{ "code": "<JavaScript>", "sessionId": "optional-string" }
```

Executes `code` in a Node `vm` sandbox with these globals available:

- `figma` — the proxy API (full reference below).
- `state` — a plain object persisted across calls **within the same session** (see [Session state](#session-state)).
- `console` — captured; output comes back in the tool result's `logs`.
- Standard JS globals.

**Banned:** `require`, `process`, `fetch`, `setTimeout`, `eval`. Everything else — including modern syntax — is allowed: optional chaining (`?.`), nullish coalescing (`??`), spread, `async`/`await`, destructuring. There are no artificial ES-version restrictions; Node's `vm` module supports the full modern grammar, so nothing needs banning there.

Every `figma.*` method returns a `Promise` (one bridge round-trip to the plugin), except `figma.batch(ops)`, which ships all operations in one round-trip with chunked streaming (see below).

Return a value from `code` to receive it as `result`. The tool's response shape is `{ ok, result, logs, warnings }`.

### The `figma.*` proxy API

#### Creation & mutation

| Method | Signature | Notes |
|---|---|---|
| `create` | `create(spec)` | `spec.type` is `FRAME`/`TEXT`/`RECTANGLE`/etc, plus `parentId`, size, `fills`, and layout helpers (`inset`, `align`, `insertAt`, `wrap`). FRAME/COMPONENT without `fill`/`fills` defaults to transparent. A node placed on the page that would overlap existing work is moved down clear of it (one `figma_write` call moves as a group); `allowOverlap: true` opts out. Padding supports uniform/object/flat-side spellings; radius supports `cornerRadius`, `borderRadius`, `radius`, and per-corner fields. Returns the created node (with `id`). |
| `modify` | `modify(nodeId, props)` | Patch properties on an existing node. |
| `delete` (alias `del`) | `delete(nodeId, { force })` | Remove a node. A COMPONENT / COMPONENT_SET with instances needs `force: true`; the instances stay and can *Restore component* (`instancesLeft` in the result), and removing a set's last variant removes the set (`componentSetDeleted`). Pages go through `deletePage`. |
| `clone` | `clone(nodeId, { parentId, insertAt })` | Returns `{ id, childMap }` — `childMap` maps **original** child ids to **cloned** child ids, so you can edit the right descendant of the clone without name-based search. |
| `move` | `move(nodeId, { x, y, parentId, insertAt, keepPosition })` | Reposition and/or reparent. `x`/`y` are in the (new) parent's coordinates; a reparent without them keeps the local x/y. `keepPosition: true` keeps the node where it is on the canvas instead (ignored, with a warning, under an auto-layout parent or when `x`/`y` are given). |
| `resize` | `resize(nodeId, { w, h })` | Size variable binds (width/height/min/max) that Figma drops on resize are re-applied; the axis you set explicitly keeps your literal, with a warning that its bind is gone. `modify` does the same. |
| `group` | `group(nodeIds)` | |
| `ungroup` | `ungroup(nodeId)` | |
| `flatten` | `flatten(nodeId)` | |
| `batch` | `batch(ops, {resultDetail?})` | `ops: [{ op, params }, ...]`. `resultDetail: "ids"` trims each successful item's result to just its node id. See [Batch streaming](#batch-streaming). |

Drawing primitives beyond the basic shapes, all settable in the same `create` call:

| Spec field | Applies to | Effect |
|---|---|---|
| `points: [[x,y], …]` (or `[{x,y}, …]`) | `VECTOR` | A polyline in **parent** coordinates — the plugin normalizes it into a node-local path plus an x/y offset, so you never juggle two coordinate systems. `closed: true` closes and fills it (an arrow head). Raw `vectorPaths` still work for curves. |
| `pointCount` | `POLYGON`, `STAR` | `4` is a diamond, `3` a triangle. `STAR` also takes `innerRadius`. |
| `strokeCap`, `strokeJoin`, `strokeAlign`, `dashPattern` | any stroked node | Real dashes and arrow caps at create time — no follow-up `modify`. |
| `rotation` | any node | Applied **after** x/y and resize, so one `create` is enough (it used to need a second round-trip). |
| `w` on a `LINE` | `LINE` | A `LINE` now honours the width you ask for instead of keeping Figma's native 100px. |
| `clipsContent` | `FRAME`, `COMPONENT` | Also honoured by `modify`. It used to be read nowhere, so every frame kept Figma's clipping default and content meant to overhang (a badge, a shadow) was cut off. |

#### Components & instances

Components are named by **name** as readily as by id (`"Button"`, `"Button/Size=sm, State=default"`, `"12:34"`), or `{ key }` for a published library component. Names match exactly, ignoring case and separators; a near miss is an error listing the closest names, never a guess.

| Method | Signature | Notes |
|---|---|---|
| `findComponent` | `findComponent(query, { limit?, scope?, includeVariants? })` | Same as the `find_component` read op. |
| `findOrCreateComponent` | `findOrCreateComponent(name, spec?)` | Reuse a component by exact name, otherwise create one from a `create` spec (`type` is forced to `COMPONENT`). Returns `{ id, created }` — idempotent, safe to call on every run. |
| `componentize` | `componentize(nodeId, { name?, description?, replaceCopies?, scope?, maxCopies? })` | Turn an existing frame/group into a component in place. `replaceCopies: true` swaps every structurally identical copy on the page (`scope: "parent"` for siblings only) for an instance at the same spot, size and layout role, carrying each copy's text across. Returns `{ id, replaced: [{ oldId, newId }] }`. |
| `createVariants` | `createVariants({ name, variants: [{ props, spec } \| { props, componentId }], componentIds?, parentId?, rowsBy?, columnsBy?, gap?, padding? })` | Build each variant (named `Size=sm, State=default` from `props`) and combine them into a COMPONENT_SET, laid out in a grid: rows by `rowsBy` (default: first property), columns by the rest. Gets Figma's dashed-purple set outline unless `setStyle: false`. |
| `arrangeComponentSet` | `arrangeComponentSet(setId, { rowsBy?, columnsBy?, gap?, padding? })` | Re-tidy a set's variants into the grid and resize the set to fit. |
| `setComponentDescription` | `setComponentDescription(id, description, { link? })` | Description plus one documentation link. |
| `addComponentProperty` | `addComponentProperty(id, { name, type, defaultValue, preferredValues?, bind? })` | `type`: `BOOLEAN` / `TEXT` / `INSTANCE_SWAP` / `VARIANT`. `bind` (a layer name, `"A/B"` path, id, or `{ target, field }`, or a list of them) wires the property to layers — on a set, to the same-named layer **in every variant**. Default field: BOOLEAN→`visible`, TEXT→`characters`, INSTANCE_SWAP→`mainComponent`. Only the component's own layers are searched — a nested instance can be bound, the layers inside it cannot. If a layer refuses the binding, the property is removed again and the call fails (never half-done). Returns the real `key` (`"Label#12:3"`). A variant's properties live on its set; passing a variant redirects there with a warning. |
| `editComponentProperty` | `editComponentProperty(id, property, { name?, defaultValue?, preferredValues?, bind? })` | `property` is the name without the `#…` suffix, or the full key. |
| `deleteComponentProperty` | `deleteComponentProperty(id, property)` | BOOLEAN / TEXT / INSTANCE_SWAP only — VARIANT properties are the variants themselves. |
| `instantiate` (alias `createInstance`) | `instantiate(component, { variant?, properties?, overrides?, parentId?, insertAt?, x?, y?, width?, height?, instanceName? })` | Instance of a component or set. `variant: { Size: "lg" }` picks a variant; a partial request keeps the default variant's other values. `properties` set TEXT/BOOLEAN/INSTANCE_SWAP/VARIANT values by plain name. `overrides` as in `setInstanceOverrides`. Placed on the page it keeps clear of existing work, like `create`. |
| `setInstanceProperties` (alias `setProperties`) | `setInstanceProperties(instanceId, { Label: "Save", "Show icon": false, Size: "lg", Icon: "Icon/Check" })` | Names without the `#…` suffix, case-insensitive. VARIANT values apply first (switching variant re-reads the instance), then the rest. INSTANCE_SWAP takes a component name or id. Unknown names fail with the list of real ones. |
| `setInstanceOverrides` | `setInstanceOverrides(instanceId, [{ target, props }])` or `(instanceId, { from, overrides?, properties? })` | Edit layers **inside** an instance with `modify` props (`characters`, `fill`, `visible`, …); `target` is a layer name, `"A/B"` path or id. `from: otherInstanceId` copies that instance's properties and directly overridden fields. |
| `swapComponent` | `swapComponent(instanceId, component, { variant? })` | Point an instance at another component; Figma keeps the overrides it can. `component` may also be `{ key }` for a published library component (as may `instantiate`'s: `instantiate({ key }, { parentId, variant })`). |
| `exposeNestedInstance` | `exposeNestedInstance(nestedInstanceId, { expose? })` | Surface a nested instance's properties on the component that contains it. |
| `detachInstance` | `detachInstance(instanceId)` | Instance → plain frame. Returns the frame's `{ id }`. |
| `resetInstanceOverrides` | `resetInstanceOverrides(instanceId, { keepProperties? })` | Back to the main component's values: clears overrides AND puts TEXT/BOOLEAN/INSTANCE_SWAP property values back to their defaults (Figma's own reset leaves those). The variant is kept. `keepProperties: true` clears overrides only. |

```js
const btn = await figma.createVariants({
  name: "Button",
  variants: ["primary", "secondary"].flatMap((tone) => ["sm", "lg"].map((size) => ({
    props: { Tone: tone, Size: size },
    spec: { layoutMode: "HORIZONTAL", padding: size === "sm" ? 8 : 14, fill: tone === "primary" ? "#2563eb" : "#e5e7eb",
            children: [{ type: "TEXT", name: "Label", characters: "Button", fill: tone === "primary" ? "#ffffff" : "#111827" }] },
  }))),
});
await figma.addComponentProperty(btn.id, { name: "Label", type: "TEXT", defaultValue: "Button", bind: "Label" });
const save = await figma.instantiate("Button", { variant: { Size: "lg" }, properties: { Label: "Save" }, parentId: state.formId });
```

#### Quality audits

| Method | Signature | Notes |
|---|---|---|
| `a11yAudit` | `a11yAudit(nodeId?, { minTouch?, minFontSize? })` | Same as the `a11y_audit` read op. |
| `auditDesignSystem` | `auditDesignSystem(nodeId?, { kinds?, includeInstances? })` | Same as the `audit_design_system` read op. |
| `applyDesignSystem` | `applyDesignSystem(nodeId?, { kinds?, dryRun?, includeNear?, includeInstances? })` | Bind every literal value that **equals** a token: colours → color variables (per paint, other paints untouched), text → the text style with the same family/style/size **and** line height, letter spacing, case and decoration (a style that matches only the font would reflow the text, so it is `near`), radius → a radius number variable (all four corners), spacing → a spacing number variable. `dryRun: true` lists the changes without making them; `includeNear` also binds colours within 3/255 per channel and font-only text style matches. Returns `planned`, `applied` per kind and any `failed`. |
| `responsiveAudit` | `responsiveAudit(nodeId, { sizes?, presets?, keep? })` | Clone the screen, resize the clone to each viewport (presets: `iphone-se`, `iphone`, `iphone-max`, `iphone-landscape`, `ipad`, `ipad-landscape`, `android`, `tablet`, `laptop`, `desktop`; or `sizes: [375, { width: 834, height: 1194 }]`), run `layout_audit` on it, and remove the clone. The copy is moved to the page first, so a screen inside an auto-layout parent never pushes its siblings around; a component (or variant) is audited through an instance, so its set never gains a variant. Issues name the ORIGINAL node ids. Default viewports follow the frame's width. `keep: true` leaves the copies beside the screen. A frame without auto-layout gets a note: its children only follow constraints. |

#### Code ↔ Figma component map

The map is JSON that lives in your codebase (e.g. `figma.components.json`):

```json
{
  "version": 1,
  "components": {
    "Button": {
      "figma": "Button",
      "props": {
        "tone": { "figma": "Tone", "type": "VARIANT", "values": { "primary": "Primary", "secondary": "Secondary" } },
        "size": { "figma": "Size", "type": "VARIANT", "values": { "sm": "Small", "lg": "Large" } },
        "showIcon": { "figma": "Show icon", "type": "BOOLEAN" }
      },
      "children": "Label",
      "fixed": { "State": "Default" }
    }
  }
}
```

| Method | Signature | Notes |
|---|---|---|
| `exportComponentMap` | `exportComponentMap(query? \| names[], { limit? })` | Same as the `export_component_map` read op. |
| `checkComponentMap` | `checkComponentMap(map)` | Same as the `check_component_map` read op. |
| `useComponentMap` | `useComponentMap(map)` | Keep the map for this session (stored in `state.componentMap`). |
| `render` | `render(codeName, codeProps, { map?, parentId?, x?, y?, … })` | Translate code props through the map and `instantiate` the Figma component: `render("Button", { tone: "primary", size: "lg", children: "Save" }, { parentId })`. Props the map does not know come back as a warning, never guessed. |

#### Edit-in-place (modify existing designs)

These package write/modify logic that has no single-property equivalent — the core of the "select something on the canvas and change it" workflow.

| Method | Signature | Notes |
|---|---|---|
| `readSelection` | `readSelection({ detail, depth })` | Deep-read whatever the user has selected in one call — the entry point for selection-first editing. Returns `{ count, nodes }`. |
| `setSelectionColors` | `setSelectionColors(nodeId?, { from?, to, includeStrokes? })` | Recursively recolor SOLID fills (and strokes unless disabled) across a subtree. If `from` (hex) is given, only that color is replaced. Returns `{ changed }`. Great for recoloring an existing icon/illustration. |
| `setGradient` | `setGradient(nodeId, { type, stops, transform?, target? })` | `type` is `LINEAR`/`RADIAL`/`ANGULAR`/`DIAMOND`; `stops: [{ position: 0..1, color, opacity? }]`. `transform` defaults to the identity matrix `[[1,0,0],[0,1,0]]` so you rarely need it. `target` is `fills` (default) or `strokes`. |
| `setEffects` | `setEffects(nodeId, effects)` | `effects: [{ type: "DROP_SHADOW"\|"INNER_SHADOW"\|"LAYER_BLUR"\|"BACKGROUND_BLUR", color?, offset?, radius, spread?, visible?, blendMode? }]`. Packages the shadow shape agents commonly get wrong. |

`setText(nodeId, content)` is mixed-font-safe: on a text node with multiple fonts it loads every range's font before writing, so it won't crash on `figma.mixed`, and reports any font fallback that was applied.

```js
const card = await figma.create({
  type: "FRAME", name: "Card", parentId: state.rootId,
  width: 320, height: 200, layoutMode: "VERTICAL",
});
```

#### Design-system extraction

Use these before creating UI from an existing Figma file:

```json
{ "op": "generate_design_md", "params": { "depth": 3, "includeAnatomy": true, "includeScreens": true } }
```

The result is `{ "markdown": "...", "extraction": {...} }`. Save that markdown as `design.md` in the
codebase when the agent needs a durable implementation spec. For automation,
call `get_design_system_kit` or pass `includeJson:true`; both expose the source
material as structured JSON. Pass `includeAnatomy:true` when the agent needs component
subtrees; when set on `generate_design_md`, the markdown also includes a
depth-limited Anatomy list for each component. For one component, call
`get_component` with a component id from `get_components`.

`generate_design_md` is deliberately evidence-grounded rather than brand-template
driven. It reports its extraction scope and limits, distinguishes direct Figma
facts from observed frequency patterns, includes screen composition summaries,
and leaves UX intent/breakpoints unknown unless the file supports them. Component
entries include node id, key, set/default/variant ids, observed usage and a ready
`maxScreens`, `maxInstances` or `maxOutputChars`; limits omit whole sections so
tables and code fences remain valid.

Screen and component-usage evidence are enabled by default and bounded to 80
screen roots and 2,000 instances. Set `includeScreens:false` or
`includeComponentUsage:false` for a catalog-only fast path; raise `maxScreens`
or `maxInstances` when the extraction report says relevant evidence was omitted.

#### Tokens & variables

| Method | Signature | Notes |
|---|---|---|
| `setupTokens` | `setupTokens(tokensJson)` | DTCG-ish `{ colors, numbers, strings }` → Figma Variables. Optional `scopes: { colors?, numbers?, strings? }` (per type; `[]` hides primitives from every picker) and one `codeSyntax` template for every token (`{ WEB: "var(--{kebab})" }`). **Idempotent** — re-running with the same names updates values instead of duplicating. Result is stored in `state.tokens`. Sets values for **all modes** explicitly (fixes a light/dark bug present in earlier tools where only the current mode was set). |
| `applyVariable` | `applyVariable(nodeId, field, tokenName)` | Bind a node field (e.g. `"fills"`, `"cornerRadius"`) to a token by name. |
| `createVariable` | `createVariable({ name, value \| valuesByMode, type?, collection?, scopes?, codeSyntax? })` | Create one variable. A single `value` is written to **all modes** explicitly; `valuesByMode` sets per-mode values. `scopes` picks where it appears in Figma's pickers (checked against the type before anything is written); `codeSyntax: { WEB, ANDROID, iOS }` is what Dev Mode prints, with `{name}` `{kebab}` `{camel}` `{snake}` filled from the variable name. |
| `updateVariable` | `updateVariable({ variable, value \| valuesByMode, description?, scopes?, codeSyntax? })` | Update by name or id (`variable` / `name` / `variableId` all accepted). `codeSyntax: { WEB: null }` removes a platform. |
| `setVariableMode` | `setVariableMode(nodeId, collection, mode)` | Pin a frame, section, component, instance or page to one mode of a local collection (both by name or id), e.g. show a screen in Dark. `mode: null` clears the pin. |
| `setAnnotations` | `setAnnotations(nodeId, annotations, { append? })` | Dev Mode annotations on a layer. Each is a string (label) or `{ label \| labelMarkdown, properties?: ["width", "fills"…], category? }`. Replaces the layer's annotations (`[]` clears) unless `append: true`. A category label that does not exist is created (`categoryColor`, default blue) and reported. The one write that also works in Dev Mode. |
| `renameVariable` | `renameVariable({ variable, newName })` | Bindings follow the variable id — nothing rebinds. |
| `deleteVariable` | `deleteVariable({ variable, replaceWith?, force? })` | **Replace-gated**: scans document usages first; with `replaceWith` it rebinds them before removal, without it a used variable is refused unless `force: true`. |
| `exportTokens` | `exportTokens({ format?, collection?, mode? })` | Variables → `"dtcg"` (default) \| `"css"` \| `"tailwind"`. Pure serialization (`shared/token-format.ts`). |
| `importTokens` | `importTokens({ tokens \| dtcg \| modes })` | DTCG tree (or `{ modes: { light: tree, dark: tree } }`) → Figma Variables — the two-way twin of `exportTokens`. The multi-mode form needs a plan that allows more than one mode; a single `{ tokens, mode }` works anywhere. |

```js
await figma.setupTokens({
  colors: { primary: "#2563EB", surface: { light: "#FFFFFF", dark: "#0B0B0F" } },
  numbers: { "radius-md": 8 },
});
await figma.applyVariable(card.id, "fills", "surface");
```

After `setupTokens`, the session token map is available at `state.tokens` (name → value). Prefer `applyVariable` over re-writing a hex you already tokenized, so a single token edit re-themes everything.

**Modes are capped by the file's plan.** A variable collection is a table — one row per token, one **column** per mode — and a node binds to the row, which is what lets one setting re-theme a whole screen. Figma limits the columns by pricing tier: a Starter file gets **one**, so a per-mode value (`{ light, dark }`) is not available there at all; the paid tiers allow several, and the number has changed over time.

Every collection already owns its first column, so asking for one mode never spends one — `setupTokens`, `createVariable` and `importTokens` claim Figma's untouched `Mode 1` by renaming it, and only a genuine *second* mode can be refused. A mode **you** named is never renamed out from under you. When the cap is hit the call raises [`PLAN_LIMIT`](#error-codes) naming the limit Figma itself reported and the modes that already exist, so the fix is to send fewer:

```js
// Works on any plan — one value per token.
await figma.setupTokens({ colors: { surface: "#FFFFFF" } });

// Needs a plan with two or more modes.
await figma.setupTokens({ colors: { surface: { light: "#FFFFFF", dark: "#0B0B0F" } } });
```

#### Prototyping

| Method | Signature | Notes |
|---|---|---|
| `setReactions` | `setReactions(nodeId, reactions)` | **Replaces** a node's prototype reactions (it is not additive). Trigger/action enums and destination existence are validated plugin-side, which throws `INVALID_PARAMS` with a precise hint rather than writing a broken prototype. |

#### Text & assets

| Method | Signature | Notes |
|---|---|---|
| `setText` | `setText(nodeId, content)` | Update a text node's characters. |
| `searchIcons` | `searchIcons(query)` | Resolves candidate canonical names across icon libraries via a cross-library alias map. **Never fetches an SVG** — cheap, use it to pick before paying for a `loadIcon` call. |
| `loadIcon` | `loadIcon(name, { library, size, color, parentId, x?, y?, inset?, align?, insertAt? })` | Fetches the SVG server-side (from unpkg, 15 s timeout), caches it on disk, and hands it to the plugin to draw as vector nodes; the placement options are the same as `create`'s. Libraries: `lucide` (default), `ionicons`, `tabler`, `bootstrap-icons`. |
| `loadImage` | `loadImage({ filePath } \| { imageUrl } \| urlOrBase64, { parentId?, x?, y?, w?, h?, name?, scaleMode?, inset?, allowOverlap? })` | Load an image onto the canvas **without base64 in the agent's context**: `filePath` (absolute, `~/…` or `file://`) is read by the server — PNG, JPEG or GIF only, checked by the file's first bytes (anything else, a `.env` say, is refused without quoting it), ≤ 32 MB; `imageUrl` (public https) is fetched by the server; a plain path passed positionally (`loadImage("/Users/me/a.png")`, `"~/a.png"` — base64 never holds `.` or `~`, so a JPEG's `/9j/…` base64 is not mistaken for one) and a data: URI / raw base64 still work. A file the server may not open (permissions, macOS privacy protection) gets a clear error with the fix. Exactly one source per call; works as a `load_image` item in `figma.batch` too. `name` defaults to the file name. Dropped on a page or section with no `parentId`, it keeps clear of what is there (like `create`; `allowOverlap: true` opts out). |
| `exportAssets` | `exportAssets(targets, { dir, formats?, scales?, scaleNaming?, kebab?, folders?, overwrite?, source?, fileKey? })` | Render many nodes and **write them into a folder of your codebase**; the result is only paths and sizes, so the image bytes never enter the agent's context. `targets`: ids, `"selection"`, or `{ childrenOf: frameId }` (its visible children — an icons frame). `dir` must be ABSOLUTE (the server's working directory is not your project). `formats`: `PNG` (default) / `JPG` / `SVG` / `PDF`. `scales` (raster only, ≤ 4): `[1, 2, 3]`, named `name@2x.png` (`scaleNaming: "ios"`, default), `drawable-xhdpi/name.png` (`"android"`) or `name-2x.png` (`"web"`). File names come from layer names (`"Icon/Arrow Left"` → `icon-arrow-left`; `folders: true` keeps `icon/arrow-left`); clashes get `-2`. Existing files are skipped unless `overwrite: true`. Rendering is done by the plugin (`exportAsync`): local, no API rate limit. With no window connected, `{ fileKey }` plus `FIGMA_TOKEN` on the server exports through the REST API instead (`/v1/images`, batched, `429` retried). Limits: 1000 files / 500 MB per call. |

```js
const candidates = await figma.searchIcons("visibility"); // → [{ name: "eye", alias: "visibility", libraries: [...] }]
await figma.loadIcon("visibility", { library: "lucide", size: 24, color: "#F5F5F7", parentId: btn.id });

// Every icon in the "Icons" frame as SVG, and the illustrations at 1x/2x/3x for iOS:
await figma.exportAssets({ childrenOf: iconsFrameId }, { dir: "/Users/me/app/src/assets/icons", formats: ["SVG"] });
await figma.exportAssets(["12:3", "12:9"], { dir: "/Users/me/app/ios/Assets", formats: ["PNG"], scales: [1, 2, 3] });
```

Common aliases: `visibility → eye`, `delete → trash`, `done`/`checkmark → check`, `close`/`cancel → x`, `add → plus`, `edit → pencil`, `settings → gear`, `more → more-horizontal`, `back → arrow-left`, `logout → log-out`, and roughly 40 more. Unknown names pass through unchanged. A miss throws `NODE_NOT_FOUND` with a hint to retry `searchIcons` or try a different `library`.

The "bridge is localhost-only" guarantee is about the Figma WebSocket connection specifically — icon (and image) fetching is an intentional, cached, allowed external call made by the **server**, not the plugin.

#### Reads (also usable from `figma_write` code)

`getNodeById(id)` / `getNode(id)`, `getNodes(ids)`, `getChildren(id)`, `getSelection()`, `readSelection({ detail, depth, maxNodes })`, `getDocumentInfo()`, `getDesignContext({ detail })`, `searchNodes({ query })`, `scanTextNodes()`, `scanNodesByTypes({ types })`, `getStyles()`, `getVariables()`, `getComponents()`, `getComponent({ componentId })`, `getLibraryComponent(key)`, `getDesignSystemKit()`, `generateDesignMd()`, `exportTokens({ format })`, `getFonts(families)`, `screenshot({ nodeId, scale })`, `exportNode({ nodeId, format })`, `layoutAudit(nodeId)`, `listChannels()`.

These mirror the `figma_read` operations one-to-one, so you can read and write in the same `figma_write` call without a separate round-trip through `figma_read`.

#### Misc

| Method | Signature | Notes |
|---|---|---|
| `currentPage` | `currentPage()` | |
| `createPage` | `createPage(name)` | Preflights the plan's page limit. On failure it does **not** throw mid-flow — it returns `{ fallback: "current-page", reason }` so a script can continue on the current page instead of crashing partway through. |
| `deletePage` | `deletePage(idOrName, { force? })` | Refuses the only page; switches away first if it is the current page. A page that still has layers throws `CONFIRM_REQUIRED` naming them — `force: true` after the user agrees. |
| `deleteStyle` | `deleteStyle(nameOrId, { type?, replaceWith?, force? })` | Local PAINT/TEXT/EFFECT/GRID style. **Replace-gated** like `deleteVariable`: a used style is refused with the layer count; `replaceWith` (same type) moves those layers first, text ranges included; `force` unlinks them. Library styles are read-only. |
| `deleteUnusedStyles` | `deleteUnusedStyles({ types?, keep?, confirm? })` | **Two calls, always.** Without `confirm` it deletes nothing and returns `{ wouldDelete, inUse, kept, confirmToken, caveat }`. Show the list to the user and ask; only after an explicit yes call again with the same filters and `confirm: confirmToken`. If the file changed in between the token is stale (`CONFIRM_REQUIRED`) and nothing is deleted. Scans this file only. |
| `setCurrentPage` | `setCurrentPage(pageIdOrOptions)` | Switches the visible Figma page by id, or by a unique exact name via `{name}`. Prefer page ids from `getDocumentInfo()` when names repeat. |
| `zoomToFit` | `zoomToFit(nodeId)` | |
| `overlay` | `overlay(spec)` | `spec: { color, opacity, parentId, insertAt? }`. Creates a **RECTANGLE** sized to the parent at the correct layer — never a semi-transparent FRAME, which would dim its entire subtree. |

```js
await figma.overlay({ parentId: screen.id, color: "#000000", opacity: 0.5, insertAt: "top" });
```

#### REST: comments, versions (token from the plugin panel or `FIGMA_TOKEN`)

| Method | Signature | Notes |
|---|---|---|
| `getComments` | `getComments({ url?, fileKey?, nodeId?, unresolved?, limit? })` | Same as `figma_read get_comments`. The file defaults to the window this call runs in. |
| `postComment` | `postComment({ url?, fileKey?, message, nodeId?, x?, y?, replyTo? })` | Start a thread pinned to `nodeId` (at `x`,`y` inside it) or reply to `replyTo`. The token needs the `file_comments:write` scope; a 403 says so. Everyone on the file sees it — post only when the user asked. |
| `getVersions` | `getVersions({ url?, fileKey?, limit?, namedOnly? })` | Same as `figma_read get_versions`. |

#### Slides

| Method | Signature | Notes |
|---|---|---|
| `createSlide` | `createSlide({ name?, row?, col?, fill?, focus? })` | Figma Slides only. Returns `{ id, name, width, height }`; draw into it with `create({ parentId: id, ... })`. `figma_read get_slides` lists the grid. |

#### Code Connect, html → Figma, BYOK generation

**Which generator an agent should use.** The Plugin API has no Figma AI, so this plugin cannot spend the user's Figma AI credits. `figma_docs(section="api")` tells the agent, in order: (1) vector icons and illustrations — write the SVG itself and `create({ type: "ICON", svg })`, no key and nothing billed beyond the chat (`generateSvg` is for clients that are not Claude); (2) raster images when the user's client also has the official Figma MCP connector on a paid seat — its image tool bills Figma AI credits: generate into a reused scratch file of the connector, get the asset URL with its asset-download tool, then `loadImage({ imageUrl }, { parentId, x, y, w, h, name })` here (several images in one `figma_write` loop); (3) otherwise (Figma Starter, no connector, or the connector refused — e.g. out of credits) `generateImage` with the user's own key. The plugin cannot see the credit balance: the switch to (3) happens when the connector returns an error. An image already on disk goes in with `loadImage({ filePath })`, not a local web server. With no key the agent says so and offers (1) or (2); it never asks for a key in chat.

| Method | Signature | Notes |
|---|---|---|
| `exportCodeConnect` | `exportCodeConnect({ dir, importFrom?, importPaths?, map?, url?, fileKey?, overwrite? })` | Writes one Code Connect file `<Component>.figma.tsx` per mapped component — `figma.connect(Button, "<node url>", { props: { size: figma.enum("Size", { "Small": "sm" }) }, example })` — from the component map (`map`, else the session's `useComponentMap`, else `exportComponentMap()`). URLs point at the component SET. `dir` must be absolute; existing files are kept (`skipped`) unless `overwrite: true`; components not found in the file come back in `missing`. Map keys must be JSX component names — an uppercase first letter, letters/digits/`_`/`$`, no reserved word or Windows device name (an uppercase letter, `_` or `$` first: `Button`, `_Private` — not `button`, `ui/Button`, `my-button` or `CON`), otherwise skipped and listed in `invalid` (a name can never inject code or write outside `dir`); two names whose files would be one on a case-insensitive disk (`Button` / `BUTTON`) — only among those that produce a file — the later one is skipped and described in `collisions` (one line per clash, naming both, e.g. `BUTTON (same file as Button on macOS/Windows)`). A file already on disk is replaced only with `overwrite: true`, and that check is by exact name. |
| `readCodeConnect` | `readCodeConnect({ dir } \| { sources: [string] }, use?)` | Finds `*.figma.{tsx,ts,jsx,js}` under `dir` (skips `node_modules` and dot-folders, 500 max), parses `figma.connect` calls and rebuilds a component map (Figma names read from the nodes). `use: true` makes it the session's map for `render()`. Reads string literals quote-aware (values with `'`, `,` or `:` survive), `node-id`s as `1-2`, `1:2` or `1%3A2` on design/file/proto/board URLs, ignores connections inside comments or strings, merges several connections of one component (enum values included), reports one code name connected to two different Figma components in `conflicts`, and lists every form it cannot use (the URL-first HTML form, `figma.className`, …) in `skipped`. With `use: true` an empty result leaves the session's map alone. |
| `htmlToFigma` | `htmlToFigma(url, { width? (1280), height?, selector?, waitMs?, timeoutMs? (30000), maxNodes? (600), parentId?, x?, y?, name?, fallbackFont? })` | Opens an http(s) page in headless Chromium (**Playwright, optional** — `npm i -D playwright && npx playwright install chromium`, in the folder the server starts from or the figma-plugin folder), reads every element's box and computed CSS, and builds ONE `create()` tree: flex containers → auto-layout (direction, gap, padding, alignment; `*-reverse` keeps the visual order), stacked blocks → vertical auto-layout, the rest absolute (a container with `position: absolute/fixed` children stays absolute, warned); text with its font/size/weight/colour (modern colours — `oklch()`, `lab()` — are converted to sRGB in the browser); images as named placeholders. **Any http(s) host** is opened — localhost, LAN or public — and the page loads its CDN fonts, CSS, scripts and APIs as in a normal browser (`file:`, `data:`, `javascript:` are refused). The smallest elements are dropped first past `maxNodes` (with a warning); an element with no size is warned about, not drawn blank. The default `name` is the URL without credentials, query or fragment; the PATH is kept, so pass `name` when the path itself carries a secret (`/reset/<token>`). |
| `generateImage` | `generateImage(prompt, { provider?, size?, quality?, transparent?, parentId, x, y, w, h, name? })` | BYOK, placed with `load_image`; returns `{ id, provider, model, size }`. `transparent: true` asks the model itself for a transparent background (OpenAI `background: "transparent"`, PNG) — the way to get a cut-out subject; with no `provider` it picks OpenAI, and Gemini / Flux are refused (they cannot). Providers: `openai` (OpenAI Images, model `FIGMA_MCP_IMAGE_MODEL`, default `gpt-image-1`), `gemini` (Gemini `generateContent` with an image response, `FIGMA_MCP_GEMINI_MODEL`, default `gemini-2.5-flash-image`; `size` → aspect ratio), `flux` (Black Forest Labs, `FIGMA_MCP_FLUX_MODEL`, default `flux-pro-1.1`; the job is polled on `*.bfl.ai` only and the signed result URL is downloaded without the key). No `provider`: `FIGMA_MCP_IMAGE_PROVIDER` if it has a key, else the first of openai → gemini → flux that has one. **Keys**, per provider: the plugin panel's **AI Image Key** field (clientStorage on that machine → the server's RAM; merged per provider, newest save of that provider wins), else the environment — `OPENAI_API_KEY`, `GEMINI_API_KEY` / `GOOGLE_API_KEY`, `BFL_API_KEY` (or `FIGMA_MCP_`-prefixed) — else the JSON file `FIGMA_MCP_BYOK_CONFIG` names. `figma_status.aiKeys` lists `{ provider, source, masked }`, never a key. 401/403 → `UNAUTHORIZED`, 429 → `RATE_LIMITED`; a result Figma cannot decode (WebP) is refused before it reaches the plugin; provider error text is scrubbed of the key. Flux: the whole call (submit, polls, download) ends within 90 s so the image is placed inside the `figma_write` budget; the download is capped at 32 MB. A broken `FIGMA_MCP_BYOK_CONFIG` does not hide a panel or env key. |
| `generateSvg` | `generateSvg(prompt, { width?, height?, style?, parentId, x, y, name? })` | BYOK: Anthropic Messages (the panel's AI Image Key field with provider Anthropic, else `ANTHROPIC_API_KEY` / `FIGMA_MCP_ANTHROPIC_API_KEY`; model `FIGMA_MCP_SVG_MODEL`, default `claude-sonnet-5-5`). The SVG is made inert — rebuilt from an allowlist of elements and attributes, values judged after entity decoding, only the first `<svg>` kept and anything left open closed — and created as a vector node. Keys can also live in the JSON file `FIGMA_MCP_BYOK_CONFIG` names. Keys are only request headers: never logged or returned. |

### Layout helpers (used inside `create`/`move` specs)

| Helper | Values | Effect |
|---|---|---|
| `inset` | `{ left, right, top, bottom }` | Pins a node to its parent's edges; the plugin derives `x/y/w/h` from the parent minus the insets. Omit a side to leave that dimension to the node's own size. |
| `align` | `"center-x" \| "center-y" \| "center"` | Centers without manual offset math. |
| `wrap` | `true` (on `TEXT` create) | Sets `layoutAlign: STRETCH`, `textAutoResize: HEIGHT`, and a sane default `lineHeight` (~1.45× font size); warns if the parent has no fixed width to wrap against. |
| `insertAt` | `"top" \| "bottom" \| { above: nodeId } \| { below: nodeId } \| index` | Z-order control on `create`/`move` — don't rely on creation order. |

Auto-layout sizing: setting `layoutMode: "VERTICAL" | "HORIZONTAL"` turns a frame into an auto-layout. Under a fixed-size parent, the constrained axis defaults to `counterAxisSizingMode: "FIXED"` unless you explicitly override it — this default is what prevents silent overflow. Use `primaryAxisSizingMode`/`counterAxisSizingMode: "AUTO"` (hug) or `"FIXED"` deliberately, and `layoutAlign: "STRETCH"` to make a child fill the cross axis. An explicit `w`/`h` on an auto-layout frame is kept (that axis is FIXED unless you pass its sizing mode). An axis with no size and no sizing mode HUGS its content (Figma itself would keep `createFrame`'s 100×100), except the width of a VERTICAL frame inside a VERTICAL stack, which defaults to `layoutSizingHorizontal: "FILL"` (a warning says so).

Child sizing (create and modify, any node in an auto-layout parent): `layoutSizingHorizontal` / `layoutSizingVertical`: `"FIXED" | "HUG" | "FILL"` — FILL needs an auto-layout parent, HUG needs the node itself to be an auto-layout frame or TEXT; `layoutPositioning: "ABSOLUTE"` takes a child out of the flow at its `x`/`y` (a badge on a card corner); `minWidth` / `maxWidth` / `minHeight` / `maxHeight` (auto-layout frames and their children); `constraints: { horizontal, vertical }` (`MIN|MAX|CENTER|STRETCH|SCALE`, short `{ h, v }`). Anything Figma would reject in that context is skipped with a warning saying why. `fill: "transparent"` / `"none"` means no paint; `lineHeight: 1.5` (≤ 4) is a multiplier (150%), `"24px"` / `24` are pixels; `letterSpacing: "0.02em"` is 2%.

---

## `figma_rules`

No parameters. Runs `get_styles`, `get_variables`, and `get_components` **in parallel** (`Promise.allSettled`, so one failing read doesn't block the others) and formats the results as one markdown rule sheet:

```markdown
# Design-system rule sheet

## Styles
**paint**: Primary/500, Surface/Background
...

## Variables
- **Colors** (modes: Light, Dark): primary, surface, on-surface

## Components
- Button/Primary
- Card/Default

```

If a read fails, its section prints `_Could not load: <message> (<hint>)_` rather than failing the whole call. Call this before drawing so the agent reuses existing tokens/components instead of hardcoding new ones.

---

## `figma_docs`

```json
{ "section": "api", "level": "cheat" }
```

`section` is one of `rules` \| `layout` \| `api` \| `tokens` \| `icons` \| `recipes` \| `style`.

`level` picks how much comes back, and matters only for `api`: `"cheat"` is a signature index — every heading and one line per call (≈ 10 KB instead of ≈ 28 KB); calls named mid-bullet are listed under "also". `"full"` (the default) adds the options, return shapes and caveats. The prose sections (`rules`, `style`, …) have no short form and come back whole.

Read **`style`** when you are drawing a screen and the file has *no* `design.md` and *no* existing design system to reuse: it is a brand-neutral default type scale, 4px spacing grid, tinted palette and layered-elevation ramp, plus the anti-lifeless rules (hierarchy via size+weight+color, in-group spacing tighter than between-group, no pure `#000`/`#FFF`, line-height that shrinks as size grows). Falling back to it beats inventing values ad hoc; change one `color/primary` and the rest still holds together. Each section is a concise markdown page written to teach the calling agent the safe-default semantics — the same "error messages teach the AI" philosophy applied to documentation.

---

## Error codes

Every failure — from a tool call, a `figma.*` proxy call, or a bridge/plugin error — is shaped `{ code, message, hint }`. Read `hint`: it names the next concrete step.

| Code | Meaning | Typical fix | Retryable? |
|---|---|---|---|
| `NOT_CONNECTED` | No plugin connected, or the bridge is unavailable on this process. | Call `figma_status`; open the Figma plugin if `pluginConnected` is `false`. If it is `null` (unknown — a follower could not reach the leader) the plugin may well be fine: retry the operation rather than restarting the plugin. Restart the server if it persists. | ✅ Yes |
| `NODE_NOT_FOUND` | A referenced `nodeId` (or icon name) doesn't exist. | Re-fetch via `get_selection`/`get_node`, or re-run `searchIcons` / try a different `library`. | ❌ No |
| `FONT_UNAVAILABLE` | Requested font family isn't installed/available. | The response also reports `{ requestedFont, resolvedFont, reason }` — the plugin already fell back (requested → Inter → system); use `get_fonts` to check availability up front if it matters. | ❌ No (already fell back) |
| `INVALID_PARAMS` | Params failed validation (wrong shape, missing required field, empty `nodeId`, etc). | Fix the shape per `figma_docs(section: "api")` or the message's `path`. | ❌ No |
| `PLUGIN_TIMEOUT` | The plugin didn't respond within the operation's timeout budget. | A READ: retry; if it recurs, check `figma_status` for a stale heartbeat (Figma window minimized/asleep). A WRITE was not cancelled and may have landed — check the canvas before repeating it. | ⚠️ Reads only |
| `QUEUE_FULL` | Too many pending operations queued to the plugin. | Batch related ops with `figma.batch()` instead of firing many individual calls; wait and retry. | ✅ Yes |
| `RATE_LIMITED` | Figma's **REST** quota for the token is used up (HTTP 429). The message says when to retry (from `Retry-After` — measured at **4.6 days** on a Starter plan), the plan tier and the limit type. Short waits (≤ 20 s) are retried automatically before this is raised. | Don't retry now. Read through the plugin instead (open the file in Figma Desktop with the plugin running — no REST quota). `figma_status.restToken.retryAt` says when REST works again. | ❌ No (not before `retryAt`) |
| `PAGE_LIMIT` | `createPage` hit the file's page-count limit. | Handled gracefully already — `createPage` returns `{ fallback: "current-page", reason }` instead of throwing; use the current page. | ❌ No (graceful fallback) |
| `PLAN_LIMIT` | A Figma API the file's pricing tier caps. Currently raised by variable **modes**: a collection may hold N modes and N depends on the plan (one on Starter). | The message names the limit Figma itself reported and lists the modes that exist. Send one value per token instead of a per-mode map (`"surface": "#FFFFFF"` rather than `{ light, dark }`), or a subset of modes that fits. Not a bug to retry around — the answer is fewer modes or a different plan. | ❌ No |
| `CONFIRM_REQUIRED` | A destructive op needs a second, explicit step: `deletePage` on a page with layers, or `deleteUnusedStyles` with a missing/stale `confirm` token. | Show the user what would be lost and ask. Then `force: true` (page) or preview again and pass the new `confirmToken`. | ❌ No (ask the user) |
| `COMPONENT_IN_USE` | A component/component-set operation conflicts with existing instances (also a variable or style still in use). | Inspect via `get_components`/`get_selection` before retrying the mutation. | ⚠️ Maybe |
| `UNAUTHORIZED` | A follower's `/rpc` request lacked a valid bridge auth token (auto-refresh from `leader-<port>.json` already failed) — **or** a Figma REST call was refused: no token, an expired/revoked token, a token **missing a scope** (the message names the scope and lists the ones the token has), or no access to the file. | Bridge: restart the server so a fresh `leader-<port>.json` token is written. REST: follow the hint — usually the user creates a token with the named scope / a fresh one and saves it in the plugin panel. | ✅ Bridge: after restart. REST: after the user fixes the token |
| `SANDBOX_ERROR` | The `figma_write` code threw inside the `vm` sandbox (syntax error, runtime exception, or hit a banned global). | Read the message; check for `require`/`process`/`fetch`/`setTimeout`/`eval` usage — those are banned; everything else in modern JS is fine. | ❌ No |
| `UNSUPPORTED_OPERATION` | An unknown `op` name was passed to `figma_read` or inside a `batch` item; or the op needs another editor (Slides); or a write reached a window in **Dev Mode**, which is read-only for plugins (reads, audits, `set_annotations`, selection / zoom / page switching still work there). | Check spelling against the operation tables above; `figma_docs(section: "api")` lists the full surface. For Dev Mode: switch the file to Design mode (Shift+D), or pass `file`/`page` for a window in Design mode. | ❌ No |
| `INTERNAL` | Unclassified server-side error. | Treat as a bug; the `message` carries the underlying detail. | ⚠️ Maybe |

### Retryable errors (for agent retry logic)

**Always safe to retry:**
- `NOT_CONNECTED` — bridge came back online
- `PLUGIN_TIMEOUT` on a READ — the plugin was busy. (On a write it is NOT safe: the plugin was not cancelled and the write may have landed — check first. The window stays busy until that write finishes, so the next op waits for it.)
- `QUEUE_FULL` — queue drained; retry now

**Retry after recovery:**
- `UNAUTHORIZED` — only after restarting the server

**Never retry (agent error):**
- `INVALID_PARAMS` — agent must fix the params
- `SANDBOX_ERROR` — agent must fix the code
- `NODE_NOT_FOUND` — agent must fetch fresh ids
- `UNSUPPORTED_OPERATION` — agent used wrong op name
- `PLAN_LIMIT` — the plan caps it; agent must ask for less (fewer modes), not again
- `RATE_LIMITED` — Figma's REST quota; read through the plugin instead, or wait until `restToken.retryAt`

**Contextual:**
- `CONFIRM_REQUIRED` — never retry on your own; the user decides
- `COMPONENT_IN_USE` — retry after inspecting/understanding the conflict
- `INTERNAL` — log and treat as unrecoverable unless error message suggests otherwise

---

## Warnings

Some operations succeed but return non-fatal `warnings: string[]` alongside the result — read them, don't ignore them. Known cases:

- **Clipping**: creating a node whose `x + w > parent.w` (or `y + h > parent.h`) under a `clipsContent` parent still succeeds, but the response carries `warnings: ["will be clipped by parent …"]`.
- **Opacity on a FRAME**: passing `opacity < 1` on a `FRAME` create warns that opacity dims the entire subtree, and suggests `figma.overlay()` instead.
- **Text wrap without a fixed-width parent**: `wrap: true` warns if the parent has no fixed width — there's nothing to wrap against.

In `figma_write`, per-call warnings surface on the tool result (`{ ok, result, logs, warnings }`); warnings raised by items inside `figma.batch()` are aggregated into that same call-level `warnings` array.

---

## Batch streaming

`figma.batch(ops)` — the `batch` write operation, taking `{ ops: [{ op, params }, ...] }` (the plugin also accepts an `items` key as an alias) — executes many operations in **one MCP round-trip**, but the server-to-plugin leg streams them in **chunks of 20** (`BATCH_CHUNK_SIZE`):

- Each chunk gets the **sum of its items' own op budgets** (30 s for most ops; 60–120 s for `instantiate`, `componentize`, the audits, `screenshot`…), and every item emits a progress ping (`{ done, total, note }`) back to the server that **resets that timer** — a chunk of slow ops is not squeezed into one 30 s window.
- Items whose op is partly server-side are resolved before dispatch, as the sandbox methods do: a `load_image` item's `source` (https URL or `data:` URI) is fetched/decoded to `base64`, and a `load_icon` item given `{ name, library? }` instead of `svg` has its SVG loaded server-side.
- Execution is **sequential with per-item try/catch**: one failing item does not abort the batch. Results are **partial-commit** (no rollback) — everything that succeeded stays on the canvas.
- The response reports every item's outcome with its **original index**, sorted ascending, so results line up with your input array even when some items were rejected before dispatch:
  ```jsonc
  {
    "total": 2,
    "ok": 1,
    "failed": 1,
    "results": [
      { "index": 0, "ok": true, "result": { "id": "12:1" } },
      { "index": 1, "ok": false, "error": { "code": "INVALID_PARAMS", "message": "..." } }
    ]
  }
  ```
- **No hard cap.** Earlier tools capped batches at a fixed size (e.g. 50); this one streams, so 200+ ops work the same way, just over more chunks.
- **Nested batches are rejected** (`INVALID_PARAMS`) — a batch item cannot itself be `op: "batch"`.

```js
const ops = rows.map((r) => ({ op: "create", params: { type: "TEXT", parentId: list.id, characters: r.label } }));
const res = await figma.batch(ops);
console.log(`${res.ok}/${res.total} ok, ${res.failed} failed`);
res.results.forEach((r) => { if (!r.ok) console.error(`op ${r.index} failed:`, r.error?.message); });
```

---

## Session state

`figma_write` accepts an optional `sessionId`. Within one session, a persistent plain object `state` survives across separate `figma_write` calls — token maps (`state.tokens`, set by `setupTokens`), node id registries, or any other constant you want to avoid re-declaring:

```js
// call 1
await figma.setupTokens({ colors: { primary: "#2563EB" } });
state.rootId = (await figma.create({ type: "FRAME", name: "Screen", width: 390, height: 844 })).id;

// call 2 — same sessionId — state.rootId and state.tokens are still there
await figma.create({ type: "TEXT", parentId: state.rootId, characters: "Hi", wrap: true });
```

Keys the server writes (`state.tokens` from `setupTokens`, `state.componentMap` from `useComponentMap`) appear in `state` as soon as the call that wrote them returns — later lines of the same `figma_write` can read them, and an edit you make to them afterwards in that call is what persists.

Await every `figma.*` call. If the code returns while ops it never awaited are still running, `figma_write` waits for them (within the call's budget) before answering, and reports any that failed as warnings; one still running when the budget runs out is dropped if it has not reached Figma yet.

Omit `sessionId` to use the default session. `figma_status.sessions` lists a summary per active session. Sessions are process-local — they live on the leader (the process that owns the bridge/executor); a follower's `figma_write` calls are forwarded to the leader and execute against the leader's session state, so `sessionId` behaves consistently regardless of which MCP process (leader or follower) the client happens to be talking to.

---
