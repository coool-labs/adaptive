/**
 * Model sets (ADP-069): routing precedence (global pin > session pin >
 * agent one-shot selection > default set > defer), explicit broken-pin
 * parking, exact-model pins that never fail over or park, default deletion
 * and promotion, the agent catalog, and parent/child pin inheritance.
 */
// covers: ["ADP-002", "ADP-004", "ADP-024", "ADP-066", "ADP-068", "ADP-069", "ADP-070", "ADP-071", "ADP-073"]
import { describe, expect, it, vi } from "vitest"

import { CONTINUATION_PROMPT } from "@coool/adaptive-core/execution/index"
import { WAKE_GRACE_MS } from "@coool/adaptive-core/execution/parking/wake"
import { DEFAULT_HEALTH_CONFIG } from "@coool/adaptive-core/health/resource-health/types"
import { parseParkedPayload } from "@coool/adaptive-core/state/parked-work/index"
import { PARKED_KEY } from "@coool/adaptive-core/state/parked-work/types"
import { parseReceiptsPayload } from "@coool/adaptive-core/state/receipts/index"
import { SETTINGS_KEY, defaultAfterDelete } from "@coool/adaptive-core/state/settings/index"
import type { OperatingMode } from "@coool/adaptive-core/routing/scheduler/types"
import {
  FakeScheduler,
  FakeSupervisorSession,
  KeyFailStorage,
  flush,
  makeSupervisor,
  modelSet,
  ref,
  seed,
  settingsV3JSON,
  storedParked,
  storedReceipts,
} from "./helpers.js"
import { makeInfo, wireRef } from "../adapters/opencode/helpers.js"
import { processLedger } from "../../src/adapters/opencode/process-ledger.js"

const QUOTA_WINDOW = DEFAULT_HEALTH_CONFIG.defaultQuotaWindowMs
const CONTINUE = `prompt:s1:${CONTINUATION_PROMPT}`
const A = wireRef("prov", "a")
const B = wireRef("prov", "b")
const C = wireRef("prov", "c")

function setStorage(
  sets: readonly Record<string, unknown>[],
  options: {
    mode?: OperatingMode
    defaultSetId?: string | null
    pin?: unknown
  } = {},
): KeyFailStorage {
  const storage = new KeyFailStorage("unused")
  seed(
    storage,
    SETTINGS_KEY,
    settingsV3JSON({
      mode: options.mode ?? "active",
      sets,
      ...(options.defaultSetId === undefined ? {} : { defaultSetId: options.defaultSetId }),
      ...(options.pin === undefined ? {} : { pin: options.pin }),
    }),
  )
  return storage
}

function harness(storage: KeyFailStorage) {
  const clock = { now: 1_000 }
  const session = new FakeSupervisorSession()
  const scheduler = new FakeScheduler()
  const supervisor = makeSupervisor({
    storage,
    session,
    scheduler,
    clock: () => clock.now,
    infos: [makeInfo("prov", "a"), makeInfo("prov", "b"), makeInfo("prov", "c")],
  })
  return { clock, session, scheduler, storage, supervisor }
}

function quotaFailure(at: number, sessionID = "s1") {
  return {
    kind: "execution-failed",
    sessionID,
    at,
    error: { type: "UnknownError", message: "Model quota exhausted" },
  } as const
}

function linkChild(
  supervisor: ReturnType<typeof harness>["supervisor"],
  childID = "child",
  parentID = "parent",
): Promise<void> {
  return supervisor.handleReport({
    kind: "agent-selected",
    sessionID: childID,
    agent: "general",
    parentID,
  })
}

describe("model sets: default routing, pins, and failover", () => {
  it("routes the default set and fails over within it without cross-set borrowing", async () => {
    const h = harness(
      setStorage([
        modelSet("standard", [A, B], { label: "Standard" }),
        modelSet("quick", [C], { label: "Quick" }),
      ]),
    )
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

    expect(h.session.log).toEqual(["switch:s1:prov/a", "wait:s1", "switch:s1:prov/b", CONTINUE])
    const receipts = parseReceiptsPayload(storedReceipts(h.storage))
    expect(receipts.at(-1)?.decision).toMatchObject({
      kind: "apply",
      model: ref("prov", "b"),
    })
    expect(receipts.at(-1)?.route).toEqual({ kind: "set", id: "standard" })
    expect(h.session.log.join("\n")).not.toContain("prov/c")
    expect(parseParkedPayload(storedParked(h.storage))).toEqual([])
  })

  it("parks a pinned set on quota and wakes on that set's own resource", async () => {
    const h = harness(
      setStorage(
        [
          modelSet("standard", [A], { label: "Standard" }),
          modelSet("opus-only", [B], { label: "Opus only" }),
        ],
        { pin: { kind: "set", setId: "opus-only" } },
      ),
    )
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

    // Standard's prov/a stays untouched: no cross-set borrowing.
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

  it("parks an explicit broken pin for a missing or empty set instead of falling back", async () => {
    const missing = harness(
      setStorage([modelSet("standard", [A], { label: "Standard" })], {
        pin: { kind: "set", setId: "gone" },
      }),
    )
    await missing.supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    expect(missing.session.log).toEqual([])
    const missingReceipt = parseReceiptsPayload(storedReceipts(missing.storage)).at(-1)
    expect(missingReceipt?.decision).toMatchObject({
      kind: "park",
      reason: "broken-pin",
      detail: 'global pin set "gone" is missing',
    })
    expect(missingReceipt?.route).toEqual({ kind: "set", id: "gone" })
    const missingStatus = await missing.supervisor.status()
    expect(missingStatus.sets).toContainEqual(
      expect.objectContaining({ id: "gone", exists: false }),
    )

    const empty = harness(
      setStorage(
        [
          modelSet("standard", [A], { label: "Standard" }),
          modelSet("empty", [], { label: "Empty" }),
        ],
        { pin: { kind: "off" } },
      ),
    )
    await empty.supervisor.setSessionPin("s1", { kind: "set", setId: "empty" })
    await empty.supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    expect(empty.session.log).toEqual([])
    const emptyReceipt = parseReceiptsPayload(storedReceipts(empty.storage)).at(-1)
    expect(emptyReceipt?.decision).toMatchObject({
      kind: "park",
      reason: "broken-pin",
      detail: 'session pin set "empty" is empty',
    })
    expect(emptyReceipt?.route).toEqual({ kind: "set", id: "empty" })
  })

  it("a model pin never fails over, parks, or continues", async () => {
    const storage = setStorage([modelSet("standard", [A], { label: "Standard" })], {
      pin: { kind: "model", model: B },
    })
    const h = harness(storage)
    await h.supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    expect(h.session.log).toEqual(["switch:s1:prov/b"])
    await h.supervisor.handleReport({
      kind: "model-selected",
      sessionID: "s1",
      at: 999,
      model: ref("prov", "b"),
    })
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "s1", at: 1_000 })
    await h.supervisor.handleReport(quotaFailure(1_000))
    await flush()

    expect(h.session.log).toEqual(["switch:s1:prov/b"])
    expect(parseParkedPayload(storedParked(storage))).toEqual([])
    expect(h.scheduler.pending()).toEqual([])
    const receipts = parseReceiptsPayload(storedReceipts(storage))
    expect(receipts[0]?.decision).toMatchObject({
      kind: "apply",
      model: { providerID: "prov", id: "b" },
      reason: "pin",
    })
    expect(receipts.every((receipt) => receipt.decision.kind !== "park")).toBe(true)

    // The pin still applies even though that model is health-blocked.
    await h.supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    expect(h.session.log).toEqual(["switch:s1:prov/b", "switch:s1:prov/b"])
  })

  it("a model pin missing from inventory defers to the host without parking", async () => {
    const h = harness(
      setStorage([modelSet("standard", [A], { label: "Standard" })], {
        pin: { kind: "model", model: ref("prov", "missing") },
      }),
    )
    await h.supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    expect(h.session.log).toEqual([])
    expect(parseReceiptsPayload(storedReceipts(h.storage)).at(-1)?.decision).toEqual({
      kind: "defer",
      reason: "pin-unverifiable",
    })
    expect(parseParkedPayload(storedParked(h.storage))).toEqual([])
  })

  it("a global pin overrides a session pin; clearing it reveals the session pin", async () => {
    const h = harness(
      setStorage(
        [
          modelSet("standard", [A], { label: "Standard" }),
          modelSet("quick", [B], { label: "Quick" }),
          modelSet("advanced", [C], { label: "Advanced" }),
        ],
        { pin: { kind: "set", setId: "advanced" } },
      ),
    )
    await h.supervisor.setSessionPin("s1", { kind: "set", setId: "quick" })
    await h.supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    expect(h.session.log).toEqual(["switch:s1:prov/c"])
    expect(parseReceiptsPayload(storedReceipts(h.storage))[0]?.route).toEqual({
      kind: "set",
      id: "advanced",
    })

    await h.supervisor.updateSettings({ pin: { kind: "off" } })
    await h.supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    expect(h.session.log).toEqual(["switch:s1:prov/c", "switch:s1:prov/b"])
    expect(parseReceiptsPayload(storedReceipts(h.storage)).at(-1)?.route).toEqual({
      kind: "set",
      id: "quick",
    })
  })

  it("no default defers; an empty default also defers to the host", async () => {
    const noDefault = harness(
      setStorage([modelSet("standard", [A], { label: "Standard" })], {
        defaultSetId: null,
      }),
    )
    await noDefault.supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    expect(noDefault.session.log).toEqual([])
    expect(parseReceiptsPayload(storedReceipts(noDefault.storage)).at(-1)?.decision).toEqual({
      kind: "defer",
      reason: "routing-defer",
      detail: "no-default",
    })

    const emptyDefault = harness(
      setStorage([modelSet("standard", [], { label: "Standard" })], {
        defaultSetId: "standard",
      }),
    )
    await emptyDefault.supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    expect(emptyDefault.session.log).toEqual([])
    expect(parseReceiptsPayload(storedReceipts(emptyDefault.storage)).at(-1)?.decision).toEqual({
      kind: "defer",
      reason: "routing-defer",
      detail: "default-empty",
    })
  })
})

describe("model sets: default deletion and promotion semantics", () => {
  it("deleting the default promotes the first usable selectable set and adding sets never changes it", async () => {
    const h = harness(
      setStorage([
        modelSet("standard", [A], { label: "Standard" }),
        modelSet("quick", [B], { label: "Quick" }),
        modelSet("pin-only", [C], { label: "Pin only", agentSelectable: false }),
      ]),
    )
    const before = await h.supervisor.settings()
    expect(before.defaultSetId).toBe("standard")
    const remaining = before.sets.filter((set) => set.id !== "standard")
    const promoted = defaultAfterDelete(remaining)
    expect(promoted).toBe("quick")
    expect(
      await h.supervisor.updateSettings({ sets: remaining, defaultSetId: promoted }),
    ).toMatchObject({ ok: true })
    expect((await h.supervisor.settings()).defaultSetId).toBe("quick")

    await h.supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    expect(h.session.log).toEqual(["switch:s1:prov/b"])

    // Creating a new set doesn't make it default; the current default stands.
    const withNew = (await h.supervisor.settings()).sets.map((set) => ({
      id: set.id,
      label: set.label,
      description: set.description,
      models: set.models,
      agentSelectable: set.agentSelectable,
    }))
    withNew.push(modelSet("new-set", [C], { label: "New set" }))
    expect(await h.supervisor.updateSettings({ sets: withNew })).toMatchObject({ ok: true })
    expect((await h.supervisor.settings()).defaultSetId).toBe("quick")
  })

  it("promoting rejects Pin-only sets and clearing the default defers", async () => {
    const h = harness(
      setStorage([
        modelSet("standard", [A], { label: "Standard" }),
        modelSet("pin-only", [B], { label: "Pin only", agentSelectable: false }),
      ]),
    )
    const rejected = await h.supervisor.updateSettings({ defaultSetId: "pin-only" })
    expect(rejected).toEqual({
      ok: false,
      errors: [
        'invalid defaultSetId: "pin-only" is Pin only; the default set must be selectable by the agent',
      ],
    })
    expect(await h.supervisor.updateSettings({ defaultSetId: null })).toMatchObject({ ok: true })
    expect((await h.supervisor.settings()).defaultSetId).toBeNull()
    await h.supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    expect(h.session.log).toEqual([])
    expect(parseReceiptsPayload(storedReceipts(h.storage)).at(-1)?.decision).toMatchObject({
      kind: "defer",
      detail: "no-default",
    })
  })

  it("deleting the last selectable set promotes no default", async () => {
    const h = harness(
      setStorage([
        modelSet("standard", [A], { label: "Standard" }),
        modelSet("pin-only", [B], { label: "Pin only", agentSelectable: false }),
      ]),
    )
    const remaining = (await h.supervisor.settings()).sets.filter((set) => set.id !== "standard")
    const promoted = defaultAfterDelete(remaining)
    expect(promoted).toBeNull()
    expect(
      await h.supervisor.updateSettings({ sets: remaining, defaultSetId: promoted }),
    ).toMatchObject({ ok: true })
    expect((await h.supervisor.settings()).defaultSetId).toBeNull()
  })
})

describe("model sets: agent catalog and one-shot selection", () => {
  it("catalog lists only usable agent-selectable sets and reports mode and pin lock", async () => {
    const h = harness(
      setStorage(
        [
          modelSet("standard", [A], {
            label: "Standard",
            description: "Everyday work.",
          }),
          modelSet("pin-only", [B], { label: "Pin only", agentSelectable: false }),
          modelSet("empty", [], { label: "Empty" }),
        ],
        { pin: { kind: "off" } },
      ),
    )
    const unlocked = await h.supervisor.agentCatalog("s1")
    expect(unlocked).toEqual({
      mode: "active",
      locked: false,
      lockReason: null,
      sets: [
        {
          id: "standard",
          label: "Standard",
          description: "Everyday work.",
          models: [ref("prov", "a")],
          isDefault: true,
          usable: true,
        },
      ],
    })

    await h.supervisor.updateSettings({ pin: { kind: "model", model: C } })
    expect(await h.supervisor.agentCatalog("s1")).toMatchObject({
      locked: true,
      lockReason: "Global pin: model prov/c",
    })

    await h.supervisor.updateSettings({ pin: { kind: "off" } })
    await h.supervisor.setSessionPin("parent", { kind: "set", setId: "standard" })
    await linkChild(h.supervisor)
    expect(await h.supervisor.agentCatalog("child")).toMatchObject({
      locked: true,
      lockReason: 'Session pin: model set "Standard"',
    })
    expect(await h.supervisor.agentCatalog("parent")).toMatchObject({
      locked: true,
      lockReason: 'Session pin: model set "Standard"',
    })

    await h.supervisor.setSessionMode("s2", "observe")
    expect(await h.supervisor.agentCatalog("s2")).toMatchObject({ mode: "observe" })
    await h.supervisor.setSessionMode("s2", "off")
    expect(await h.supervisor.agentCatalog("s2")).toMatchObject({ mode: "off" })

    // A pin naming a set that later disappears still locks with an explicit reason.
    await h.supervisor.updateSettings({ pin: { kind: "set", setId: "standard" } })
    const remaining = (await h.supervisor.settings()).sets.filter(
      (entry) => entry.id !== "standard",
    )
    await h.supervisor.updateSettings({ sets: remaining, defaultSetId: null })
    expect(await h.supervisor.agentCatalog("s1")).toMatchObject({
      locked: true,
      lockReason: 'Global pin: missing model set "standard"',
    })
  })

  it("rejects selections when inactive, pinned, missing, Pin-only, or empty", async () => {
    const h = harness(
      setStorage(
        [
          modelSet("standard", [A], { label: "Standard" }),
          modelSet("quick", [B], { label: "Quick" }),
          modelSet("pin-only", [B], { label: "Pin only", agentSelectable: false }),
          modelSet("empty", [], { label: "Empty" }),
        ],
        { pin: { kind: "off" } },
      ),
    )
    expect(await h.supervisor.noteAgentSelection("s1", "quick")).toMatchObject({
      accepted: true,
      message: 'Recorded one-shot selection of set "Quick" for your next work unit.',
    })
    expect(await h.supervisor.noteAgentSelection("s1", "quick", "nextChild")).toMatchObject({
      accepted: true,
      message: 'Recorded one-shot selection of set "Quick" for your next child session.',
    })
    expect(await h.supervisor.noteAgentSelection("s1", "gone")).toMatchObject({
      accepted: false,
      message: 'Model set "gone" does not exist; no set was recorded.',
    })
    expect(await h.supervisor.noteAgentSelection("s1", "pin-only")).toMatchObject({
      accepted: false,
      message: 'Model set "Pin only" is pin-only; the agent cannot choose it.',
    })
    expect(await h.supervisor.noteAgentSelection("s1", "empty")).toMatchObject({
      accepted: false,
      message: 'Model set "Empty" has no models; add one before choosing it.',
    })

    await h.supervisor.updateSettings({ pin: { kind: "set", setId: "standard" } })
    expect(await h.supervisor.noteAgentSelection("s1", "quick")).toMatchObject({
      accepted: false,
      message: 'Global pin locks the set choice (model set "Standard"); no set was recorded.',
    })
    await h.supervisor.updateSettings({ pin: { kind: "off" } })
    await h.supervisor.setSessionPin("s1", { kind: "set", setId: "standard" })
    expect(await h.supervisor.noteAgentSelection("s1", "quick")).toMatchObject({
      accepted: false,
      message: 'This session is pinned (model set "Standard"); no set was recorded.',
    })

    await h.supervisor.setSessionPin("s1", { kind: "off" })
    await h.supervisor.setSessionMode("s1", "observe")
    expect(await h.supervisor.noteAgentSelection("s1", "quick")).toMatchObject({
      accepted: false,
      message: "Adaptive is observing this session; no set was recorded.",
    })
    await h.supervisor.setSessionMode("s1", "off")
    expect(await h.supervisor.noteAgentSelection("s1", "quick")).toMatchObject({
      accepted: false,
      message: "Adaptive is off for this session; no set was recorded.",
    })
  })

  it("a self selection applies once, is consumed, and is discarded by settings changes", async () => {
    const h = harness(
      setStorage([
        modelSet("standard", [A], { label: "Standard" }),
        modelSet("quick", [B], { label: "Quick" }),
      ]),
    )
    expect(await h.supervisor.noteAgentSelection("s1", "quick")).toMatchObject({
      accepted: true,
    })
    await h.supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    expect(h.session.log).toEqual(["switch:s1:prov/b"])
    expect(parseReceiptsPayload(storedReceipts(h.storage)).at(-1)).toMatchObject({
      route: { kind: "set", id: "quick" },
      decision: { kind: "apply", model: ref("prov", "b") },
    })
    // Consumed: the next boundary returns to the default set.
    await h.supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    expect(h.session.log).toEqual(["switch:s1:prov/b", "switch:s1:prov/a"])
    expect(parseReceiptsPayload(storedReceipts(h.storage)).at(-1)?.route).toEqual({
      kind: "set",
      id: "standard",
    })

    // A settings change clears a pending selection (no stale set survives).
    expect(await h.supervisor.noteAgentSelection("s1", "quick")).toMatchObject({
      accepted: true,
    })
    await h.supervisor.updateSettings({ pin: { kind: "set", setId: "standard" } })
    await h.supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    expect(h.session.log.at(-1)).toBe("switch:s1:prov/a")
    await h.supervisor.updateSettings({ pin: { kind: "off" } })
    await h.supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    expect(h.session.log.at(-1)).toBe("switch:s1:prov/a")
  })

  it("a pending selection is revalidated at the boundary and discarded when its set is no longer usable", async () => {
    const holder = {}
    const storage = setStorage([
      modelSet("standard", [A], { label: "Standard" }),
      modelSet("quick", [B], { label: "Quick" }),
    ])
    const first = makeSupervisor({
      storage,
      session: new FakeSupervisorSession(),
      ledger: processLedger(holder),
      infos: [makeInfo("prov", "a"), makeInfo("prov", "b"), makeInfo("prov", "c")],
    })
    const second = makeSupervisor({
      storage,
      session: new FakeSupervisorSession(),
      ledger: processLedger(holder),
      infos: [makeInfo("prov", "a"), makeInfo("prov", "b"), makeInfo("prov", "c")],
    })
    await Promise.all([first.settings(), second.settings()])
    expect(await first.noteAgentSelection("s1", "quick")).toMatchObject({ accepted: true })
    // Another instance empties the selected set; the pending one-shot must
    // not route to a set that is no longer usable.
    expect(
      await second.updateSettings({
        sets: [
          modelSet("standard", [A], { label: "Standard" }),
          modelSet("quick", [], { label: "Quick" }),
        ],
      }),
    ).toMatchObject({ ok: true })
    await first.handleReport({ kind: "prompt", sessionID: "s1" })
    expect(parseReceiptsPayload(storedReceipts(storage)).at(-1)).toMatchObject({
      route: { kind: "set", id: "standard" },
      decision: { kind: "apply", model: ref("prov", "a") },
    })
  })

  it("a selection is consumed and discarded when a pin owns the boundary", async () => {
    const h = harness(
      setStorage(
        [
          modelSet("standard", [A], { label: "Standard" }),
          modelSet("quick", [B], { label: "Quick" }),
          modelSet("advanced", [C], { label: "Advanced" }),
        ],
        { pin: { kind: "set", setId: "advanced" } },
      ),
    )
    // A selection recorded before the pin was set is cleared by the patch.
    await h.supervisor.noteAgentSelection("s1", "quick")
    await h.supervisor.updateSettings({ pin: { kind: "off" } })
    await h.supervisor.noteAgentSelection("s1", "quick")
    await h.supervisor.updateSettings({ pin: { kind: "set", setId: "advanced" } })
    await h.supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    expect(h.session.log).toEqual(["switch:s1:prov/c"])
    await h.supervisor.updateSettings({ pin: { kind: "off" } })
    await h.supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    // quick was cleared by the pin patch; routing falls to the default set.
    expect(h.session.log).toEqual(["switch:s1:prov/c", "switch:s1:prov/a"])
  })

  it("OBSERVE and OFF make selection a no-op and never record a set", async () => {
    const storage = setStorage(
      [
        modelSet("standard", [A], { label: "Standard" }),
        modelSet("quick", [B], { label: "Quick" }),
      ],
      { mode: "observe" },
    )
    const h = harness(storage)
    expect(await h.supervisor.noteAgentSelection("s1", "quick")).toMatchObject({
      accepted: false,
    })
    await h.supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "s1", at: 10 })
    await h.supervisor.handleReport({ kind: "execution-succeeded", sessionID: "s1", at: 20 })
    expect(h.session.log).toEqual([])
    expect(parseReceiptsPayload(storedReceipts(storage)).at(-1)?.decision).toMatchObject({
      kind: "observe-only",
      would: { kind: "apply", model: ref("prov", "a") },
    })
    // Turning Active on routes the default, proving nothing was recorded.
    await h.supervisor.updateSettings({ mode: "active" })
    await h.supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    expect(h.session.log).toEqual(["switch:s1:prov/a"])
    // OFF likewise records nothing and switches nothing.
    await h.supervisor.updateSettings({ mode: "off" })
    const before = parseReceiptsPayload(storedReceipts(storage)).length
    expect(await h.supervisor.noteAgentSelection("s1", "quick")).toMatchObject({
      accepted: false,
    })
    await h.supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    expect(h.session.log).toEqual(["switch:s1:prov/a"])
    expect(parseReceiptsPayload(storedReceipts(storage))).toHaveLength(before)
  })

  it("nextChild applies to the direct child started once and not to a sibling or grandchild", async () => {
    const h = harness(
      setStorage([
        modelSet("standard", [A], { label: "Standard" }),
        modelSet("quick", [B], { label: "Quick" }),
      ]),
    )
    await h.supervisor.noteAgentSelection("parent", "quick", "nextChild")
    await linkChild(h.supervisor, "child", "parent")
    await linkChild(h.supervisor, "sibling", "parent")
    await linkChild(h.supervisor, "grandchild", "child")
    // A grandchild is not a direct child: the pending nextChild is untouched.
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "grandchild", at: 10 })
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "child", at: 20 })
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "child", at: 30 })
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "sibling", at: 40 })

    expect(h.session.log).toEqual([
      "switch:grandchild:prov/a",
      "switch:child:prov/b",
      "switch:child:prov/a",
      "switch:sibling:prov/a",
    ])
    expect(parseReceiptsPayload(storedReceipts(h.storage))[1]).toMatchObject({
      sessionID: "child",
      route: { kind: "set", id: "quick" },
      decision: { kind: "apply", model: ref("prov", "b") },
    })
  })

  it("nextChild applies to a direct child's retry recovery once", async () => {
    const h = harness(
      setStorage([
        modelSet("standard", [A, C], { label: "Standard" }),
        modelSet("quick", [B], { label: "Quick" }),
      ]),
    )
    await linkChild(h.supervisor, "child", "parent")
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "child", at: 10 })
    await h.supervisor.handleReport({
      kind: "model-request",
      sessionID: "child",
      model: ref("prov", "a"),
      requestKind: "primary",
    })
    await h.supervisor.noteAgentSelection("parent", "quick", "nextChild")
    const input = {
      sessionID: "child",
      model: ref("prov", "a"),
      error: { type: "UnknownError", message: "", status: 429 },
      attempt: 1,
      decision: { retry: true, delay: 100 } as { retry: false } | { retry: true; delay: number },
    }
    await h.supervisor.handleRetry(input)
    await flush()
    expect(input.decision).toEqual({ retry: false })
    expect(h.session.log).toEqual([
      "switch:child:prov/a",
      "wait:child",
      "switch:child:prov/b",
      `prompt:child:${CONTINUATION_PROMPT}`,
    ])
    // Consumed: a second direct child selects the default set (prov/a is
    // health-blocked from the failed attempt, so it takes the next model).
    await linkChild(h.supervisor, "child2", "parent")
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "child2", at: 20 })
    expect(h.session.log.at(-1)).toBe("switch:child2:prov/c")
    expect(parseReceiptsPayload(storedReceipts(h.storage)).at(-1)?.route).toEqual({
      kind: "set",
      id: "standard",
    })
  })
})

describe("model sets: status and fail-open boundaries", () => {
  it("status surfaces a session set pin naming a missing set and ignores model pins", async () => {
    const h = harness(setStorage([modelSet("standard", [A], { label: "Standard" })]))
    await h.supervisor.setSessionPin("s1", { kind: "set", setId: "gone-session" })
    await h.supervisor.setSessionPin("s2", { kind: "model", model: B })
    const status = await h.supervisor.status()
    expect(status.sets).toContainEqual(
      expect.objectContaining({ id: "gone-session", exists: false }),
    )
    expect(status.pin).toEqual({ kind: "off" })
  })

  it("noteAgentSelection fails open when a hostile set id cannot be serialized", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined)
    try {
      const h = harness(setStorage([modelSet("standard", [A], { label: "Standard" })]))
      const circular: Record<string, unknown> = {}
      circular["self"] = circular
      expect(await h.supervisor.noteAgentSelection("s1", circular as unknown as string)).toEqual({
        accepted: false,
        message: "The model set selection could not be recorded.",
      })
    } finally {
      errors.mockRestore()
    }
  })
})

describe("model sets: session pin inheritance", () => {
  it("a child and grandchild inherit the nearest session pin, and own pins win", async () => {
    const h = harness(
      setStorage([
        modelSet("standard", [A], { label: "Standard" }),
        modelSet("middle", [B], { label: "Middle" }),
        modelSet("deep", [C], { label: "Deep" }),
      ]),
    )
    await h.supervisor.setSessionPin("parent", { kind: "set", setId: "middle" })
    await linkChild(h.supervisor, "child", "parent")
    await linkChild(h.supervisor, "grandchild", "child")
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "child", at: 10 })
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "grandchild", at: 20 })
    expect(h.session.log).toEqual(["switch:child:prov/b", "switch:grandchild:prov/b"])

    await h.supervisor.setSessionPin("child", { kind: "set", setId: "deep" })
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "grandchild", at: 30 })
    expect(h.session.log.at(-1)).toBe("switch:grandchild:prov/c")

    await h.supervisor.setSessionPin("child", { kind: "off" })
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "grandchild", at: 40 })
    expect(h.session.log.at(-1)).toBe("switch:grandchild:prov/b")

    await h.supervisor.setSessionPin("parent", { kind: "off" })
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "grandchild", at: 50 })
    expect(h.session.log.at(-1)).toBe("switch:grandchild:prov/a")
    expect(await h.supervisor.getSessionPin("child")).toEqual({ kind: "off" })
    expect(await h.supervisor.getSessionPin("parent")).toEqual({ kind: "off" })
  })

  it("seeds a missing intermediate ancestor so a grandchild inherits the pin", async () => {
    const h = harness(
      setStorage([
        modelSet("standard", [A], { label: "Standard" }),
        modelSet("opus-only", [B], { label: "Opus only" }),
      ]),
    )
    await h.supervisor.setSessionPin("grandparent", { kind: "set", setId: "opus-only" })
    const links: Record<string, string> = { child: "middle", middle: "grandparent" }
    h.session.source.get = (input) =>
      Promise.resolve({ sessionID: input.sessionID, parentID: links[input.sessionID] })
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "child", at: 10 })

    expect(h.session.log).toEqual(["switch:child:prov/b"])
    expect(parseReceiptsPayload(storedReceipts(h.storage))[0]?.route).toEqual({
      kind: "set",
      id: "opus-only",
    })
  })

  it("seeds a deep ancestor chain only up to the bounded depth", async () => {
    const h = harness(
      setStorage([
        modelSet("standard", [A], { label: "Standard" }),
        modelSet("opus-only", [B], { label: "Opus only" }),
      ]),
    )
    const links: Record<string, string> = {}
    for (let depth = 1; depth <= 9; depth += 1) links[`n${String(depth - 1)}`] = `n${String(depth)}`
    links["n0b"] = "n1"
    h.session.source.get = (input) =>
      Promise.resolve({ sessionID: input.sessionID, parentID: links[input.sessionID] })
    // n8 sits at the depth bound, so its pin applies to n0 and n0b.
    await h.supervisor.setSessionPin("n8", { kind: "set", setId: "opus-only" })
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "n0", at: 10 })
    expect(h.session.log).toEqual(["switch:n0:prov/b"])

    // n9 is one link past the bound: it must not steer either child.
    await h.supervisor.setSessionPin("n8", { kind: "off" })
    await h.supervisor.setSessionPin("n9", { kind: "set", setId: "opus-only" })
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "n0b", at: 20 })
    expect(h.session.log).toEqual(["switch:n0:prov/b", "switch:n0b:prov/a"])
  })

  it("stops a cyclic parent link without losing the admission", async () => {
    const h = harness(setStorage([modelSet("standard", [A], { label: "Standard" })]))
    const links: Record<string, string> = { loop: "loop2", loop2: "loop" }
    h.session.source.get = (input) =>
      Promise.resolve({ sessionID: input.sessionID, parentID: links[input.sessionID] })
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "loop", at: 10 })
    expect(h.session.log).toEqual(["switch:loop:prov/a"])
  })

  it("keeps a child in its parent's observe mode and off when its parent is off", async () => {
    const h = harness(setStorage([modelSet("standard", [A], { label: "Standard" })]))
    await linkChild(h.supervisor)
    await h.supervisor.setSessionMode("parent", "observe")
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "child", at: 10 })
    expect(h.session.log).toEqual([])
    expect(parseReceiptsPayload(storedReceipts(h.storage))[0]?.decision).toMatchObject({
      kind: "observe-only",
      would: { kind: "apply", model: ref("prov", "a") },
    })

    const off = harness(setStorage([modelSet("standard", [A], { label: "Standard" })]))
    await linkChild(off.supervisor)
    await off.supervisor.setSessionMode("parent", "off")
    await off.supervisor.handleReport({ kind: "execution-started", sessionID: "child", at: 10 })
    expect(off.session.log).toEqual([])
    expect(storedReceipts(off.storage)).toBeUndefined()
  })

  it("keeps a child off when its start races the creation's parent probe", async () => {
    const h = harness(setStorage([modelSet("standard", [A], { label: "Standard" })]))
    await h.supervisor.setSessionMode("parent", "off")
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

  it("holds an active unit whose set is deleted before availability recovery", async () => {
    const h = harness(
      setStorage(
        [
          modelSet("standard", [B], { label: "Standard" }),
          modelSet("opus-only", [A], { label: "Opus only" }),
        ],
        { defaultSetId: "opus-only" },
      ),
    )
    await h.supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    await h.supervisor.handleReport({
      kind: "model-selected",
      sessionID: "s1",
      at: 999,
      model: ref("prov", "a"),
    })
    await h.supervisor.handleReport({ kind: "execution-started", sessionID: "s1", at: 1_000 })
    // The user deletes the set while the unit is still running, then quota
    // fails. The continuation must be held on the old route, never rerouted.
    expect(await h.supervisor.updateSettings({ sets: [], defaultSetId: null })).toMatchObject({
      ok: true,
    })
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
    const storage = setStorage([], { defaultSetId: null })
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
    expect(parseParkedPayload(storedParked(storage))).toHaveLength(1)
  })
})

describe("control-surface model catalog (ADP-034/036)", () => {
  it("lists model summaries for the add-model picker", async () => {
    const h = harness(new KeyFailStorage("unused"))
    const models = await h.supervisor.models()
    expect(models.map((model) => [model.providerID, model.modelID])).toEqual([
      ["prov", "a"],
      ["prov", "b"],
      ["prov", "c"],
    ])
  })
})
