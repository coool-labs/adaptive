# OpenCode v2 API research (verified against local host v2.2.5)

> **Update — OpenCode 2.6.4 Desktop GUI:** the legacy `@opencode/plugin/gui` CommonJS/Solid GUI surface documented below was removed in 2.6.4. Desktop now loads Psychoscript GUI plugins from a `plugin.toml` manifest (contract 1.22) exported as `./gui-experimental` (this package: `./dist/gui/plugin.toml`, with `init.js` and the host schema beside it). See “Desktop GUI plugins (2.6.4 Psychoscript)” at the end of this file. Server/TUI/RPC notes above remain valid where not superseded.

Sources: official docs (opencode.ai/v2/docs), `@opencode/plugin@2.2.5` and
`@opencode/client@2.2.5` type definitions installed from npm, `@opencode/schema`
runtime schemas introspected with node. Every claim below was verified in the
installed `.d.ts`/schema files or the official v2 docs page for the relevant
surface. Local CLI: `opencode v2.2.5` (brew binary, Bun-compiled).

## Package layout

A v2 plugin package declares exports:

```jsonc
{
  "type": "module",
  "exports": {
    ".": "./src/index.ts", // server part (runs inside opencode serve)
    "./tui": "./src/tui.tsx", // TUI part (Solid JSX / OpenTUI)
    "./gui-experimental": "./dist/gui/plugin.toml", // Desktop GUI part (Psychoscript manifest + folder)
    "./rpc": "./src/rpc.ts", // RPC contract shared with clients
  },
  "dependencies": { "@opencode/plugin": "..." },
}
```

- Server plugin: `export default Plugin.define({ id, async setup(ctx) { ... return cleanup? } })`
  from `@opencode/plugin`. `setup` may return a cleanup function.
- Plugin loading: `opencode.json(c)` `"plugins": ["pkg", { "package": "pkg", "options": {...} }]`.
  TUI-only packages may be listed in `cli.json` (the TUI reads its plugins from
  `cli.json`, the desktop app only from `opencode.json(c)`; a package with a
  `./gui-experimental` export must be in `opencode.json(c)`).
- Plugin id must not be in the `opencode` namespace (GUI refuses to load;
  app plugins reserve ids). We use `coool.adaptive`.
- `ctx.options` carries the `options` object from config. Changing options reloads the plugin.

## Server plugin context (verified interfaces)

- `ctx.app`: `{ name, version, channel }`.
- `ctx.location`: `{ directory, workspaceID?, project: { id, directory, canonical } }`.
- `ctx.storage`: `get(key)`, `set(key, Json)`, `remove(key)`, `scan({ prefix, after?, limit? })`
  → `{ entries: {key, value}[], next? }`. Durable, scoped to the plugin.
- `ctx.event.subscribe({ types?, signal? })`: `AsyncIterable` of typed server
  events. Plugins run inside the server; they never receive `server.connected`.
  Unknown type names are ignored with a warning.
- `ctx.rpc.register(Rpc, impl)` / `ctx.rpc(Rpc)` (self-call). RPC methods have
  `input`/`output`/`errors` schemas (JSON Schema or Standard Schema/zod);
  handler context has `signal` and `context.error(type, message, data)`.
  Registration exposes `registration.events.emit(name, data)`.
- `ctx.provider`: `list()`, `get({providerID})`, `transform(editor)`, `reload()`.
  Editor reads return `ProviderRecord { provider: Provider.Info, models: Map<string, Model.Info>, sourceConnection? }`.
- `ctx.model`: `list(providerID?)`, `get(providerID, modelID)`, `default()`,
  `transform(editor)`, `reload()`. Editor: `list/get/update/remove/default.set/provider`.
- `ctx.agent`: `list/get/transform/reload`.
- `ctx.session` (subset relevant to us): `get/list/create/remove/context`,
  `switchAgent`, `switchModel({ sessionID, model: { providerID, id, variant? } })`,
  `prompt`, `generate`, `command`, `compact`, `synthetic`, `interrupt`, `update`,
  `move`, `wait` (experimental), `instructions.entry` (experimental).
- `ctx.tool`: `list()`, `transform(editor)`, `reload()`, plus hooks
  `execute.before` / `execute.after` (event has `tool`, `input`, `status`,
  `result`/`error`).
- `ctx.shell.hook("create.before", ...)`, `ctx.permission.hook("evaluate", ...)`.
- `ctx.experimental.generate.text({ model, prompt })` (no session, no history).

### Session hooks (registration via `ctx.session.hook(name, cb, opts?)`)

`ModelHooks<SessionHooks>` names, all verified in `dist/promise/session.d.ts`:

| hook                                     | event fields (readonly unless noted)                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prompt`                                 | `sessionID`, `messageID`, mutable `prompt {text, files, agents, skills}`, `metadata`, mutable `delivery: "steer"\|"queue"`. Runs once at admission. Synthetic/shell/compaction-control messages do not run it.                                                                                                                                                                                                               |
| `context`                                | `sessionID`, `agent`, `model: Model.Ref`, `system: SystemPart[]`, `messages`, mutable `options`, mutable `tools`. Runs for the agent loop incl. tool continuations.                                                                                                                                                                                                                                                          |
| `compaction`                             | same as context + mutable `result?: {summary, native?, metadata?, tokens?}`. `messages` is the transcript being summarized.                                                                                                                                                                                                                                                                                                  |
| `generate`                               | same as context; transient `session.generate` calls.                                                                                                                                                                                                                                                                                                                                                                         |
| `title`                                  | `sessionID`, `model`, `system`, `messages`, `options`, mutable `result?: string`. No agent/tools.                                                                                                                                                                                                                                                                                                                            |
| `model.request`                          | `sessionID`, `agent`, `model`, `kind`, `baseURL?`, mutable `headers`. Optional `{ providerID }` scoping.                                                                                                                                                                                                                                                                                                                     |
| `http.request`                           | `sessionID`, `agent`, `model`, `kind`, mutable `request: Request`.                                                                                                                                                                                                                                                                                                                                                           |
| `http.response`                          | `sessionID`, `agent`, `model`, `kind`, mutable `response: Response`. Body is a one-shot stream: clone before reading.                                                                                                                                                                                                                                                                                                        |
| `experimental.ws.handshake/send/receive` | WebSocket equivalents; experimental, shape may change.                                                                                                                                                                                                                                                                                                                                                                       |
| `retry`                                  | `sessionID`, `agent`, `model`, `error: SessionStructuredError`, `attempt` (initial request = 1), mutable `decision: {retry:false} \| {retry:true, delay:number}`. Runs after OpenCode classifies the failure and proposes its policy, before scheduling. Multiple hooks run in registration order; built-in max attempt count remains a hard limit. Context-overflow recovery is separate (it compacts instead of retrying). |
| `experimental.idle`                      | `{ sessionID, background: ReadonlyArray<SessionIdleBackground> }`. Runs when a session finishes model work with no pending input, just before going idle. NOT run after interruption or failure. Background entries: `{kind:"shell"                                                                                                                                                                                          | "subagent" | "image", ...}`. A synthetic message admitted by the hook runs in the same execution. Experimental. |

`kind` on model/HTTP hooks: `"primary" | "compaction" | "title" | "generate"`.
Use `kind` (not agent id) to distinguish auxiliary requests.

### SessionStructuredError (verified, `@opencode/client` generated types + `@opencode/schema/session-error`)

```ts
{ type: string; message: string; status?: number; response?: { body: string }; retryAfterMs?: number }
```

OpenCode already parses `retryAfterMs` — classification should prefer it over
regexing `Retry-After` headers ourselves (HTTP hooks remain a fallback for
cases where the structured error lacks it).

## Server events (verified in `@opencode/client/dist/promise/generated/types.d.ts`)

Work-unit lifecycle and boundary events:

- `session.execution.started { sessionID }`
- `session.execution.succeeded { sessionID }`
- `session.execution.failed { sessionID, error: SessionStructuredError }`
- `session.execution.interrupted { sessionID, reason: "user"|"shutdown"|"superseded"|"inactivity" }`
- `session.retry.scheduled { sessionID, assistantMessageID, attempt, at, error }`
- `session.step.failed { sessionID, assistantMessageID, error, finish?, cost?, tokens?, ... }`
- `session.idle { sessionID }`
- `session.status { sessionID, status: {type:"idle"} | {type:"busy"} | {type:"retry", attempt, message, action?, next} }`
- `session.model.selected { sessionID, model: ModelRef, previous? }` — manual and
  programmatic switches both emit this; it is how we observe pin/model changes.
- `session.usage.updated { sessionID, cost, tokens }` (ephemeral)
- `session.inbox.enqueued/delivered/cancelled/delivery.changed`
- `provider.updated {}`, `model.updated {}` (registry refresh signals)
- `config.updated`, `permission.asked/replied`, `plugin.updated`, `session.created/deleted/forked/moved`
- `session.tool.*`, `session.step.*`, `session.compaction.*`, `session.text.*`, `session.reasoning.*`
- RPC events surface as `rpc.<id>.<name>` on the same stream.

Work-unit model mapping (v1): one execution episode =
`session.execution.started` … `succeeded|failed|interrupted`. Tool continuations
stay inside one execution. A subagent runs in its own child session with its own
execution events. A goal continuation is a later execution on the same session.

## Model / provider metadata (verified runtime schema introspection)

- `Model.Ref = { providerID, id, variant? }`.
- `Model.Info` fields: `id, modelID, providerID, canonical, type, family, name,
compatibility, package, settings, headers, body, capabilities, variants, time,
cost, status, enabled, limit`.
- `Model.Variant = { id, settings?, headers?, body? }` — `Info.variants` maps
  variant ids (reasoning effort levels live here).
- `Provider.Info` fields: `id, canonical, integrationID, name, activation,
package, compatibility, settings, headers, body`.
- Model `capabilities` / `compatibility` / `limit` (context window) are exposed
  per model — the compatibility gate can use them without provider-specific code.

## Native /goal (verified)

`@opencode/schema/goal` defines `Goal.State = { id, objective, status, reason,
rounds, maxRounds, stalls, boot, updatedAt }`. Goal is a native OpenCode
feature with its own round/stall accounting; Adaptive must never create a
second goal engine. Our surface is: keep supplying healthy models per
execution and survive switch/park/recovery between goal rounds.

## TUI plugin (verified, docs + `dist/tui`)

- `export default Plugin.define({ id, setup(context) { ... } })` from
  `@opencode/plugin/tui`. Solid JSX; peers `@opentui/core`, `@opentui/solid`, `solid-js`.
- `context`: `{ app, options, location, client, data, renderer, theme, ui, keymap,
markdown, storage, attention, ... }`.
- Commands: `context.keymap.layer(() => ({ mode, priority?, commands: [{ id, title,
group, bind, palette, slash: { name, aliases?, arguments? }, run, ... }], bindings }))`.
  A slash command named `adaptive` gives us `/adaptive`.
- Dialogs: `context.ui.dialog.alert/confirm/prompt/select`; `select` supports
  `search(query, options)` for custom filtering and `actions: [{bind, title,
onTrigger, side?, selection?}]` — enough to build tier/model pickers with
  keyboard-only flows.
- Data: `context.data.session.*`, `context.data.location.model.list(location)`,
  `context.data.on(event, cb)`, `context.data.listen(cb)`.
- Slots: `app`, `home.footer`, `home.footer.status`, `prompt.footer`,
  `session.composer.top`, `sidebar.content`, `sidebar.footer`, `session.panel`.
- Router: `context.ui.router.register({ name, render })`,
  `navigate({ type: "plugin", name, data })`.
- Toasts: `context.ui.toast.show({ title?, message, variant?, duration? })`.
- Reactive storage: `context.storage.store(key, { initial })` (durable, cross-TUI-synced).

## GUI plugin (verified, docs)

- `./gui-experimental` must be ONE prebuilt CommonJS file built with the Vite
  preset `@opencode/plugin/gui/vite` (`gui({ entry, outFile })`).
- `setup(ctx)` runs in every window (Solid); `main(ctx)` in Electron main.
  `ctx.client` is the desktop app's server client — call server RPC through it.
- Registries: `Command`, `Panel`, `SettingsPage`, `Slot`, `MenuItem`,
  `TitlebarItem`, `ComposerPill`, `Server`, `Style`.
- `SettingsPage { id, page?, section?, title, icon?, entries?, render(input) }`
  gives a native Settings page — our GUI settings surface.
- API is experimental (export name says so); keep the adapter thin, all logic
  server-side via typed RPC.

## Testing tools (verified)

- `@coool/opencode-plugin-test@0.1.0` (github:Hacklone/opencode-plugin-test;
  NOT on the npm registry — install via git ref, MIT, node >= 20.19).
  Packed mode: `npm pack` → tarball export validation → sandbox project → real
  `opencode serve` boot (fresh HOME/XDG, generated password) → readiness when
  the plugin list becomes non-empty → checks plugin `state: active` + declared
  surfaces → runs author scenarios (`{ plugin, request, target, paths, options }`)
  → teardown. Config `plugin-test.config.json`: targets `["current","latest","2.2.1"]`,
  mode `packed|source`, surfaces, scenarios file, timeouts, reporters
  `pretty|json|junit`, `keepSandbox`. Exit codes 0/1/2. Caveat (its ADR 0003):
  `options` reach scenario context, not plugin `setup()`.
- `termwright@0.7.7` (npm): PTY automation — daemon + Unix-socket RPC
  (`screen`, `press`, `type`, `wait_for_idle`, `screenshot`) for real-TUI E2E.

## Limitations that shape the design (verified)

1. **No native capability-tier API.** `quick`/`standard`/`advanced` are an
   ecosystem proposal only. Tier semantics must be Adaptive-internal.
2. **OpenCode owns retries.** The `retry` hook can veto or adjust a proposed
   retry, but the built-in max attempt count is a hard limit. Infinite retries
   are impossible; after the last attempt the execution fails with
   `session.execution.failed`. Continuation after that must be a clean new
   prompt/synthetic continuation, not a resurrected HTTP call.
3. **`experimental.idle` does not run after interruption or failure** — the
   parking/continuation path cannot rely on it; use `session.execution.failed`
   - own state + a continuation prompt at a safe boundary. Adaptive arms its
     own wake timer for parked work (see ARCHITECTURE.md).
4. **WebSocket-backed providers bypass `http.request`/`http.response`** (e.g.
   the OpenAI OAuth/Codex path in v2 uses WebSockets). `Retry-After`/quota
   header capture is not reliable for those providers; `experimental.ws.*` hooks
   exist but are experimental. Capacity sensors must treat HTTP-header evidence
   as optional, never load-bearing.
5. **`http.response` body is one-shot** — must clone before reading.
6. **`session.switchModel` is public** and `session.model.selected` events
   surface both manual and Adaptive switches; manual-intent detection must
   distinguish plugin-issued switches (we tag them in our own state).
7. **GUI API is experimental:** 2.2.5 used a single prebuilt CJS bundle, while
   2.6.4 Desktop uses Psychoscript `plugin.toml` manifests (below). The TUI
   reads `cli.json`, the desktop app `opencode.json(c)`.
8. **`@coool/opencode-plugin-test` is not on the npm registry**; install from
   the GitHub ref. `options` in its config do not reach plugin `setup()`.
9. **Minimum supported version 2.2.1** (goal) — the hook/event surfaces used
   here exist in 2.2.x; plugin-test will verify against 2.2.1 explicitly.
10. **V1 plugin API** (`@opencode-ai/plugin`, hooks like `chat.params`) is the
    pre-2.0 path; v2 Promise plugins are the target. Dual V1/V2 support is
    possible but not required for minimum 2.2.1.

## Desktop GUI plugins (2.6.4 Psychoscript)

Verified against local OpenCode Desktop/CLI 2.6.4 and `@opencode/plugin@2.6.4`.

- **Package target:** export `"./gui-experimental": "./dist/gui/plugin.toml"` (no dual CJS export). The server resolves the target to a folder, requires `plugin.toml` inside the package, marks `features.gui: true`, and exposes a descriptor `{ directory, manifest, revision, options }` from `GET /api/plugin/gui?id=<server plugin id>`. The legacy `./gui-experimental` `.cjs` bundle now logs `legacy Electron .cjs GUI bundle is no longer supported; migrate to Psychoscript plugin.toml` and is ignored.
- **Manifest (`plugin.toml`, contract 1.22):** `id` (lowercase letters/digits/hyphens), `name`, `version` (semver), `contract`, optional `description`, `entry` (window half, default `init.js`), `app` (app half), `os`, `channels`, `capabilities`, `authors`, `homepage`, `license`, `stores`, `settings_search`. Third-party/package plugins are default-deny for privileged capabilities; this plugin declares `server-rpc` to call its server plugin RPC. Point `#:schema` at the bundled `plugin.schema.json` for TOML validation.
- **Window half:** CommonJS-style module exporting `require("@opencode/plugin").defineWindow((ctx) => { ... })`. Host modules `@opencode/plugin` and `@opencode/ui` (alias `@rune/ui`) are provided; relative local modules use `require("./...")`. JSX/TS/TSX are supported via the host transform (`__rune_jsx`/`__rune_frag`); language features are a restricted JavaScript subset (no private class members/custom symbols, no TS enums/namespaces/decorators). Plain JS modules bundled into one `init.js` avoid host build dependencies.
- **Services used here:** `ctx.GetService("Sessions"|"Servers"|"Models"|"Dialog"|"Toast"|"Server"|"System")`; declarative UI through `require("@opencode/ui")` (`col`, `row`, `box`, `text`, `settingsList`, `settingsRow`, `select`, `badge`, `button`, `dialogHeader`) with `view.Memo(key, version, build)`; signals via `ctx.CreateSignal()` and host `Signal.Connect(...)`; declarative registrations `ctx.AddSettingsPage`, `ctx.AddCommand`, `ctx.AddDialog`, `ctx.AddComposerPill`, cleaned up on `ctx.Disposing`.
- **RPC:** the adapter calls plugin RPC through `Server.RpcAsync(rpcId, method, input, { directory })`, which requires `server-rpc` (or `server-write`) and returns `ServerResponse` with `json` envelope `{ output }` (`{}` for void methods). `Server.RequestAsync("GET", "/api/model?location...")` returns the full model catalog with `variants`, which `Models.List()` summaries omit.
- **Events:** `Server.OnEvent("rpc.<rpcId>.<event>")` / prefix fires for RPC events; `Server.Connected` tracks live server connectivity; `Sessions.RoutedChanged` fires on route/session changes. The desktop host renders the registered contributions and reloads them on `ctx.CreateSignal().Fire()` / host events.
- **Packaging/build:** bundle `scripts/gui-entry.ts` with esbuild to `dist/gui/init.js` (external `@opencode/plugin`, `@opencode/ui`), write versioned `dist/gui/plugin.toml` and copy `@opencode/plugin/gui-experimental/plugin.schema.json` to `dist/gui/plugin.schema.json`. Package `files: ["dist", ...]`; pack-check requires `package/dist/gui/plugin.toml` and `package/dist/gui/init.js`.
- **Browser web UI (verified on 2.6.6):** the browser-served app also discovers the Psychoscript GUI manifest. After its plugin-enable prompt is accepted (`Settings → Plugins` capability `server-rpc`), the **OpenCode Adaptive** settings page appears in Settings; it renders on the Rune canvas and exposes an accessibility DOM mirror. The plugin slash command `/adaptive` is Desktop-oriented; `/web-adaptive` remains the in-composer web command.

## Official mobile apps (verified Dec 2026, host 2.6.4)

The official companion app (iOS/iPadOS 26+, Android; launched 28 Nov 2026,
source `github.com/anomalyco/opencode-mobile`) is a native remote for a computer
running OpenCode V2, paired with `opencode pair --remote`. It exposes **no
plugin UI surface** — no settings pages, no custom screens — so a plugin can
only reach it through three channels it already renders:

- **Server commands.** `GET /api/command` feeds the composer's slash
  autocomplete (`ios/OpenCode/Composer/AutocompleteModels.swift`,
  `OpenCodeAutocompleteCommand`), so `/web-adaptive` already appears there.
- **Forms (V2 questions).** `ios/OpenCode/Composer/AGENTS.md` is explicit:
  "Questions are V2 forms: Server questions arrive and are answered through
  `/api/form` … Never re-introduce legacy question endpoints." Forms render in
  the request dock above the composer (`RequestDockView.swift`,
  `FormModels.swift`; Android `PermissionPanelParts.kt`), with the app's own
  notification and a retry state when an answer fails. Verified API on
  `@opencode/plugin@2.6.4`: `context.session.form.create({ sessionID, title,
metadata?, fields })` → `FormInfo { id, sessionID, title, metadata?, fields }`,
  `.get({ sessionID, formID })` → `FormDetail` (adds `state`), `.reply`,
  `.cancel`; events `form.created`, `form.replied { id, sessionID, answer }`,
  `form.cancelled { id, sessionID }` (all ephemeral). `metadata` is a free
  `Record<string, JsonValue>`, which is how a plugin recognizes its own form:
  answering an agent's question by mistake is otherwise possible. Field types
  include `string` with `options` (`{ value, label, description? }`) and
  `default`, plus number/integer/boolean/multiselect/external.
- **Push.** `context.experimental.push` (`ExperimentalPushDomain`):
  `send({ id, sessionID, title?, body, attention? })` and
  `clear(ids)`. Sending with an id that already exists replaces that
  notification; `attention: true` also reaches phones set to attention-only.
  `send` is a no-op when no phone is paired. The host's own pushes fire on
  finished turns, so parked work — where no turn finishes — is invisible
  without a plugin push.

Two practical consequences for wiring: the domains are newer than the plugin's
supported floor (2.2.1), so both must be feature-detected rather than assumed,
and the plugin must keep its text command as the fallback. Also note that a
second event subscription is required for form replies; each host subscription
streams independently (the test fake was changed to broadcast per subscription
for this reason).
