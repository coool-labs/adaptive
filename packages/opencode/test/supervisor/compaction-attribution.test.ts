// covers: ["ADP-007", "ADP-019", "ADP-025", "ADP-029"]
import { describe, expect, it } from "vitest"
import { CONTINUATION_PROMPT } from "@coool/adaptive-core/execution/index"
import { HEALTH_KEY, parseHealthPayload } from "@coool/adaptive-core/state/health/index"
import { parseParkedPayload } from "@coool/adaptive-core/state/parked-work/index"
import { parseReceiptsPayload } from "@coool/adaptive-core/state/receipts/index"
import {
  activeStorage,
  FakeSupervisorSession,
  flush,
  makeSupervisor,
  storedParked,
  storedReceipts,
} from "./helpers.js"
import type { KeyFailStorage } from "./helpers.js"
import type { Supervisor } from "../../src/supervisor/index.js"

/**
 * The field error the ChatGPT subscription emitted inside a 200 reply. The
 * host surfaces it as the session's execution failure even when the request
 * that failed was a compaction — which runs on its own model.
 */
const CHATGPT_LIMIT = {
  type: "provider.chatgpt-limit",
  message: "ChatGPT usage limit reached. Check ChatGPT Settings → Usage for details.",
  status: 200,
} as const

async function start(supervisor: Supervisor): Promise<void> {
  await supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
  await supervisor.handleReport({ kind: "execution-started", sessionID: "s1", at: 10 })
  await supervisor.handleReport({
    kind: "model-request",
    sessionID: "s1",
    model: { providerID: "prov", id: "a" },
    requestKind: "primary",
  })
}

async function compaction(supervisor: Supervisor, model: string): Promise<void> {
  await supervisor.handleReport({
    kind: "model-request",
    sessionID: "s1",
    model: { providerID: "prov", id: model },
    requestKind: "compaction",
  })
}

async function failed(supervisor: Supervisor, at = 20): Promise<void> {
  await supervisor.handleReport({
    kind: "execution-failed",
    sessionID: "s1",
    at,
    error: CHATGPT_LIMIT,
  })
}

function healthByModel(storage: KeyFailStorage): Map<string, string> {
  return new Map(
    parseHealthPayload(storage.data.get(HEALTH_KEY)).map((record) => [
      record.key.modelID ?? record.key.providerID,
      record.health,
    ]),
  )
}

describe("compaction failure attribution", () => {
  it("quarantines the compaction model, not the routed unit model", async () => {
    const session = new FakeSupervisorSession()
    const storage = activeStorage()
    const supervisor = makeSupervisor({ storage, session })
    await start(supervisor)
    await compaction(supervisor, "b")
    await failed(supervisor)
    await flush()

    const health = healthByModel(storage)
    expect(health.get("b")).toBe("quota_exhausted")
    // The routed model never ran the compaction; it must not be blamed.
    expect(health.get("a") ?? "healthy").toBe("healthy")
    expect(session.log).not.toContain("switch:s1:prov/b")
    expect(session.log).toContain(`prompt:s1:${CONTINUATION_PROMPT}`)
  })

  it("keeps the routed model across repeated compaction failures instead of parking the tier", async () => {
    const session = new FakeSupervisorSession()
    const storage = activeStorage()
    const supervisor = makeSupervisor({ storage, session })
    await start(supervisor)

    // Each round: the host compacts on the sibling, the compaction fails, the
    // routed unit's turn fails with the compaction's error, and the session
    // continues. Blaming the routed model would park the whole tier by round
    // two — the field symptom.
    for (let round = 0; round < 2; round += 1) {
      await compaction(supervisor, "b")
      await failed(supervisor, 20 + round * 10)
      await flush()
      await supervisor.handleReport({
        kind: "execution-started",
        sessionID: "s1",
        at: 30 + round * 10,
      })
      await supervisor.handleReport({
        kind: "model-request",
        sessionID: "s1",
        model: { providerID: "prov", id: "a" },
        requestKind: "primary",
      })
    }

    expect(parseParkedPayload(storedParked(storage))).toEqual([])
    const receipts = parseReceiptsPayload(storedReceipts(storage))
    expect(receipts.filter((receipt) => receipt.decision.kind === "park")).toEqual([])
    const lastApply = receipts.filter((receipt) => receipt.decision.kind === "apply").at(-1)
    expect(lastApply?.decision).toMatchObject({ kind: "apply", model: { id: "a" } })
  })

  it("still quarantines the routed model when the primary request itself failed", async () => {
    const session = new FakeSupervisorSession()
    const storage = activeStorage()
    const supervisor = makeSupervisor({ storage, session })
    await start(supervisor)
    await failed(supervisor)
    await flush()

    expect(healthByModel(storage).get("a")).toBe("quota_exhausted")
    expect(session.log).toContain("switch:s1:prov/b")
  })

  it("attributes an http response from the compaction request to its model", async () => {
    const session = new FakeSupervisorSession()
    const storage = activeStorage()
    const supervisor = makeSupervisor({ storage, session })
    await start(supervisor)
    await compaction(supervisor, "b")
    await supervisor.handleReport({ kind: "http-response", sessionID: "s1", status: 429 })
    await flush()

    const health = healthByModel(storage)
    expect(health.get("b")).toBe("rate_limited")
    expect(health.get("a") ?? "healthy").toBe("healthy")
  })
})
