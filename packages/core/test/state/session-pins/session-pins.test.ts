/**
 * Session pin store tests (ADP-055, ADP-069): round-trip, tri-state pins,
 * legacy route-request payload migration, defensiveness against corrupted
 * payloads, the record cap, and the persist-before-commit rule.
 */
// covers: ["ADP-055", "ADP-069", "ADP-072"]
import { describe, expect, it } from "vitest"
import { isPin } from "../../../src/routing/set-policy/types.js"
import type { Pin } from "../../../src/routing/set-policy/types.js"
import type { ModelRef } from "../../../src/routing/work-unit/types.js"
import {
  MAX_SESSION_PIN_RECORDS,
  SESSION_PINS_KEY,
  SESSION_PINS_VERSION,
  SessionPinStore,
  parseSessionPinsPayload,
} from "../../../src/state/session-pins/index.js"
import type {
  SessionPinRecord,
  SessionPinsPayload,
  SessionPinsStorage,
} from "../../../src/state/session-pins/index.js"
import { MAX_SESSION_ID_LENGTH } from "../../../src/state/session-modes/types.js"

class FakeStorage implements SessionPinsStorage {
  constructor(
    public data: unknown,
    public failWrite = false,
    public failRead = false,
  ) {}

  read(): Promise<unknown> {
    if (this.failRead) return Promise.reject(new Error("read failed"))
    return Promise.resolve(this.data)
  }

  write(payload: SessionPinsPayload): Promise<void> {
    if (this.failWrite) return Promise.reject(new Error("write failed"))
    this.data = payload
    return Promise.resolve()
  }
}

const MODEL: ModelRef = { providerID: "p", id: "m", variant: "high" }
const MODEL_PIN: Pin = { kind: "model", model: MODEL }
const SET: Pin = { kind: "set", setId: "coding" }
const QUICK: Pin = { kind: "set", setId: "quick" }
const ADVANCED: Pin = { kind: "set", setId: "advanced" }
const OFF: Pin = { kind: "off" }

function record(over: Partial<SessionPinRecord> = {}): SessionPinRecord {
  return { sessionID: "ses_1", pin: MODEL_PIN, updatedAt: 1000, ...over }
}

describe("session pin store", () => {
  it("round-trips model and set pins through the storage seam", async () => {
    const storage = new FakeStorage(undefined)
    const store = new SessionPinStore(storage, () => 1000)
    await store.set("ses_1", MODEL_PIN)
    await store.set("ses_2", SET)
    expect(storage.data).toMatchObject({ version: SESSION_PINS_VERSION })

    const reloaded = new SessionPinStore(storage, () => 1000)
    await reloaded.load()
    expect(reloaded.snapshot()).toEqual(store.snapshot())
    expect(reloaded.get("ses_1")).toEqual(MODEL_PIN)
    expect(reloaded.get("ses_2")).toEqual(SET)
  })

  it("storage key stays the legacy tier-requests key for migration", () => {
    expect(SESSION_PINS_KEY).toBe("coool.adaptive/tier-requests")
  })

  it("migrates v1 bare tier records to quick/standard/advanced set pins", async () => {
    const storage = new FakeStorage({
      version: 1,
      records: [
        { sessionID: "ses_1", tier: "advanced", updatedAt: 1000 },
        { sessionID: "ses_2", tier: "quick", updatedAt: 2000 },
      ],
    })
    const store = new SessionPinStore(storage, () => 5000)
    await store.load()
    expect(store.get("ses_1")).toEqual(ADVANCED)
    expect(store.get("ses_2")).toEqual(QUICK)
  })

  it("migrates v2 route-request payloads (tier and set routes)", async () => {
    const storage = new FakeStorage({
      version: 2,
      records: [
        { sessionID: "ses_1", route: { kind: "tier", tier: "standard" }, updatedAt: 1000 },
        { sessionID: "ses_2", route: { kind: "set", id: "coding" }, updatedAt: 2000 },
        { sessionID: "ses_3", route: { kind: "set", id: "deleted-set" }, updatedAt: 3000 },
      ],
    })
    const store = new SessionPinStore(storage, () => 5000)
    await store.load()
    expect(store.get("ses_1")).toEqual({ kind: "set", setId: "standard" })
    expect(store.get("ses_2")).toEqual(SET)
    expect(store.get("ses_3")).toEqual({ kind: "set", setId: "deleted-set" })
  })

  it("accepts direct v3 pins and ignores off pins on read", async () => {
    const storage = new FakeStorage({
      version: SESSION_PINS_VERSION,
      records: [record(), record({ sessionID: "ses_off", pin: OFF })],
    })
    const store = new SessionPinStore(storage, () => 1000)
    await store.load()
    expect(store.snapshot()).toEqual([record()])
  })

  it("falls back to a legacy route when the direct pin field is invalid", () => {
    const parsed = parseSessionPinsPayload({
      version: 3,
      records: [
        {
          sessionID: "ses_1",
          pin: { kind: "bogus" },
          route: { kind: "tier", tier: "standard" },
          updatedAt: 1,
        },
        {
          sessionID: "ses_2",
          pin: { kind: "bogus" },
          route: { kind: "set", id: "coding" },
          updatedAt: 1,
        },
      ],
    })
    expect(parsed).toEqual([
      { sessionID: "ses_1", pin: { kind: "set", setId: "standard" }, updatedAt: 1 },
      { sessionID: "ses_2", pin: SET, updatedAt: 1 },
    ])
  })

  it("drops records with invalid or missing route shapes", () => {
    const cases: unknown[] = [
      { sessionID: "ses_1", route: { kind: "tier", tier: "fibonacci" }, updatedAt: 1 },
      { sessionID: "ses_1", route: { kind: "set", id: "Bad Id" }, updatedAt: 1 },
      { sessionID: "ses_1", route: { kind: "bogus" }, updatedAt: 1 },
      { sessionID: "ses_1", route: null, updatedAt: 1 },
      { sessionID: "ses_1", route: 7, updatedAt: 1 },
      { sessionID: "ses_1", tier: "fibonacci", updatedAt: 1 },
      { sessionID: "ses_1", updatedAt: 1 },
    ]
    const parsed = parseSessionPinsPayload({ version: 2, records: cases })
    expect(parsed).toEqual([])
  })

  it("get returns off for unknown sessions and after removal", async () => {
    const storage = new FakeStorage(undefined)
    const store = new SessionPinStore(storage, () => 1000)
    expect(store.get("ses_1")).toEqual(OFF)
    await store.set("ses_1", QUICK)
    await store.set("ses_1", OFF)
    expect(store.get("ses_1")).toEqual(OFF)
    expect(store.snapshot()).toEqual([])
  })

  it("drops invalid payloads instead of throwing", async () => {
    const cases: unknown[] = [
      undefined,
      {},
      { version: 99, records: [] },
      { version: 3 },
      { version: 3, records: "nope" },
      { version: 3, records: [null, 7, "x"] },
      { version: 3, records: [record({ pin: { kind: "bogus" } as never })] },
      { version: 3, records: [record({ sessionID: "" })] },
      { version: 3, records: [record({ sessionID: 7 as never })] },
      { version: 3, records: [record({ sessionID: null as never })] },
      { version: 3, records: [record({ updatedAt: Number.NaN })] },
      { version: 3, records: [record({ updatedAt: Infinity })] },
      { version: 3, records: [record({ updatedAt: "soon" as never })] },
    ]
    for (const payload of cases) {
      const store = new SessionPinStore(new FakeStorage(payload), () => 1000)
      await store.load()
      expect(store.snapshot()).toEqual([])
    }
  })

  it("keeps only well-formed records from a partially corrupted payload", () => {
    const parsed = parseSessionPinsPayload({
      version: 3,
      records: [
        record({ sessionID: "ses_ok", updatedAt: 2000 }),
        record({ pin: { kind: "bogus" } as never }),
      ],
    })
    expect(parsed).toEqual([record({ sessionID: "ses_ok", updatedAt: 2000 })])
  })

  it("drops a sessionID beyond the bound", async () => {
    const storage = new FakeStorage({
      version: 3,
      records: [
        record({ sessionID: "x".repeat(MAX_SESSION_ID_LENGTH + 1) }),
        record({ sessionID: "x".repeat(MAX_SESSION_ID_LENGTH) }),
      ],
    })
    const store = new SessionPinStore(storage, () => 1000)
    await store.load()
    expect(store.snapshot()).toHaveLength(1)
    expect(store.snapshot()[0]?.sessionID).toHaveLength(MAX_SESSION_ID_LENGTH)
  })

  it("keeps the most recently updated record for a duplicated session", () => {
    const parsed = parseSessionPinsPayload({
      version: 3,
      records: [
        record({ sessionID: "ses_1", pin: QUICK, updatedAt: 1000 }),
        record({ sessionID: "ses_1", pin: SET, updatedAt: 2000 }),
        record({ sessionID: "ses_1", pin: ADVANCED, updatedAt: 500 }),
      ],
    })
    expect(parsed).toEqual([record({ sessionID: "ses_1", pin: SET, updatedAt: 2000 })])
  })

  it("keeps the first record when duplicate timestamps tie", () => {
    const parsed = parseSessionPinsPayload({
      version: 3,
      records: [
        record({ sessionID: "ses_1", pin: QUICK, updatedAt: 1000 }),
        record({ sessionID: "ses_1", pin: ADVANCED, updatedAt: 1000 }),
      ],
    })
    expect(parsed[0]?.pin).toEqual(QUICK)
  })

  it("truncates the parsed list to the record cap before dedupe", () => {
    const records = Array.from({ length: MAX_SESSION_PIN_RECORDS + 2 }, (_, index) =>
      record({ sessionID: `ses_${String(index)}`, updatedAt: index }),
    )
    const parsed = parseSessionPinsPayload({ version: 3, records })
    expect(parsed).toHaveLength(MAX_SESSION_PIN_RECORDS)
    expect(parsed[0]?.sessionID).toBe("ses_0")
  })

  it("yields an empty store when the read fails", async () => {
    const store = new SessionPinStore(new FakeStorage(undefined, false, true), () => 1000)
    await store.load()
    expect(store.snapshot()).toEqual([])
  })

  it("caps the record set, keeping the most recently updated", async () => {
    let now = 0
    const storage = new FakeStorage(undefined)
    const store = new SessionPinStore(storage, () => ++now)
    for (let index = 0; index < MAX_SESSION_PIN_RECORDS + 10; index++) {
      await store.set(`ses_${String(index)}`, MODEL_PIN)
    }
    const persisted = parseSessionPinsPayload(storage.data)
    expect(persisted).toHaveLength(MAX_SESSION_PIN_RECORDS)
    expect(persisted.some((entry) => entry.sessionID === "ses_0")).toBe(false)
    expect(persisted.some((entry) => entry.sessionID === "ses_9")).toBe(false)
    expect(persisted.some((entry) => entry.sessionID === "ses_10")).toBe(true)
  })

  it("rejects malformed writes without touching memory", async () => {
    const storage = new FakeStorage(undefined)
    const store = new SessionPinStore(storage, () => 1000)
    await store.set("ses_1", QUICK)
    const before = store.snapshot()
    await expect(store.set("", QUICK)).rejects.toThrow("sessionID")
    await expect(store.set("x".repeat(MAX_SESSION_ID_LENGTH + 1), QUICK)).rejects.toThrow(
      "sessionID",
    )
    await expect(store.set("ses_1", { kind: "set", setId: "Bad Id" } as never)).rejects.toThrow(
      "pin must be off, a model pin, or a set pin",
    )
    await expect(store.set("ses_1", { kind: "bogus" } as never)).rejects.toThrow(
      "pin must be off, a model pin, or a set pin",
    )
    expect(store.snapshot()).toEqual(before)
    expect(storage.data).toMatchObject({ version: SESSION_PINS_VERSION })
  })

  it("propagates write failures and leaves memory unchanged", async () => {
    const storage = new FakeStorage(undefined)
    const store = new SessionPinStore(storage, () => 1000)
    await store.set("ses_1", QUICK)
    const before = store.snapshot()
    storage.failWrite = true
    await expect(store.set("ses_1", MODEL_PIN)).rejects.toThrow("write failed")
    await expect(store.set("ses_1", OFF)).rejects.toThrow("write failed")
    expect(store.snapshot()).toEqual(before)
  })

  it("stamps updatedAt from the injected clock", async () => {
    let now = 5000
    const storage = new FakeStorage(undefined)
    const store = new SessionPinStore(storage, () => now)
    await store.set("ses_1", QUICK)
    now = 6000
    await store.set("ses_1", ADVANCED)
    expect(parseSessionPinsPayload(storage.data)).toEqual([
      { sessionID: "ses_1", pin: ADVANCED, updatedAt: 6000 },
    ])
  })

  it("flush resolves only after a queued write has committed", async () => {
    const writing = gate()
    const releaseWrite = gate()
    let data: unknown
    const store = new SessionPinStore(
      {
        read: () => Promise.resolve(data),
        write: async (payload) => {
          writing.release()
          await releaseWrite.promise
          data = payload
        },
      },
      () => 1000,
    )
    void store.set("ses_a", QUICK).catch(() => undefined)
    await writing.promise
    expect(store.get("ses_a")).toEqual(OFF)
    expect(data).toBeUndefined()
    const flushing = store.flush()
    releaseWrite.release()
    await flushing
    expect(store.get("ses_a")).toEqual(QUICK)
    expect(data).toMatchObject({ version: SESSION_PINS_VERSION })
  })
})

function gate(): { promise: Promise<void>; release(): void } {
  let release = (): void => {
    throw new Error("gate not initialized")
  }
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

describe("session pin store concurrency", () => {
  it("retains simultaneous sets for different sessions across reload", async () => {
    let data: unknown
    const storage = {
      read: () => Promise.resolve(data),
      write: (payload: SessionPinsPayload) => {
        data = payload
        return Promise.resolve()
      },
    }
    const store = new SessionPinStore(storage, () => 1000)
    await Promise.all([store.set("ses_a", QUICK), store.set("ses_b", ADVANCED)])
    expect(store.get("ses_a")).toEqual(QUICK)
    expect(store.get("ses_b")).toEqual(ADVANCED)
    const reloaded = new SessionPinStore(storage, () => 1000)
    await reloaded.load()
    expect(reloaded.snapshot()).toEqual(store.snapshot())
  })

  it("does not resurrect a removed session during a concurrent set", async () => {
    let data: unknown
    const store = new SessionPinStore(
      {
        read: () => Promise.resolve(data),
        write: (payload) => {
          data = payload
          return Promise.resolve()
        },
      },
      () => 1000,
    )
    await store.set("ses_a", QUICK)
    await Promise.all([store.set("ses_a", OFF), store.set("ses_b", ADVANCED)])
    expect(store.get("ses_a")).toEqual(OFF)
    expect(store.get("ses_b")).toEqual(ADVANCED)
    await store.load()
    expect(store.get("ses_a")).toEqual(OFF)
    expect(store.get("ses_b")).toEqual(ADVANCED)
  })

  it("finishes an earlier load before computing a queued mutation", async () => {
    const reading = gate()
    const releaseRead = gate()
    const initial = {
      version: SESSION_PINS_VERSION,
      records: [{ sessionID: "ses_old", pin: QUICK, updatedAt: 500 }],
    }
    let data: unknown = initial
    const store = new SessionPinStore(
      {
        read: async () => {
          reading.release()
          await releaseRead.promise
          return initial
        },
        write: (payload) => {
          data = payload
          return Promise.resolve()
        },
      },
      () => 1000,
    )
    const loading = store.load()
    await reading.promise
    const setting = store.set("ses_new", ADVANCED)
    releaseRead.release()
    await Promise.all([loading, setting])
    expect(store.get("ses_old")).toEqual(QUICK)
    expect(store.get("ses_new")).toEqual(ADVANCED)
    expect(data).toEqual({ version: SESSION_PINS_VERSION, records: store.snapshot() })
  })

  it("does not let a later load read before an in-flight write commits", async () => {
    const writing = gate()
    const releaseWrite = gate()
    let data: unknown
    const store = new SessionPinStore(
      {
        read: async () => {
          const captured = data
          await releaseWrite.promise
          return captured
        },
        write: async (payload) => {
          writing.release()
          await releaseWrite.promise
          data = payload
        },
      },
      () => 1000,
    )
    const setting = store.set("ses_a", QUICK)
    await writing.promise
    expect(store.get("ses_a")).toEqual(OFF)
    expect(data).toBeUndefined()
    const loading = store.load()
    releaseWrite.release()
    await setting
    await loading
    expect(store.get("ses_a")).toEqual(QUICK)
  })

  it("rejects a failed write without committing or poisoning queued operations", async () => {
    const writing = gate()
    const releaseWrite = gate()
    let data: unknown
    let writes = 0
    const store = new SessionPinStore(
      {
        read: () => Promise.resolve(data),
        write: async (payload) => {
          writes++
          if (writes === 1) {
            writing.release()
            await releaseWrite.promise
            throw new Error("write failed")
          }
          data = payload
        },
      },
      () => 1000,
    )
    const failed = expect(store.set("ses_failed", QUICK)).rejects.toThrow("write failed")
    await writing.promise
    const succeeding = store.set("ses_ok", ADVANCED)
    const loading = store.load()
    expect(store.snapshot()).toEqual([])
    releaseWrite.release()
    await Promise.all([failed, succeeding, loading])
    expect(store.get("ses_failed")).toEqual(OFF)
    expect(store.get("ses_ok")).toEqual(ADVANCED)
    expect(data).toEqual({ version: SESSION_PINS_VERSION, records: store.snapshot() })
  })

  it("legacy route pins round-trip through the read parser as valid pins", () => {
    const parsed = parseSessionPinsPayload({
      version: 1,
      records: [{ sessionID: "s", tier: "quick", updatedAt: 1 }],
    })
    for (const entry of parsed) expect(isPin(entry.pin)).toBe(true)
  })
})
