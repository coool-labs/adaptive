/**
 * Bounded per-session pin store. Keeps the most recently updated records,
 * persists before committing memory, and serializes all operations.
 */
import { isPin } from "../../routing/set-policy/types.js"
import type { Pin } from "../../routing/set-policy/types.js"
import { parseSessionPinsPayload, isValidSessionID } from "./parse.js"
import { MAX_SESSION_ID_LENGTH, MAX_SESSION_PIN_RECORDS, SESSION_PINS_VERSION } from "./types.js"
import type { SessionPinRecord, SessionPinsPayload, SessionPinsStorage } from "./types.js"

export class SessionPinStore {
  #records: SessionPinRecord[] = []
  #queue: Promise<void> = Promise.resolve()

  constructor(
    private readonly storage: SessionPinsStorage,
    private readonly clock: () => number,
  ) {}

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
    this.#records = parseSessionPinsPayload(raw)
  }

  snapshot(): readonly SessionPinRecord[] {
    return this.#records
  }

  /** The session's own pin, or `off` when it has none. */
  get(sessionID: string): Pin {
    return this.#records.find((record) => record.sessionID === sessionID)?.pin ?? { kind: "off" }
  }

  /** Set one session's pin; `off` removes the record so ancestors can apply. */
  async set(sessionID: string, pin: Pin): Promise<void> {
    if (!isValidSessionID(sessionID)) {
      throw new Error(
        `sessionID must be a non-empty string of at most ${String(MAX_SESSION_ID_LENGTH)} characters`,
      )
    }
    if (!isPin(pin)) throw new Error("pin must be off, a model pin, or a set pin")
    return this.#serialize(() => this.#set(sessionID, pin))
  }

  async #set(sessionID: string, pin: Pin): Promise<void> {
    const updatedAt = this.clock()
    const kept = this.#records.filter((record) => record.sessionID !== sessionID)
    const next =
      pin.kind === "off"
        ? kept
        : bound([...kept, { sessionID, pin, updatedAt }], MAX_SESSION_PIN_RECORDS)
    const payload: SessionPinsPayload = { version: SESSION_PINS_VERSION, records: next }
    await this.storage.write(payload)
    this.#records = next
  }

  flush(): Promise<void> {
    return this.#serialize(() => Promise.resolve())
  }

  #serialize(operation: () => Promise<void>): Promise<void> {
    const run = this.#queue.then(operation)
    this.#queue = run.catch(() => undefined)
    return run
  }
}

function bound(records: SessionPinRecord[], max: number): SessionPinRecord[] {
  if (records.length <= max) return records
  return [...records].sort((left, right) => right.updatedAt - left.updatedAt).slice(0, max)
}
