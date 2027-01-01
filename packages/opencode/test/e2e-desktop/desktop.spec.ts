// covers: ["ADP-034", "ADP-036", "ADP-044", "ADP-054", "ADP-066", "ADP-067", "ADP-070", "ADP-071", "ADP-072", "ADP-074"]
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import {
  HOST_PASSWORD,
  REPO_ROOT,
  rpc,
  startHost,
  type StartedHost,
} from "../runtime-e2e/helpers.js"
import { InspectClient, type InspectElement } from "./inspect.js"

const APP_BIN =
  process.env["OPENCODE_DESKTOP_APP"] ?? "/Applications/OpenCode.app/Contents/MacOS/OpenCode"
const APP_AVAILABLE =
  process.platform === "darwin" &&
  existsSync(APP_BIN) &&
  existsSync(join(REPO_ROOT, "dist", "gui", "plugin.toml")) &&
  spawnSync(APP_BIN, ["--list-stories"], { encoding: "utf8" }).status === 0

const FOOTER_KEY = "js:coool-adaptive:slot:composer.toolbar:adaptive-footer"
const FAKE = { providerID: "fake", id: "fake-model" }
const MODELS = { "fake-model": { name: "Fake Model" } }

const STANDARD_SET = {
  id: "standard",
  label: "Standard",
  description: "Everyday work.",
  models: [FAKE],
  agentSelectable: true,
}

const byTitle = (elements: readonly InspectElement[], title: string): InspectElement | undefined =>
  elements.find((element) => element.role === "option" && element.label === title)

const byKey = (elements: readonly InspectElement[], key: string): InspectElement | undefined =>
  elements.find((element) => element.key === key)

const byText = (elements: readonly InspectElement[], text: string): InspectElement | undefined =>
  elements.find((element) => element.text === text || element.label === text)

const hex = (text: string): string => {
  let out = ""
  for (const c of text) out += c.charCodeAt(0).toString(16).padStart(4, "0")
  return out
}

/** Plant a plugin storage record in a sandbox's sqlite between boots. */
function seedStorage(home: string, key: string, value: unknown): void {
  const now = Date.now()
  const payload = JSON.stringify(value)
  const seeded = spawnSync(
    "sqlite3",
    [
      join(home, "data", "opencode", "opencode.db"),
      `INSERT OR REPLACE INTO kv (key, value, time_created, time_updated) VALUES ('plugin:${hex("coool.adaptive")}:${key}', '${payload.replaceAll("'", "''")}', '${String(now)}', '${String(now)}')`,
    ],
    { encoding: "utf8" },
  )
  expect(seeded.status).toBe(0)
}

function waitForFile(path: string, child: ChildProcess, output: () => string): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 20_000
    const check = (): void => {
      if (existsSync(path)) {
        resolve()
        return
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        reject(
          new Error(`OpenCode Desktop exited before its inspector socket opened:\n${output()}`),
        )
        return
      }
      if (Date.now() >= deadline) {
        reject(new Error(`OpenCode Desktop did not open its inspector socket:\n${output()}`))
        return
      }
      setTimeout(check, 100)
    }
    check()
  })
}

if (!APP_AVAILABLE) {
  // A missing local Desktop bundle may skip ordinary development runs, but a
  // release verification must never pass without the real Desktop journey.
  if (
    process.env["ADAPTIVE_REQUIRE_DESKTOP_E2E"] === "1" &&
    process.env["ADAPTIVE_ALLOW_DESKTOP_SKIP"] !== "1"
  ) {
    throw new Error(
      `OpenCode Desktop E2E requires ${APP_BIN}, built GUI bundle and working inspector`,
    )
  }
  console.warn(
    `[e2e:desktop] SKIPPED: ${APP_BIN} or built GUI bundle is unavailable; ` +
      "set ADAPTIVE_REQUIRE_DESKTOP_E2E=1 to fail instead.",
  )
}

describe.skipIf(!APP_AVAILABLE)("OpenCode Desktop GUI (real application)", () => {
  let host: StartedHost
  let base: string
  let child: ChildProcess
  let inspect: InspectClient
  let appOutput = ""

  const tree = async () => inspect.elements()

  const openFlow = async (title = "Adaptive (active)"): Promise<void> => {
    await inspect.tap(FOOTER_KEY)
    await inspect.waitForText(title, 30_000).catch((error: unknown) => {
      throw new Error(`${String(error)}\nAPP OUTPUT:\n${appOutput.slice(-4000)}`)
    })
  }

  const choose = async (title: string): Promise<void> => {
    const elements = await inspect.waitFor((current) => byTitle(current, title)?.key !== undefined)
    const option = byTitle(elements.tree.elements, title)
    if (option?.key === undefined) throw new Error(`no option ${title}`)
    await inspect.tap(option.key)
  }

  const waitForContains = async (text: string, timeoutMs = 20_000): Promise<void> => {
    await inspect.waitFor((elements) => {
      const visible = elements.map((element) => element.text ?? element.label ?? "").join("\n")
      return visible.includes(text)
    }, timeoutMs)
  }

  /** Open the Global pin picker from the Home root menu. */
  const openGlobalPin = async (): Promise<void> => {
    await choose("Global pin")
    await inspect.waitForText("Global pin")
  }

  const settings = async (): Promise<Record<string, unknown>> =>
    (await rpc(host).settings.get()) as Record<string, unknown>

  // Desktop's window caches server snapshots and polls them; the headless test
  // window does not commit asynchronous signal redraws, so let the poll refresh
  // the cache before a flow opens against externally written settings.
  const settleCache = async (): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, 3_000))
  }

  const resetSettings = async (): Promise<void> => {
    const result = await rpc(host).settings.set({
      mode: "active",
      sets: [STANDARD_SET],
      defaultSetId: "standard",
      pin: { kind: "off" },
      inviteDismissed: true,
    })
    expect(result).toMatchObject({ ok: true })
    await settleCache()
  }

  const waitForSetting = async (key: string, expected: unknown): Promise<void> => {
    await expect.poll(async () => (await settings())[key], { timeout: 10_000 }).toEqual(expected)
  }

  beforeAll(async () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "adaptive-desktop-e2e-")))
    const project = join(base, "app", "Documents", "Default Project")
    const serverHome = join(base, "server-home")
    const stateHome = join(base, "state")
    for (const dir of [
      project,
      join(serverHome, "config"),
      join(serverHome, "data"),
      join(serverHome, "cache"),
      join(stateHome, "opencode"),
    ]) {
      mkdirSync(dir, { recursive: true })
    }
    // Match the app's bundled CLI: Desktop rejects a service from another version and spawns
    // its own instead of using the test server.
    process.env["OPENCODE_BIN"] = "/Applications/OpenCode.app/Contents/Resources/opencode-cli"
    // Bootstrap the sqlite database, then seed legacy v2 settings so the real
    // app boots on migrated model sets and a migrated model pin (ADP-072).
    const bootstrap = await startHost({ paths: { home: serverHome, project }, models: MODELS })
    await bootstrap.close()
    seedStorage(serverHome, "coool.adaptive/settings", {
      version: 2,
      mode: "control",
      tiers: { quick: [], standard: [FAKE], advanced: [] },
      sets: [{ id: "manual", label: "Manual", resources: [FAKE] }],
      pin: FAKE,
      inviteDismissed: true,
    })
    host = await startHost({ paths: { home: serverHome, project }, models: MODELS })
    writeFileSync(
      join(stateHome, "opencode", "service.json"),
      JSON.stringify({ url: host.baseUrl, password: HOST_PASSWORD, pid: host.pid }),
    )
    const socketPath = join(base, "inspect.sock")
    const appRoot = join(base, "app")
    child = spawn(
      APP_BIN,
      [
        "--live",
        "--directory",
        host.project,
        "--plugin-dir",
        join(REPO_ROOT, "dist", "gui"),
        "--inspect-socket",
        socketPath,
      ],
      {
        cwd: host.project,
        env: {
          ...process.env,
          RUNE_DIRS_ROOT: appRoot,
          XDG_STATE_HOME: stateHome,
          OPENCODE_SERVER_PASSWORD: HOST_PASSWORD,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    )
    child.stdout?.on("data", (chunk: Buffer) => {
      appOutput += chunk.toString("utf8")
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      appOutput += chunk.toString("utf8")
    })
    await waitForFile(socketPath, child, () => appOutput)
    inspect = new InspectClient(socketPath)
    await inspect
      .waitFor((elements) => {
        const hasNewSession = elements.some(
          (element) => element.role === "button" && element.label === "New session",
        )
        const splash = elements.some((element) => element.key === "first-launch-splash")
        return hasNewSession && !splash
      }, 10_000)
      .catch(async () => {
        await inspect.tapAt(640, 400)
        await inspect.key("Escape")
        await inspect.waitFor(
          (elements) => !elements.some((element) => element.key === "first-launch-splash"),
          10_000,
        )
      })
    const initial = await inspect.waitFor(
      (elements) =>
        elements.some((element) => element.key === FOOTER_KEY) ||
        elements.some((element) => element.role === "button" && element.label === "New session"),
      30_000,
    )
    if (byKey(initial.tree.elements, FOOTER_KEY) === undefined) {
      const button = initial.tree.elements.find(
        (element) => element.role === "button" && element.label === "New session",
      )
      if (button?.key !== undefined) await inspect.tap(button.key)
      else if (button?.rect !== undefined) {
        await inspect.tapAt(
          button.rect[0] + button.rect[2] / 2,
          button.rect[1] + button.rect[3] / 2,
        )
      } else {
        throw new Error("no New session button and no Adaptive footer")
      }
    }
    try {
      await inspect.waitFor((elements) => {
        const footer = byKey(elements, FOOTER_KEY)
        return (
          footer !== undefined &&
          typeof footer.label === "string" &&
          footer.label.startsWith("Adaptive · ")
        )
      }, 20_000)
    } catch (error) {
      throw new Error(`${String(error)}\nAPP OUTPUT:\n${appOutput.slice(-4000)}`)
    }
    await inspect.waitForText("Adaptive · active", 20_000)
  })

  afterAll(async () => {
    inspect.close()
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM")
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL")
          resolve()
        }, 2_000)
        child.once("exit", () => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
    await host.close()
    rmSync(base, { recursive: true, force: true })
  })

  it("migrates legacy v2 settings into model sets and a model pin visible in the real app", async () => {
    const migrated = await settings()
    expect(migrated).toMatchObject({
      mode: "active",
      defaultSetId: "standard",
      pin: { kind: "model", model: FAKE },
    })
    expect(migrated["sets"]).toEqual([
      expect.objectContaining({ id: "quick", agentSelectable: true }),
      expect.objectContaining({ id: "standard", agentSelectable: true, models: [FAKE] }),
      expect.objectContaining({ id: "advanced", agentSelectable: true }),
      expect.objectContaining({ id: "manual", label: "Manual", agentSelectable: false }),
    ])

    await openFlow()
    const elements = await tree()
    expect(byText(elements, "Model: fake/fake-model")).toBeDefined()
    expect(byText(elements, "4 sets · default: Standard")).toBeDefined()
    await choose("Model sets")
    await inspect.waitForText("Model sets")
    await inspect.waitForText("Standard · Default · Agent can choose")
    await inspect.waitForText("Manual · Pin only")
    await inspect.tap("adaptive-flow-cancel")
    await inspect.waitForGone("adaptive-flow-header")

    await resetSettings()
    await inspect.waitForText("Adaptive · active", 20_000)
  })

  it("opens the modal, shows new status copy, backs out of mode, closes, and reopens of model sets", async () => {
    await openFlow()
    let elements = await tree()
    expect(byText(elements, "Off — agent chooses · default: Standard")).toBeDefined()
    expect(byText(elements, "1 set · default: Standard")).toBeDefined()
    expect(byText(elements, "Active · default set Standard")).toBeDefined()

    const list = byKey(elements, "adaptive-flow-options")
    const actions = byKey(elements, "adaptive-flow-actions")
    expect(list?.rect).toBeDefined()
    expect(actions?.rect).toBeDefined()
    if (list?.rect !== undefined && actions?.rect !== undefined) {
      expect(list.rect[3]).toBeLessThanOrEqual(320)
      expect(actions.rect[1] - (list.rect[1] + list.rect[3])).toBeLessThan(80)
    }

    await choose("Mode")
    await inspect.waitForText("Global mode")
    elements = await tree()
    expect(byKey(elements, "adaptive-flow-back")).toBeDefined()
    expect(byKey(elements, "adaptive-flow-cancel")).toBeDefined()
    await inspect.tap("adaptive-flow-back")
    await inspect.waitForText("Adaptive (active)")

    await inspect.key("Escape")
    await inspect.waitForGone("adaptive-flow-header")

    await openFlow()
    await choose("Model sets")
    await inspect.waitForText("Model sets")
    await inspect.waitForText("Standard · Default · Agent can choose")
    await choose("Standard · Default · Agent can choose")
    await inspect.waitForText("Set: Standard")
    await inspect.waitForText("Description")
    await inspect.waitForText("Models (1)")
    await inspect.waitForText("Agent can choose: Yes")
    await inspect.waitForText("Default set: Yes")
    await inspect.waitForText("Pin globally")
    await inspect.waitForText("Rename set…")
    await inspect.waitForText("Delete set…")
    await inspect.tap("adaptive-flow-cancel")
    await inspect.waitForGone("adaptive-flow-header")
  })

  it("pins a model set globally and clears the pin with real server effects", async () => {
    await openFlow()
    await openGlobalPin()
    await inspect.waitForText("Off — let the agent choose (current)")
    await choose("Pin a model set…")
    await inspect.waitForText("Pin a model set")
    await inspect.waitForText("Standard · Default · Agent can choose")
    await choose("Standard · Default · Agent can choose")
    await inspect.waitForText("Adaptive (active)")
    await inspect.waitForText("Model set: Standard")
    await waitForSetting("pin", { kind: "set", setId: "standard" })

    await openGlobalPin()
    await choose("Off — let the agent choose")
    await inspect.waitForText("Adaptive (active)")
    await inspect.waitForText("Off — agent chooses · default: Standard")
    await waitForSetting("pin", { kind: "off" })
    await inspect.tap("adaptive-flow-cancel")
    await inspect.waitForGone("adaptive-flow-header")
  })

  it("pins an exact model globally and shows the current pin marker", async () => {
    await openFlow()
    await openGlobalPin()
    await choose("Pin a model…")
    await inspect.waitForText("Pin a model")
    await inspect.waitForText("Fake Model")
    await waitForContains("fake/fake-model")
    await choose("fake/fake-model")
    await inspect.waitForText("Adaptive (active)")
    await inspect.waitForText("Model: fake/fake-model")
    await waitForSetting("pin", {
      kind: "model",
      model: FAKE,
    })
    await openGlobalPin()
    await choose("Off — let the agent choose")
    await inspect.waitForText("Adaptive (active)")
    await waitForSetting("pin", { kind: "off" })
    await inspect.tap("adaptive-flow-cancel")
    await inspect.waitForGone("adaptive-flow-header")
  })

  it("edits and deletes a described Pin-only set, exposing broken-pin attention and repair", async () => {
    const sets = [
      STANDARD_SET,
      {
        id: "scratch",
        label: "Scratch",
        description: "Scratch work.",
        models: [FAKE],
        agentSelectable: false,
      },
    ]
    const configured = await rpc(host).settings.set({
      mode: "active",
      sets,
      defaultSetId: "standard",
      pin: { kind: "set", setId: "scratch" },
      inviteDismissed: true,
    })
    expect(configured).toMatchObject({ ok: true })
    await settleCache()
    await openFlow()
    await choose("Model sets")
    await inspect.waitForText("Model sets")
    await inspect.waitForText("Scratch · Pin only · Pinned globally")
    await choose("Scratch · Pin only · Pinned globally")
    await inspect.waitForText("Set: Scratch")
    await waitForContains("Scratch work.")
    await inspect.waitForText("Models (1)")
    await inspect.waitForText("Agent can choose: No — Pin only")
    await choose("Delete set…")
    await inspect.waitForText("Delete set")
    await waitForContains("A pin references it")
    await inspect.tap("adaptive-flow-confirm")
    await inspect.waitForText("Model sets")
    await inspect.waitForText("Standard · Default · Agent can choose")
    await waitForSetting("sets", [expect.objectContaining({ id: "standard" })])
    await inspect.tap("adaptive-flow-cancel")
    await inspect.waitForGone("adaptive-flow-header")

    await openFlow()
    await inspect.waitForText("Fix global pin")
    await waitForContains('Pinned model set "scratch" no longer exists')
    await choose("Fix global pin")
    await inspect.waitForText("Global pin")
    await choose('Pinned set "scratch" no longer exists')
    await waitForContains("The pinned model set is missing or empty")
    await inspect.tap("adaptive-flow-close")
    await inspect.waitForText("Global pin")
    await choose("Off — let the agent choose")
    await inspect.waitForText("Adaptive (active)")
    await waitForSetting("pin", { kind: "off" })
    await inspect.tap("adaptive-flow-cancel")
    await inspect.waitForGone("adaptive-flow-header")
  })

  it("switches the global mode off and back to active with real server effects", async () => {
    await openFlow()
    await choose("Mode")
    await inspect.waitForText("Global mode")
    await inspect.waitForText("active (current)")
    await choose("off")
    await inspect.waitForText("Adaptive (off)")
    await inspect.waitForText("Adaptive is off — OpenCode handles routing")
    await waitForSetting("mode", "off")

    await choose("Mode")
    await inspect.waitForText("Global mode")
    await inspect.waitForText("off (current)")
    await choose("active")
    await inspect.waitForText("Adaptive (active)")
    await waitForSetting("mode", "active")
    await inspect.tap("adaptive-flow-cancel")
    await inspect.waitForGone("adaptive-flow-header")
  })

  it("shows Diagnostics and the doctor report, then the status table, with working back and scroll", async () => {
    await openFlow()
    await choose("Diagnostics")
    await inspect.waitForText("Diagnostics")
    await inspect.waitForText("Health")
    await inspect.waitForText("Parked work")
    await choose("Doctor")
    await inspect.waitForText("Adaptive doctor")
    let elements = await tree()
    const table = byKey(elements, "adaptive-flow-table-scroll")
    expect(table?.rect).toBeDefined()
    expect(table?.rect?.[3]).toBeLessThanOrEqual(320)
    expect(byKey(elements, "adaptive-flow-table-text")?.text ?? "").not.toBe("")
    expect(byKey(elements, "adaptive-flow-back")).toBeDefined()
    expect(byKey(elements, "adaptive-flow-cancel")).toBeDefined()
    await inspect.tap("adaptive-flow-back")
    await inspect.waitForText("Adaptive (active)")

    await choose("Status")
    await inspect.waitFor((current) => byKey(current, "adaptive-flow-table-scroll") !== undefined)
    elements = await tree()
    const tableText = byKey(elements, "adaptive-flow-table-text")?.text ?? ""
    expect(tableText).toContain("MODEL")
    expect(tableText).toContain("fake/fake-model")
    expect(tableText).toContain("Standard")
    expect(byKey(elements, "adaptive-flow-back")).toBeDefined()
    expect(byKey(elements, "adaptive-flow-cancel")).toBeDefined()
    await inspect.tap("adaptive-flow-cancel")
    await inspect.waitForGone("adaptive-flow-header")
  })

  it("opens the Adaptive settings page with status rows and direct controls", async () => {
    const home = (await tree()).find(
      (element) => element.role === "button" && element.label === "Home",
    )
    if (home?.key !== undefined) await inspect.tap(home.key)
    const settingsButton = await inspect
      .waitFor(
        (elements) =>
          elements.some(
            (element) =>
              element.role === "button" && element.label?.startsWith("Settings") === true,
          ),
        20_000,
      )
      .then((snapshot) =>
        snapshot.tree.elements.find(
          (element) => element.role === "button" && element.label?.startsWith("Settings") === true,
        ),
      )
    if (settingsButton?.key !== undefined) await inspect.tap(settingsButton.key)
    else if (settingsButton?.rect !== undefined) {
      await inspect.tapAt(
        settingsButton.rect[0] + settingsButton.rect[2] / 2,
        settingsButton.rect[1] + settingsButton.rect[3] / 2,
      )
    }
    await inspect.waitFor(
      (elements) =>
        elements.some((element) =>
          (element.label ?? element.text ?? "").includes("OpenCode Adaptive"),
        ),
      20_000,
    )
    const entry = (await tree()).find(
      (element) =>
        (element.role === "tab" || element.role === "button") &&
        (element.label ?? "").includes("OpenCode Adaptive"),
    )
    if (entry?.key !== undefined) await inspect.tap(entry.key)
    await waitForContains("Global operating mode")
    await waitForContains("Model sets")
    await waitForContains("All Adaptive controls")
    const controls = (await tree()).filter((element) =>
      (element.key ?? "").includes("adaptive-open-"),
    )
    expect(controls.length).toBeGreaterThanOrEqual(4)
    const back = (await tree()).find(
      (element) => element.role === "button" && element.label === "Back to app",
    )
    if (back?.key !== undefined) await inspect.tap(back.key)
    const afterBack = await inspect.waitFor(
      (elements) =>
        elements.some((element) => element.key === FOOTER_KEY) ||
        elements.some(
          (element) =>
            element.role === "tab" && (element.label ?? element.text ?? "").includes("Session"),
        ),
      20_000,
    )
    if (byKey(afterBack.tree.elements, FOOTER_KEY) === undefined) {
      const sessionTab = afterBack.tree.elements.find(
        (element) =>
          element.role === "tab" && (element.label ?? element.text ?? "").includes("Session"),
      )
      if (sessionTab?.key !== undefined) await inspect.tap(sessionTab.key)
    }
    await inspect.waitFor(
      (elements) => elements.some((element) => element.key === FOOTER_KEY),
      20_000,
    )
  })

  it("refreshes live from an external RPC settings/pin change and shows mode/pin copy", async () => {
    const changed = await rpc(host).settings.set({
      mode: "observe",
      pin: { kind: "set", setId: "standard" },
    })
    expect(changed).toMatchObject({ ok: true })
    await settleCache()

    await openFlow("Adaptive (observe)")
    await inspect.waitForText("Model set: Standard")
    await inspect.waitForText("Observing · pinned set Standard")
    await inspect.tap("adaptive-flow-cancel")
    await inspect.waitForGone("adaptive-flow-header")

    const restored = await rpc(host).settings.set({ mode: "active", pin: { kind: "off" } })
    expect(restored).toMatchObject({ ok: true })
    await waitForSetting("mode", "active")
    await waitForSetting("pin", { kind: "off" })
  })
})
