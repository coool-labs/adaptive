/**
 * Web E2E journeys over the real OpenCode web UI (ADP-042): connection,
 * first-install state, host settings navigation, plugin visibility and the
 * enabled plugin GUI settings page, plus the plugin RPC bridge.
 *
 * Semantic locators only (roles + accessible names); zero retries per
 * playwright.config.ts.
 */
// covers: ["ADP-035", "ADP-042"]
import { expect, test, type Page } from "@playwright/test"
import { HOST_PASSWORD, startHost } from "../runtime-e2e/helpers.js"
import {
  clickElement,
  connect,
  goHome,
  hostUrl,
  rpc,
  rpcRaw,
  typeInto,
  waitForPluginEnabled,
  watchPluginPrompt,
} from "./app.js"

/** Open the host settings from the home view, on either viewport layout. */
const openSettings = async (page: Page): Promise<void> => {
  const settings = page.getByRole("button", { name: "Settings" })
  if (await settings.isVisible().catch(() => false)) {
    await clickElement(settings)
    await page.waitForTimeout(500)
    return
  }
  // Narrow layout: Settings lives in the banner "Tabs" dialog (the
  // Projects drawer only offers All projects / Add project).
  const tabs = page.getByRole("button", { name: "Tabs" }).first()
  if (await tabs.isVisible().catch(() => false)) {
    await clickElement(tabs)
  } else {
    await goHome(page)
    if (!(await settings.isVisible().catch(() => false))) await clickElement(tabs)
  }
  await clickElement(settings)
  await page.waitForTimeout(500)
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
    // The host asks to enable the plugin once per profile; without this the
    // dialog covers the shell and the Enter key never looks connected.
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
      // The tablist is collapsed into the current-tab menu at narrow width.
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
    // The host also mirrors dialog actions as focus proxies with the same
    // accessible name, so the real button is the first match.
    await expect(page.getByRole("button", { name: "Back to app" }).first()).toBeVisible()
    await expect(
      page.getByRole("region", { name: "Settings" }).or(page.getByRole("tabpanel")).first(),
    ).toBeVisible()
  })
})

test.describe("server disconnect", () => {
  test("a dead server degrades the app instead of failing silently", async ({ page }) => {
    // Own host: the shared run host must stay alive for the other projects.
    const host = await startHost({})
    try {
      await connect(page, HOST_PASSWORD, host.baseUrl)
      // The connection state lives in the page; killing the host must not be
      // silently absorbed. On 2.2.5 the next server round-trip (here: the
      // lazy-loaded add-project dialog) surfaces the loss as a visible
      // application error instead of an error banner or disabled actions —
      // host-SPA behavior, pinned here so it can never regress to silence.
      // A host that failed to boot would have thrown in startHost, and a
      // started host always has a pid; narrow the union for process.kill.
      const pid = host.pid
      if (pid === undefined) throw new Error("host pid missing")
      process.kill(pid, "SIGKILL")
      const addProject = page.getByRole("button", { name: "Add project" }).first()
      if (test.info().project.name === "chromium-narrow") {
        // Narrow layout: Add project lives in the Projects drawer and the
        // disconnected host disables it instead of opening the folder dialog.
        await clickElement(page.getByRole("button", { name: "Projects" }))
        await expect(addProject).toBeVisible()
        await expect(addProject).toBeDisabled()
        return
      }
      await clickElement(addProject).catch(() => undefined)
      // The host renders the same sentence in the dialog body and in the
      // alert; the dialog body is the exact match.
      await expect(page.getByText("Couldn't load Folder picker", { exact: true })).toBeVisible({
        timeout: 30_000,
      })
    } finally {
      await host.close()
    }
  })
})

test.describe("plugin GUI in browser web app", () => {
  test("enabling the plugin mounts the Adaptive settings page", async ({ page }) => {
    await connect(page, HOST_PASSWORD)
    await waitForPluginEnabled(page)
    // The run host is shared across viewport projects, so a status assertion
    // normalizes the mode it is about to read instead of trusting test order.
    await rpc(page, "settings.set", { mode: "observe" })
    await openSettingsTab(page, "OpenCode Adaptive")
    await expect(page.getByText("Global operating mode")).toBeVisible()
    await expect(page.getByText("observe (current)").first()).toBeVisible()
    await expect(page.getByText("No decisions recorded yet.")).toBeVisible()
  })
})

test.describe("plugin RPC integration", () => {
  test("settings read, patch, and reload persistence over the plugin RPC", async ({ page }) => {
    await connect(page, HOST_PASSWORD)
    // Normalize: the run host is shared across viewport projects.
    await rpc(page, "settings.set", { mode: "observe" })
    const before = await rpc(page, "settings.get")
    expect(before["mode"]).toBe("observe")

    await rpc(page, "settings.set", { mode: "active" })
    await page.reload()
    const after = await rpc(page, "settings.get")
    expect(after["mode"]).toBe("active")

    await rpc(page, "settings.set", { mode: "observe" })
    expect((await rpc(page, "settings.get"))["mode"]).toBe("observe")
  })

  test("invalid patches are rejected by the schema gate from the browser", async ({ page }) => {
    await connect(page, HOST_PASSWORD)
    const result = await rpcRaw(page, "settings.set", { input: { mode: "sideways" } })
    expect(result.ok).toBe(true)
    const payload = result.body as { output?: { ok?: boolean; errors?: string[] } }
    expect(payload.output?.ok).toBe(false)
    expect(payload.output?.errors?.length ?? 0).toBeGreaterThan(0)
  })

  test("status mirrors the configured state", async ({ page }) => {
    await connect(page, HOST_PASSWORD)
    await rpc(page, "settings.set", { mode: "observe" })
    const status = await rpc(page, "status.get")
    expect(status["mode"]).toBe("observe")
    expect(status["tiers"]).toEqual({ quick: [], standard: [], advanced: [] })
    expect(status["receipts"]).toBe(0)
  })
})
