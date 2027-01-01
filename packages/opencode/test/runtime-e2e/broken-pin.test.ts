// covers: ["ADP-066", "ADP-067", "ADP-069", "ADP-073", "ADP-074"]
/**
 * Runtime E2E on a real OpenCode host: an explicit set pin that names a
 * missing or empty model set parks with `broken-pin` and waits visibly — no
 * fallback to another set and no cross-set borrowing — and clearing the pin
 * restores default routing. Status and doctor surface the missing set.
 */
import { afterAll, describe, expect, it } from "vitest"

import { rpc, startHost, type StartedHost } from "./helpers.js"
import {
  MODEL_A,
  MODEL_B,
  MODELS,
  configureSets,
  pinSession,
  poll,
  receipts,
  reply,
  sessionPinOf,
  setOf,
  status,
} from "./sets.js"
import type { DoctorCheck } from "@coool/adaptive-core/flow/doctor"

const hosts: StartedHost[] = []

afterAll(async () => {
  for (const host of [...hosts].reverse()) await host.close()
})

const modelOf = (call: { body: string }): string | undefined => {
  try {
    const parsed = JSON.parse(call.body) as { model?: unknown }
    return typeof parsed.model === "string" ? parsed.model : undefined
  } catch {
    return undefined
  }
}

const waitForReceipt = async (
  host: StartedHost,
  predicate: (receipt: Awaited<ReturnType<typeof receipts>>[number]) => boolean,
): Promise<Awaited<ReturnType<typeof receipts>>[number] | undefined> => {
  const list = await poll(
    () => receipts(host),
    (all) => all.some(predicate),
    60_000,
  )
  return list.find(predicate)
}

describe("runtime e2e: broken set pins wait visibly (ADP-073)", () => {
  it(
    "parks a session pin whose set was deleted, shows the missing set in status/diagnostics, and recovers on off",
    { timeout: 180_000 },
    async () => {
      const host = await startHost({ models: MODELS })
      hosts.push(host)
      const standard = setOf("standard", "Standard", [MODEL_B])
      const premium = setOf("premium", "Premium", [MODEL_A])
      await configureSets(host, [standard, premium], { defaultSetId: "standard" })
      host.provider.setModelScripts({
        "fake-model": reply("host default"),
        "fake-model-2": reply("default should not be borrowed"),
      })

      const session = await host.client.session.create()
      await pinSession(host, session.id, { kind: "set", setId: "premium" })
      // The user deletes the pinned set.
      const deleted = (await rpc(host).settings.set({ sets: [standard] })) as { ok: boolean }
      expect(deleted.ok).toBe(true)
      expect(await sessionPinOf(host, session.id)).toEqual({ kind: "set", setId: "premium" })

      const run = await host.run({ text: "pinned set is gone", sessionID: session.id })
      const parked = await waitForReceipt(
        host,
        (receipt) => receipt.sessionID === session.id && receipt.decision.kind === "park",
      )
      expect(parked).toBeDefined()
      if (parked?.decision.kind !== "park") return
      expect(parked.decision).toEqual({
        kind: "park",
        reason: "broken-pin",
        detail: 'session pin set "premium" is missing',
      })
      expect(parked.route).toEqual({ kind: "set", id: "premium" })
      // No fallback or cross-set borrowing: the default set's model never ran
      // the pinned prompt.
      const promptCalls = host.provider.calls.filter((call) => {
        try {
          const parsed = JSON.parse(call.body) as {
            messages?: { role?: string; content?: string }[]
          }
          return (parsed.messages ?? []).some(
            (message) => message.role === "user" && message.content === "pinned set is gone",
          )
        } catch {
          return false
        }
      })
      expect(promptCalls.length).toBeGreaterThan(0)
      // The default set's model (fake-model-2) never runs the pinned prompt:
      // the host's own model may serve the turn, but Adaptive never falls back.
      expect(promptCalls.map(modelOf)).not.toContain("fake-model-2")
      expect(
        (await receipts(host)).some(
          (receipt) => receipt.sessionID === session.id && receipt.decision.kind === "apply",
        ),
      ).toBe(false)

      // Status keeps the missing pinned set visible; doctor reports it.
      const snap = await status(host)
      expect(snap.pin).toEqual({ kind: "off" })
      expect(snap.sets.find((set) => set.id === "premium")).toMatchObject({
        id: "premium",
        exists: false,
        resources: [],
      })
      const checks = (await rpc(host).doctor.run()) as DoctorCheck[]
      expect(
        checks.some(
          (check) =>
            check.state === "error" &&
            check.message.includes('set "premium"') &&
            check.message.includes("deleted but still referenced"),
        ),
      ).toBe(true)

      // Clearing the pin restores default routing on the next turn.
      await pinSession(host, session.id, { kind: "off" })
      expect(await sessionPinOf(host, session.id)).toEqual({ kind: "off" })
      await host.run({ text: "after clearing broken pin", sessionID: session.id })
      const applied = await waitForReceipt(
        host,
        (receipt) =>
          receipt.sessionID === session.id &&
          receipt.decision.kind === "apply" &&
          receipt.route?.kind === "set" &&
          receipt.route.id === "standard",
      )
      expect(applied).toBeDefined()
      expect(run.sessionID).toBe(session.id)
    },
  )

  it(
    "parks an empty pinned set with broken-pin instead of falling through to the default set",
    { timeout: 120_000 },
    async () => {
      const host = await startHost({ models: MODELS })
      hosts.push(host)
      await configureSets(
        host,
        [setOf("standard", "Standard", [MODEL_A]), setOf("empty", "Empty", [MODEL_B])],
        { defaultSetId: "standard" },
      )
      host.provider.setModelScripts({
        "fake-model": reply("default not borrowed"),
      })

      const session = await host.client.session.create()
      await pinSession(host, session.id, { kind: "set", setId: "empty" })
      // The user removes the set's only model while it is pinned: the pin
      // stays persisted and must park visibly as an empty broken pin.
      const emptied = (await rpc(host).settings.set({
        sets: [setOf("standard", "Standard", [MODEL_A]), setOf("empty", "Empty", [])],
      })) as { ok: boolean }
      expect(emptied.ok).toBe(true)
      await host.run({ text: "empty pinned set", sessionID: session.id })

      const parked = await waitForReceipt(
        host,
        (receipt) => receipt.sessionID === session.id && receipt.decision.kind === "park",
      )
      expect(parked?.decision).toEqual({
        kind: "park",
        reason: "broken-pin",
        detail: 'session pin set "empty" is empty',
      })
      expect(
        (await receipts(host)).some(
          (receipt) => receipt.sessionID === session.id && receipt.decision.kind === "apply",
        ),
      ).toBe(false)
      const snap = await status(host)
      expect(snap.sets.find((set) => set.id === "empty")).toMatchObject({
        id: "empty",
        exists: true,
        resources: [],
      })
    },
  )
})
