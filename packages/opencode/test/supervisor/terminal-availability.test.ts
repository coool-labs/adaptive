// covers: ["ADP-007", "ADP-013", "ADP-019", "ADP-023", "ADP-024", "ADP-029", "ADP-031", "ADP-073"]
import { describe, expect, it, vi } from "vitest"
import { SETTINGS_KEY } from "@coool/adaptive-core/state/settings/types"
import { RECEIPTS_KEY } from "@coool/adaptive-core/state/receipts/types"
import { parseParkedPayload } from "@coool/adaptive-core/state/parked-work/index"
import { parseReceiptsPayload } from "@coool/adaptive-core/state/receipts/index"
import { CONTINUATION_PROMPT } from "@coool/adaptive-core/execution/index"
import { processLedger } from "../../src/adapters/opencode/process-ledger.js"
import { makeInfo, wireRef } from "../adapters/opencode/helpers.js"
import {
  activeStorage,
  FakeSupervisorSession,
  flush,
  makeSupervisor,
  seed,
  settingsJSON,
  storedParked,
  storedReceipts,
} from "./helpers.js"
import type { Supervisor } from "../../src/supervisor/index.js"

const PROMPT = { kind: "prompt", sessionID: "s1" } as const
const QUOTA = {
  kind: "execution-failed",
  sessionID: "s1",
  at: 20,
  error: { type: "UnknownError", message: "Model quota exhausted" },
} as const
// The shape a provider-limit reply took in the field: the host gives up with a
// free-text rate limit and no HTTP status, so only the terminal path can
// recover it.
const RATE_LIMIT = {
  kind: "execution-failed",
  sessionID: "s1",
  at: 20,
  error: { type: "UnknownError", message: "Rate limit exceeded. Please try again later." },
} as const

// The live failure that left no switch: claude-agent's rolling 5-hour window
// wording was absent from the shared-quota patterns, so it classified unknown.
const FIVE_HOUR_LIMIT = {
  kind: "execution-failed",
  sessionID: "s1",
  at: 20,
  error: {
    type: "UnknownError",
    message:
      "You've hit your 5-hour limit · resets 9:40pm (Europe/Budapest) Resets at 12/18/2026, 9:40:00 PM GMT+1.",
  },
} as const

// The live failure that never left the dead provider: a status-less
// `provider.unknown` whose only evidence is the message.
const OAUTH_EXPIRED = {
  kind: "execution-failed",
  sessionID: "s1",
  at: 20,
  error: {
    type: "provider.unknown",
    message: "Failed to authenticate: OAuth session expired and could not be refreshed",
  },
} as const

async function start(supervisor: Supervisor, model = "a"): Promise<void> {
  await supervisor.handleReport(PROMPT)
  await supervisor.handleReport({ kind: "execution-started", sessionID: "s1", at: 10 })
  await supervisor.handleReport({
    kind: "model-request",
    sessionID: "s1",
    model: { providerID: "prov", id: model },
    requestKind: "primary",
  })
}

async function tripSibling(supervisor: Supervisor): Promise<void> {
  await supervisor.handleReport({
    kind: "model-request",
    sessionID: "s1",
    model: { providerID: "prov", id: "b" },
    requestKind: "primary",
  })
  for (let index = 0; index < 5; index += 1) {
    await supervisor.handleReport({ kind: "http-response", sessionID: "s1", status: 503 })
  }
}

describe("terminal availability recovery", () => {
  it("parks an exhausted set instead of escalating or prompting a blocked resource", async () => {
    const session = new FakeSupervisorSession()
    const storage = activeStorage()
    const supervisor = makeSupervisor({ storage, session })
    await start(supervisor)
    await supervisor.handleReport({
      ...QUOTA,
      error: { type: "UnknownError", message: "You've hit your session limit" },
    })
    await flush()
    expect(session.log).toEqual(["switch:s1:prov/a"])
    expect(parseReceiptsPayload(storedReceipts(storage)).at(-1)?.decision).toMatchObject({
      kind: "park",
    })
    expect(parseParkedPayload(storedParked(storage))).toMatchObject([
      {
        sessionID: "s1",
        route: { kind: "set", id: "standard" },
        reason: "all-blocked",
        detail: "availability exhausted",
      },
    ])
  })

  it("continues a terminal rate limit on the next rung without another user prompt", async () => {
    const session = new FakeSupervisorSession()
    const storage = activeStorage()
    const supervisor = makeSupervisor({ storage, session })
    await supervisor.handleReport({
      kind: "model-selected",
      sessionID: "s1",
      at: 5,
      model: { providerID: "prov", id: "b" },
    })
    await supervisor.handleReport(PROMPT)
    await supervisor.handleReport({ kind: "execution-started", sessionID: "s1", at: 10 })
    await supervisor.handleReport(RATE_LIMIT)
    await flush()
    expect(session.log).toEqual(["wait:s1", "switch:s1:prov/a", `prompt:s1:${CONTINUATION_PROMPT}`])
    expect(parseReceiptsPayload(storedReceipts(storage)).at(-1)?.decision).toMatchObject({
      kind: "apply",
      model: { providerID: "prov", id: "a" },
    })
  })

  it("continues a 5-hour subscription limit on the next provider without another user prompt", async () => {
    const session = new FakeSupervisorSession()
    const storage = activeStorage()
    // A provider-wide subscription limit quarantines every model on that
    // provider; the next rung must come from another provider.
    seed(
      storage,
      SETTINGS_KEY,
      settingsJSON("active", { standard: [wireRef("prov", "a"), wireRef("other", "b")] }),
    )
    const supervisor = makeSupervisor({
      storage,
      session,
      infos: [makeInfo("prov", "a"), makeInfo("other", "b")],
    })
    await supervisor.handleReport({
      kind: "model-selected",
      sessionID: "s1",
      at: 5,
      model: { providerID: "other", id: "b" },
    })
    await supervisor.handleReport(PROMPT)
    await supervisor.handleReport({ kind: "execution-started", sessionID: "s1", at: 10 })
    await supervisor.handleReport(FIVE_HOUR_LIMIT)
    await flush()
    expect(session.log).toEqual(["wait:s1", "switch:s1:prov/a", `prompt:s1:${CONTINUATION_PROMPT}`])
    expect(parseReceiptsPayload(storedReceipts(storage)).at(-1)?.decision).toMatchObject({
      kind: "apply",
      model: { providerID: "prov", id: "a" },
    })
  })

  it("continues an expired OAuth session on the next rung without another user prompt", async () => {
    const session = new FakeSupervisorSession()
    const storage = activeStorage()
    const supervisor = makeSupervisor({ storage, session })
    await start(supervisor)
    await supervisor.handleReport(OAUTH_EXPIRED)
    await flush()
    expect(session.log).toEqual([
      "switch:s1:prov/a",
      "wait:s1",
      "switch:s1:prov/b",
      `prompt:s1:${CONTINUATION_PROMPT}`,
    ])
    const receipts = parseReceiptsPayload(storedReceipts(storage))
    expect(receipts.at(-1)?.decision).toMatchObject({
      kind: "apply",
      model: { providerID: "prov", id: "b" },
    })
    // The failed unit's own receipt names the credential failure, not unknown.
    expect(receipts.some((r) => r.outcome?.status === "failed")).toBe(true)
    expect(receipts.find((r) => r.outcome?.status === "failed")?.outcome).toMatchObject({
      category: "auth_failure",
    })
  })

  it("keeps an expired-OAuth resource out of the ladder and parks once every rung failed", async () => {
    let now = 1000
    const session = new FakeSupervisorSession()
    const storage = activeStorage()
    const supervisor = makeSupervisor({ storage, session, clock: () => now })
    await start(supervisor)
    for (const model of ["a", "b"]) {
      await supervisor.handleReport({
        kind: "model-request",
        sessionID: "s1",
        model: { providerID: "prov", id: model },
        requestKind: "primary",
      })
      await supervisor.handleReport(OAUTH_EXPIRED)
      await flush()
      // Expired credentials have no reset window: time passing never revives them.
      now += 24 * 60 * 60 * 1000
      await supervisor.handleReport(PROMPT)
      await supervisor.handleReport({ kind: "execution-started", sessionID: "s1", at: now })
    }
    // One continuation (a → b); the second failure finds no usable rung left.
    expect(session.log.filter((entry) => entry.startsWith("prompt:"))).toHaveLength(1)
    expect(parseReceiptsPayload(storedReceipts(storage)).at(-1)?.decision).toMatchObject({
      kind: "park",
      reason: "all-blocked",
    })
  })

  it("does not recover on non-definitive auth text: that evidence cannot quarantine", async () => {
    const session = new FakeSupervisorSession()
    const storage = activeStorage()
    const supervisor = makeSupervisor({ storage, session })
    await start(supervisor)
    await supervisor.handleReport({
      ...QUOTA,
      error: { type: "UnknownError", message: "Unauthorized" },
    })
    await flush()
    expect(session.log).toEqual(["switch:s1:prov/a"])
    expect(parseParkedPayload(storedParked(storage))).toEqual([])
  })

  it("OBSERVE records the expired-OAuth fallback without continuing the session", async () => {
    const session = new FakeSupervisorSession()
    const storage = activeStorage()
    seed(
      storage,
      SETTINGS_KEY,
      settingsJSON("observe", { standard: [wireRef("prov", "a"), wireRef("prov", "b")] }),
    )
    const supervisor = makeSupervisor({ storage, session })
    await start(supervisor)
    await supervisor.handleReport(OAUTH_EXPIRED)
    await flush()
    expect(session.log).toEqual([])
    expect(parseReceiptsPayload(storedReceipts(storage)).at(-1)?.decision).toMatchObject({
      kind: "observe-only",
      would: { kind: "apply", model: { providerID: "prov", id: "b" } },
    })
  })

  it("records a defer when the default set is empty", async () => {
    const session = new FakeSupervisorSession()
    const storage = activeStorage()
    seed(storage, SETTINGS_KEY, settingsJSON("active"))
    const supervisor = makeSupervisor({ storage, session })
    await start(supervisor)
    await supervisor.handleReport(QUOTA)
    await flush()
    expect(session.log).toEqual([])
    expect(parseReceiptsPayload(storedReceipts(storage)).at(-1)?.decision).toMatchObject({
      kind: "defer",
      detail: "default-empty",
    })
    expect(parseParkedPayload(storedParked(storage))).toEqual([])
  })

  it("a quota failure while another instance owns the recovery starts nothing", async () => {
    const holder = {}
    const other = processLedger(holder)
    other.claim("s1", 0, Number.POSITIVE_INFINITY)
    const session = new FakeSupervisorSession()
    const storage = activeStorage()
    const supervisor = makeSupervisor({ storage, session, ledger: processLedger(holder) })
    await start(supervisor)
    const before = parseReceiptsPayload(storedReceipts(storage)).length

    await supervisor.handleReport(QUOTA)
    await flush()

    // The other instance's chain owns the session: no admission, no receipt,
    // no park. Its continuation carries the next outcome.
    expect(session.log).toEqual(["switch:s1:prov/a"])
    expect(parseReceiptsPayload(storedReceipts(storage))).toHaveLength(before)
    expect(parseParkedPayload(storedParked(storage))).toEqual([])
  })

  it("does not borrow a set when an explicit model pin exhausts its quota", async () => {
    const session = new FakeSupervisorSession()
    const storage = activeStorage()
    seed(storage, SETTINGS_KEY, settingsJSON("active", {}, wireRef("prov", "a")))
    const supervisor = makeSupervisor({ storage, session })
    await start(supervisor)
    await supervisor.handleReport(QUOTA)
    await flush()
    expect(session.log).toEqual(["switch:s1:prov/a"])
    expect(parseParkedPayload(storedParked(storage))).toEqual([])
  })

  it.each([
    ["quota", QUOTA],
    ["rate limit", RATE_LIMIT],
  ] as const)(
    "OBSERVE records the same fallback without continuing the session (%s)",
    async (_label, error) => {
      const session = new FakeSupervisorSession()
      const storage = activeStorage()
      seed(
        storage,
        SETTINGS_KEY,
        settingsJSON("observe", {
          standard: [wireRef("prov", "a"), wireRef("prov", "b")],
        }),
      )
      const supervisor = makeSupervisor({ storage, session })
      await start(supervisor)
      await supervisor.handleReport(error)
      await flush()
      expect(session.log).toEqual([])
      expect(parseReceiptsPayload(storedReceipts(storage)).at(-1)?.decision).toMatchObject({
        kind: "observe-only",
        would: { kind: "apply", model: { providerID: "prov", id: "b" } },
      })
    },
  )

  it("honors OFF chosen while the failure outcome is being persisted", async () => {
    const session = new FakeSupervisorSession()
    const storage = activeStorage()
    const supervisor = makeSupervisor({ storage, session })
    await start(supervisor)
    const set = storage.source.set
    let armed = true
    const persist = vi.spyOn(storage.source, "set").mockImplementation(async (key, value) => {
      if (key === RECEIPTS_KEY && armed) {
        armed = false
        await supervisor.setSessionMode("s1", "off")
      }
      return set(key, value)
    })
    await supervisor.handleReport(QUOTA)
    await flush()
    persist.mockRestore()
    expect(session.log).toEqual(["switch:s1:prov/a"])
  })

  it("OBSERVE releases a due probe instead of reserving it for work it never runs", async () => {
    let now = 1000
    const session = new FakeSupervisorSession()
    const storage = activeStorage()
    const supervisor = makeSupervisor({ storage, session, clock: () => now })
    await tripSibling(supervisor)
    now = 40_000
    await start(supervisor)
    await supervisor.updateSettings({ mode: "observe" })
    await supervisor.handleReport(QUOTA)
    expect(parseReceiptsPayload(storedReceipts(storage)).at(-1)?.decision).toMatchObject({
      kind: "observe-only",
      would: { kind: "apply", reason: "probe" },
    })
    await supervisor.updateSettings({ mode: "active" })
    await supervisor.handleReport(PROMPT)
    expect(parseReceiptsPayload(storedReceipts(storage)).at(-1)?.decision).toMatchObject({
      kind: "apply",
      reason: "probe",
      model: { providerID: "prov", id: "b" },
    })
  })

  it("does not duplicate a retry-owned continuation or its late terminal echo", async () => {
    const session = new FakeSupervisorSession()
    let release: (() => void) | undefined
    session.source.wait = () =>
      new Promise<void>((resolve) => {
        release = resolve
      })
    const storage = activeStorage()
    const supervisor = makeSupervisor({ storage, session })
    await start(supervisor)
    await supervisor.handleRetry({
      sessionID: "s1",
      model: { providerID: "prov", id: "a" },
      error: { type: "UnknownError", message: "", status: 429 },
      attempt: 1,
      decision: { retry: true, delay: 1000 },
    })
    await flush()
    await supervisor.handleReport(QUOTA)
    release?.()
    await flush()
    expect(session.log.filter((entry) => entry.startsWith("prompt:"))).toEqual([
      `prompt:s1:${CONTINUATION_PROMPT}`,
    ])
  })

  it("ignores a terminal echo after the owned prompt was delivered but before its hook", async () => {
    const session = new FakeSupervisorSession()
    const storage = activeStorage()
    const supervisor = makeSupervisor({ storage, session })
    await start(supervisor)
    await supervisor.handleRetry({
      sessionID: "s1",
      model: { providerID: "prov", id: "a" },
      error: { type: "UnknownError", message: "", status: 429 },
      attempt: 1,
      decision: { retry: true, delay: 1000 },
    })
    await flush()
    await supervisor.handleReport(QUOTA)
    await flush()
    expect(session.log.filter((entry) => entry.startsWith("prompt:"))).toHaveLength(1)
  })

  it.each([
    ["quota", QUOTA],
    ["rate limit", RATE_LIMIT],
  ] as const)(
    "bounds automatic continuations even when earlier %s windows expire",
    async (_label, error) => {
      let now = 1000
      const session = new FakeSupervisorSession()
      const storage = activeStorage()
      const supervisor = makeSupervisor({ storage, session, clock: () => now })
      await start(supervisor)
      for (const model of ["a", "b", "a"]) {
        await supervisor.handleReport({
          kind: "model-request",
          sessionID: "s1",
          model: { providerID: "prov", id: model },
          requestKind: "primary",
        })
        await supervisor.handleReport(error)
        await flush()
        now += 15 * 60 * 1000
        await supervisor.handleReport(PROMPT)
        await supervisor.handleReport({ kind: "execution-started", sessionID: "s1", at: now })
      }
      expect(session.log.filter((entry) => entry.startsWith("prompt:"))).toHaveLength(2)
    },
  )

  it("releases a probe when the task's terminal-recovery budget is exhausted", async () => {
    let now = 1000
    const session = new FakeSupervisorSession()
    const storage = activeStorage()
    const supervisor = makeSupervisor({ storage, session, clock: () => now })
    await start(supervisor)
    for (const model of ["a", "b"]) {
      await supervisor.handleReport({
        kind: "model-request",
        sessionID: "s1",
        model: { providerID: "prov", id: model },
        requestKind: "primary",
      })
      await supervisor.handleReport(QUOTA)
      await flush()
      now += 15 * 60 * 1000
      await supervisor.handleReport(PROMPT)
      await supervisor.handleReport({ kind: "execution-started", sessionID: "s1", at: now })
    }
    await tripSibling(supervisor)
    await supervisor.handleReport({
      kind: "model-request",
      sessionID: "s1",
      model: { providerID: "prov", id: "a" },
      requestKind: "primary",
    })
    now += 40_000
    await supervisor.handleReport(QUOTA)
    await flush()
    expect(session.log.filter((entry) => entry.startsWith("prompt:"))).toHaveLength(2)
    await supervisor.handleReport(PROMPT)
    expect(parseReceiptsPayload(storedReceipts(storage)).at(-1)?.decision).toMatchObject({
      kind: "apply",
      reason: "probe",
      model: { providerID: "prov", id: "b" },
    })
  })

  it.each(["wait", "prompt"] as const)(
    "logs a failed continuation %s without retrying",
    async (operation) => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined)
      try {
        const session = new FakeSupervisorSession({
          failWait: operation === "wait",
          failPrompt: operation === "prompt",
        })
        const storage = activeStorage()
        const supervisor = makeSupervisor({ storage, session })
        await start(supervisor)
        await supervisor.handleReport(QUOTA)
        await flush()
        expect(errors).toHaveBeenCalledWith(expect.stringContaining("availability-recovery"))
        expect(session.log.filter((entry) => entry.startsWith("prompt:"))).toHaveLength(
          operation === "prompt" ? 1 : 0,
        )
      } finally {
        errors.mockRestore()
      }
    },
  )

  it("releases an admitted probe when the continuation prompt fails", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined)
    try {
      let now = 1000
      const session = new FakeSupervisorSession({ failPrompt: true })
      const storage = activeStorage()
      const supervisor = makeSupervisor({ storage, session, clock: () => now })
      await tripSibling(supervisor)
      now = 40_000
      await start(supervisor)
      await supervisor.handleReport(QUOTA)
      await flush()
      await supervisor.handleReport(PROMPT)
      expect(parseReceiptsPayload(storedReceipts(storage)).at(-1)?.decision).toMatchObject({
        kind: "apply",
        reason: "probe",
        model: { providerID: "prov", id: "b" },
      })
    } finally {
      errors.mockRestore()
    }
  })

  it.each(["off", "observe", "user"] as const)(
    "aborts before switching when %s is chosen during settle",
    async (choice) => {
      const session = new FakeSupervisorSession()
      let release: (() => void) | undefined
      session.source.wait = () =>
        new Promise<void>((resolve) => {
          release = resolve
        })
      const storage = activeStorage()
      const supervisor = makeSupervisor({ storage, session })
      await start(supervisor)
      await supervisor.handleReport(QUOTA)
      await flush()
      if (choice === "user") {
        await supervisor.handleReport({
          kind: "execution-interrupted",
          sessionID: "s1",
          at: 30,
          reason: "user",
        })
      } else {
        await supervisor.updateSettings({ mode: choice })
      }
      release?.()
      await flush()
      expect(session.log).toEqual(["switch:s1:prov/a"])
    },
  )
})
