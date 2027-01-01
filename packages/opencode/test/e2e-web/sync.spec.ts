// covers: ["ADP-028", "ADP-036", "ADP-044", "ADP-054", "ADP-067", "ADP-074"]
/**
 * Cross-surface sync E2E: the server is the single source of truth for
 * settings, pins and modes, so a change made on one surface is observable on
 * the other without any surface-local state.
 *
 * Surface fidelity:
 * - The web surface is the real browser app driving plugin RPC from inside
 *   the page (the exact channel a mounted plugin GUI binds).
 * - The TUI surface is a typed client bound to the same RPC definition
 *   src/tui.ts binds (`context.client.rpc(adaptiveRpc)`), including its live
 *   event subscriptions. The real PTY TUI is driven by test/e2e-tui.
 */
import { expect, test } from "@playwright/test"
import { OpenCode } from "@opencode/client"
import { adaptiveRpc } from "../../src/rpc/definition.js"
import { HOST_PASSWORD } from "../runtime-e2e/helpers.js"
import { hostUrl, rpc, signIn } from "./app.js"

const surfaceClient = (): ReturnType<typeof OpenCode.make> =>
  OpenCode.make({
    baseUrl: hostUrl(),
    headers: {
      authorization: `Basic ${Buffer.from(`opencode:${HOST_PASSWORD}`).toString("base64")}`,
    },
  })

const bindSurface = (client: ReturnType<typeof OpenCode.make>) => client.rpc(adaptiveRpc)
type AdaptiveSurface = ReturnType<typeof bindSurface>

interface EventWatch<T> {
  /** Resolves the next event, or undefined once `timeoutMs` elapses. */
  next(timeoutMs: number): Promise<T | undefined>
  close(): void
}

/**
 * One long-lived subscription pumped through a buffer, so an event emitted
 * while no caller is awaiting is still delivered on the next `next()`. A
 * timed-out `next()` retracts its waiter, so a late event lands in the
 * buffer instead of resolving an abandoned awaiter (which would lose it).
 */
function watchEvent<T>(
  stream: AsyncIterable<{ readonly data: T }>,
  controller: AbortController,
): EventWatch<T> {
  const buffered: T[] = []
  const waiting: ((event: T) => void)[] = []
  void (async () => {
    try {
      for await (const event of stream) {
        const waiter = waiting.shift()
        if (waiter === undefined) {
          buffered.push(event.data)
          continue
        }
        waiter(event.data)
      }
    } catch {
      // Aborted watchers end quietly.
    }
  })()
  return {
    next: (timeoutMs) => {
      const bufferedEvent = buffered.shift()
      if (bufferedEvent !== undefined) return Promise.resolve(bufferedEvent)
      return new Promise((resolve) => {
        const waiter = (event: T): void => {
          clearTimeout(timer)
          resolve(event)
        }
        const timer = setTimeout(() => {
          const index = waiting.indexOf(waiter)
          if (index >= 0) waiting.splice(index, 1)
          resolve(undefined)
        }, timeoutMs)
        waiting.push(waiter)
      })
    },
    close: () => {
      controller.abort()
    },
  }
}

const watchSettingsChanged = (adaptive: AdaptiveSurface): EventWatch<{ version: number }> => {
  const controller = new AbortController()
  return watchEvent(
    adaptive.events.subscribe("settings-changed", { signal: controller.signal }),
    controller,
  )
}

const watchSessionPinChanged = (adaptive: AdaptiveSurface): EventWatch<{ sessionID: string }> => {
  const controller = new AbortController()
  return watchEvent(
    adaptive.events.subscribe("session-pin-changed", { signal: controller.signal }),
    controller,
  )
}

const watchSessionModeChanged = (adaptive: AdaptiveSurface): EventWatch<{ sessionID: string }> => {
  const controller = new AbortController()
  return watchEvent(
    adaptive.events.subscribe("session-mode-changed", { signal: controller.signal }),
    controller,
  )
}

/**
 * Prove the subscription is live before the change under test: a same-value
 * patch still succeeds (applyPatch accepts it) and emits, so it probes the
 * pipe without disturbing the state under test. A subscription established
 * after a probe misses only that probe's event and the loop re-probes.
 */
const liveSettingsWatch = async (
  adaptive: AdaptiveSurface,
): Promise<EventWatch<{ version: number }>> => {
  const watch = watchSettingsChanged(adaptive)
  for (;;) {
    await adaptive["settings.set"]({ inviteDismissed: false })
    const event = await watch.next(2_000)
    if (event !== undefined) return watch
  }
}

test.describe("cross-surface sync", () => {
  test("a settings and pin change made in the web surface reaches the TUI surface live", async ({
    page,
  }) => {
    await signIn(page, HOST_PASSWORD)
    await rpc(page, "settings.set", {
      mode: "observe",
      sets: [
        {
          id: "standard",
          label: "Standard",
          description: "Everyday",
          models: [{ providerID: "fake", id: "fake-model" }],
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
    })
    const client = surfaceClient()
    const other = bindSurface(client)
    const watch = await liveSettingsWatch(other)
    try {
      await rpc(page, "settings.set", { mode: "active" })
      const modeEvent = await watch.next(15_000)
      expect(modeEvent, "settings-changed event").toBeDefined()
      expect(modeEvent?.version).toBe(3)
      expect((await other["settings.get"]()).mode).toBe("active")
      expect((await other["status.get"]()).mode).toBe("active")

      await rpc(page, "settings.set", { pin: { kind: "set", setId: "standard" } })
      const pinEvent = await watch.next(15_000)
      expect(pinEvent, "pin settings-changed event").toBeDefined()
      expect((await other["settings.get"]()).pin).toEqual({ kind: "set", setId: "standard" })
      expect((await other["status.get"]()).pin).toEqual({ kind: "set", setId: "standard" })
    } finally {
      watch.close()
    }
    await rpc(page, "settings.set", { mode: "observe", pin: { kind: "off" } })
  })

  test("a settings change made on the TUI surface is visible in the web surface after reload", async ({
    page,
  }) => {
    const client = surfaceClient()
    const other = bindSurface(client)
    const watch = await liveSettingsWatch(other)
    try {
      const result = await other["settings.set"]({
        mode: "active",
        pin: { kind: "model", model: { providerID: "fake", id: "fake-model" } },
      })
      expect(result.ok).toBe(true)
      const event = await watch.next(15_000)
      expect(event, "settings-changed event").toBeDefined()
      await signIn(page, HOST_PASSWORD)
      const settings = await rpc(page, "settings.get")
      expect(settings["mode"]).toBe("active")
      expect(settings["pin"]).toEqual({
        kind: "model",
        model: { providerID: "fake", id: "fake-model" },
      })
      expect((await rpc(page, "status.get"))["mode"]).toBe("active")
      // A fresh reload reads the same server truth.
      await page.reload()
      expect((await rpc(page, "settings.get"))["mode"]).toBe("active")
      expect((await rpc(page, "settings.get"))["pin"]).toEqual({
        kind: "model",
        model: { providerID: "fake", id: "fake-model" },
      })
    } finally {
      watch.close()
    }
    await other["settings.set"]({ mode: "observe", pin: { kind: "off" } })
  })

  test("session pins and session modes sync in both directions with live events", async ({
    page,
  }) => {
    await signIn(page, HOST_PASSWORD)
    await rpc(page, "settings.set", {
      sets: [
        {
          id: "standard",
          label: "Standard",
          description: "Everyday",
          models: [{ providerID: "fake", id: "fake-model" }],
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
    })
    const client = surfaceClient()
    const session = { id: "ses_sync_e2e" }
    const other = bindSurface(client)
    const pinWatch = watchSessionPinChanged(other)
    const modeWatch = watchSessionModeChanged(other)
    try {
      const pinFromWeb = await rpc(page, "session-pin.set", {
        sessionID: session.id,
        pin: { kind: "set", setId: "standard" },
      })
      expect(pinFromWeb["ok"]).toBe(true)
      const pinEvent = await pinWatch.next(15_000)
      expect(pinEvent, "session-pin-changed event").toBeDefined()
      expect(pinEvent?.sessionID).toBe(session.id)
      expect((await other["session-pin.get"]({ sessionID: session.id })).pin).toEqual({
        kind: "set",
        setId: "standard",
      })

      const pinFromOther = await other["session-pin.set"]({
        sessionID: session.id,
        pin: { kind: "model", model: { providerID: "fake", id: "fake-model-2" } },
      })
      expect(pinFromOther.ok).toBe(true)
      const otherPinEvent = await pinWatch.next(15_000)
      expect(otherPinEvent, "session-pin-changed event from TUI surface").toBeDefined()
      expect(otherPinEvent?.sessionID).toBe(session.id)
      expect((await rpc(page, "session-pin.get", { sessionID: session.id }))["pin"]).toEqual({
        kind: "model",
        model: { providerID: "fake", id: "fake-model-2" },
      })

      const modeFromWeb = await rpc(page, "session-mode.set", {
        sessionID: session.id,
        mode: "active",
      })
      expect(modeFromWeb["ok"]).toBe(true)
      const modeEvent = await modeWatch.next(15_000)
      expect(modeEvent, "session-mode-changed event").toBeDefined()
      expect(modeEvent?.sessionID).toBe(session.id)
      expect((await other["session-mode.get"]({ sessionID: session.id })).mode).toBe("active")

      const modeFromOther = await other["session-mode.set"]({ sessionID: session.id, mode: null })
      expect(modeFromOther.ok).toBe(true)
      const otherModeEvent = await modeWatch.next(15_000)
      expect(otherModeEvent, "session-mode-changed event from TUI surface").toBeDefined()
      expect((await rpc(page, "session-mode.get", { sessionID: session.id }))["mode"]).toBeNull()

      // Global pin change through settings emits the shared settings event.
      const settingsWatch = watchSettingsChanged(other)
      try {
        await rpc(page, "settings.set", { pin: { kind: "off" } })
        expect(await settingsWatch.next(15_000)).toBeDefined()
      } finally {
        settingsWatch.close()
      }
    } finally {
      pinWatch.close()
      modeWatch.close()
    }
    await other["session-pin.set"]({ sessionID: session.id, pin: { kind: "off" } })
  })

  test("a global pin write in the web surface is visible to the status page after reload", async ({
    page,
  }) => {
    await signIn(page, HOST_PASSWORD)
    await rpc(page, "settings.set", {
      sets: [
        {
          id: "standard",
          label: "Standard",
          description: "Everyday",
          models: [{ providerID: "fake", id: "fake-model" }],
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
    })
    await rpc(page, "settings.set", { pin: { kind: "set", setId: "standard" } })
    await page.reload()
    const status = await rpc(page, "status.get")
    expect(status["pin"]).toEqual({ kind: "set", setId: "standard" })
    expect(status["sets"]).toEqual([
      expect.objectContaining({
        id: "standard",
        label: "Standard",
        isDefault: true,
        agentSelectable: true,
      }),
      expect.objectContaining({
        id: "opus",
        label: "Opus only",
        isDefault: false,
        agentSelectable: false,
      }),
    ])
  })
})
