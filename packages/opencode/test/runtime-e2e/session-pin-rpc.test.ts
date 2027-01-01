// covers: ["ADP-055", "ADP-067", "ADP-069", "ADP-074"]
// The session-pin RPC surface end to end on a real host: the control surface
// pins one session's admissions through session-pin.set, other sessions keep
// the default set, and clearing the pin restores it. Mirrors the session-mode
// RPC journey (ADP-054).
import { afterAll, describe, expect, it } from "vitest"

import { rpc, rpcRaw, startHost, type StartedHost } from "./helpers.js"
import { configureSets, MODEL_A, MODEL_B, MODELS, setOf } from "./sets.js"
import type { Receipt } from "@coool/adaptive-core/state/receipts/types"
import type { Pin } from "@coool/adaptive-core/routing/set-policy/types"
import type { SessionPinSetResult } from "@coool/adaptive-core/state/session-pins/types"
import type { FakeProviderScript } from "@coool/adaptive-testkit/fake-provider/scenarios"

const successScript: FakeProviderScript = {
  behaviors: [
    {
      body: JSON.stringify({
        id: "cmpl-1",
        object: "chat.completion",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "fake says hi" },
            finish_reason: "stop",
          },
        ],
      }),
    },
  ],
}

const settle = async (ms = 500): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

const receipts = async (host: StartedHost): Promise<Receipt[]> => {
  const list = await rpc(host).receipts.list()
  return list as Receipt[]
}

/** Poll the receipt list until `predicate` holds or the deadline passes. */
const pollReceipts = async (
  host: StartedHost,
  predicate: (list: Receipt[]) => boolean,
  deadlineMs = 60_000,
): Promise<Receipt[]> => {
  const deadline = Date.now() + deadlineMs
  for (;;) {
    const list = await receipts(host)
    if (predicate(list)) return list
    if (Date.now() > deadline) return list
    await settle(500)
  }
}

/** Session-pin RPC over the raw transport; steers a sticky per-session pin. */
const sessionPin = (host: StartedHost) => ({
  get: async (sessionID: string): Promise<Pin> => {
    const response = await rpcRaw(host, "session-pin.get", { input: { sessionID } })
    if (!response.ok)
      throw new Error(`session-pin.get failed: ${String(response.status)} ${await response.text()}`)
    const payload = (await response.json()) as { output: { pin: Pin } }
    return payload.output.pin
  },
  set: async (sessionID: string, pin: Pin): Promise<SessionPinSetResult> => {
    const response = await rpcRaw(host, "session-pin.set", { input: { sessionID, pin } })
    if (!response.ok)
      throw new Error(`session-pin.set failed: ${String(response.status)} ${await response.text()}`)
    const payload = (await response.json()) as { output: SessionPinSetResult }
    return payload.output
  },
})

describe("runtime e2e: per-session pins over the RPC surface (ADP-055/067)", () => {
  const hosts: StartedHost[] = []

  const start = async (): Promise<StartedHost> => {
    const host = await startHost({ models: MODELS })
    hosts.push(host)
    await configureSets(
      host,
      [
        setOf("standard", "Standard", [MODEL_A]),
        setOf("alt", "Alt", [MODEL_B]),
        setOf("empty", "Empty", []),
      ],
      { defaultSetId: "standard" },
    )
    return host
  }

  afterAll(async () => {
    for (const host of [...hosts].reverse()) await host.close()
  })

  it(
    "pins one session's next admissions through session-pin.set and clears on off",
    { timeout: 180_000 },
    async () => {
      const host = await start()

      // Session A starts on the default set (standard's fake-model).
      const first = await host.run({ text: "hi", script: successScript })
      const sessionA = first.sessionID

      // The surface pins the alt set for session A only.
      const pinned = await sessionPin(host).set(sessionA, { kind: "set", setId: "alt" })
      expect(pinned).toEqual({ ok: true })
      expect(await sessionPin(host).get(sessionA)).toEqual({ kind: "set", setId: "alt" })

      // The NEXT admission in session A routes into the alt set.
      const second = await host.run({
        text: "hi again",
        sessionID: sessionA,
        script: successScript,
      })
      expect(second.sessionID).toBe(sessionA)
      const steered = await pollReceipts(host, (all) =>
        all.some(
          (r) =>
            r.sessionID === sessionA &&
            r.decision.kind === "apply" &&
            r.decision.route?.kind === "set" &&
            r.decision.route.id === "alt",
        ),
      )
      const steeredApply = steered.find(
        (r) =>
          r.sessionID === sessionA &&
          r.decision.kind === "apply" &&
          r.decision.route?.kind === "set" &&
          r.decision.route.id === "alt",
      )
      expect(steeredApply).toBeDefined()
      if (steeredApply?.decision.kind === "apply") {
        expect(steeredApply.decision.model).toEqual({ providerID: "fake", id: "fake-model-2" })
      }

      // A second session without a pin keeps the default set.
      const other = await host.run({ text: "different session", script: successScript })
      expect(other.sessionID).not.toBe(sessionA)
      await settle(1000)
      const ordinary = await pollReceipts(host, (all) =>
        all.some((r) => r.sessionID === other.sessionID && r.decision.kind === "apply"),
      )
      const ordinaryApply = ordinary.find(
        (r) => r.sessionID === other.sessionID && r.decision.kind === "apply",
      )
      expect(ordinaryApply).toBeDefined()
      if (ordinaryApply?.decision.kind === "apply") {
        expect(ordinaryApply.decision.route).toEqual({ kind: "set", id: "standard" })
        expect(ordinaryApply.decision.model).toEqual({ providerID: "fake", id: "fake-model" })
      }

      // Clearing the pin restores the default set for session A.
      const cleared = await sessionPin(host).set(sessionA, { kind: "off" })
      expect(cleared).toEqual({ ok: true })
      expect(await sessionPin(host).get(sessionA)).toEqual({ kind: "off" })
      const third = await host.run({
        text: "after clearing",
        sessionID: sessionA,
        script: successScript,
      })
      expect(third.sessionID).toBe(sessionA)
      const restored = await pollReceipts(host, (all) =>
        all.some(
          (r) =>
            r.sessionID === sessionA &&
            r.decision.kind === "apply" &&
            r.decision.route?.id === "standard",
        ),
      )
      expect(
        restored.some(
          (r) =>
            r.sessionID === sessionA &&
            r.decision.kind === "apply" &&
            r.decision.route?.id === "standard",
        ),
      ).toBe(true)
    },
  )

  it(
    "round-trips a model pin and rejects an unknown set, a malformed wire input and a bad sessionID without a write",
    { timeout: 60_000 },
    async () => {
      const host = await start()
      const modelPin: Pin = { kind: "model", model: { providerID: "fake", id: "fake-model-2" } }
      expect(await sessionPin(host).set("ses_1", modelPin)).toEqual({ ok: true })
      expect(await sessionPin(host).get("ses_1")).toEqual(modelPin)
      expect(await sessionPin(host).set("ses_1", { kind: "off" })).toEqual({ ok: true })
      expect(await sessionPin(host).get("ses_1")).toEqual({ kind: "off" })

      // Vocabulary failure: the wire gate rejects an unknown pin discriminant.
      const badPin = await rpcRaw(host, "session-pin.set", {
        input: { sessionID: "ses_1", pin: { kind: "tier", tier: "quick" } },
      })
      expect(badPin.ok).toBe(false)
      expect(await sessionPin(host).get("ses_1")).toEqual({ kind: "off" })

      // Per-field failure: a valid pin with a shape-valid sessionID whose set
      // does not exist reaches the handler, names the field and writes nothing.
      expect(await sessionPin(host).set("ses_1", { kind: "set", setId: "missing" })).toEqual({
        ok: false,
        errors: ['pin.setId: no model set "missing"'],
      })
      // A live but empty set is also rejected on write (ADP-067).
      expect(await sessionPin(host).set("ses_1", { kind: "set", setId: "empty" })).toEqual({
        ok: false,
        errors: ['pin.setId: model set "Empty" has no models — add a model first'],
      })
      expect(await sessionPin(host).get("ses_1")).toEqual({ kind: "off" })

      // Empty sessionID is rejected at the wire gate; nothing is written.
      const badSession = await rpcRaw(host, "session-pin.set", {
        input: { sessionID: "", pin: { kind: "set", setId: "standard" } },
      })
      expect(badSession.ok).toBe(false)
      expect(await sessionPin(host).get("ses_1")).toEqual({ kind: "off" })

      // Wire-gate failure: the pin is not an object.
      const badWire = await rpcRaw(host, "session-pin.set", {
        input: { sessionID: "ses_1", pin: 7 },
      })
      expect(badWire.ok).toBe(false)
    },
  )
})
