// covers: ["ADP-034", "ADP-035", "ADP-054", "ADP-066", "ADP-067", "ADP-069", "ADP-070", "ADP-071", "ADP-074"]
/**
 * Web command journeys: `/web-adaptive` is the browser app's in-composer way
 * to see and change modes, pins and status, including on mobile widths.
 * Driven through the real composer's slash menu on the built workspace plugin,
 * at desktop and mobile widths. Status posts the native mode picker (the
 * surface mobile apps render); confirmations land as notices inside an
 * "Updates" group. Every command's real effect is read back from the server.
 *
 * Own host per project run: creating a session on the shared host would break
 * the other specs' empty-state assertions.
 */
import { expect, test, type Page } from "@playwright/test"
import { join } from "node:path"
import {
  HOST_PASSWORD,
  REPO_ROOT,
  rpc,
  rpcRaw,
  startHost,
  type StartedHost,
} from "../runtime-e2e/helpers.js"
import { clickElement, signIn } from "./app.js"

test.describe.configure({ mode: "serial" })

let host: StartedHost

const MODELS = { "fake-model": { name: "Fake Model" }, "fake-model-2": { name: "Fake Two" } }
const FAKE = { providerID: "fake", id: "fake-model" }
const FAKE_TWO = { providerID: "fake", id: "fake-model-2" }

const SETS = [
  {
    id: "standard",
    label: "Standard",
    description: "The everyday default.",
    models: [FAKE],
    agentSelectable: true,
  },
  {
    id: "locked",
    label: "Locked",
    description: "Only when pinned.",
    models: [FAKE_TWO],
    agentSelectable: false,
  },
  {
    id: "empty",
    label: "Empty",
    description: "",
    models: [],
    agentSelectable: true,
  },
]

const resetSettings = async (settings: Record<string, unknown> = {}): Promise<void> => {
  await rpc(host).settings.set({
    mode: "observe",
    sets: SETS,
    defaultSetId: "standard",
    pin: { kind: "off" },
    inviteDismissed: true,
    ...settings,
  })
}

test.beforeAll(async () => {
  // A fresh host alone missed the 1.6.1 setup crash: an older release may
  // already have published an incompatible ledger in the same process.
  host = await startHost({
    models: MODELS,
    pluginEntries: [join(REPO_ROOT, "test", "fixtures", "stale-ledger"), REPO_ROOT],
  })
})

test.afterAll(async () => {
  await host.close()
})

const settings = async (): Promise<Record<string, unknown>> =>
  (await rpc(host).settings.get()) as Record<string, unknown>

const mode = async (): Promise<string> => (await settings())["mode"] as string

const call = async <T>(method: string, input?: unknown): Promise<T> => {
  const response = await rpcRaw(host, method, input === undefined ? {} : { input })
  expect(response.ok, `rpc ${method} failed`).toBe(true)
  const payload = (await response.json()) as { output: T }
  return payload.output
}

const sessionMode = async (sessionID: string): Promise<string | null> =>
  (await call<{ mode: string | null }>("session-mode.get", { sessionID })).mode

const sessionPin = async (sessionID: string): Promise<unknown> =>
  (await call<{ pin: unknown }>("session-pin.get", { sessionID })).pin

test.beforeEach(async ({ page }) => {
  await resetSettings()
  await signIn(page, HOST_PASSWORD, host.baseUrl)
})

/** A fresh session's composer. The session is created through the API and
 * opened by URL, which works at every width (the narrow layout has no
 * "New session" button on its home view). */
async function openComposer(page: Page, existing?: string): Promise<string> {
  const sessionID = existing ?? (await host.client.session.create()).id
  const server = Buffer.from(host.baseUrl).toString("base64url")
  await page.goto(`${host.baseUrl}/server/${server}/session/${sessionID}`)
  await expect(promptField(page)).toBeVisible()
  return sessionID
}

/** Type `/web-adaptive` into the composer and wait for the menu to offer it. */
// The host 2.6 composer renders its editable field outside the `Prompt` form
// (the form holds the controls), so the field is matched by role alone.
const promptField = (page: Page) =>
  page.getByRole("textbox", { name: "Prompt", exact: true }).first()

async function typeSlash(page: Page): Promise<void> {
  await clickElement(promptField(page))
  await page.keyboard.press("ControlOrMeta+A")
  await page.keyboard.press("Backspace")
  await page.keyboard.type("/web-adap")
  await expect(
    page
      .getByRole("option", { name: /^\/web-adaptive/ })
      .or(page.getByRole("button", { name: /^\/web-adaptive/ }))
      .first(),
  ).toBeVisible()
}

/** Pick `/web-adaptive` from the slash menu, add the argument, and send. */
async function runCommand(page: Page, argument = ""): Promise<void> {
  await typeSlash(page)
  await page.keyboard.press("Enter")
  // Selecting the menu entry fills the composer with the command. The 2.6
  // composer field is a <textarea>, whose text content stays empty — the
  // command lives in its value.
  await expect(promptField(page)).toHaveValue(/^\/web-adaptive/)
  if (argument !== "") {
    await page.keyboard.type(" ")
    await page.keyboard.type(argument)
  }
  await page.keyboard.press("Enter")
}

/** The reply lines, shown once the timeline's Updates groups are expanded. */
async function expectReply(page: Page, lines: readonly string[]): Promise<void> {
  await expect(async () => {
    for (const toggle of await page.getByRole("button", { name: "Updates" }).all()) {
      if ((await toggle.getAttribute("aria-expanded")) !== "true") await clickElement(toggle)
    }
    for (const line of lines) {
      await expect(page.getByText(line, { exact: true }).last()).toBeVisible({
        timeout: 1000,
      })
    }
  }).toPass()
}

const USAGE =
  'Usage: /web-adaptive [status | help | "on | off | observe | active" | ' +
  "global mode <off|observe|active> | session mode <follow|off|observe|active> | " +
  "global pin <off|set <id>|model <provider/model[@variant]>> | " +
  "session pin <off|set <id>|model <provider/model[@variant]>>]"

/** The native picker: one tappable row per mode, the current one marked. */
async function expectPicker(page: Page, current: string, summary?: string): Promise<void> {
  await expect(page.getByText(`${current} (current)`, { exact: true })).toBeVisible()
  await expect(
    page.getByText(/Apply routing and recovery decisions at the next safe boundary/).first(),
  ).toBeVisible()
  if (summary !== undefined) {
    await expect(page.getByText(`${current} — ${summary}`, { exact: true })).toBeVisible()
  }
}

test("the slash menu offers /web-adaptive", async ({ page }) => {
  await openComposer(page)
  await typeSlash(page)
})

test("/web-adaptive posts the native mode picker with the current mode and status summary", async ({
  page,
}) => {
  await openComposer(page)
  await runCommand(page)
  await expectPicker(page, "observe", "Observing · default set Standard")
})

test("/web-adaptive on and off switch the global mode, which the server keeps", async ({
  page,
}) => {
  await openComposer(page)
  await runCommand(page, "on")
  await expectReply(page, [
    "Adaptive switched to active — Apply routing and recovery decisions at the next safe boundary (default for sessions without an override).",
  ])
  await expect.poll(mode).toBe("active")

  await openComposer(page)
  await runCommand(page)
  await expectPicker(page, "active", "Active · default set Standard")

  await openComposer(page)
  await runCommand(page, "off")
  await expectReply(page, [
    "Adaptive switched to off — Adaptive does nothing; saved pins and defaults resume when turned back on (default for sessions without an override).",
  ])
  await expect.poll(mode).toBe("off")

  // The status summary names Off and never claims routing.
  await openComposer(page)
  await runCommand(page)
  await expectPicker(page, "off", "Adaptive is off — OpenCode handles routing")
})

test("global mode subcommand switches between all three modes and persists across reload", async ({
  page,
}) => {
  await openComposer(page)
  await runCommand(page, "global mode active")
  await expectReply(page, [
    "Adaptive switched to active — Apply routing and recovery decisions at the next safe boundary (default for sessions without an override).",
  ])
  await expect.poll(mode).toBe("active")

  await openComposer(page)
  await runCommand(page, "global mode observe")
  await expectReply(page, [
    "Adaptive switched to observe — Record decisions without applying them (default for sessions without an override).",
  ])
  await expect.poll(mode).toBe("observe")

  await openComposer(page)
  await runCommand(page, "global mode off")
  await expectReply(page, [
    "Adaptive switched to off — Adaptive does nothing; saved pins and defaults resume when turned back on (default for sessions without an override).",
  ])

  await page.reload()
  expect(await mode()).toBe("off")
  await openComposer(page)
  await runCommand(page)
  await expectPicker(page, "off", "Adaptive is off — OpenCode handles routing")
})

test("picking a mode in the native form applies it", async ({ page }) => {
  await openComposer(page)
  await runCommand(page)
  await expectPicker(page, "observe")
  // The web dock selects a row, then sends the whole form. Rune's
  // accessibility mirror has pointer-events: none, so these go through the
  // real pointer path.
  await clickElement(page.getByRole("option", { name: "off", exact: true }).first())
  await clickElement(page.getByRole("button", { name: "Send", exact: true }).first())
  await expect.poll(mode).toBe("off")
  await expectReply(page, [
    "Adaptive switched to off — Adaptive does nothing; saved pins and defaults resume when turned back on (default for sessions without an override).",
  ])
})

test("/web-adaptive help explains every command and changes nothing", async ({ page }) => {
  await openComposer(page)
  await runCommand(page, "help")
  await expectReply(page, [
    USAGE,
    "Change the mode:",
    "/web-adaptive on — Apply routing and recovery decisions at the next safe boundary (default for sessions without an override)",
    "/web-adaptive global mode <off|observe|active> — default for sessions without an override",
    "/web-adaptive session mode <follow|off|observe|active> — this session only",
    "/web-adaptive global pin off|set <set-id>|model <provider/model[@variant]> — every session",
    "/web-adaptive session pin off|set <set-id>|model <provider/model[@variant]> — this session",
    "/web-adaptive — show this status again",
  ])
  expect(await mode()).toBe("observe")
  expect((await settings())["pin"]).toEqual({ kind: "off" })
})

test("invalid arguments explain the error and usage without changing settings", async ({
  page,
}) => {
  await openComposer(page)
  await runCommand(page, "banana")
  await expectReply(page, ['unknown command "banana"', USAGE])
  expect(await mode()).toBe("observe")

  await runCommand(page, "on now")
  await expectReply(page, ["unexpected arguments after on", USAGE])

  await runCommand(page, "global mode")
  await expectReply(page, ["mode command takes exactly one value", USAGE])

  await runCommand(page, "global mode sideways")
  await expectReply(page, ['unknown mode "sideways"', USAGE])

  await runCommand(page, "session mode bogus")
  await expectReply(page, ['unknown mode "bogus"', USAGE])

  await runCommand(page, "global pin set BAD_ID")
  await expectReply(page, [
    "set pin needs a model set id (lowercase letters, digits, dashes)",
    USAGE,
  ])

  await runCommand(page, "global pin set auto")
  await expectReply(page, [
    "set pin needs a model set id (lowercase letters, digits, dashes)",
    USAGE,
  ])

  await runCommand(page, "global pin model broken")
  await expectReply(page, ["model pin needs <provider/model[@variant]>", USAGE])

  await runCommand(page, "global pin wat")
  await expectReply(page, [
    "pin must be off, set <set-id>, or model <provider/model[@variant]>",
    USAGE,
  ])
  expect((await settings())["pin"]).toEqual({ kind: "off" })
})

test("session mode commands override only that session and follow clears it", async ({ page }) => {
  const sessionID = await openComposer(page)
  await runCommand(page, "session mode active")
  await expectReply(page, [
    "Adaptive session mode switched to active — Apply routing and recovery decisions at the next safe boundary.",
  ])
  await expect.poll(() => sessionMode(sessionID)).toBe("active")
  expect(await mode()).toBe("observe")

  await runCommand(page, "session mode off")
  await expectReply(page, [
    "Adaptive session mode switched to off — Adaptive does nothing; saved pins and defaults resume when turned back on.",
  ])
  await expect.poll(() => sessionMode(sessionID)).toBe("off")

  await runCommand(page, "session mode follow")
  await expectReply(page, ["Adaptive session mode now follows global."])
  await expect.poll(() => sessionMode(sessionID)).toBeNull()

  await runCommand(page, "session mode active")
  await expectReply(page, [
    "Adaptive session mode switched to active — Apply routing and recovery decisions at the next safe boundary.",
  ])
  await page.reload()
  expect(await sessionMode(sessionID)).toBe("active")
  await openComposer(page, sessionID)
  await runCommand(page, "session mode follow")
  await expectReply(page, ["Adaptive session mode now follows global."])
  await expect.poll(() => sessionMode(sessionID)).toBeNull()
})

test("global pin command sets off, set and model pins and rejects invalid/empty sets", async ({
  page,
}) => {
  await openComposer(page)
  await runCommand(page, "global pin set standard")
  await expectReply(page, ["Adaptive global pin: Model set: Standard."])
  await expect
    .poll(async () => (await settings())["pin"])
    .toEqual({
      kind: "set",
      setId: "standard",
    })

  await runCommand(page, "global pin model fake/fake-model@low")
  await expectReply(page, ["Adaptive global pin: Model: fake/fake-model@low."])
  await expect
    .poll(async () => (await settings())["pin"])
    .toEqual({
      kind: "model",
      model: { providerID: "fake", id: "fake-model", variant: "low" },
    })

  await runCommand(page, "global pin off")
  await expectReply(page, ["Adaptive global pin: Off — agent chooses · default: Standard."])
  await expect.poll(async () => (await settings())["pin"]).toEqual({ kind: "off" })

  await runCommand(page, "global pin set nope")
  await expectReply(page, ['Adaptive could not update: no model set "nope"'])
  await runCommand(page, "global pin set empty")
  await expectReply(page, [
    'Adaptive could not update: model set "Empty" has no models — add a model first',
  ])
  expect((await settings())["pin"]).toEqual({ kind: "off" })

  // Persisted pin survives a reload and the status picker reflects it.
  await runCommand(page, "global pin set locked")
  await expectReply(page, ["Adaptive global pin: Model set: Locked."])
  await page.reload()
  await openComposer(page)
  await runCommand(page)
  await expectPicker(page, "observe", "Observing · pinned set Locked")
})

test("session pin command sets off, set and model pins for this session only", async ({ page }) => {
  const sessionID = await openComposer(page)
  await runCommand(page, "session pin set standard")
  await expectReply(page, ["Adaptive session pin: set standard."])
  await expect.poll(() => sessionPin(sessionID)).toEqual({ kind: "set", setId: "standard" })
  expect((await settings())["pin"]).toEqual({ kind: "off" })

  await runCommand(page, "session pin model fake/fake-model@low")
  await expectReply(page, ["Adaptive session pin: fake/fake-model@low."])
  await expect
    .poll(() => sessionPin(sessionID))
    .toEqual({
      kind: "model",
      model: { providerID: "fake", id: "fake-model", variant: "low" },
    })

  await runCommand(page, "session pin off")
  await expectReply(page, ["Adaptive session pin: off."])
  await expect.poll(() => sessionPin(sessionID)).toEqual({ kind: "off" })

  await runCommand(page, "session pin set nope")
  await expectReply(page, ['Adaptive could not update: no model set "nope"'])
  await runCommand(page, "session pin set empty")
  await expectReply(page, [
    'Adaptive could not update: model set "Empty" has no models — add a model first',
  ])
  await runCommand(page, "session pin set BAD_ID")
  await expectReply(page, [
    "set pin needs a model set id (lowercase letters, digits, dashes)",
    USAGE,
  ])
  await runCommand(page, "session pin model broken")
  await expectReply(page, ["model pin needs <provider/model[@variant]>", USAGE])
  await runCommand(page, "session pin wat")
  await expectReply(page, [
    "pin must be off, set <set-id>, or model <provider/model[@variant]>",
    USAGE,
  ])
  expect(await sessionPin(sessionID)).toEqual({ kind: "off" })

  // Persisted through reload on the same session; global remains untouched.
  await runCommand(page, "session pin set locked")
  await expectReply(page, ["Adaptive session pin: set locked."])
  await page.reload()
  expect(await sessionPin(sessionID)).toEqual({ kind: "set", setId: "locked" })
  expect((await settings())["pin"]).toEqual({ kind: "off" })
  await openComposer(page, sessionID)
  await runCommand(page, "session pin off")
  await expectReply(page, ["Adaptive session pin: off."])
})

test("status summary explains empty and no-default setup states", async ({ page }) => {
  await resetSettings({ sets: [], defaultSetId: null })
  await openComposer(page)
  await runCommand(page)
  await expectPicker(page, "observe", "Observing · no default set — defers to OpenCode")

  await resetSettings({
    sets: [
      {
        id: "empty-default",
        label: "Empty",
        description: "",
        models: [],
        agentSelectable: true,
      },
    ],
    defaultSetId: "empty-default",
  })
  await openComposer(page)
  await runCommand(page)
  await expectPicker(page, "observe", "Observing · setup needed — Empty has no models")
})
