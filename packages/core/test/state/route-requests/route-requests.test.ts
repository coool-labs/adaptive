/**
 * Route-request store tests (ADP-055, ADP-067): round-trip, get/set/remove,
 * tier and manual-set routes, v1 payload migration, defensiveness against
 * corrupted payloads, the record cap, and the persist-before-commit rule —
 * asserted through the storage seam, mirroring the session-mode store tests
 * (ADP-054).
 */
// covers: ["ADP-055", "ADP-067"]
import { describe, expect, it } from "vitest"

import {
  RouteRequestStore,
  parseRouteRequestsPayload,
} from "../../../src/state/route-requests/index.js"
import {
  MAX_ROUTE_REQUEST_RECORDS,
  MAX_SESSION_ID_LENGTH,
  ROUTE_REQUESTS_KEY,
  ROUTE_REQUESTS_VERSION,
} from "../../../src/state/route-requests/types.js"
import type {
  RouteRequestRecord,
  RouteRequestsPayload,
  RouteRequestsStorage,
} from "../../../src/state/route-requests/types.js"
import type { RouteRef } from "../../../src/routing/tier-policy/types.js"

class FakeRouteRequestsStorage implements RouteRequestsStorage {
  constructor(
    public data: unknown,
    public failWrite = false,
    public failRead = false,
  ) {}

  read(): Promise<unknown> {
    if (this.failRead) return Promise.reject(new Error("read failed"))
    return Promise.resolve(this.data)
  }

  write(payload: RouteRequestsPayload): Promise<void> {
    if (this.failWrite) return Promise.reject(new Error("write failed"))
    this.data = payload
    return Promise.resolve()
  }
}

const TIER: RouteRef = { kind: "tier", tier: "standard" }
const QUICK: RouteRef = { kind: "tier", tier: "quick" }
const ADVANCED: RouteRef = { kind: "tier", tier: "advanced" }
const SET: RouteRef = { kind: "set", id: "coding" }

function record(over: Partial<RouteRequestRecord> = {}): RouteRequestRecord {
  return { sessionID: "ses_1", route: TIER, updatedAt: 1000, ...over }
}

function stored(storage: FakeRouteRequestsStorage): unknown {
  return storage.data
}

describe("route-request store", () => {
  it("round-trips tier routes through the storage seam", async () => {
    const storage = new FakeRouteRequestsStorage(undefined)
    const store = new RouteRequestStore(storage, () => 1000)
    await store.set("ses_1", QUICK)
    await store.set("ses_2", ADVANCED)
    expect(stored(storage)).toMatchObject({ version: ROUTE_REQUESTS_VERSION })

    const reloaded = new RouteRequestStore(storage, () => 1000)
    await reloaded.load()
    expect(reloaded.snapshot()).toEqual(store.snapshot())
    expect(reloaded.get("ses_1")).toEqual(QUICK)
    expect(reloaded.get("ses_2")).toEqual(ADVANCED)
  })

  it("round-trips manual-set routes through the storage seam", async () => {
    const storage = new FakeRouteRequestsStorage(undefined)
    const store = new RouteRequestStore(storage, () => 1000)
    await store.set("ses_1", SET)
    expect(store.get("ses_1")).toEqual({ kind: "set", id: "coding" })
    const reloaded = new RouteRequestStore(storage, () => 1000)
    await reloaded.load()
    expect(reloaded.get("ses_1")).toEqual(SET)
  })

  it("reads records another instance persisted (cross-instance mirror)", async () => {
    const storage = new FakeRouteRequestsStorage({
      version: ROUTE_REQUESTS_VERSION,
      records: [record()],
    })
    const store = new RouteRequestStore(storage, () => 1000)
    await store.load()
    expect(store.get("ses_1")).toEqual(TIER)
    // The key predates the generalization and stays stable so existing
    // requests survive the rename (ADP-067).
    expect(ROUTE_REQUESTS_KEY).toBe("coool.adaptive/tier-requests")
  })

  it("migrates a v1 payload with a bare tier to a tier route", async () => {
    const storage = new FakeRouteRequestsStorage({
      version: 1,
      records: [
        { sessionID: "ses_1", tier: "advanced", updatedAt: 1000 },
        { sessionID: "ses_2", tier: "quick", updatedAt: 2000 },
      ],
    })
    const store = new RouteRequestStore(storage, () => 5000)
    await store.load()
    expect(store.get("ses_1")).toEqual(ADVANCED)
    expect(store.get("ses_2")).toEqual(QUICK)
    expect(store.snapshot()).toEqual([
      { sessionID: "ses_1", route: ADVANCED, updatedAt: 1000 },
      { sessionID: "ses_2", route: QUICK, updatedAt: 2000 },
    ])
  })

  it("accepts a v2 record whose route is the current shape", async () => {
    const storage = new FakeRouteRequestsStorage({
      version: ROUTE_REQUESTS_VERSION,
      records: [record({ route: SET })],
    })
    const store = new RouteRequestStore(storage, () => 1000)
    await store.load()
    expect(store.get("ses_1")).toEqual(SET)
  })

  it("keeps a set route whose set has been deleted (shape-only validation)", async () => {
    const storage = new FakeRouteRequestsStorage({
      version: ROUTE_REQUESTS_VERSION,
      records: [record({ route: { kind: "set", id: "deleted-set" } })],
    })
    const store = new RouteRequestStore(storage, () => 1000)
    await store.load()
    expect(store.get("ses_1")).toEqual({ kind: "set", id: "deleted-set" })
  })

  it("get returns null for unknown sessions and after removal", async () => {
    const storage = new FakeRouteRequestsStorage(undefined)
    const store = new RouteRequestStore(storage, () => 1000)
    expect(store.get("ses_1")).toBeNull()
    await store.set("ses_1", QUICK)
    await store.set("ses_1", null)
    expect(store.get("ses_1")).toBeNull()
    expect(store.snapshot()).toEqual([])
  })

  it("drops invalid entries instead of throwing (corrupted payload)", async () => {
    const cases: unknown[] = [
      undefined,
      {},
      { version: 99, records: [] },
      { version: 3, records: [] },
      { version: ROUTE_REQUESTS_VERSION },
      { version: ROUTE_REQUESTS_VERSION, records: "nope" },
      { version: ROUTE_REQUESTS_VERSION, records: [null, 7, "x"] },
      {
        version: ROUTE_REQUESTS_VERSION,
        records: [record({ route: { kind: "tier", tier: "fibonacci" } as never })],
      },
      {
        version: ROUTE_REQUESTS_VERSION,
        records: [record({ route: { kind: "set", id: "Bad Id" } as never })],
      },
      { version: ROUTE_REQUESTS_VERSION, records: [record({ route: { kind: "bogus" } as never })] },
      { version: ROUTE_REQUESTS_VERSION, records: [record({ route: null as never })] },
      { version: ROUTE_REQUESTS_VERSION, records: [record({ route: 7 as never })] },
      { version: ROUTE_REQUESTS_VERSION, records: [record({ sessionID: "" })] },
      { version: ROUTE_REQUESTS_VERSION, records: [record({ sessionID: 7 as never })] },
      { version: ROUTE_REQUESTS_VERSION, records: [record({ sessionID: null as never })] },
      { version: ROUTE_REQUESTS_VERSION, records: [record({ updatedAt: Number.NaN })] },
      { version: ROUTE_REQUESTS_VERSION, records: [record({ updatedAt: Infinity })] },
      { version: ROUTE_REQUESTS_VERSION, records: [record({ updatedAt: "soon" as never })] },
    ]
    for (const payload of cases) {
      const store = new RouteRequestStore(new FakeRouteRequestsStorage(payload), () => 1000)
      await store.load()
      expect(store.snapshot()).toEqual([])
    }
  })

  it("keeps only well-formed records from a partially corrupted payload", async () => {
    const storage = new FakeRouteRequestsStorage({
      version: ROUTE_REQUESTS_VERSION,
      records: [
        record({ sessionID: "ses_ok", updatedAt: 2000 }),
        record({ route: { kind: "tier", tier: "nope" } as never }),
      ],
    })
    const store = new RouteRequestStore(storage, () => 1000)
    await store.load()
    expect(store.snapshot()).toHaveLength(1)
    expect(store.snapshot()[0]?.sessionID).toBe("ses_ok")
  })

  it("drops a sessionID beyond the 128-character bound", async () => {
    const storage = new FakeRouteRequestsStorage({
      version: ROUTE_REQUESTS_VERSION,
      records: [
        record({ sessionID: "x".repeat(MAX_SESSION_ID_LENGTH + 1) }),
        record({ sessionID: "x".repeat(MAX_SESSION_ID_LENGTH) }),
      ],
    })
    const store = new RouteRequestStore(storage, () => 1000)
    await store.load()
    expect(store.snapshot()).toHaveLength(1)
    expect(store.snapshot()[0]?.sessionID).toHaveLength(MAX_SESSION_ID_LENGTH)
  })

  it("keeps the most recently updated record for a duplicated session", async () => {
    const storage = new FakeRouteRequestsStorage({
      version: ROUTE_REQUESTS_VERSION,
      records: [
        record({ sessionID: "ses_1", route: QUICK, updatedAt: 1000 }),
        record({ sessionID: "ses_1", route: TIER, updatedAt: 2000 }),
        record({ sessionID: "ses_1", route: ADVANCED, updatedAt: 500 }),
      ],
    })
    const store = new RouteRequestStore(storage, () => 1000)
    await store.load()
    expect(store.snapshot()).toEqual([record({ sessionID: "ses_1", route: TIER, updatedAt: 2000 })])
  })

  it("keeps the first record when duplicate timestamps tie", async () => {
    const storage = new FakeRouteRequestsStorage({
      version: ROUTE_REQUESTS_VERSION,
      records: [
        record({ sessionID: "ses_1", route: QUICK, updatedAt: 1000 }),
        record({ sessionID: "ses_1", route: ADVANCED, updatedAt: 1000 }),
      ],
    })
    const store = new RouteRequestStore(storage, () => 1000)
    await store.load()
    expect(store.get("ses_1")).toEqual(QUICK)
  })

  it("yields an empty store when the read fails", async () => {
    const store = new RouteRequestStore(
      new FakeRouteRequestsStorage(undefined, false, true),
      () => 1000,
    )
    await store.load()
    expect(store.snapshot()).toEqual([])
  })

  it("caps the record set, keeping the most recently updated", async () => {
    let now = 0
    const storage = new FakeRouteRequestsStorage(undefined)
    const store = new RouteRequestStore(storage, () => ++now)
    for (let index = 0; index < MAX_ROUTE_REQUEST_RECORDS + 10; index++) {
      await store.set(`ses_${String(index)}`, TIER)
    }
    const persisted = parseRouteRequestsPayload(stored(storage))
    expect(persisted).toHaveLength(MAX_ROUTE_REQUEST_RECORDS)
    // The first ten requests (stamped earliest) are the evicted ones.
    expect(persisted.some((entry) => entry.sessionID === "ses_0")).toBe(false)
    expect(persisted.some((entry) => entry.sessionID === "ses_9")).toBe(false)
    expect(persisted.some((entry) => entry.sessionID === "ses_10")).toBe(true)
  })

  it("junk records before valid ones do not consume the read cap", async () => {
    const records = Array.from({ length: MAX_ROUTE_REQUEST_RECORDS }, (_, index) =>
      record({ sessionID: `ses_${String(index)}`, updatedAt: index }),
    )
    const storage = new FakeRouteRequestsStorage({
      version: ROUTE_REQUESTS_VERSION,
      records: [null, {}, ...records],
    })
    const store = new RouteRequestStore(storage, () => 1000)
    await store.load()
    expect(store.snapshot()).toHaveLength(MAX_ROUTE_REQUEST_RECORDS)
    expect(store.get("ses_0")).toEqual(TIER)
    expect(store.get(`ses_${String(MAX_ROUTE_REQUEST_RECORDS - 1)}`)).toEqual(TIER)
  })

  it("rejects malformed writes without touching memory", async () => {
    const storage = new FakeRouteRequestsStorage(undefined)
    const store = new RouteRequestStore(storage, () => 1000)
    await store.set("ses_1", QUICK)
    const before = store.snapshot()
    await expect(store.set("", QUICK)).rejects.toThrow("sessionID")
    await expect(store.set("x".repeat(MAX_SESSION_ID_LENGTH + 1), QUICK)).rejects.toThrow(
      "sessionID",
    )
    await expect(store.set("ses_1", { kind: "set", id: "Bad Id" } as never)).rejects.toThrow(
      "route must be a tier or model-set reference",
    )
    await expect(store.set("ses_1", { kind: "bogus" } as never)).rejects.toThrow(
      "route must be a tier or model-set reference",
    )
    expect(store.snapshot()).toEqual(before)
    expect(stored(storage)).toMatchObject({ version: ROUTE_REQUESTS_VERSION })
  })

  it("propagates write failures and leaves memory unchanged", async () => {
    const storage = new FakeRouteRequestsStorage(undefined)
    const store = new RouteRequestStore(storage, () => 1000)
    await store.set("ses_1", QUICK)
    const before = store.snapshot()
    storage.failWrite = true
    await expect(store.set("ses_1", TIER)).rejects.toThrow("write failed")
    await expect(store.set("ses_1", null)).rejects.toThrow("write failed")
    expect(store.snapshot()).toEqual(before)
  })

  it("stamps updatedAt from the injected clock", async () => {
    let now = 5000
    const storage = new FakeRouteRequestsStorage(undefined)
    const store = new RouteRequestStore(storage, () => now)
    await store.set("ses_1", QUICK)
    now = 6000
    await store.set("ses_1", ADVANCED)
    const persisted = parseRouteRequestsPayload(stored(storage))
    expect(persisted).toEqual([{ sessionID: "ses_1", route: ADVANCED, updatedAt: 6000 }])
  })

  it("flush resolves only after a queued write has committed", async () => {
    const writing = gate()
    const releaseWrite = gate()
    let data: unknown
    const store = new RouteRequestStore(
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
    expect(store.get("ses_a")).toBeNull()
    expect(data).toBeUndefined()
    const flushing = store.flush()
    releaseWrite.release()
    await flushing
    expect(store.get("ses_a")).toEqual(QUICK)
    expect(data).toMatchObject({ version: ROUTE_REQUESTS_VERSION })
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

describe("route-request store concurrency", () => {
  it("retains simultaneous sets for different sessions across reload", async () => {
    let data: unknown
    const storage = {
      read: () => Promise.resolve(data),
      write: (payload: RouteRequestsPayload) => {
        data = payload
        return Promise.resolve()
      },
    }
    const store = new RouteRequestStore(storage, () => 1000)
    await Promise.all([store.set("ses_a", QUICK), store.set("ses_b", ADVANCED)])
    expect(store.get("ses_a")).toEqual(QUICK)
    expect(store.get("ses_b")).toEqual(ADVANCED)
    const reloaded = new RouteRequestStore(storage, () => 1000)
    await reloaded.load()
    expect(reloaded.snapshot()).toEqual(store.snapshot())
  })

  it("retains a set route alongside a tier route across reload", async () => {
    let data: unknown
    const storage = {
      read: () => Promise.resolve(data),
      write: (payload: RouteRequestsPayload) => {
        data = payload
        return Promise.resolve()
      },
    }
    const store = new RouteRequestStore(storage, () => 1000)
    await Promise.all([store.set("ses_a", SET), store.set("ses_b", ADVANCED)])
    const reloaded = new RouteRequestStore(storage, () => 1000)
    await reloaded.load()
    expect(reloaded.get("ses_a")).toEqual(SET)
    expect(reloaded.get("ses_b")).toEqual(ADVANCED)
  })

  it("does not resurrect a removed session during a concurrent set", async () => {
    let data: unknown
    const store = new RouteRequestStore(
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
    await Promise.all([store.set("ses_a", null), store.set("ses_b", ADVANCED)])
    expect(store.get("ses_a")).toBeNull()
    expect(store.get("ses_b")).toEqual(ADVANCED)
    await store.load()
    expect(store.get("ses_a")).toBeNull()
    expect(store.get("ses_b")).toEqual(ADVANCED)
  })

  it("finishes an earlier load before computing a queued mutation", async () => {
    const reading = gate()
    const releaseRead = gate()
    const initial = {
      version: ROUTE_REQUESTS_VERSION,
      records: [{ sessionID: "ses_old", route: QUICK, updatedAt: 500 }],
    }
    let data: unknown = initial
    const store = new RouteRequestStore(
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
    expect(data).toEqual({ version: ROUTE_REQUESTS_VERSION, records: store.snapshot() })
  })

  it("does not let a later load read before an in-flight write commits", async () => {
    const writing = gate()
    const releaseWrite = gate()
    let data: unknown
    const store = new RouteRequestStore(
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
    expect(store.get("ses_a")).toBeNull()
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
    const store = new RouteRequestStore(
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
    expect(store.get("ses_failed")).toBeNull()
    expect(store.get("ses_ok")).toEqual(ADVANCED)
    expect(data).toEqual({ version: ROUTE_REQUESTS_VERSION, records: store.snapshot() })
  })
})
