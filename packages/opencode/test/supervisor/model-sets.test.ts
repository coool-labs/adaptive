/**
 * Manual model sets (ADP-066/067/068): a user-named ordered resource list is
 * an explicit route, so admission honours it, quota parks and wakes on the
 * set's own resources, capability failure never escalates out of the set,
 * and a deleted set holds its work instead of borrowing from another route.
 * Subagents inherit their parent's effective route and mode.
 */
// covers: ["ADP-002", "ADP-024", "ADP-066", "ADP-067", "ADP-068"]
import { describe, expect, it } from "vitest"

import { CONTINUATION_PROMPT } from "@coool/adaptive-core/execution/index"
import { WAKE_GRACE_MS } from "@coool/adaptive-core/execution/parking/wake"
import { DEFAULT_HEALTH_CONFIG } from "@coool/adaptive-core/health/resource-health/types"
import { parseParkedPayload } from "@coool/adaptive-core/state/parked-work/index"
import { PARKED_KEY } from "@coool/adaptive-core/state/parked-work/types"
import { parseReceiptsPayload } from "@coool/adaptive-core/state/receipts/index"
import { SETTINGS_KEY } from "@coool/adaptive-core/state/settings/types"
import type { OperatingMode } from "@coool/adaptive-core/routing/scheduler/types"
import {
  FakeScheduler,
  FakeSupervisorSession,
  KeyFailStorage,
  flush,
  makeSupervisor,
  ref,
  seed,
  settingsJSON,
  storedParked,
  storedReceipts,
} from "./helpers.js"
import { wireRef } from "../adapters/opencode/helpers.js"

const QUOTA_WINDOW = DEFAULT_HEALTH_CONFIG.defaultQuotaWindowMs
const CONTINUE = `prompt:s1:${CONTINUATION_PROMPT}`

function setOf(id: string, resources: readonly unknown[]): Record<string, unknown> {
  return { id, label: id, resources }
}

/** Settings holding the given sets; tiers stay empty unless supplied. */
function setStorage(
  sets: readonly unknown[],
  mode: OperatingMode = "active",
  tiers: Record<string, unknown[]> = {},
): KeyFailStorage {
  const storage = new KeyFailStorage("unused")
  seed(storage, SETTINGS_KEY, { ...settingsJSON(mode, tiers), sets })
  return storage
}

function harness(storage: KeyFailStorage) {
  const clock = { now: 1_000 }
  const session = new FakeSupervisorSession()
  const scheduler = new FakeScheduler()
  const supervisor = makeSupervisor({ storage, session, scheduler, clock: () => clock.now })
  return { clock, session, scheduler, storage, supervisor }
}

function quotaFailure(at: number) {
  return {
    kind: "execution-failed",
    sessionID: "s1",
    at,
    error: { type: "UnknownError", message: "Model quota exhausted" },
  } as const
}

/** Links a child to a parent the way the host reports it. */
async function linkChild(supervisor: ReturnType<typeof harness>["supervisor"]): Promise<void> {
  await supervisor.handleReport({
    kind: "agent-selected",
    sessionID: "child",
    agent: "general",
    parentID: "parent",
  })
}

describe("manual model sets: admission and failure handling", () => {
  it("admits a manual set's own resource and stamps the receipt with the set route", async () => {
    const h = harness(
      setStorage([setOf("opus-only", [wireRef("prov", "a")])], "active", {
        standard: [wireRef("prov", "b")],
      }),
    )
    await h.supervisor.setRouteRequest("s1", { kind: "set", id: "opus-only" })
    await h.supervisor.handleReport({ kind: "prompt", sessionID: "s1" })

    expect(h.session.log).toEqual(["switch:s1:prov/a"])
    const receipts = parseReceiptsPayload(storedReceipts(h.storage))
    expect(receipts).toHaveLength(1)
    expect(receipts[0]?.route).toEqual({ kind: "set", id: "opus-only" })
    expect(receipts[0]?.decision).toMatchObject({ kind: "apply", model: ref("prov", "a") })
  })

  it("defers with the set route instead of borrowing when the set has no resources", async () => {
    const h = harness(setStorage([setOf("empty", [])]))
    await h.supervisor.setRouteRequest("s1", { kind: "set", id: "empty" })
    await h.supervisor.handleReport({ kind: "prompt", sessionID: "s1" })

    expect(h.session.log).toEqual([])
    const receipts = parseReceiptsPayload(storedReceipts(h.storage))
    expect(receipts).toHaveLength(1)
    expect(receipts[0]?.route).toEqual({ kind: "set", id: "empty" })
    expect(receipts[0]?.decision).toEqual({
      kind: "defer",
      reason: "routing-defer",
      detail: "set-not-configured",
    })
  })

  it("never escalates a capability failure admitted on a set", async () => {
    const h = harness(
      setStorage([setOf("opus-only", [wireRef("prov", "a")])], "active", {
        advanced: [wireRef("prov", "b")],
      }),
    )
    await h.supervisor.setRouteRequest("s1", { kind: "set", id: "opus-only" })
    await h.supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "s1", at: 10 })
    await h.supervisor.handleReport({
      kind: "execution-failed",
      sessionID: "s1",
      at: 20,
      error: { type: "UnknownError", message: "", status: 413 },
    })
    await flush()

    // The advanced tier exists, but a set has no rung to climb.
    expect(h.session.log).toEqual(["switch:s1:prov/a"])
    const receipts = parseReceiptsPayload(storedReceipts(h.storage))
    expect(receipts).toHaveLength(1)
    expect(receipts.every((receipt) => receipt.decision.kind !== "escalate")).toBe(true)
  })

  it("parks a set route on quota and wakes on the set's own resource", async () => {
    const h = harness(
      setStorage([setOf("opus-only", [wireRef("prov", "b")])], "active", {
        standard: [wireRef("prov", "a")],
      }),
    )
    await h.supervisor.setRouteRequest("s1", { kind: "set", id: "opus-only" })
    await h.supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    await h.supervisor.handleReport({
      kind: "model-selected",
      sessionID: "s1",
      at: 999,
      model: ref("prov", "b"),
    })
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "s1", at: 1_000 })
    await h.supervisor.handleReport(quotaFailure(1_000))
    await flush()

    // The standard tier's prov/a stays untouched: no cross-route borrowing.
    expect(h.session.log).toEqual(["switch:s1:prov/b"])
    const parked = parseParkedPayload(storedParked(h.storage))
    expect(parked).toHaveLength(1)
    expect(parked[0]?.route).toEqual({ kind: "set", id: "opus-only" })
    expect((await h.supervisor.status()).waiting).toEqual([
      {
        sessionID: "s1",
        route: { kind: "set", id: "opus-only" },
        resumeAt: 1_000 + QUOTA_WINDOW + WAKE_GRACE_MS,
      },
    ])

    h.clock.now += QUOTA_WINDOW + WAKE_GRACE_MS
    await h.scheduler.fire()
    expect(h.session.log.slice(1)).toEqual(["wait:s1", "switch:s1:prov/b", CONTINUE])
    expect(parseParkedPayload(storedParked(h.storage))).toEqual([])
  })

  it("fails over to the set's next resource on a rate limit without escalating", async () => {
    const h = harness(
      setStorage([setOf("pair", [wireRef("prov", "a"), wireRef("prov", "b")])], "active", {
        standard: [wireRef("prov", "c")],
      }),
    )
    await h.supervisor.setRouteRequest("s1", { kind: "set", id: "pair" })
    await h.supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    await h.supervisor.handleReport({
      kind: "model-selected",
      sessionID: "s1",
      at: 999,
      model: ref("prov", "a"),
    })
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "s1", at: 1_000 })
    await h.supervisor.handleReport({
      kind: "execution-failed",
      sessionID: "s1",
      at: 1_000,
      error: { type: "UnknownError", message: "Rate limit exceeded. Please try again later." },
    })
    await flush()

    // Recovery stays inside the set: next rung, same set route, no tier
    // borrowing (prov/c) and no capability escalation.
    expect(h.session.log).toEqual([
      "switch:s1:prov/a",
      "wait:s1",
      "switch:s1:prov/b",
      `prompt:s1:${CONTINUATION_PROMPT}`,
    ])
    const receipts = parseReceiptsPayload(storedReceipts(h.storage))
    const last = receipts.at(-1)
    expect(last?.decision).toMatchObject({ kind: "apply", model: { providerID: "prov", id: "b" } })
    expect(last?.route).toEqual({ kind: "set", id: "pair" })
    expect(receipts.every((receipt) => receipt.decision.kind !== "escalate")).toBe(true)
    expect(parseParkedPayload(storedParked(h.storage))).toEqual([])
  })

  it("holds an active unit whose set is deleted before availability recovery", async () => {
    const h = harness(
      setStorage([setOf("opus-only", [wireRef("prov", "a")])], "active", {
        standard: [wireRef("prov", "b")],
      }),
    )
    await h.supervisor.setRouteRequest("s1", { kind: "set", id: "opus-only" })
    await h.supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    await h.supervisor.handleReport({
      kind: "model-selected",
      sessionID: "s1",
      at: 999,
      model: ref("prov", "a"),
    })
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "s1", at: 1_000 })
    // The user deletes the set while the unit is still running, then quota
    // fails. The continuation must be held on the old route, not dropped.
    expect((await h.supervisor.updateSettings({ sets: [] })).ok).toBe(true)
    await h.supervisor.handleReport(quotaFailure(1_000))
    await flush()

    expect(h.session.log).toEqual(["switch:s1:prov/a"])
    const parked = parseParkedPayload(storedParked(h.storage))
    expect(parked).toHaveLength(1)
    expect(parked[0]?.route).toEqual({ kind: "set", id: "opus-only" })
    const status = await h.supervisor.status()
    expect(status.parked).toBe(1)
    expect(status.waiting).toEqual([])
    expect(status.held).toEqual([{ sessionID: "s1", route: { kind: "set", id: "opus-only" } }])
    expect(h.session.log.filter((entry) => entry.includes("prov/b"))).toEqual([])
  })

  it("holds work whose set was deleted instead of rerouting it", async () => {
    const storage = setStorage([])
    seed(storage, PARKED_KEY, {
      version: 2,
      parked: [
        {
          id: "s1#1",
          sessionID: "s1",
          route: { kind: "set", id: "gone" },
          reason: "all-blocked",
          parkedAt: 5,
        },
      ],
    })
    const h = harness(storage)
    await h.supervisor.settings()
    await flush()

    expect(h.session.log).toEqual([])
    expect(h.scheduler.pending()).toEqual([])
    const status = await h.supervisor.status()
    expect(status.parked).toBe(1)
    expect(status.waiting).toEqual([])
    expect(status.sets).toEqual([expect.objectContaining({ id: "gone", exists: false })])
    // Held, never dropped.
    expect(parseParkedPayload(storedParked(storage))).toHaveLength(1)
  })
})

describe("manual model sets: subagent inheritance", () => {
  it("routes a child on its parent's set route", async () => {
    const h = harness(
      setStorage([setOf("opus-only", [wireRef("prov", "a")])], "active", {
        standard: [wireRef("prov", "b")],
      }),
    )
    await h.supervisor.setRouteRequest("parent", { kind: "set", id: "opus-only" })
    await linkChild(h.supervisor)
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "child", at: 10 })

    expect(h.session.log).toEqual(["switch:child:prov/a"])
    const receipts = parseReceiptsPayload(storedReceipts(h.storage))
    expect(receipts[0]?.route).toEqual({ kind: "set", id: "opus-only" })
  })

  it("lets the child's own route request win over the parent's", async () => {
    const h = harness(
      setStorage(
        [setOf("opus-only", [wireRef("prov", "a")]), setOf("deep", [wireRef("prov", "b")])],
        "active",
        { standard: [wireRef("prov", "b")] },
      ),
    )
    await h.supervisor.setRouteRequest("parent", { kind: "set", id: "opus-only" })
    await h.supervisor.setRouteRequest("child", { kind: "set", id: "deep" })
    await linkChild(h.supervisor)
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "child", at: 10 })

    expect(h.session.log).toEqual(["switch:child:prov/b"])
    const receipts = parseReceiptsPayload(storedReceipts(h.storage))
    expect(receipts[0]?.route).toEqual({ kind: "set", id: "deep" })
  })

  it("stops inheriting once the parent clears its route", async () => {
    const h = harness(
      setStorage([setOf("opus-only", [wireRef("prov", "a")])], "active", {
        standard: [wireRef("prov", "b")],
      }),
    )
    await h.supervisor.setRouteRequest("parent", { kind: "set", id: "opus-only" })
    await linkChild(h.supervisor)
    await h.supervisor.setRouteRequest("parent", null)
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "child", at: 10 })

    expect(h.session.log).toEqual(["switch:child:prov/b"])
    const receipts = parseReceiptsPayload(storedReceipts(h.storage))
    expect(receipts[0]?.route).toEqual({ kind: "tier", tier: "standard" })
  })

  it("seeds a missing intermediate ancestor so a grandchild inherits the grandparent's set", async () => {
    const h = harness(
      setStorage([setOf("opus-only", [wireRef("prov", "a")])], "active", {
        standard: [wireRef("prov", "b")],
      }),
    )
    await h.supervisor.setRouteRequest("grandparent", { kind: "set", id: "opus-only" })
    const links: Record<string, string> = { child: "middle", middle: "grandparent" }
    h.session.source.get = (input) =>
      Promise.resolve({ sessionID: input.sessionID, parentID: links[input.sessionID] })
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "child", at: 10 })

    expect(h.session.log).toEqual(["switch:child:prov/a"])
    const receipts = parseReceiptsPayload(storedReceipts(h.storage))
    expect(receipts[0]?.route).toEqual({ kind: "set", id: "opus-only" })
  })

  it("seeds a deep ancestor chain only up to the bounded depth", async () => {
    const h = harness(
      setStorage([setOf("opus-only", [wireRef("prov", "a")])], "active", {
        standard: [wireRef("prov", "b")],
      }),
    )
    const links: Record<string, string> = {}
    for (let depth = 1; depth <= 9; depth += 1) links[`n${String(depth - 1)}`] = `n${String(depth)}`
    links["n0b"] = "n1"
    h.session.source.get = (input) =>
      Promise.resolve({ sessionID: input.sessionID, parentID: links[input.sessionID] })
    const grandparent = { kind: "set", id: "opus-only" } as const
    // n8 sits at the depth bound, so its request applies to n0 and n0b.
    await h.supervisor.setRouteRequest("n8", grandparent)
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "n0", at: 10 })
    expect(h.session.log).toEqual(["switch:n0:prov/a"])

    // n9 is one link past the bound: it must not steer either child.
    await h.supervisor.setRouteRequest("n8", null)
    await h.supervisor.setRouteRequest("n9", grandparent)
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "n0b", at: 20 })
    expect(h.session.log).toEqual(["switch:n0:prov/a", "switch:n0b:prov/b"])
  })

  it("stops a cyclic parent link without losing the admission", async () => {
    const h = harness(setStorage([], "active", { standard: [wireRef("prov", "b")] }))
    const links: Record<string, string> = { loop: "loop2", loop2: "loop" }
    h.session.source.get = (input) =>
      Promise.resolve({ sessionID: input.sessionID, parentID: links[input.sessionID] })
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "loop", at: 10 })
    expect(h.session.log).toEqual(["switch:loop:prov/b"])
  })

  it("keeps a child in its parent's observe mode", async () => {
    const h = harness(setStorage([], "active", { standard: [wireRef("prov", "b")] }))
    await linkChild(h.supervisor)
    await h.supervisor.setSessionMode("parent", "observe")
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "child", at: 10 })

    expect(h.session.log).toEqual([])
    const receipts = parseReceiptsPayload(storedReceipts(h.storage))
    expect(receipts[0]?.decision).toMatchObject({
      kind: "observe-only",
      would: { kind: "apply", model: ref("prov", "b") },
    })
  })

  it("keeps a child off when its parent is off", async () => {
    const h = harness(setStorage([], "active", { standard: [wireRef("prov", "b")] }))
    await linkChild(h.supervisor)
    await h.supervisor.setSessionMode("parent", "off")
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "child", at: 10 })

    expect(h.session.log).toEqual([])
    expect(storedReceipts(h.storage)).toBeUndefined()
  })

  it("keeps a child off when its start races the creation's parent probe", async () => {
    const h = harness(setStorage([], "active", { standard: [wireRef("prov", "b")] }))
    await h.supervisor.setSessionMode("parent", "off")
    // The event pump does not serialize reports (a fail-open choice), so the
    // host's back-to-back child creation and first start run concurrently.
    // Hold the host's parent read open until the start report has entered the
    // supervisor: the start must join the in-flight probe instead of resolving
    // the child's mode against the global default and switching it.
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = () => {
        resolve()
      }
    })
    const get = h.session.source.get.bind(h.session.source)
    h.session.source.get = async (input) => {
      await gate
      return get(input)
    }
    const created = h.supervisor.handleReport({
      kind: "agent-selected",
      sessionID: "child",
      agent: "general",
      parentID: "parent",
    })
    await flush()
    const started = h.supervisor.handleReport({
      kind: "execution-started",
      sessionID: "child",
      at: 10,
    })
    await flush()
    release?.()
    await Promise.all([created, started])

    expect(h.session.log).toEqual([])
    expect(storedReceipts(h.storage)).toBeUndefined()
  })
})
