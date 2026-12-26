/**
 * Bounded per-session route-request store. Keeps the most recently updated
 * records (bounded, least-recently-updated evicted) and persists on every
 * change. As everywhere else in `state/`, memory is only advanced after a
 * successful write, so memory and disk never diverge; write failures
 * propagate to the caller — the wiring layer's fail-open wrapper decides how
 * to degrade (ADP-031).
 */
import { isRouteRef } from "../../routing/tier-policy/types.js"
import { parseRouteRequestsPayload, isValidSessionID } from "./parse.js"
import {
  MAX_ROUTE_REQUEST_RECORDS,
  MAX_SESSION_ID_LENGTH,
  ROUTE_REQUESTS_VERSION,
} from "./types.js"
import type { RouteRef } from "../../routing/tier-policy/types.js"
import type { RouteRequestRecord, RouteRequestsPayload, RouteRequestsStorage } from "./types.js"

export class RouteRequestStore {
  #records: RouteRequestRecord[] = []
  #queue: Promise<void> = Promise.resolve()

  constructor(
    private readonly storage: RouteRequestsStorage,
    private readonly clock: () => number,
  ) {}

  /** Rebuild from storage (restart behavior). A read failure yields an empty store. */
  load(): Promise<void> {
    return this.#serialize(() => this.#load())
  }

  async #load(): Promise<void> {
    let raw: unknown
    try {
      raw = await this.storage.read()
    } catch {
      this.#records = []
      return
    }
    this.#records = parseRouteRequestsPayload(raw)
  }

  /** All retained records. */
  snapshot(): readonly RouteRequestRecord[] {
    return this.#records
  }

  /** The session's request, or `null` when it follows the routing ladder. */
  get(sessionID: string): RouteRef | null {
    return this.#records.find((record) => record.sessionID === sessionID)?.route ?? null
  }

  /**
   * Set (or with `null`, remove) one session's request. The bound keeps the
   * most recently updated records — requests for long-gone sessions matter
   * less than the ones being actively steered.
   */
  async set(sessionID: string, route: RouteRef | null): Promise<void> {
    // Defensive re-validation at the persistence boundary: the tool and the
    // RPC handler validate first; these guards keep malformed in-process
    // callers from persisting junk.
    if (!isValidSessionID(sessionID)) {
      throw new Error(
        `sessionID must be a non-empty string of at most ${String(MAX_SESSION_ID_LENGTH)} characters`,
      )
    }
    if (route !== null && !isRouteRef(route)) {
      throw new Error("route must be a tier or model-set reference, or null")
    }
    return this.#serialize(() => this.#set(sessionID, route))
  }

  async #set(sessionID: string, route: RouteRef | null): Promise<void> {
    const updatedAt = this.clock()
    const kept = this.#records.filter((record) => record.sessionID !== sessionID)
    const next =
      route === null
        ? kept
        : bound([...kept, { sessionID, route, updatedAt }], MAX_ROUTE_REQUEST_RECORDS)
    // Persist BEFORE committing memory: a write failure must leave memory
    // and disk consistent (the caller decides how to fail open).
    const payload: RouteRequestsPayload = { version: ROUTE_REQUESTS_VERSION, records: next }
    await this.storage.write(payload)
    this.#records = next
  }

  /**
   * Resolve only after every operation queued before this call has committed.
   * Control-surface writes are awaited by their callers, but readers still
   * flush first so a write queued through the storage seam is observed
   * deterministically (the host may serve RPC and routing from two plugin
   * instances).
   */
  flush(): Promise<void> {
    return this.#serialize(() => Promise.resolve())
  }

  // Reloads share the mutation queue so stale reads cannot overwrite commits.
  // Recover only the queue tail: the failed operation still rejects its caller.
  #serialize(operation: () => Promise<void>): Promise<void> {
    const run = this.#queue.then(operation)
    this.#queue = run.catch(() => undefined)
    return run
  }
}

/** Keep the newest records when over the cap. */
function bound(records: RouteRequestRecord[], max: number): RouteRequestRecord[] {
  if (records.length <= max) return records
  return [...records].sort((left, right) => right.updatedAt - left.updatedAt).slice(0, max)
}
