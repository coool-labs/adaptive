// covers: ["ADP-032", "ADP-034", "ADP-035", "ADP-036", "ADP-042", "ADP-054", "ADP-066", "ADP-067", "ADP-070", "ADP-071", "ADP-072", "ADP-073", "ADP-074"]
/**
 * Web E2E journeys over the real OpenCode web UI: connection, first-install
 * state, host settings navigation, plugin visibility and the enabled plugin
 * GUI settings page (status rows, controls and receipts), the plugin RPC
 * bridge, schema validation, session pins/modes, parked wait/resume, restart
 * persistence and legacy settings migration.
 *
 * Semantic locators only (roles + accessible names); zero retries per
 * playwright.config.ts.
 */
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test, type Page } from "@playwright/test"
import type { FakeProviderScript } from "@coool/adaptive-testkit/fake-provider/scenarios"
import { HOST_PASSWORD, rpc as hostRpc, startHost } from "../runtime-e2e/helpers.js"
import type { StatusSnapshot } from "@coool/adaptive-core/status"
import {
  clickElement,
  connect,
  goHome,
  hostUrl,
  rpc,
  rpcRaw,
  signIn,
  typeInto,
  waitForPluginEnabled,
  watchPluginPrompt,
} from "./app.js"

const FAKE = { providerID: "fake", id: "fake-model" }
const FAKE_TWO = { providerID: "fake", id: "fake-model-2" }

const configure = async (page: Page, settings: Record<string, unknown> = {}): Promise<void> => {
  const result = await rpc(page, "settings.set", {
    mode: "observe",
    sets: [
      {
        id: "standard",
        label: "Standard",
        description: "The everyday default.",
        models: [FAKE],
        agentSelectable: true,
      },
      {
        id: "opus",
        label: "Opus only",
        description: "Deep work only.",
        models: [],
        agentSelectable: false,
      },
    ],
    defaultSetId: "standard",
    pin: { kind: "off" },
    inviteDismissed: true,
    ...settings,
  })
  expect(result["ok"]).toBe(true)
}

/** Open the host settings from the home view, on either viewport layout. */
const openSettings = async (page: Page): Promise<void> => {
  // A host with sessions can land on a session tab; Settings lives on Home.
  await goHome(page)
  const settings = page.getByRole("button", { name: "Settings" }).first()
  const tabs = page.getByRole("button", { name: "Tabs" }).first()
  await expect(
    settings.or(page.getByRole("textbox", { name: "Search sessions" })).first(),
  ).toBeVisible({ timeout: 15_000 })
  await expect(settings.or(tabs).first()).toBeVisible({ timeout: 15_000 })
  if (await tabs.isVisible().catch(() => false)) {
    // Narrow layout: Settings lives behind the banner "Tabs" dialog (the
    // Projects drawer only offers All projects / Add project).
    await clickElement(tabs)
    const dialogSettings = page
      .getByRole("dialog")
      .getByRole("button", { name: "Settings" })
      .or(page.getByRole("dialog").getByRole("menuitem", { name: "Settings" }))
      .first()
    const dialogEntry = await dialogSettings
      .waitFor({ state: "visible", timeout: 5_000 })
      .then(() => true)
      .catch(() => false)
    if (dialogEntry) await clickElement(dialogSettings)
    else await clickElement(settings)
  } else {
    await clickElement(settings)
  }
  await expect(
    page.getByRole("region", { name: "Settings" }).or(page.getByRole("tabpanel")).first(),
  ).toBeVisible()
}

/**
 * Reach a settings tab on either viewport layout: click the tab when the
 * tablist is rendered, or open the collapsed settings menu at narrow width.
 */
const openSettingsTab = async (page: Page, tab: string): Promise<void> => {
  await openSettings(page)
  const settingsRegion = page.getByRole("region", { name: "Settings" })
  const tabButton = settingsRegion.getByRole("tab", { name: tab })
  if (await tabButton.isVisible().catch(() => false)) {
    await clickElement(tabButton)
    return
  }
  const menu = page.getByRole("menu", { name: "Settings" })
  if (!(await menu.isVisible().catch(() => false))) {
    const heading = await settingsRegion.getByRole("heading", { level: 1 }).textContent()
    const label = heading?.trim() ?? ""
    if (label.length === 0) throw new Error("settings current tab button missing")
    await clickElement(page.getByRole("button", { name: label, exact: true }))
  }
  await menu.waitFor({ state: "visible" })
  const item = menu.getByRole("menuitem", { name: tab, exact: true })
  const present = await item
    .waitFor({ state: "visible", timeout: 5_000 })
    .then(() => true)
    .catch(() => false)
  if (present) {
    await clickElement(item)
  } else {
    await page.keyboard.press("Escape")
  }
}

const hex = (text: string): string => {
  let out = ""
  for (const c of text) out += c.charCodeAt(0).toString(16).padStart(4, "0")
  return out
}

/** Plant a plugin storage record in a sandbox's sqlite between boots. */
function seedStorage(home: string, key: string, value: unknown): void {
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

function sandbox(): { home: string; project: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "adaptive-web-")))
  const home = join(root, "home")
  const project = join(root, "project")
  for (const dir of ["config", "data", "cache"]) mkdirSync(join(home, dir), { recursive: true })
  mkdirSync(project, { recursive: true })
  return { home, project }
}

const reply = (text: string): FakeProviderScript => ({
  behaviors: [
    {
      body: JSON.stringify({
        id: "chatcmpl-fake",
        object: "chat.completion",
        created: 1_700_000_000,
        model: "fake-model",
        choices: [
          { index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    },
  ],
})

const quota = (seconds: number): FakeProviderScript => ({
  behaviors: [
    {
      status: 429,
      headers: { "retry-after": String(seconds) },
      body: JSON.stringify({
        error: { message: "You exceeded your current quota", type: "insufficient_quota" },
      }),
    },
  ],
})

test.describe("connection journeys", () => {
  test("first install connects with the server password and shows the empty state", async ({
    page,
  }) => {
    await connect(page, HOST_PASSWORD)
    await expect(page.getByText("Nothing here yet")).toBeVisible()
    await expect(page.getByText("Create a session to get started")).toBeVisible()
  })

  test("a wrong password is an error state, not a silent failure", async ({ page }) => {
    await page.goto(hostUrl())
    await clickElement(page.getByRole("button", { name: "Use password" }))
    const field = page.getByRole("textbox", { name: "Password", exact: true })
    await typeInto(field, "not-the-password")
    await clickElement(page.getByRole("button", { name: "Connect" }))
    await expect(field).toBeVisible()
    await expect(page.getByRole("complementary", { name: "Projects" })).toBeHidden()
  })

  test("the connect form is keyboard-operable", async ({ page }) => {
    await watchPluginPrompt(page)
    await page.goto(hostUrl())
    await clickElement(page.getByRole("button", { name: "Use password" }))
    await clickElement(page.getByRole("textbox", { name: "Password", exact: true }))
    await page.keyboard.type(HOST_PASSWORD)
    await page.keyboard.press("Enter")
    await expect(
      page
        .getByRole("button", { name: "Home" })
        .or(page.getByRole("button", { name: "Tabs" }))
        .first(),
    ).toBeVisible()
  })
})

test.describe("settings surfaces", () => {
  test("host settings open and expose the documented tabs", async ({ page }) => {
    await connect(page, HOST_PASSWORD)
    await openSettings(page)
    if (test.info().project.name === "chromium-narrow") {
      await clickElement(page.getByRole("button", { name: "Preferences", exact: true }))
      const menu = page.getByRole("menu", { name: "Settings" })
      for (const tab of ["Providers", "Models", "Extensions"]) {
        await expect(menu.getByRole("menuitem", { name: tab, exact: true })).toBeVisible()
      }
      return
    }
    await expect(page.getByRole("tab", { name: "Providers" })).toBeVisible()
    await expect(page.getByRole("tab", { name: "Models" })).toBeVisible()
    await expect(page.getByRole("tab", { name: "Extensions" })).toBeVisible()
  })

  test("the models catalog search finds the fake provider's model", async ({ page }) => {
    await connect(page, HOST_PASSWORD)
    await openSettingsTab(page, "Models")
    const search = page.getByRole("textbox", { name: "Search models" })
    await expect(search).toBeVisible()
    await typeInto(search, "fake")
    await expect(page.getByRole("switch", { name: "Fake Model" })).toBeVisible()
    await expect(page.getByRole("switch", { name: "Fake Model" })).toBeChecked()
  })

  test("the models catalog search shows its empty state for unknown models", async ({ page }) => {
    await connect(page, HOST_PASSWORD)
    await openSettingsTab(page, "Models")
    const search = page.getByRole("textbox", { name: "Search models" })
    await expect(search).toBeVisible()
    await typeInto(search, "no-such-model-xyz")
    await expect(
      page.getByText('No results for "no-such-model-xyz"', { exact: true }),
    ).toBeVisible()
  })

  test("the packed Adaptive plugin is listed under Extensions > Plugins", async ({ page }) => {
    await connect(page, HOST_PASSWORD)
    await openSettingsTab(page, "Extensions")
    await clickElement(page.getByRole("tab", { name: "Plugins" }))
    await expect(page.getByText("coool.adaptive").first()).toBeVisible()
  })

  test("the settings page renders at every viewport width", async ({ page }) => {
    await connect(page, HOST_PASSWORD)
    await openSettings(page)
    await expect(page.getByRole("button", { name: "Back to app" }).first()).toBeVisible()
    await expect(
      page.getByRole("region", { name: "Settings" }).or(page.getByRole("tabpanel")).first(),
    ).toBeVisible()
  })
})

test.describe("server disconnect", () => {
  test("a dead server degrades the app instead of failing silently", async ({ page }) => {
    const host = await startHost({})
    try {
      await connect(page, HOST_PASSWORD, host.baseUrl)
      const pid = host.pid
      if (pid === undefined) throw new Error("host pid missing")
      process.kill(pid, "SIGKILL")
      const addProject = page.getByRole("button", { name: "Add project" }).first()
      if (test.info().project.name === "chromium-narrow") {
        await clickElement(page.getByRole("button", { name: "Projects" }))
        await expect(addProject).toBeVisible()
        await expect(addProject).toBeDisabled()
        return
      }
      await clickElement(addProject).catch(() => undefined)
      await expect(page.getByText("Couldn't load Folder picker", { exact: true })).toBeVisible({
        timeout: 30_000,
      })
    } finally {
      await host.close()
    }
  })
})

test.describe("plugin GUI in browser web app", () => {
  test("enabling the plugin mounts the Adaptive settings page with status rows and controls", async ({
    page,
  }) => {
    await connect(page, HOST_PASSWORD)
    await waitForPluginEnabled(page)
    await configure(page)
    await openSettingsTab(page, "OpenCode Adaptive")
    await expect(page.getByText("Global operating mode")).toBeVisible()
    await expect(page.getByText("observe (current)").first()).toBeVisible()
    await expect(page.getByText("Default set")).toBeVisible()
    await expect(page.getByText("Standard", { exact: true }).first()).toBeVisible()
    await expect(page.getByText("Set Standard", { exact: true })).toBeVisible()
    await expect(page.getByText("Set Opus only", { exact: true })).toBeVisible()
    await expect(page.getByText("Model sets", { exact: true }).first()).toBeVisible()
    await expect(page.getByText("All Adaptive controls", { exact: true })).toBeVisible()
    await expect(page.getByRole("button", { name: "Edit…" }).first()).toBeVisible()
    await expect(page.getByRole("button", { name: "Open…" }).first()).toBeVisible()
    await expect(page.getByText("Recent receipts")).toBeVisible()
  })

  test("the settings page status rows follow server mode, default, pin and set state", async ({
    page,
  }) => {
    await connect(page, HOST_PASSWORD)
    await waitForPluginEnabled(page)
    await configure(page, {
      mode: "active",
      sets: [
        {
          id: "standard",
          label: "Standard",
          description: "The everyday default.",
          models: [FAKE],
          agentSelectable: true,
        },
        {
          id: "opus",
          label: "Opus only",
          description: "Deep work only.",
          models: [FAKE_TWO],
          agentSelectable: false,
        },
      ],
      defaultSetId: "standard",
      pin: { kind: "set", setId: "opus" },
    })
    await openSettingsTab(page, "OpenCode Adaptive")
    await expect(page.getByText("active (current)").first()).toBeVisible()
    await expect(page.getByText("Model set: Opus only")).toBeVisible()
    await expect(page.getByText("default · agent can choose · fake/fake-model")).toBeVisible()
    await expect(page.getByText("pin only · fake/fake-model-2")).toBeVisible()
    // Live server event refreshes the page without a reload.
    await rpc(page, "settings.set", { mode: "off", pin: { kind: "off" } })
    await expect(page.getByText("off (current)").first()).toBeVisible()
    await expect(page.getByText("Off", { exact: true }).first()).toBeVisible()
  })
})

test.describe("plugin RPC integration", () => {
  test("settings read, patch, and reload persistence over the plugin RPC", async ({ page }) => {
    await connect(page, HOST_PASSWORD)
    await configure(page)
    await page.reload()
    const before = await rpc(page, "settings.get")
    expect(before["mode"]).toBe("observe")
    expect(before["defaultSetId"]).toBe("standard")
    expect(before["sets"]).toEqual([
      expect.objectContaining({
        id: "standard",
        label: "Standard",
        description: "The everyday default.",
        models: [FAKE],
        agentSelectable: true,
      }),
      expect.objectContaining({ id: "opus", agentSelectable: false, models: [] }),
    ])
    expect(before["pin"]).toEqual({ kind: "off" })

    const patched = await rpc(page, "settings.set", {
      mode: "active",
      defaultSetId: "standard",
      pin: { kind: "model", model: FAKE_TWO },
    })
    expect(patched["ok"]).toBe(true)
    await page.reload()
    const after = await rpc(page, "settings.get")
    expect(after["mode"]).toBe("active")
    expect(after["pin"]).toEqual({ kind: "model", model: FAKE_TWO })
  })

  test("invalid patches are rejected with named-field errors from the browser", async ({
    page,
  }) => {
    await connect(page, HOST_PASSWORD)
    await configure(page)
    const badMode = await rpcRaw(page, "settings.set", { input: { mode: "sideways" } })
    expect(badMode.ok).toBe(true)
    const modePayload = badMode.body as { output?: { ok?: boolean; errors?: string[] } }
    expect(modePayload.output?.ok).toBe(false)
    expect(modePayload.output?.errors).toEqual(["invalid mode"])

    const pinOnlyDefault = await rpcRaw(page, "settings.set", {
      input: { defaultSetId: "opus" },
    })
    expect(pinOnlyDefault.ok).toBe(true)
    const defaultPayload = pinOnlyDefault.body as { output?: { ok?: boolean; errors?: string[] } }
    expect(defaultPayload.output?.ok).toBe(false)
    expect(defaultPayload.output?.errors?.[0]).toContain("Pin only")

    const duplicateLabels = await rpcRaw(page, "settings.set", {
      input: {
        sets: [
          { id: "one", label: "Same", description: "", models: [], agentSelectable: true },
          { id: "two", label: "Same", description: "", models: [], agentSelectable: true },
        ],
      },
    })
    const duplicatePayload = duplicateLabels.body as {
      output?: { ok?: boolean; errors?: string[] }
    }
    expect(duplicatePayload.output?.ok).toBe(false)
    expect(duplicatePayload.output?.errors?.[0]).toContain("duplicate")
  })

  test("status mirrors the configured state with model sets instead of tiers", async ({ page }) => {
    await connect(page, HOST_PASSWORD)
    await configure(page, { mode: "active", pin: { kind: "set", setId: "standard" } })
    const status = (await rpc(page, "status.get")) as unknown as StatusSnapshot
    expect(status.mode).toBe("active")
    expect(status.defaultSetId).toBe("standard")
    expect(status.pin).toEqual({ kind: "set", setId: "standard" })
    expect(status.sets).toEqual([
      expect.objectContaining({
        id: "standard",
        label: "Standard",
        isDefault: true,
        agentSelectable: true,
        exists: true,
      }),
      expect.objectContaining({
        id: "opus",
        label: "Opus only",
        isDefault: false,
        agentSelectable: false,
        exists: true,
      }),
    ])
    expect(status.sets[0]?.resources[0]).toMatchObject({ ref: FAKE, health: "healthy" })
    expect("tiers" in status).toBe(false)
  })

  test("session pin and session mode RPC set, validate and persist for the session", async ({
    page,
  }) => {
    await connect(page, HOST_PASSWORD)
    await configure(page)
    const session = "ses_web_e2e_session"

    const setPin = await rpc(page, "session-pin.set", {
      sessionID: session,
      pin: { kind: "set", setId: "standard" },
    })
    expect(setPin["ok"]).toBe(true)
    expect(await rpc(page, "session-pin.get", { sessionID: session })).toEqual({
      pin: { kind: "set", setId: "standard" },
    })
    expect((await rpc(page, "settings.get"))["pin"]).toEqual({ kind: "off" })

    const missing = await rpc(page, "session-pin.set", {
      sessionID: session,
      pin: { kind: "set", setId: "missing" },
    })
    expect(missing["ok"]).toBe(false)
    expect((missing["errors"] as string[])[0]).toContain("no model set")

    const empty = await rpc(page, "session-pin.set", {
      sessionID: session,
      pin: { kind: "set", setId: "opus" },
    })
    expect(empty["ok"]).toBe(false)
    expect((empty["errors"] as string[])[0]).toContain("no models")

    const badShape = await rpcRaw(page, "session-pin.set", {
      input: { sessionID: session, pin: { kind: "bogus" } },
    })
    expect(badShape.ok).toBe(false)
    expect(JSON.stringify(badShape.body)).toContain("pin")

    const setMode = await rpc(page, "session-mode.set", {
      sessionID: session,
      mode: "active",
    })
    expect(setMode["ok"]).toBe(true)
    expect(await rpc(page, "session-mode.get", { sessionID: session })).toEqual({
      mode: "active",
    })
    expect((await rpc(page, "settings.get"))["mode"]).toBe("observe")

    await page.reload()
    expect(await rpc(page, "session-pin.get", { sessionID: session })).toEqual({
      pin: { kind: "set", setId: "standard" },
    })
    expect(await rpc(page, "session-mode.get", { sessionID: session })).toEqual({
      mode: "active",
    })
  })
})

test.describe("wait, parked work and resume", () => {
  test("a parked session is visible and can resume once its set recovers", async ({ page }) => {
    const host = await startHost({
      models: { "fake-model": { name: "Fake Model" } },
    })
    try {
      await hostRpc(host).settings.set({
        mode: "active",
        sets: [
          {
            id: "standard",
            label: "Standard",
            description: "Everyday",
            models: [FAKE],
            agentSelectable: true,
          },
        ],
        defaultSetId: "standard",
        pin: { kind: "off" },
        inviteDismissed: true,
      })
      host.provider.setModelScripts({ "fake-model": quota(3 * 24 * 3600) })
      const session = await host.client.session.create()
      await host.client.session.prompt({ sessionID: session.id, text: "finish this" })
      await expect
        .poll(
          async () => {
            const status = (await hostRpc(host).status.get()) as StatusSnapshot
            return status.waiting.some((entry) => entry.sessionID === session.id)
          },
          { timeout: 60_000 },
        )
        .toBe(true)

      await signIn(page, HOST_PASSWORD, host.baseUrl)
      const waiting = (await rpc(page, "status.get")) as unknown as StatusSnapshot
      const entry = waiting.waiting.find((item) => item.sessionID === session.id)
      expect(entry?.resumeAt).toEqual(expect.any(Number))
      expect(waiting.parked).toBe(1)

      // Settings page shows the parked count.
      await openSettingsTab(page, "OpenCode Adaptive")
      await expect(page.getByText("Parked", { exact: true })).toBeVisible()
      await expect(page.getByText("1", { exact: true }).first()).toBeVisible()

      // Resume while the quota is exhausted keeps waiting.
      expect(await rpc(page, "parked.resume", { sessionID: session.id })).toBe("waiting")

      // Quota recovers: reset the recorded window and the manual resume
      // continues the work on the same set.
      host.provider.setModelScripts({ "fake-model": reply("resumed") })
      await rpc(page, "health.reset", FAKE)
      const resumed = await rpc(page, "parked.resume", { sessionID: session.id })
      expect(resumed).toBe("resumed")
      await expect
        .poll(
          async () => {
            const status = (await hostRpc(host).status.get()) as StatusSnapshot
            return {
              waiting: status.waiting.length,
              parked: status.parked,
            }
          },
          { timeout: 60_000 },
        )
        .toEqual({ waiting: 0, parked: 0 })

      await page.reload()
      const after = (await rpc(page, "status.get")) as unknown as StatusSnapshot
      expect(after.waiting).toEqual([])
      expect(after.parked).toBe(0)
      const receipts = (await rpc(page, "receipts.list")) as unknown as {
        sessionID: string
        decision: { kind: string; model?: { id: string } }
        outcome?: { status: string }
      }[]
      expect(
        receipts.some(
          (receipt) =>
            receipt.sessionID === session.id &&
            receipt.decision.kind === "apply" &&
            receipt.decision.model?.id === "fake-model" &&
            receipt.outcome?.status === "succeeded",
        ),
      ).toBe(true)
    } finally {
      await host.close()
    }
  })

  test("cancelling parked work drops the wait and survives reload", async ({ page }) => {
    const host = await startHost({
      models: { "fake-model": { name: "Fake Model" } },
    })
    try {
      await hostRpc(host).settings.set({
        mode: "active",
        sets: [
          {
            id: "standard",
            label: "Standard",
            description: "Everyday",
            models: [FAKE],
            agentSelectable: true,
          },
        ],
        defaultSetId: "standard",
        pin: { kind: "off" },
        inviteDismissed: true,
      })
      host.provider.setModelScripts({ "fake-model": quota(3 * 24 * 3600) })
      const session = await host.client.session.create()
      await host.client.session.prompt({ sessionID: session.id, text: "finish this" })
      await expect
        .poll(
          async () => {
            const status = (await hostRpc(host).status.get()) as StatusSnapshot
            return status.waiting.some((entry) => entry.sessionID === session.id)
          },
          { timeout: 60_000 },
        )
        .toBe(true)
      await signIn(page, HOST_PASSWORD, host.baseUrl)
      expect(await rpc(page, "parked.cancel", { sessionID: session.id })).toBe("cancelled")
      await expect
        .poll(
          async () => {
            const status = (await hostRpc(host).status.get()) as StatusSnapshot
            return status.parked
          },
          { timeout: 30_000 },
        )
        .toBe(0)
      await page.reload()
      const after = (await rpc(page, "status.get")) as unknown as StatusSnapshot
      expect(after.waiting).toEqual([])
      expect(after.held).toEqual([])
    } finally {
      await host.close()
    }
  })
})

test.describe("restart and migration", () => {
  test("settings, pins and session state survive a host restart", async ({ page }) => {
    const paths = sandbox()
    let host = await startHost({
      models: { "fake-model": { name: "Fake Model" } },
      paths,
    })
    let sessionID = ""
    try {
      await hostRpc(host).settings.set({
        mode: "active",
        sets: [
          {
            id: "standard",
            label: "Standard",
            description: "Persisted description",
            models: [FAKE],
            agentSelectable: true,
          },
        ],
        defaultSetId: "standard",
        pin: { kind: "model", model: { providerID: "fake", id: "fake-model", variant: "low" } },
        inviteDismissed: true,
      })
      sessionID = (await host.client.session.create()).id
      expect(
        (
          (await hostRpc(host).sessionPin.set(sessionID, {
            kind: "set",
            setId: "standard",
          })) as { ok: boolean }
        ).ok,
      ).toBe(true)
      expect(((await hostRpc(host).sessionMode.set(sessionID, "off")) as { ok: boolean }).ok).toBe(
        true,
      )
    } finally {
      await host.close()
    }

    host = await startHost({
      models: { "fake-model": { name: "Fake Model" } },
      paths,
    })
    try {
      const settings = (await hostRpc(host).settings.get()) as Record<string, unknown>
      expect(settings).toMatchObject({
        mode: "active",
        defaultSetId: "standard",
        sets: [
          expect.objectContaining({
            id: "standard",
            description: "Persisted description",
            models: [FAKE],
            agentSelectable: true,
          }),
        ],
        pin: { kind: "model", model: { providerID: "fake", id: "fake-model", variant: "low" } },
      })
      expect(await hostRpc(host).sessionPin.get(sessionID)).toEqual({
        pin: { kind: "set", setId: "standard" },
      })
      expect(await hostRpc(host).sessionMode.get(sessionID)).toEqual({ mode: "off" })

      await signIn(page, HOST_PASSWORD, host.baseUrl)
      await openSettingsTab(page, "OpenCode Adaptive")
      await expect(page.getByText("active (current)").first()).toBeVisible()
      await expect(page.getByText("Model: fake/fake-model@low")).toBeVisible()
      await expect(page.getByText("Set Standard", { exact: true })).toBeVisible()
      await expect(page.getByText("default · agent can choose · fake/fake-model")).toBeVisible()
    } finally {
      await host.close()
    }
  })

  test("legacy v2 settings and receipts migrate on read across a restart", async ({ page }) => {
    const paths = sandbox()
    let host = await startHost({ models: { "fake-model": { name: "Fake Model" } }, paths })
    try {
      await host.close()
      seedStorage(paths.home, "coool.adaptive/settings", {
        version: 2,
        mode: "control",
        tiers: {
          quick: [FAKE],
          standard: [FAKE_TWO],
          advanced: [],
        },
        sets: [{ id: "manual", label: "Manual", resources: [FAKE] }],
        pin: FAKE,
        inviteDismissed: true,
      })
      seedStorage(paths.home, "coool.adaptive/receipts", {
        version: 2,
        receipts: [
          {
            id: 1,
            at: Date.now() - 60_000,
            sessionID: "legacy",
            route: { kind: "tier", tier: "advanced" },
            decision: {
              kind: "escalate",
              target: FAKE_TWO,
              step: "tier",
              tier: "advanced",
              evidence: [{ kind: "agent-request", detail: "needs more" }],
              budgetRemaining: 1,
            },
          },
        ],
      })
    } catch (error) {
      // The initial boot only creates the sqlite file; a failed close still
      // leaves the sandbox for the migration boot.
      if (!existsSync(join(paths.home, "data", "opencode", "opencode.db"))) throw error
    }

    host = await startHost({ models: { "fake-model": { name: "Fake Model" } }, paths })
    try {
      const settings = (await hostRpc(host).settings.get()) as Record<string, unknown>
      expect(settings).toMatchObject({
        mode: "active",
        defaultSetId: "standard",
        pin: { kind: "model", model: FAKE },
      })
      expect(settings["sets"]).toEqual([
        expect.objectContaining({
          id: "quick",
          label: "Quick",
          agentSelectable: true,
          models: [FAKE],
        }),
        expect.objectContaining({
          id: "standard",
          label: "Standard",
          agentSelectable: true,
          models: [FAKE_TWO],
        }),
        expect.objectContaining({ id: "advanced", agentSelectable: true, models: [] }),
        expect.objectContaining({ id: "manual", label: "Manual", agentSelectable: false }),
      ])

      await signIn(page, HOST_PASSWORD, host.baseUrl)
      await openSettingsTab(page, "OpenCode Adaptive")
      await expect(page.getByText("active (current)").first()).toBeVisible()
      await expect(page.getByText("Model: fake/fake-model")).toBeVisible()
      await expect(page.getByText("Set Manual", { exact: true })).toBeVisible()
      await expect(page.getByText("Default set")).toBeVisible()
      // Historical receipt keeps legacy escalation wording verbatim.
      await expect(
        page.getByText("escalate tier → fake/fake-model-2 [advanced]", { exact: false }).first(),
      ).toBeVisible()
    } finally {
      await host.close()
    }
  })
})
