// covers: ["ADP-055"]
// The route-request RPC surface end to end on a real host: the control surface
// steers one session's admissions through route-request.set, other sessions
// keep the routing ladder, and clearing the request restores it. Mirrors the
// session-mode RPC journey (ADP-054).
import { afterAll, describe, expect, it } from "vitest"

import { rpc, rpcRaw, startHost, type StartedHost } from "./helpers.js"
import type { Receipt } from "@coool/adaptive-core/state/receipts/types"
import type { RouteRef, TierName } from "@coool/adaptive-core/routing/tier-policy/types"
import type { RouteRequestSetResult } from "@coool/adaptive-core/state/route-requests/types"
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

/** Route-request RPC over the raw transport; steers a sticky per-session route. */
const routeRequest = (host: StartedHost) => ({
  get: async (sessionID: string): Promise<RouteRef | null> => {
    const response = await rpcRaw(host, "route-request.get", { input: { sessionID } })
    if (!response.ok)
      throw new Error(
        `route-request.get failed: ${String(response.status)} ${await response.text()}`,
      )
    const payload = (await response.json()) as { output: { route: RouteRef | null } }
    return payload.output.route
  },
  set: async (sessionID: string, route: RouteRef | null): Promise<RouteRequestSetResult> => {
    const response = await rpcRaw(host, "route-request.set", { input: { sessionID, route } })
    if (!response.ok)
      throw new Error(
        `route-request.set failed: ${String(response.status)} ${await response.text()}`,
      )
    const payload = (await response.json()) as { output: RouteRequestSetResult }
    return payload.output
  },
})

/** True when a route names the given capability tier. */
const isTier = (route: RouteRef | undefined, tier: TierName): boolean =>
  route?.kind === "tier" && route.tier === tier

describe("runtime e2e: per-session route requests over the RPC surface (ADP-055)", () => {
  const hosts: StartedHost[] = []

  const start = async (): Promise<StartedHost> => {
    const host = await startHost({
      models: { "fake-model": { name: "Fake Model" }, "fake-model-2": { name: "Fake Model 2" } },
    })
    hosts.push(host)
    return host
  }

  afterAll(async () => {
    for (const host of [...hosts].reverse()) await host.close()
  })

  it(
    "steers one session's next admissions through route-request.set and clears on null",
    { timeout: 180_000 },
    async () => {
      const host = await start()
      // Global control is ACTIVE; the quick tier holds a distinct resource so
      // a steered apply is distinguishable from ordinary routing.
      const patch = (await rpc(host).settings.set({
        mode: "active",
        tiers: {
          quick: [{ providerID: "fake", id: "fake-model-2" }],
          standard: [{ providerID: "fake", id: "fake-model" }],
          advanced: [],
        },
      })) as { ok: boolean }
      expect(patch.ok).toBe(true)

      // Session A starts on the ordinary ladder (standard's fake-model).
      const first = await host.run({ text: "hi", script: successScript })
      const sessionA = first.sessionID

      // The surface pins the quick tier for session A only.
      const pinned = await routeRequest(host).set(sessionA, { kind: "tier", tier: "quick" })
      expect(pinned.ok).toBe(true)
      expect(await routeRequest(host).get(sessionA)).toEqual({ kind: "tier", tier: "quick" })

      // The NEXT admission in session A routes into the quick tier.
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
            isTier(r.decision.route, "quick"),
        ),
      )
      const steeredApply = steered.find(
        (r) =>
          r.sessionID === sessionA &&
          r.decision.kind === "apply" &&
          isTier(r.decision.route, "quick"),
      )
      expect(steeredApply).toBeDefined()
      if (steeredApply?.decision.kind === "apply") {
        expect(steeredApply.decision.model).toEqual({ providerID: "fake", id: "fake-model-2" })
      }

      // A second session without a request keeps the ordinary ladder.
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
        expect(isTier(ordinaryApply.decision.route, "quick")).toBe(false)
      }

      // Clearing the request restores the ordinary ladder for session A.
      const cleared = await routeRequest(host).set(sessionA, null)
      expect(cleared.ok).toBe(true)
      expect(await routeRequest(host).get(sessionA)).toBeNull()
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
            !isTier(r.decision.route, "quick"),
        ),
      )
      const restoredApply = restored.find(
        (r) =>
          r.sessionID === sessionA &&
          r.decision.kind === "apply" &&
          !isTier(r.decision.route, "quick"),
      )
      expect(restoredApply).toBeDefined()
    },
  )

  it(
    "rejects an unknown tier, a malformed wire input and a bad sessionID without a write",
    { timeout: 60_000 },
    async () => {
      const host = await start()
      // Vocabulary failure: the wire gate rejects an unknown tier, no write.
      const badTier = await rpcRaw(host, "route-request.set", {
        input: { sessionID: "ses_1", route: { kind: "tier", tier: "bogus" } },
      })
      expect(badTier.ok).toBe(false)
      expect(await routeRequest(host).get("ses_1")).toBeNull()

      // Per-field failure: a valid route with an empty sessionID reaches the
      // handler, which names the offending field and writes nothing.
      const badSession = await rpcRaw(host, "route-request.set", {
        input: { sessionID: "", route: { kind: "tier", tier: "quick" } },
      })
      expect(badSession.ok).toBe(true)
      const badSessionOutput = (await badSession.json()) as {
        output: { ok: boolean; errors: string[] }
      }
      expect(badSessionOutput.output).toEqual({
        ok: false,
        errors: ["sessionID must be a non-empty string of at most 128 characters"],
      })

      // A shape-valid set id that names no live set is a per-field error and
      // still writes nothing (ADP-067), unlike a persisted request whose set is
      // deleted later (that one defers instead of rejecting).
      expect(await routeRequest(host).set("ses_1", { kind: "set", id: "missing" })).toEqual({
        ok: false,
        errors: ['route.id: no model set "missing"'],
      })
      expect(await routeRequest(host).get("ses_1")).toBeNull()

      // Wire-gate failure: the route is not an object, so the transport rejects it.
      const badWire = await rpcRaw(host, "route-request.set", {
        input: { sessionID: "ses_1", route: 7 },
      })
      expect(badWire.ok).toBe(false)
    },
  )
})
