/**
 * Shared web-app surface helpers: the host URL from the global setup state
 * file, the password connect flow, and the plugin-RPC bridge evaluated inside
 * the page (same origin, basic auth) — the exact channel a mounted plugin GUI
 * would use (src/ui/gui/rpc.ts speaks the same typed RPC).
 */
import { readFileSync } from "node:fs"
import { expect, type Locator, type Page } from "@playwright/test"
import { HOST_PASSWORD } from "../runtime-e2e/helpers.js"
import { HOST_STATE_PATH } from "./state.js"

export const hostUrl = (): string =>
  (JSON.parse(readFileSync(HOST_STATE_PATH, "utf8")) as { url: string }).url

/** Host serve process id from the global setup state file. */
export const hostPid = (): number =>
  (JSON.parse(readFileSync(HOST_STATE_PATH, "utf8")) as { url: string; pid: number }).pid

/**
 * Activate a Rune-rendered control through the same pointer path a person
 * uses. The accessibility DOM mirror has `pointer-events: none`; the visible
 * canvas handles input, so locator.click() is rejected as intercepted.
 */
const rawClick = async (locator: Locator): Promise<void> => {
  await locator.waitFor({ state: "visible" })
  let box = await locator.boundingBox()
  if (box === null) throw new Error("element has no bounding box")
  // Wait for the host transition/sidebar animation to settle so the pointer
  // lands on the control's final position rather than its moving frame.
  for (let attempt = 0; attempt < 16; attempt += 1) {
    await locator.page().evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              resolve()
            })
          })
        }),
    )
    const next = await locator.boundingBox()
    if (next === null) continue
    if (
      next.x === box.x &&
      next.y === box.y &&
      next.width === box.width &&
      next.height === box.height
    ) {
      box = next
      if (attempt >= 5) break
      continue
    }
    box = next
  }
  await locator.page().mouse.click(box.x + box.width / 2, box.y + box.height / 2)
}

export const clickElement = rawClick

/** Focus a Rune text field with a real pointer click, then type into it. */
export const typeInto = async (locator: Locator, text: string): Promise<void> => {
  await clickElement(locator)
  await locator.page().keyboard.type(text)
}

/** True once the Home view is on screen (desktop or narrow layout). */
const onHome = async (page: Page): Promise<boolean> =>
  (await page
    .getByRole("heading", { name: "Home", exact: true })
    .isVisible()
    .catch(() => false)) ||
  (await page
    .getByText("Nothing here yet")
    .isVisible()
    .catch(() => false))

const appShell = (page: Page) =>
  page
    .getByRole("button", { name: "Home" })
    .or(page.getByRole("button", { name: "Tabs" }))
    .first()

export const watchPluginPrompt = async (page: Page): Promise<void> => {
  // The host asks once per browser profile to enable a third-party plugin with
  // capabilities. Accept it through the accessibility mirror button so the
  // dialog never covers the page; observe once the document exists.
  await page.addInitScript(() => {
    const accept = (): void => {
      for (const button of document.querySelectorAll('[role="dialog"] button')) {
        if (button.textContent.trim() !== "Enable") continue
        if (button.getAttribute("data-adaptive-e2e-enabled") === "true") continue
        button.setAttribute("data-adaptive-e2e-enabled", "true")
        ;(button as HTMLElement).click()
        ;(window as Window & { __adaptiveE2eEnabled?: boolean }).__adaptiveE2eEnabled = true
      }
    }
    const start = (): void => {
      new MutationObserver(accept).observe(document.documentElement, {
        childList: true,
        subtree: true,
      })
      setInterval(accept, 250)
      accept()
    }
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start)
    else start()
  })
}

/** Fill the server-password form and wait until the host accepts it. */
export const signIn = async (page: Page, password: string, url = hostUrl()): Promise<void> => {
  await watchPluginPrompt(page)
  await page.goto(url)
  await clickElement(page.getByRole("button", { name: "Use password" }))
  const field = page.getByRole("textbox", { name: "Password", exact: true })
  await typeInto(field, password)
  await clickElement(page.getByRole("button", { name: "Connect" }))
  await expect(field).toBeHidden()
  await expect(appShell(page)).toBeVisible()
}

/** Wait until the host has enabled the plugin from its permission prompt. */
export const waitForPluginEnabled = async (page: Page): Promise<void> => {
  await page.waitForFunction(
    () => (window as Window & { __adaptiveE2eEnabled?: boolean }).__adaptiveE2eEnabled === true,
    undefined,
    { timeout: 20_000 },
  )
}

/** Navigate back to the Home view on either the desktop or narrow layout. */
export const goHome = async (page: Page): Promise<void> => {
  if (await onHome(page)) return
  // Narrow width collapses the banner into a Tabs dialog; its Home entry is a
  // button, so the layout must be identified before looking for "Home".
  const tabs = page.getByRole("button", { name: "Tabs" }).first()
  if (await tabs.isVisible().catch(() => false)) {
    if ((await tabs.getAttribute("aria-expanded")) !== "true") await clickElement(tabs)
    await clickElement(page.getByRole("dialog").getByRole("button", { name: "Home" }))
    return
  }
  const home = page.getByRole("button", { name: "Home" }).first()
  if (await home.isVisible().catch(() => false)) {
    await clickElement(home)
    return
  }
  // The shell may still be booting (a fresh connection opens a session tab
  // first); wait for either layout to appear, then retry once.
  await expect(home.or(tabs)).toBeVisible()
  await goHome(page)
}

/** Connect the SPA to the test host through its own password form. */
export const connect = async (page: Page, password: string, url = hostUrl()): Promise<void> => {
  await signIn(page, password, url)
  // The host may switch to a freshly opened session tab right after the
  // connection lands, so reaching Home is retried rather than raced.
  await expect(async () => {
    await goHome(page)
    // The success signal is viewport-neutral ("Nothing here yet" renders on
    // desktop and narrow); the Projects sidebar is desktop-only.
    await expect(page.getByText("Nothing here yet")).toBeVisible({ timeout: 1_000 })
  }).toPass({ timeout: 30_000 })
}

/** POST the plugin RPC from inside the page (same origin, basic auth). */
export async function rpc(
  page: Page,
  method: string,
  input?: unknown,
): Promise<Record<string, unknown>> {
  const response = await rpcRaw(page, method, input === undefined ? {} : { input })
  expect(response.ok, `rpc ${method} failed`).toBe(true)
  const payload = response.body as { output?: Record<string, unknown> }
  return payload.output ?? {}
}

export async function rpcRaw(
  page: Page,
  method: string,
  body: unknown,
): Promise<{ ok: boolean; body: unknown }> {
  const basic = Buffer.from(`opencode:${HOST_PASSWORD}`).toString("base64")
  // The page's own origin: shared-host journeys are on hostUrl(), while
  // own-host scenarios (restart, migration, parked work) use a private host.
  const current = page.url()
  const url = current.startsWith("http") ? new URL(current).origin : hostUrl()
  return page.evaluate(
    async ({ url, method, body, basic }) => {
      const response = await fetch(`${url}/api/rpc/coool.adaptive/${method}`, {
        method: "POST",
        headers: { authorization: `Basic ${basic}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      })
      const parsed: unknown = await response.json()
      return { ok: response.ok, body: parsed }
    },
    { url, method, body, basic },
  )
}
