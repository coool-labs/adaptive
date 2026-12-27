/**
 * Phone notifications for parked work (ADP-069). While a session is parked no
 * turn finishes, so the host's own "session finished" push never fires: the
 * phone shows work that silently stopped. One notification per session says
 * why it waits and when it resumes, and is cleared when the wait ends. The
 * same id replaces the phone's copy, so repeated parks never stack.
 *
 * Structural push surface only; `send` does nothing when no phone is paired,
 * so this port is never load-bearing.
 */
import { waitingLabel } from "@coool/adaptive-core/flow/waiting"

const PHONE_ID_PREFIX = "adaptive:"

/** The notification id for a session's parked-work note. */
export function phoneId(sessionID: string): string {
  return `${PHONE_ID_PREFIX}${sessionID}`
}

export interface PushDomain {
  send(input: {
    readonly id: string
    readonly sessionID: string
    readonly title: string
    readonly body: string
    readonly attention?: boolean
  }): Promise<void>
  clear(ids: readonly string[]): Promise<void>
}

/** The supervisor's parking notifications, implemented over the host push. */
export interface PhoneNotifications {
  waiting(input: {
    readonly sessionID: string
    readonly resumeAt: number | undefined
  }): Promise<void>
  settled(sessionID: string): Promise<void>
}

/**
 * Feature-detect the push domain. The plugin's supported floor predates it and
 * some hosts omit `experimental` entirely, so neither the container nor the
 * domain is assumed present.
 */
export function pushDomain(host: {
  readonly experimental?: { readonly push?: PushDomain | undefined } | undefined
}): PushDomain | undefined {
  return host.experimental?.push
}

export function phoneNotifications(push: PushDomain, now: () => number): PhoneNotifications {
  // Calls for one session are serialized: the clear that ends a wait must never
  // overtake the notification that started it when a take-over lands while the
  // send is still in flight (or the stale note would outlive the wait).
  const chains = new Map<string, Promise<void>>()
  const serialize = (sessionID: string, op: () => Promise<void>): Promise<void> => {
    const previous = chains.get(sessionID) ?? Promise.resolve()
    // Run the next operation even after a failed one: a send that could not be
    // delivered must not also block the clear behind it.
    const next = previous.then(op, op)
    chains.set(sessionID, next)
    const done = (): void => {
      if (chains.get(sessionID) === next) chains.delete(sessionID)
    }
    next.then(done, done)
    return next
  }
  return {
    waiting: ({ sessionID, resumeAt }) =>
      serialize(sessionID, () =>
        push.send({
          id: phoneId(sessionID),
          sessionID,
          title: "Adaptive paused this session",
          body: `${waitingLabel(resumeAt ?? null, now())}. Nothing was lost — it continues on its own.`,
          // Work stopped for a reason the user can act on (quota, outage).
          attention: true,
        }),
      ),
    settled: (sessionID) => serialize(sessionID, () => push.clear([phoneId(sessionID)])),
  }
}
