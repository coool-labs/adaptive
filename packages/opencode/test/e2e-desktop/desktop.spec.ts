// covers: ["ADP-034", "ADP-035"]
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

const byTitle = (elements: readonly InspectElement[], title: string): InspectElement | undefined =>
  elements.find((element) => element.role === "option" && element.label === title)

const byKey = (elements: readonly InspectElement[], key: string): InspectElement | undefined =>
  elements.find((element) => element.key === key)

const byText = (elements: readonly InspectElement[], text: string): InspectElement | undefined =>
  elements.find((element) => element.text === text || element.label === text)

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

describe.skipIf(!APP_AVAILABLE)("OpenCode Desktop GUI (real application)", () => {
  let host: StartedHost
  let base: string
  let child: ChildProcess
  let inspect: InspectClient
  let appOutput = ""

  const tree = async () => inspect.elements()

  const openFlow = async (): Promise<void> => {
    await inspect.tap(FOOTER_KEY)
    await inspect.waitForText("Adaptive (active)")
  }

  const choose = async (title: string): Promise<void> => {
    const elements = await inspect.waitFor((current) => byTitle(current, title)?.key !== undefined)
    const option = byTitle(elements.tree.elements, title)
    if (option?.key === undefined) throw new Error(`no option ${title}`)
    await inspect.tap(option.key)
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
    host = await startHost({ paths: { home: serverHome, project }, models: MODELS })
    await rpc(host).settings.set({
      mode: "active",
      tiers: { quick: [], standard: [FAKE], advanced: [] },
      pin: null,
      inviteDismissed: true,
    })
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
    await inspect.waitFor((elements) => {
      const footer = byKey(elements, FOOTER_KEY)
      return (
        footer !== undefined &&
        typeof footer.label === "string" &&
        footer.label.startsWith("Adaptive · ")
      )
    }, 20_000)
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

  it("opens the modal, navigates one step and back, closes it, and reopens with working menus", async () => {
    await openFlow()
    let elements = await tree()
    expect(byText(elements, "quick: 0 · standard: 1 · advanced: 0")).toBeDefined()

    const list = byKey(elements, "adaptive-flow-options")
    const actions = byKey(elements, "adaptive-flow-actions")
    expect(list?.rect).toBeDefined()
    expect(actions?.rect).toBeDefined()
    if (list?.rect !== undefined && actions?.rect !== undefined) {
      expect(list.rect[3]).toBeLessThanOrEqual(320)
      expect(actions.rect[1] - (list.rect[1] + list.rect[3])).toBeLessThan(80)
    }

    await choose("Mode")
    await inspect.waitForText("Operating mode")
    elements = await tree()
    expect(byKey(elements, "adaptive-flow-back")).toBeDefined()
    expect(byKey(elements, "adaptive-flow-cancel")).toBeDefined()
    await inspect.tap("adaptive-flow-back")
    await inspect.waitForText("Adaptive (active)")

    await inspect.key("Escape")
    await inspect.waitForGone("adaptive-flow-header")

    // Reopening must build a fresh screen with live handlers (not a memoized dead one).
    await openFlow()
    await choose("Models")
    await inspect.waitForText("Tier")
    await inspect.tap("adaptive-flow-cancel")
    await inspect.waitForGone("adaptive-flow-header")
  })

  it("scrolls the menu, closes a table screen back to the menu, and closes the whole flow", async () => {
    await openFlow()
    let elements = await tree()
    const list = byKey(elements, "adaptive-flow-options")
    const doctor = byTitle(elements, "Doctor")
    expect(list?.rect).toBeDefined()
    expect(doctor?.rect).toBeDefined()
    if (list?.rect !== undefined && doctor?.rect !== undefined) {
      const listBottom = list.rect[1] + list.rect[3]
      expect(doctor.rect[1]).toBeGreaterThan(listBottom)
      const before = doctor.rect[1]
      // Positive wheel dy scrolls up; negative scrolls the list down.
      await inspect.wheel("adaptive-flow-options", -240)
      await inspect.waitFor((current) => {
        const moved = byTitle(current, "Doctor")
        return (
          moved?.rect !== undefined &&
          moved.rect[1] < before &&
          moved.rect[1] + moved.rect[3] <= listBottom
        )
      })
    }
    await choose("Doctor")
    await inspect.waitForText("Adaptive doctor")
    elements = await tree()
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
    expect(byKey(elements, "adaptive-flow-back")).toBeDefined()
    expect(byKey(elements, "adaptive-flow-cancel")).toBeDefined()
    await inspect.tap("adaptive-flow-cancel")
    await inspect.waitForGone("adaptive-flow-header")
  })
})
