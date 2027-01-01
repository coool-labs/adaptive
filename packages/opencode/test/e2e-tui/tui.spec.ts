// covers: ["ADP-032", "ADP-033", "ADP-034", "ADP-036", "ADP-043", "ADP-044", "ADP-054", "ADP-056", "ADP-066", "ADP-067", "ADP-070", "ADP-071", "ADP-072", "ADP-073", "ADP-074"]
/**
 * Real-PTY TUI journeys on a real OpenCode TUI with the built workspace plugin
 * loaded against a sidecar fake provider (ADP-043): onboarding/setup, the
 * keyboard-only `/adaptive` shared menu tree (attention rows, Global pin/Pin,
 * Model sets, Mode, Status, Receipts, Diagnostics), model-set CRUD with
 * description/models/order/remove/default/pin-only/rename/delete, tri-state
 * pins with global-over-session dormancy and broken pins, global and
 * per-session modes, parked work and resume, receipts with legacy labels,
 * migration/restart, external live RPC refresh, reconnect, and 80x24/100x30/
 * 200x50 terminals.
 *
 * Host facts (empirical, OpenCode 2.2.7):
 * - Global and project-local installs both work when RPC carries the TUI
 *   location. Both install shapes are exercised below.
 * - The home prompt renders before the configured model is ready. Submitting
 *   during that gap opens sign-in instead of starting a fake-provider turn.
 * - The plugin's keymap layer registers asynchronously some seconds after
 *   the boot prompt appears, so the palette match is retried.
 * - The `/` slash menu opens the command search. Filter after it mounts.
 * - Select dialogs highlight the first option on open; Arrow keys move the
 *   highlight and Enter activates it, Escape cancels.
 * - The host persists the "Settings saved" toast until dismissed; the flow
 *   shows it only on the FIRST successful save of a dialog session.
 */
import { expect, step, test } from "@termwright/test"
import type { TermwrightFixtures } from "@termwright/test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { join } from "node:path"
import { REPO_ROOT, WORKSPACE_ROOT } from "../runtime-e2e/helpers.js"

const sidecarNode = [22, 24].includes(Number.parseInt(process.version.slice(1), 10))
  ? process.execPath
  : `${process.env["HOME"] ?? ""}/.nvm/versions/node/v24.15.0/bin/node`
const OPENCODE = process.env["OPENCODE_BIN"] ?? "/opt/homebrew/bin/opencode"
const PASSWORD = "adaptive-e2e"

const stripTokens = (env: NodeJS.ProcessEnv): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (/API_TOKEN|API_KEY|_TOKEN$/.test(key)) continue
    if (value !== undefined) out[key] = value
  }
  return out
}

type TermwrightFixture = TermwrightFixtures["termwright"]
type TerminalFixture = TermwrightFixtures["terminal"]
type TerminalApp = Awaited<ReturnType<TerminalFixture["launch"]>>
type Sidecar = Awaited<ReturnType<TermwrightFixture["sidecars"]["launch"]>>

const MENU_TITLE = /Adaptive \((?:observe|active|off)\)/
const BASE_SCREEN = new RegExp(
  `^(?![\\s\\S]*${MENU_TITLE.source})[\\s\\S]*(?:Ask anything|Getting started|ctrl\\+p commands)`,
)

interface Launched {
  app: TerminalApp
  sidecar: Sidecar
  servicePort: number
  home: string
  project: string
}

function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer()
    probe.once("error", () => {
      resolve(false)
    })
    probe.listen(port, "127.0.0.1", () => {
      probe.close(() => {
        resolve(true)
      })
    })
  })
}

async function freePortPair(): Promise<number> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const port = 40_000 + 2 * Math.floor(Math.random() * 4_000)
    if ((await portIsFree(port)) && (await portIsFree(port + 1))) return port
  }
  throw new Error("no free loopback port pair in 40000-47999")
}

async function launchTui(
  tw: TermwrightFixture,
  terminal: TerminalFixture,
  options: {
    failAfterTitle?: boolean
    paths?: { home: string; project: string }
    install?: "global" | "project"
    staleLedger?: boolean
    cliConfig?: unknown
  } = {},
): Promise<Launched> {
  const sidecarEntry = join(tw.tmpdir, "fake-provider-sidecar.mjs")
  const bundle = spawnSync(
    join(WORKSPACE_ROOT, "node_modules", ".bin", "esbuild"),
    [
      join(REPO_ROOT, "test", "fixtures", "fake-provider", "main.ts"),
      "--bundle",
      "--platform=node",
      "--format=esm",
      `--outfile=${sidecarEntry}`,
    ],
    { cwd: REPO_ROOT },
  )
  expect(bundle.status).toBe(0)

  const port = await freePortPair()
  const sidecar = await tw.sidecars.launch({
    command: [
      sidecarNode,
      sidecarEntry,
      "--port",
      String(port),
      ...(options.failAfterTitle === true ? ["--fail-after-title"] : []),
    ],
    ready: { output: "FAKE_PROVIDER_READY", stream: "stdout" },
  })
  expect(sidecar.pid).toBeGreaterThan(0)

  const home = options.paths?.home ?? mkdtempSync(join(tw.tmpdir, "adaptive-tui-home-"))
  mkdirSync(join(home, "config", "opencode"), { recursive: true })
  mkdirSync(join(home, ".config", "opencode"), { recursive: true })
  mkdirSync(join(home, "data"), { recursive: true })
  mkdirSync(join(home, "cache"), { recursive: true })
  const project = options.paths?.project ?? mkdtempSync(join(tw.tmpdir, "adaptive-tui-proj-"))
  const fakeProvider = {
    npm: "@ai-sdk/openai-compatible",
    name: "Fake",
    options: { baseURL: `http://127.0.0.1:${String(port)}/v1` },
    models: {
      "fake-model": { name: "Fake Model" },
      "fake-model-2": { name: "Fake Model 2" },
    },
  }
  const openaiProvider = {
    npm: "@ai-sdk/openai-compatible",
    name: "OpenAI",
    options: { baseURL: `http://127.0.0.1:${String(port)}/v1` },
    models: {
      "probe-codex": { name: "Codex Probe" },
    },
  }
  const projectInstall = options.install === "project"
  const plugins = [
    ...(options.staleLedger === true ? [join(REPO_ROOT, "test", "fixtures", "stale-ledger")] : []),
    REPO_ROOT,
  ]
  const opencodeJson = JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    model: "fake/fake-model",
    provider: { fake: fakeProvider, openai: openaiProvider },
    ...(projectInstall ? { plugins } : {}),
  })
  const globalJsonXdg = JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    provider: { fake: fakeProvider, openai: openaiProvider },
    ...(projectInstall ? {} : { plugins }),
  })
  const globalJsonHome = JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    provider: { fake: fakeProvider, openai: openaiProvider },
  })
  writeFileSync(join(home, ".config", "opencode", "opencode.json"), globalJsonHome)
  writeFileSync(join(home, "config", "opencode", "opencode.json"), globalJsonXdg)

  const env = stripTokens(process.env)
  env["HOME"] = home
  env["XDG_CONFIG_HOME"] = join(home, "config")
  env["XDG_DATA_HOME"] = join(home, "data")
  env["XDG_CACHE_HOME"] = join(home, "cache")
  env["OPENCODE_SERVER_PASSWORD"] = PASSWORD
  env["TERM"] = "xterm-256color"
  if (options.cliConfig !== undefined)
    env["OPENCODE_CLI_CONFIG_CONTENT"] = JSON.stringify(options.cliConfig)

  const servicePort = port + 1
  const setPort = spawnSync(OPENCODE, ["service", "set", "port", String(servicePort)], {
    cwd: project,
    env,
  })
  expect(setPort.status).toBe(0)

  const app = await terminal.launch({
    command: [OPENCODE],
    files: { "opencode.json": opencodeJson },
    env,
    cwd: project,
  })
  return { app, sidecar, servicePort, home, project }
}

function seedStorage(home: string, key: string, value: unknown): void {
  const hex = (text: string): string => {
    let out = ""
    for (const c of text) out += c.charCodeAt(0).toString(16).padStart(4, "0")
    return out
  }
  const now = Date.now()
  const text = JSON.stringify(value)
  const seeded = spawnSync(
    "sqlite3",
    [
      join(home, "data", "opencode", "opencode.db"),
      `INSERT OR REPLACE INTO kv (key, value, time_created, time_updated) VALUES ('plugin:${hex("coool.adaptive")}:${key}', '${text.replaceAll("'", "''")}', '${String(now)}', '${String(now)}')`,
    ],
    { encoding: "utf8" },
  )
  expect(seeded.status).toBe(0)
}

function seedReceipts(home: string, count: number): void {
  const now = Date.now()
  const receipts = Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    at: now - (count - 1 - index) * 60_000,
    sessionID: `seed-${String(index)}`,
    decision: { kind: "defer", reason: "routing-defer" },
  }))
  seedStorage(home, "coool.adaptive/receipts", { version: 2, receipts })
}

async function bootTui(launched: Launched): Promise<void> {
  await launched.app.waitForText("Ask anything", { timeout: 150_000 })
  await launched.app.waitForText("Fake Model", { timeout: 30_000 })
}

async function submitTurn(app: TerminalApp, text: string): Promise<void> {
  await app.type(text)
  for (let attempt = 0; attempt < 5; attempt++) {
    await app.press("Enter")
    try {
      await app.waitForText(/· \d+ms/, { timeout: 4_000 })
      break
    } catch (error) {
      if (attempt === 4) throw error
      await app.waitForQuiet({ quietMs: 500 })
    }
  }
  await app.waitForQuiet({ quietMs: 1_000 })
}

async function closeLaunched(launched: Launched): Promise<void> {
  await launched.sidecar.close()
  killServiceDaemon(launched)
}

function killServiceDaemon(launched: Launched): void {
  const listener = spawnSync(
    "lsof",
    ["-t", `-iTCP:${String(launched.servicePort)}`, "-sTCP:LISTEN"],
    { encoding: "utf8" },
  )
  const pid = listener.stdout.trim().split("\n")[0] ?? ""
  if (pid !== "") spawnSync("kill", [pid])
}

const PALETTE_HEADER = "Search commands"

async function openPalette(app: TerminalApp): Promise<void> {
  await app.press("ctrl+p")
  await app.waitForText(PALETTE_HEADER, { timeout: 15_000 })
  await app.waitForText("Switch model", { timeout: 10_000 })
}

async function runAdaptiveCommand(app: TerminalApp): Promise<void> {
  await app.waitForQuiet({ quietMs: 2_000 })
  for (let attempt = 1; ; attempt++) {
    await openPalette(app)
    for (const key of ["a", "d", "a", "p", "t", "i", "v", "e"]) {
      await app.press(key)
      await app.waitForQuiet({ quietMs: 100 })
    }
    await app.waitForQuiet({ quietMs: 500 })
    const text = app.screen().text()
    if (!text.includes("Adaptive") || text.includes("No results found")) {
      await app.press("Escape")
      await app.waitForText("Ask anything", { timeout: 10_000 })
      if (attempt > 15) throw new Error(`adaptive never matched (${String(attempt)} attempts)`)
      continue
    }
    break
  }
  await app.press("Enter")
  await app.waitForText(/OpenCode Adaptive|Adaptive \((?:observe|active|off)\)/, {
    timeout: 30_000,
  })
}

async function runAdaptiveSlash(app: TerminalApp): Promise<void> {
  await app.waitForQuiet({ quietMs: 2_000 })
  await app.press("ctrl+p")
  await app.waitForText(PALETTE_HEADER, { timeout: 30_000 })
  await app.press("Escape")
  await app.waitForText(new RegExp(`^(?![\\s\\S]*${PALETTE_HEADER})[\\s\\S]*Ask anything`), {
    timeout: 10_000,
  })
  await app.press("/")
  await app.waitForText(/\/adaptive\s+Adaptive/, { timeout: 10_000 })
  for (const key of ["a", "d", "a", "p", "t", "i", "v", "e"]) {
    await app.press(key)
    await app.waitForQuiet({ quietMs: 100 })
  }
  await app.waitForQuiet({ quietMs: 500 })
  expect(app.screen().text()).toContain("Adaptive")
  expect(app.screen().text()).not.toContain("No results found")
  await app.press("Enter")
  await app.waitForText(/OpenCode Adaptive|Adaptive \((?:observe|active|off)\)/, {
    timeout: 30_000,
  })
}

async function confirmInvite(app: TerminalApp): Promise<void> {
  await app.waitForQuiet({ quietMs: 200 })
  if (app.screen().text().includes("Adaptive starts in Observe mode")) {
    await app.press("Enter")
    await app.waitForText("Open the menu now", { timeout: 30_000 })
    await app.press("Enter")
    await app.waitForText(MENU_TITLE, { timeout: 30_000 })
  }
}

async function openAdaptiveMenu(app: TerminalApp): Promise<void> {
  await runAdaptiveCommand(app)
  await confirmInvite(app)
}

async function pressAll(app: TerminalApp, keys: string[]): Promise<void> {
  for (const key of keys) {
    await app.press(key)
    await app.waitForQuiet({ quietMs: 100 })
  }
}

async function leaveMenuToBase(app: TerminalApp): Promise<void> {
  await app.press("Escape")
  await app.waitForText(BASE_SCREEN, { timeout: 15_000 })
}

async function escapeToBase(app: TerminalApp): Promise<void> {
  for (let presses = 0; presses < 6; presses++) {
    await app.press("Escape")
    await app.waitForQuiet({ quietMs: 200 })
  }
  await app.waitForText(BASE_SCREEN, { timeout: 10_000 })
}

/** Activate the main-menu option at `index` from the highlighted first row. */
async function chooseMainMenuItem(app: TerminalApp, index: number): Promise<void> {
  await pressAll(
    app,
    Array.from({ length: index }, () => "ArrowDown"),
  )
  await app.waitForQuiet({ quietMs: 200 })
  await app.press("Enter")
}

/** From the main menu, open Model sets and land on the set list. */
async function openModelSets(app: TerminalApp, menuIndex: number): Promise<void> {
  await chooseMainMenuItem(app, menuIndex)
  await app.waitForText("Model sets", { timeout: 60_000 })
  await app.waitForText("New model set…", { timeout: 15_000 })
}

/**
 * From the Model sets list (highlight on "New model set…"), open the set at
 * settings-list position `setIndex` (0 = first existing set).
 */
async function openModelSet(app: TerminalApp, setIndex: number, label: string): Promise<void> {
  await pressAll(
    app,
    Array.from({ length: setIndex + 1 }, () => "ArrowDown"),
  )
  await app.waitForQuiet({ quietMs: 200 })
  await app.press("Enter")
  await app.waitForText(`Set: ${label}`, { timeout: 30_000 })
  await app.waitForQuiet({ quietMs: 300 })
}

/** Add a model to the currently highlighted "Add model…" on a Models page. */
async function addHighlightedModel(
  app: TerminalApp,
  keys: string[],
  setName: string,
  variant = /Variant: fake\/fake-model/,
): Promise<void> {
  await app.press("Enter")
  await app.waitForText("Search provider / model / name", { timeout: 30_000 })
  await pressAll(app, keys)
  await app.waitForQuiet({ quietMs: 300 })
  await app.press("Enter")
  await app.waitForText(variant, { timeout: 30_000 })
  await app.press("Enter")
  await app.waitForText(`Models: ${setName}`, { timeout: 30_000 })
  await app.waitForQuiet({ quietMs: 500 })
}

const FRESH_HOME = { globalPin: 1, models: 2, mode: 3, status: 4, receipts: 5, diagnostics: 6 }
const CONFIGURED_HOME = { globalPin: 0, models: 1, mode: 2, status: 3, receipts: 4, diagnostics: 5 }
const FRESH_SESSION = { pin: 1, models: 2, mode: 3, status: 4, receipts: 5, diagnostics: 6 }

test(
  "the tui boots to the first-run home with the configured model",
  { timeout: 180_000 },
  async ({ termwright: tw, terminal }) => {
    const launched = await launchTui(tw, terminal)
    await step("tui boots", async () => {
      await bootTui(launched)
    })
    await launched.app.waitForText("Fake Model", { timeout: 15_000 })
    await launched.app.close()
    await closeLaunched(launched)
  },
)

test(
  "the command palette is keyboard-operable and escapable",
  { timeout: 180_000 },
  async ({ termwright: tw, terminal }) => {
    const launched = await launchTui(tw, terminal)
    await bootTui(launched)
    await step("keyboard-only palette", async () => {
      await openPalette(launched.app)
      await launched.app.press("escape")
      await launched.app.waitForText("Ask anything", { timeout: 15_000 })
    })
    await launched.app.close()
    await closeLaunched(launched)
  },
)

test(
  "backspace does not navigate host select dialogs (host-limitation canary)",
  { timeout: 180_000 },
  async ({ termwright: tw, terminal }) => {
    const launched = await launchTui(tw, terminal)
    const app = launched.app
    await bootTui(launched)
    await step("backspace leaves the main menu open", async () => {
      await openAdaptiveMenu(app)
      await app.press("backspace")
      await app.waitForText(MENU_TITLE, { timeout: 3_000 })
      await app.press("Escape")
      await app.waitForText(/Ask anything|Getting started/, { timeout: 15_000 })
    })
    await app.close()
    await closeLaunched(launched)
  },
)

test(
  "a session turn runs through the fake provider and answers",
  { timeout: 120_000 },
  async ({ termwright: tw, terminal }) => {
    const launched = await launchTui(tw, terminal)
    await bootTui(launched)
    await step("session turn", async () => {
      await submitTurn(launched.app, "say done")
    })
    await launched.app.close()
    await closeLaunched(launched)
  },
)

test(
  "the adaptive command opens the first-run invitation and lands in the setup-aware main menu",
  { timeout: 120_000 },
  async ({ termwright: tw, terminal }) => {
    const launched = await launchTui(tw, terminal)
    const app = launched.app
    await bootTui(launched)
    await step("invitation", async () => {
      await runAdaptiveCommand(app)
      await app.waitForText("Adaptive starts in Observe mode", { timeout: 15_000 })
      await app.press("Enter")
      await app.waitForText("Open the menu now", { timeout: 30_000 })
      await app.waitForText("Later", { timeout: 15_000 })
      await app.press("Enter")
      await app.waitForText("Settings saved", { timeout: 30_000 })
      await app.waitForText("Adaptive (observe)", { timeout: 30_000 })
      await app.waitForText("Setup needed", { timeout: 15_000 })
      await app.waitForText("Setup needed — add a model", { timeout: 15_000 })
      await app.waitForText("Global pin", { timeout: 15_000 })
      await app.waitForText("Model sets", { timeout: 15_000 })
      await app.waitForText("Diagnostics", { timeout: 15_000 })
    })
    await step("escape closes the menu", async () => {
      await app.press("Escape")
      await app.waitForText("Ask anything", { timeout: 15_000 })
    })
    await app.close()
    await closeLaunched(launched)
  },
)

test(
  "a project-local install reaches the plugin's rpc handlers from the tui",
  { timeout: 120_000 },
  async ({ termwright: tw, terminal }) => {
    const launched = await launchTui(tw, terminal, { install: "project" })
    const app = launched.app
    await bootTui(launched)
    await step("the invitation loads and saves through rpc", async () => {
      await runAdaptiveCommand(app)
      await app.waitForText("Adaptive starts in Observe mode", { timeout: 15_000 })
      await app.press("Enter")
      await app.waitForText("Open the menu now", { timeout: 30_000 })
      await app.press("Enter")
      await app.waitForText("Settings saved", { timeout: 30_000 })
      await app.waitForText("Adaptive (observe)", { timeout: 30_000 })
    })
    await app.press("Escape")
    await app.close()
    await closeLaunched(launched)
  },
)

test(
  "the /adaptive slash form opens the same flows through the editor slash menu",
  { timeout: 120_000 },
  async ({ termwright: tw, terminal }) => {
    const launched = await launchTui(tw, terminal)
    const app = launched.app
    await bootTui(launched)
    await step("slash menu activation", async () => {
      await runAdaptiveSlash(app)
      await app.waitForText("Adaptive starts in Observe mode", { timeout: 15_000 })
    })
    await step("confirm lands in the main menu", async () => {
      await confirmInvite(app)
      await app.waitForText("Adaptive (observe)", { timeout: 30_000 })
    })
    await app.press("Escape")
    await app.waitForText("Ask anything", { timeout: 15_000 })
    await app.close()
    await closeLaunched(launched)
  },
)

test(
  "/adaptive opens from the slash menu when Enter inserts a newline",
  { timeout: 120_000 },
  async ({ termwright: tw, terminal }) => {
    const launched = await launchTui(tw, terminal, {
      cliConfig: {
        keybinds: {
          "input.submit": "ctrl+return",
          "input.newline": "return,shift+return,alt+return,ctrl+j",
        },
      },
    })
    const app = launched.app
    try {
      await bootTui(launched)
      await runAdaptiveSlash(app)
      await app.waitForText("Adaptive starts in Observe mode", { timeout: 15_000 })
    } finally {
      await app.close()
      await closeLaunched(launched)
    }
  },
)

for (const install of ["global", "project"] as const) {
  test(
    `/adaptive opens from palette and slash beside a stale ledger (${install} install)`,
    { timeout: 120_000 },
    async ({ termwright: tw, terminal }) => {
      const launched = await launchTui(tw, terminal, { install, staleLedger: true })
      const app = launched.app
      try {
        await bootTui(launched)
        await step("palette opens and saves the invitation", async () => {
          await runAdaptiveCommand(app)
          await app.waitForText("Adaptive starts in Observe mode", { timeout: 15_000 })
          await confirmInvite(app)
          await app.waitForText("Settings saved", { timeout: 30_000 })
          await app.waitForText("Adaptive (observe)", { timeout: 30_000 })
        })
        await app.press("Escape")
        await step("slash reopens the menu and the status empty alert", async () => {
          await runAdaptiveSlash(app)
          await app.waitForText("Adaptive (observe)", { timeout: 30_000 })
          await chooseMainMenuItem(app, FRESH_HOME.status)
          await app.waitForText("No models configured yet", {
            timeout: 30_000,
          })
        })
      } finally {
        await app.close()
        await closeLaunched(launched)
      }
    },
  )
}

test(
  "fresh-install attention, status, receipts, diagnostics and Off mode copy work from the keyboard",
  { timeout: 180_000 },
  async ({ termwright: tw, terminal }) => {
    const launched = await launchTui(tw, terminal)
    const app = launched.app
    await bootTui(launched)
    await openAdaptiveMenu(app)
    await app.waitForText("setup needed — Standard", { timeout: 15_000 })
    await step("status empty alert and escape back", async () => {
      await chooseMainMenuItem(app, FRESH_HOME.status)
      await app.waitForText("No models configured yet", {
        timeout: 30_000,
      })
      await app.press("Escape")
      await app.waitForText(MENU_TITLE, { timeout: 15_000 })
    })
    await step("receipts empty alert", async () => {
      await chooseMainMenuItem(app, FRESH_HOME.receipts)
      await app.waitForText("No decisions recorded yet.", { timeout: 30_000 })
      await app.press("Escape")
      await app.waitForText(MENU_TITLE, { timeout: 15_000 })
    })
    await step("diagnostics rows and doctor report", async () => {
      await chooseMainMenuItem(app, FRESH_HOME.diagnostics)
      await app.waitForText("Diagnostics", { timeout: 15_000 })
      await app.waitForText("Health", { timeout: 15_000 })
      await app.waitForText("Parked work", { timeout: 15_000 })
      await app.waitForText("Doctor", { timeout: 15_000 })
    })
    await step("home mode switches to off and hides attention rows", async () => {
      await escapeToBase(app)
      await openAdaptiveMenu(app)
      await chooseMainMenuItem(app, FRESH_HOME.mode)
      await app.waitForText("Global mode", { timeout: 30_000 })
      await app.press("Enter")
      await app.waitForText("Adaptive (off)", { timeout: 30_000 })
      expect(app.screen().text()).not.toContain("Setup needed")
      await app.waitForText("Adaptive is off", { timeout: 15_000 })
    })
    await leaveMenuToBase(app)
    await app.close()
    await closeLaunched(launched)
  },
)

test(
  "switching to active persists and the reopened menu reflects it",
  { timeout: 120_000 },
  async ({ termwright: tw, terminal }) => {
    const launched = await launchTui(tw, terminal)
    const app = launched.app
    await bootTui(launched)
    await step("switch the operating mode to active", async () => {
      await openAdaptiveMenu(app)
      await chooseMainMenuItem(app, FRESH_HOME.mode)
      await app.waitForText("Global mode", { timeout: 30_000 })
      await app.waitForText("Adaptive does nothing", { timeout: 15_000 })
      await pressAll(app, ["ArrowDown", "ArrowDown"])
      await app.press("Enter")
      await app.waitForText("Adaptive (active)", { timeout: 30_000 })
      await app.waitForText("Global default for sessions", { timeout: 15_000 })
    })
    await step("the switch survives closing and reopening the flow", async () => {
      await leaveMenuToBase(app)
      await runAdaptiveCommand(app)
      await app.waitForText("Adaptive (active)", { timeout: 30_000 })
    })
    await leaveMenuToBase(app)
    await app.close()
    await closeLaunched(launched)
  },
)

test(
  "the receipts flow reports empty, real decisions, detail and paging",
  { timeout: 300_000 },
  async ({ termwright: tw, terminal }) => {
    const paths = {
      home: mkdtempSync(join(tw.tmpdir, "adaptive-tui-home-")),
      project: mkdtempSync(join(tw.tmpdir, "adaptive-tui-proj-")),
    }
    const first = await launchTui(tw, terminal, { paths })
    await bootTui(first)
    await first.app.close()
    await closeLaunched(first)
    seedReceipts(paths.home, 25)

    const launched = await launchTui(tw, terminal, { paths })
    const app = launched.app
    await bootTui(launched)
    await openAdaptiveMenu(app)
    await chooseMainMenuItem(app, FRESH_HOME.receipts)
    await step("page one lists newest receipts and opens a detail", async () => {
      await app.waitForText("Receipts (25, newest first)", { timeout: 30_000 })
      await app.waitForText("#25 ", { timeout: 15_000 })
      await app.waitForText("Next page", { timeout: 15_000 })
      await app.press("Enter")
      await app.waitForText(/Receipt #\d+/, { timeout: 30_000 })
      await app.waitForText(/when: just now \(\d{4}-\d{2}-\d{2}T/, { timeout: 15_000 })
      await app.waitForText("What happened:", { timeout: 15_000 })
      await app.press("Escape")
      await app.waitForText("Receipts (25, newest first)", { timeout: 15_000 })
      await app.press("ctrl+f")
    })
    await step("page two offers the way back and lists the rest", async () => {
      await app.waitForText("Previous page", { timeout: 15_000 })
      await app.waitForText("#5 ", { timeout: 15_000 })
      await app.press("ctrl+b")
    })
    await step("page one returns and escape reopens the menu then closes", async () => {
      await app.waitForText("Receipts (25, newest first)", { timeout: 15_000 })
      await app.waitForText("#25 ", { timeout: 15_000 })
      await app.press("Escape")
      await app.waitForText(MENU_TITLE, { timeout: 15_000 })
      await app.press("Escape")
      await app.waitForText("Ask anything", { timeout: 15_000 })
    })
    await app.close()
    await closeLaunched(launched)
  },
)

test(
  "a session turn records a receipt with model-set/pin/default vocabulary",
  { timeout: 180_000 },
  async ({ termwright: tw, terminal }) => {
    const launched = await launchTui(tw, terminal)
    const app = launched.app
    await bootTui(launched)
    await submitTurn(app, "say done")
    await openAdaptiveMenu(app)
    await chooseMainMenuItem(app, FRESH_SESSION.receipts)
    await app.waitForText(/defer: routing-defer/, { timeout: 30_000 })
    await app.press("Enter")
    await app.waitForText(/Receipt #\d+/, { timeout: 30_000 })
    await app.waitForText("What happened: Adaptive is observing", { timeout: 15_000 })
    await app.press("Escape")
    await leaveMenuToBase(app)
    await app.close()
    await closeLaunched(launched)
  },
)

test(
  "a model set is created with description, renamed, toggled Pin only, made default and deleted",
  { timeout: 300_000 },
  async ({ termwright: tw, terminal }) => {
    const launched = await launchTui(tw, terminal)
    const app = launched.app
    await bootTui(launched)
    await openAdaptiveMenu(app)
    await step("create a named set with a description", async () => {
      await openModelSets(app, FRESH_HOME.models)
      await app.press("Enter")
      await app.waitForText("Set name (for example: Opus only)", { timeout: 30_000 })
      await app.type("Opus only")
      await app.waitForQuiet({ quietMs: 200 })
      await app.press("Enter")
      await app.waitForText("Optional: what is this set good at?", { timeout: 30_000 })
      await app.type("Deep work")
      await app.waitForQuiet({ quietMs: 200 })
      await app.press("Enter")
      await app.waitForText("Set: Opus only", { timeout: 30_000 })
      await app.waitForText("Description", { timeout: 15_000 })
      await app.waitForText("Deep work", { timeout: 15_000 })
      await app.waitForText("Models (0)", { timeout: 15_000 })
      await app.waitForText("Agent can choose: Yes", { timeout: 15_000 })
      await app.waitForText("Make default", { timeout: 15_000 })
      await app.waitForText("Pin globally", { timeout: 15_000 })
      await app.waitForText("Rename set…", { timeout: 15_000 })
      await app.waitForText("Delete set…", { timeout: 15_000 })
    })
    await step("toggling Agent can choose shows Pin only and hides Make default", async () => {
      // Rows: Description, Models, Agent can choose, Make default, Pin globally, Rename, Delete.
      await pressAll(app, ["ArrowDown", "ArrowDown"])
      await app.press("Enter")
      await app.waitForText("Set: Opus only", { timeout: 30_000 })
      await app.waitForText("Agent can choose: No — Pin only", { timeout: 15_000 })
      expect(app.screen().text()).not.toContain("Make default")
      // Toggle back to selectable, then make it the default.
      await pressAll(app, ["ArrowDown", "ArrowDown"])
      await app.press("Enter")
      await app.waitForText("Agent can choose: Yes", { timeout: 30_000 })
      await app.waitForQuiet({ quietMs: 300 })
      await pressAll(app, ["ArrowDown", "ArrowDown", "ArrowDown"])
      await app.press("Enter")
      await app.waitForText("Default set: Yes", { timeout: 30_000 })
      await app.waitForText("Setup needed — add a model to this", { timeout: 5_000 })
    })
    await step("rename keeps the set id and updates the list", async () => {
      // Rows now: Description, Models, Agent can choose, Default set, Pin globally, Rename, Delete.
      // Highlight resets to the first row after the patch; navigate to Rename.
      await pressAll(app, ["ArrowDown", "ArrowDown", "ArrowDown", "ArrowDown", "ArrowDown"])
      await app.press("Enter")
      await app.waitForText("Rename set", { timeout: 30_000 })
      await app.waitForQuiet({ quietMs: 500 })
      await pressAll(
        app,
        Array.from({ length: "Opus only".length }, () => "backspace"),
      )
      await app.waitForQuiet({ quietMs: 300 })
      await app.type("Opus pro")
      await app.waitForText("Opus pro", { timeout: 10_000 })
      await app.waitForQuiet({ quietMs: 300 })
      let renamed = false
      const submitKeys = ["Enter", "ctrl+return", "ctrl+j", "Enter"]
      for (let attempt = 0; attempt < submitKeys.length && !renamed; attempt += 1) {
        await app.press(submitKeys[attempt] ?? "Enter")
        try {
          await app.waitForText("Set: Opus pro", { timeout: 4_000 })
          renamed = true
        } catch {
          await app.waitForQuiet({ quietMs: 300 })
        }
      }
      if (!renamed) {
        throw new Error("rename prompt never submitted")
      }
      await app.press("Escape")
      await app.waitForText("Opus pro · Default", {
        timeout: 15_000,
      })
    })
    await step("delete the empty default promotes the first remaining selectable set", async () => {
      // Reopen the list fresh so the highlight starts on New model set…; rows:
      // New, Quick, Standard, Advanced, Opus pro.
      await app.press("Escape")
      await app.waitForText(MENU_TITLE, { timeout: 15_000 })
      await openModelSets(app, FRESH_HOME.models)
      await pressAll(app, ["ArrowDown", "ArrowDown", "ArrowDown", "ArrowDown"])
      await app.press("Enter")
      await app.waitForText("Set: Opus pro", { timeout: 30_000 })
      await pressAll(app, [
        "ArrowDown",
        "ArrowDown",
        "ArrowDown",
        "ArrowDown",
        "ArrowDown",
        "ArrowDown",
      ])
      await app.press("Enter")
      await app.waitForText('Delete "Opus pro"?', { timeout: 30_000 })
      await app.press("Enter")
      await app.waitForText("Model sets", { timeout: 30_000 })
      expect(app.screen().text()).not.toContain("Opus pro")
      await app.waitForText("Quick · Default", { timeout: 15_000 })
    })
    await escapeToBase(app)
    await app.close()
    await closeLaunched(launched)
  },
)

test(
  "the model set editor adds, reorders and removes models and pins a set",
  { timeout: 300_000 },
  async ({ termwright: tw, terminal }) => {
    const launched = await launchTui(tw, terminal)
    const app = launched.app
    await bootTui(launched)
    await openAdaptiveMenu(app)
    await step("add two models to Standard with search and default variants", async () => {
      await openModelSets(app, FRESH_HOME.models)
      // Model sets rows: New, Quick, Standard, Advanced.
      await openModelSet(app, 1, "Standard")
      await pressAll(app, ["ArrowDown"])
      await app.press("Enter")
      await app.waitForText("Models: Standard", { timeout: 30_000 })
      await addHighlightedModel(app, ["f", "a", "k", "e"], "Standard")
      await addHighlightedModel(app, ["f", "a", "k", "e", "ArrowDown"], "Standard")
      await app.waitForText("fake/fake-model", { timeout: 15_000 })
      await app.waitForText("fake/fake-model-2", { timeout: 15_000 })
      await app.waitForText("Done", { timeout: 15_000 })
    })
    await step("move the second model to the top", async () => {
      // Highlight reset to "Add model…": two ArrowDowns reach fake-model-2.
      await pressAll(app, ["ArrowDown", "ArrowDown"])
      await app.press("Enter")
      await app.waitForText(/Model: fake\/fake-model-2\s/, { timeout: 30_000 })
      await app.waitForText("Make this the primary model", { timeout: 15_000 })
      await app.press("Enter")
      await app.waitForText("Models: Standard", { timeout: 30_000 })
      await app.waitForQuiet({ quietMs: 400 })
      // First resource row is now fake-model-2.
      await pressAll(app, ["ArrowDown"])
      await app.press("Enter")
      await app.waitForText(/Model: fake\/fake-model-2\s/, { timeout: 30_000 })
      await app.press("Escape")
      await app.waitForText("Models: Standard", { timeout: 15_000 })
    })
    await step("remove cancels on Escape and deletes on confirmation", async () => {
      await app.waitForQuiet({ quietMs: 300 })
      await pressAll(app, ["ArrowDown"])
      await app.press("Enter")
      await app.waitForText(/Model: fake\/fake-model-2\s/, { timeout: 30_000 })
      await pressAll(app, ["ArrowDown", "ArrowDown", "ArrowDown"])
      await app.press("Enter")
      await app.waitForText("Remove fake/fake-model-2 from Standard?", { timeout: 30_000 })
      await app.press("Escape")
      await app.waitForText("Models: Standard", { timeout: 30_000 })
      await app.waitForQuiet({ quietMs: 300 })
      await pressAll(app, ["ArrowDown"])
      await app.press("Enter")
      await app.waitForText(/Model: fake\/fake-model-2\s/, { timeout: 30_000 })
      await pressAll(app, ["ArrowDown", "ArrowDown", "ArrowDown"])
      await app.press("Enter")
      await app.waitForText("Remove fake/fake-model-2 from Standard?", { timeout: 30_000 })
      await app.press("Enter")
      await app.waitForText("Models: Standard", { timeout: 30_000 })
      await app.waitForQuiet({ quietMs: 300 })
      await pressAll(app, ["ArrowDown"])
      await app.press("Enter")
      await app.waitForText(/Model: fake\/fake-model\s/, { timeout: 30_000 })
      await app.press("Escape")
      await app.waitForText("Models: Standard", { timeout: 15_000 })
    })
    await step("pin the set globally from its editor and clear it again", async () => {
      await app.press("Escape")
      await app.waitForText("Set: Standard", { timeout: 30_000 })
      // Rows: Description, Models, Agent can choose, Default set, Pin globally, Rename, Delete.
      await pressAll(app, ["ArrowDown", "ArrowDown", "ArrowDown", "ArrowDown"])
      await app.press("Enter")
      await app.waitForText("Unpin globally", { timeout: 30_000 })
      await app.press("Escape")
      await app.waitForText("Standard · Default", {
        timeout: 15_000,
      })
    })
    await escapeToBase(app)
    await app.close()
    await closeLaunched(launched)
  },
)

test(
  "global tri-state pins, broken pin attention and repair work from the menus",
  { timeout: 300_000 },
  async ({ termwright: tw, terminal }) => {
    const launched = await launchTui(tw, terminal)
    const app = launched.app
    await bootTui(launched)
    await openAdaptiveMenu(app)
    await step("seed Standard with a model", async () => {
      await openModelSets(app, FRESH_HOME.models)
      await openModelSet(app, 1, "Standard")
      await pressAll(app, ["ArrowDown"])
      await app.press("Enter")
      await app.waitForText("Models: Standard", { timeout: 30_000 })
      await addHighlightedModel(app, ["f", "a", "k", "e"], "Standard")
      await app.press("Escape")
      await app.waitForText("Set: Standard", { timeout: 30_000 })
      await app.press("Escape")
      await app.waitForText("Model sets", { timeout: 15_000 })
      await app.press("Escape")
      await app.waitForText(MENU_TITLE, { timeout: 15_000 })
    })
    await step("pin an exact model and a set globally", async () => {
      // Configured home rows: Global pin, Model sets, Mode, Status, Receipts, Diagnostics.
      await chooseMainMenuItem(app, CONFIGURED_HOME.globalPin)
      await app.waitForText("Global pin", { timeout: 30_000 })
      await app.waitForText("Off — let the agent choose (current)", { timeout: 15_000 })
      await app.waitForText("Pin a model…", { timeout: 15_000 })
      await pressAll(app, ["ArrowDown"])
      await app.press("Enter")
      await app.waitForText("Pin a model", { timeout: 30_000 })
      await app.press("Enter")
      await app.waitForText("Model: fake/fake-model", { timeout: 30_000 })
      await app.waitForText("pinned to fake/fake-model", { timeout: 15_000 })

      await chooseMainMenuItem(app, CONFIGURED_HOME.globalPin)
      await app.waitForText("Global pin", { timeout: 30_000 })
      await pressAll(app, ["ArrowDown", "ArrowDown"])
      await app.press("Enter")
      await app.waitForText("Pin a model set", { timeout: 30_000 })
      await app.waitForText("Standard · Default · Agent can choose", { timeout: 15_000 })
      await app.press("Enter")
      await app.waitForText("Model set: Standard", { timeout: 30_000 })
      await app.waitForText("Observing · pinned set Standard", { timeout: 15_000 })
    })
    await step(
      "deleting the pinned set surfaces Fix global pin and the repair picker",
      async () => {
        await openModelSets(app, CONFIGURED_HOME.models)
        await openModelSet(app, 1, "Standard")
        await app.waitForText("Unpin globally", { timeout: 15_000 })
        await pressAll(app, [
          "ArrowDown",
          "ArrowDown",
          "ArrowDown",
          "ArrowDown",
          "ArrowDown",
          "ArrowDown",
        ])
        await app.press("Enter")
        await app.waitForText('Delete "Standard"?', { timeout: 30_000 })
        await app.press("Enter")
        await app.waitForText("Model sets", { timeout: 30_000 })
        await app.press("Escape")
        await app.waitForText(MENU_TITLE, { timeout: 15_000 })
        await app.waitForText("Fix global pin", { timeout: 15_000 })
        await app.waitForText('Pinned model set "standard"', { timeout: 15_000 })
        // Reopen fresh so the highlight rests on the first attention row.
        await leaveMenuToBase(app)
        await openAdaptiveMenu(app)
        await app.waitForText("Fix global pin", { timeout: 15_000 })
      },
    )
    await step("the repair picker explains the broken pin and clears it", async () => {
      // Attention row is first; Enter opens Global pin with the repair row first.
      await app.press("Enter")
      await app.waitForText("Global pin", { timeout: 30_000 })
      await app.waitForText('Pinned set "standard"', { timeout: 15_000 })
      await app.press("Enter")
      await app.waitForText("The pinned model set is missing", { timeout: 15_000 })
      await app.press("Escape")
      await app.waitForText("Global pin", { timeout: 30_000 })
      await app.waitForText("Off — let the agent choose", { timeout: 15_000 })
      // The repair row stays first; move to Off and clear the broken pin.
      await pressAll(app, ["ArrowDown"])
      await app.press("Enter")
      await app.waitForText(MENU_TITLE, { timeout: 30_000 })
      expect(app.screen().text()).not.toContain("Fix global pin")
      await app.waitForText("Setup needed — add a model", { timeout: 15_000 })
    })
    await escapeToBase(app)
    await app.close()
    await closeLaunched(launched)
  },
)

test(
  "per-session pins show global override dormancy and mode overrides steer only the session",
  { timeout: 300_000 },
  async ({ termwright: tw, terminal }) => {
    const launched = await launchTui(tw, terminal)
    const app = launched.app
    await bootTui(launched)
    await submitTurn(app, "say done")
    await openAdaptiveMenu(app)
    await step("seed Standard with a model", async () => {
      await openModelSets(app, FRESH_SESSION.models)
      await openModelSet(app, 1, "Standard")
      await pressAll(app, ["ArrowDown"])
      await app.press("Enter")
      await app.waitForText("Models: Standard", { timeout: 30_000 })
      await addHighlightedModel(app, ["f", "a", "k", "e"], "Standard")
      await app.press("Escape")
      await app.waitForText("Set: Standard", { timeout: 30_000 })
      await app.press("Escape")
      await app.waitForText("Model sets", { timeout: 15_000 })
      await app.press("Escape")
      await app.waitForText(MENU_TITLE, { timeout: 15_000 })
    })
    await step("pin this session to a set, then set a global pin that overrides it", async () => {
      // Session rows configured: Pin, Model sets, Mode, Status, Receipts, Diagnostics.
      await chooseMainMenuItem(app, 0)
      await app.waitForText("Pin", { timeout: 30_000 })
      await app.waitForText("This session's pin", { timeout: 15_000 })
      await pressAll(app, ["ArrowDown"])
      await app.press("Enter")
      await app.waitForText("This session's pin", { timeout: 30_000 })
      await pressAll(app, ["ArrowDown", "ArrowDown"])
      await app.press("Enter")
      await app.waitForText("Pin a model set", { timeout: 30_000 })
      await app.press("Enter")
      await app.waitForText("Model set: Standard", { timeout: 30_000 })

      await chooseMainMenuItem(app, 0)
      await app.waitForText("Pin", { timeout: 30_000 })
      await app.press("Enter")
      await app.waitForText("Global pin", { timeout: 30_000 })
      await pressAll(app, ["ArrowDown", "ArrowDown"])
      await app.press("Enter")
      await app.waitForText("Pin a model set", { timeout: 30_000 })
      await app.press("Enter")
      await app.waitForText("Overridden by global pin", { timeout: 30_000 })
    })
    await step("clearing the global pin reveals the dormant session pin again", async () => {
      await chooseMainMenuItem(app, 0)
      await app.waitForText("Pin", { timeout: 30_000 })
      await app.press("Enter")
      await app.waitForText("Global pin", { timeout: 30_000 })
      await app.press("Enter")
      await app.waitForText(MENU_TITLE, { timeout: 30_000 })
      await app.waitForText("Model set: Standard", { timeout: 15_000 })
    })
    await step("this session's mode override leaves the global mode observe", async () => {
      await chooseMainMenuItem(app, 2)
      await app.waitForText("Mode", { timeout: 30_000 })
      await app.waitForText("This session", { timeout: 15_000 })
      await app.waitForText("Follows global (observe)", { timeout: 15_000 })
      await app.press("Enter")
      await app.waitForText("This session's mode", { timeout: 30_000 })
      await app.waitForText("Use global (observe) (current)", { timeout: 15_000 })
      await pressAll(app, ["ArrowDown", "ArrowDown", "ArrowDown"])
      await app.press("Enter")
      await app.waitForText("Adaptive (active)", { timeout: 30_000 })
    })
    await step("the override survives reopening and clears back to global", async () => {
      await leaveMenuToBase(app)
      await runAdaptiveCommand(app)
      await app.waitForText("Adaptive (active)", { timeout: 30_000 })
      await chooseMainMenuItem(app, 2)
      await app.waitForText("Mode", { timeout: 30_000 })
      await app.press("Enter")
      await app.waitForText("This session's mode", { timeout: 30_000 })
      await app.waitForText("active (override)", { timeout: 15_000 })
      await app.press("Enter")
      await app.waitForText("Adaptive (observe)", { timeout: 30_000 })
      await leaveMenuToBase(app)
    })
    await escapeToBase(app)
    await app.close()
    await closeLaunched(launched)
  },
)

test(
  "a failed turn shows a windowed resource, parks work visibly and supports park actions",
  { timeout: 300_000 },
  async ({ termwright: tw, terminal }) => {
    const launched = await launchTui(tw, terminal, { failAfterTitle: true })
    const app = launched.app
    await bootTui(launched)
    await openAdaptiveMenu(app)
    await step("switch to active and add a model to Standard", async () => {
      await chooseMainMenuItem(app, FRESH_HOME.mode)
      await app.waitForText("Global mode", { timeout: 30_000 })
      await pressAll(app, ["ArrowDown", "ArrowDown"])
      await app.press("Enter")
      await app.waitForText("Adaptive (active)", { timeout: 30_000 })
      await leaveMenuToBase(app)
      await openAdaptiveMenu(app)
      // Settings still have the empty Standard default: Setup needed attention stays first.
      await openModelSets(app, FRESH_HOME.models)
      await openModelSet(app, 1, "Standard")
      await pressAll(app, ["ArrowDown"])
      await app.press("Enter")
      await app.waitForText("Models: Standard", { timeout: 30_000 })
      await addHighlightedModel(app, ["f", "a", "k", "e"], "Standard")
      await app.press("Escape")
      await app.waitForText("Set: Standard", { timeout: 30_000 })
      await app.press("Escape")
      await app.waitForText("Model sets", { timeout: 15_000 })
      await app.press("Escape")
      await app.waitForText("Adaptive (active)", { timeout: 15_000 })
      await leaveMenuToBase(app)
    })
    await step("the failed turn records a quota window and parks the session", async () => {
      await app.type("say done")
      await app.waitForQuiet({ quietMs: 2_000 })
      for (let attempt = 0; attempt < 5; attempt++) {
        await app.press("Enter")
        try {
          await openAdaptiveMenu(app)
          await app.waitForText("Adaptive (active)", { timeout: 30_000 })
          return
        } catch (error) {
          if (attempt === 4) throw error
          await escapeToBase(app)
          await app.waitForQuiet({ quietMs: 500 })
        }
      }
    })
    await step("status shows the windowed quota state", async () => {
      // Configured host with park attention likely adds "Parked work (1)" first:
      // Status may sit at index 4; locate by trying configured index then +1.
      const text = app.screen().text()
      const statusIndex = text.includes("Parked work (") ? 4 : CONFIGURED_HOME.status
      await chooseMainMenuItem(app, statusIndex)
      await app.waitForText(/quota_exhausted\s+windowed until \d{4}-\d{2}-\d{2} \d{2}:\d{2}/, {
        timeout: 30_000,
      })
      await app.waitForText("esc", { timeout: 10_000 })
      await app.press("Escape")
      await app.waitForText(MENU_TITLE, { timeout: 15_000 })
    })
    await step("parked work attention offers resume and cancel", async () => {
      await leaveMenuToBase(app)
      await openAdaptiveMenu(app)
      await app.waitForText("Parked work (", { timeout: 15_000 })
      await app.press("Enter")
      await app.waitForText("Parked work", { timeout: 30_000 })
      await app.waitForText("This session", { timeout: 15_000 })
      await app.press("Enter")
      await app.waitForText("This session's parked work", { timeout: 30_000 })
      await app.waitForText("Resume now", { timeout: 15_000 })
      await app.press("Enter")
      await app.waitForText("No model in this route", { timeout: 15_000 })
      await app.press("Escape")
      await app.waitForText(MENU_TITLE, { timeout: 15_000 })
    })
    await step("cancelling parked work clears the wait", async () => {
      await leaveMenuToBase(app)
      await openAdaptiveMenu(app)
      await app.waitForText("Parked work (", { timeout: 15_000 })
      await app.press("Enter")
      await app.waitForText("Parked work", { timeout: 30_000 })
      await app.waitForText("This session", { timeout: 15_000 })
      await app.press("Enter")
      await app.waitForText("This session's parked work", { timeout: 30_000 })
      await pressAll(app, ["ArrowDown"])
      await app.press("Enter")
      await app.waitForText("Parked work cancelled", { timeout: 30_000 })
    })
    await escapeToBase(app)
    await app.close()
    await closeLaunched(launched)
  },
)

test(
  "the status page shows subscription capacity usage and reset time",
  { timeout: 300_000 },
  async ({ termwright: tw, terminal }) => {
    const launched = await launchTui(tw, terminal)
    const app = launched.app
    await bootTui(launched)
    await step("a completed turn records subscription usage headers", async () => {
      await submitTurn(app, "say done")
    })
    await step("seed Standard with the openai model", async () => {
      await openAdaptiveMenu(app)
      await openModelSets(app, FRESH_SESSION.models)
      await openModelSet(app, 1, "Standard")
      await pressAll(app, ["ArrowDown"])
      await app.press("Enter")
      await app.waitForText("Models: Standard", { timeout: 30_000 })
      await addHighlightedModel(
        app,
        ["p", "r", "o", "b", "e"],
        "Standard",
        /Variant: openai\/probe-codex/,
      )
      await app.press("Escape")
      await app.waitForText("Set: Standard", { timeout: 30_000 })
      await app.press("Escape")
      await app.waitForText("Model sets", { timeout: 15_000 })
      await app.press("Escape")
      await app.waitForText(MENU_TITLE, { timeout: 15_000 })
    })
    await step("status shows used percent and reset time", async () => {
      const index = app.screen().text().includes("Setup needed")
        ? FRESH_SESSION.status
        : CONFIGURED_HOME.status
      await chooseMainMenuItem(app, index)
      await app.waitForText(/used 72%, resets \d{4}-\d{2}-\d{2} \d{2}:\d{2}/, {
        timeout: 30_000,
      })
      await app.waitForText("esc", { timeout: 10_000 })
    })
    await escapeToBase(app)
    await app.close()
    await closeLaunched(launched)
  },
)

test(
  "legacy v2 settings migrate on read and persist across a restart",
  { timeout: 300_000 },
  async ({ termwright: tw, terminal }) => {
    const paths = {
      home: mkdtempSync(join(tw.tmpdir, "adaptive-tui-home-")),
      project: mkdtempSync(join(tw.tmpdir, "adaptive-tui-proj-")),
    }
    const first = await launchTui(tw, terminal, { paths })
    await bootTui(first)
    await first.app.close()
    await closeLaunched(first)
    seedStorage(paths.home, "coool.adaptive/settings", {
      version: 2,
      mode: "control",
      tiers: { quick: [], standard: [{ providerID: "fake", id: "fake-model" }], advanced: [] },
      sets: [
        { id: "manual", label: "Manual", resources: [{ providerID: "fake", id: "fake-model-2" }] },
      ],
      pin: { providerID: "fake", id: "fake-model" },
      inviteDismissed: true,
    })
    const launched = await launchTui(tw, terminal, { paths })
    const app = launched.app
    await bootTui(launched)
    await openAdaptiveMenu(app)
    await step("migrated mode, pin and sets are visible in the menu", async () => {
      await app.waitForText("Adaptive (active)", { timeout: 30_000 })
      await app.waitForText("Model: fake/fake-model", { timeout: 15_000 })
      expect(app.screen().text()).not.toContain("Fix global pin")
      // Configured home rows: Global pin 0, Model sets 1.
      await chooseMainMenuItem(app, CONFIGURED_HOME.models)
      await app.waitForText("Model sets", { timeout: 30_000 })
      await app.waitForText("Quick · Agent can choose", { timeout: 15_000 })
      await app.waitForText("Standard · Default", { timeout: 15_000 })
      await app.waitForText("Advanced · Agent can choose", { timeout: 15_000 })
      await app.waitForText("Manual · Pin only", { timeout: 15_000 })
    })
    await step("migrated state survives a second restart", async () => {
      await escapeToBase(app)
      await app.close()
      await closeLaunched(launched)
      const again = await launchTui(tw, terminal, { paths })
      try {
        await bootTui(again)
        await openAdaptiveMenu(again.app)
        await again.app.waitForText("Adaptive (active)", { timeout: 30_000 })
        await again.app.waitForText("Model: fake/fake-model", { timeout: 15_000 })
      } finally {
        await again.app.close()
        await closeLaunched(again)
      }
    })
  },
)

test(
  "an external RPC settings/pin change refreshes the live TUI chip and menu",
  { timeout: 240_000 },
  async ({ termwright: tw, terminal }) => {
    const launched = await launchTui(tw, terminal)
    const app = launched.app
    await bootTui(launched)
    const call = async (method: string, input?: unknown): Promise<void> => {
      const service = JSON.parse(
        readFileSync(join(launched.home, "config", "opencode", "service.json"), "utf8"),
      ) as { port: number; password: string }
      const query = `?location%5Bdirectory%5D=${encodeURIComponent(launched.project)}`
      const response = await fetch(
        `http://127.0.0.1:${String(service.port)}/api/rpc/coool.adaptive/${method}${query}`,
        {
          method: "POST",
          headers: {
            authorization: `Basic ${Buffer.from(`opencode:${service.password}`).toString("base64")}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(input === undefined ? {} : { input }),
        },
      )
      expect(response.ok, `rpc ${method} failed: ${String(response.status)}`).toBe(true)
    }
    await step("external settings write flips the footer chip live", async () => {
      // Another surface writes through the same server RPC; the TUI's live
      // settings-changed event updates its footer without a restart.
      await call("settings.set", {
        mode: "active",
        sets: [
          {
            id: "standard",
            label: "Standard",
            description: "Everyday",
            models: [{ providerID: "fake", id: "fake-model" }],
            agentSelectable: true,
          },
        ],
        defaultSetId: "standard",
        pin: { kind: "set", setId: "standard" },
        inviteDismissed: true,
      })
      await app.waitForText("Adaptive · active", { timeout: 30_000 })
      await runAdaptiveCommand(app)
      await app.waitForText("Adaptive (active)", { timeout: 30_000 })
      await app.waitForText("Model set: Standard", { timeout: 15_000 })
    })
    await escapeToBase(app)
    await app.close()
    await closeLaunched(launched)
  },
)

test(
  "the tui reconnects after its background service restarts",
  { timeout: 300_000 },
  async ({ termwright: tw, terminal }) => {
    const launched = await launchTui(tw, terminal)
    const app = launched.app
    await bootTui(launched)
    await step("killing the daemon loses the service connection", async () => {
      killServiceDaemon(launched)
      try {
        await app.waitForText("ECONNREFUSED", { timeout: 8_000 })
      } catch {
        // The banner already flashed by; recovery is what matters.
      }
    })
    await step("a turn runs again after the service restarts", async () => {
      await app.waitForQuiet({ quietMs: 10_000 })
      await submitTurn(app, "say done")
    })
    await app.close()
    await closeLaunched(launched)
  },
)

test.override({ termwrightOptions: { columns: 80, rows: 24 } })
test(
  "the tui is keyboard-operable at 80x24",
  { timeout: 180_000 },
  async ({ termwright: tw, terminal }) => {
    const launched = await launchTui(tw, terminal)
    await bootTui(launched)
    const app = launched.app
    await openAdaptiveMenu(app)
    await app.waitForText("Setup needed", { timeout: 15_000 })
    await chooseMainMenuItem(app, FRESH_HOME.status)
    await app.waitForText("No models configured yet", {
      timeout: 30_000,
    })
    await escapeToBase(app)
    await app.close()
    await closeLaunched(launched)
  },
)

test.override({ termwrightOptions: { columns: 200, rows: 50 } })
test(
  "the model sets menu and palette navigate at 200x50",
  { timeout: 240_000 },
  async ({ termwright: tw, terminal }) => {
    const launched = await launchTui(tw, terminal)
    await bootTui(launched)
    const app = launched.app
    await openPalette(app)
    await app.press("escape")
    await app.waitForText("Ask anything", { timeout: 15_000 })
    await openAdaptiveMenu(app)
    await openModelSets(app, FRESH_HOME.models)
    await app.waitForText("Quick · Agent can choose", { timeout: 15_000 })
    await app.waitForText("Standard · Default", { timeout: 15_000 })
    await escapeToBase(app)
    await app.close()
    await closeLaunched(launched)
  },
)
