// covers: ["ADP-013", "ADP-056"]
// Regression (live daemon): OpenCode loads the plugin once per location and
// invokes every instance's prompt hook for the same host prompt. Five
// identical `apply` switches and receipts landed on one session for one turn
// (`switching to the same model multiple times...`). The prompt-message claim
// elects one admitting instance; the shared admission marker keeps the other
// instances' event pumps from routing the same unit again.
import { describe, expect, it } from "vitest"

import { parseReceiptsPayload } from "@coool/adaptive-core/state/receipts/index"
import { SETTINGS_KEY } from "@coool/adaptive-core/state/settings/types"

import { processLedger } from "../../src/adapters/opencode/process-ledger.js"
import { wireRef } from "../adapters/opencode/helpers.js"
import {
  FakeSupervisorSession,
  activeStorage,
  makeSupervisor,
  seed,
  settingsJSON,
  storedReceipts,
} from "./helpers.js"

function instances(count: number, mode: "active" | "observe" = "active") {
  const holder = {}
  const storage = activeStorage()
  if (mode === "observe") {
    seed(
      storage,
      SETTINGS_KEY,
      settingsJSON("observe", { standard: [wireRef("prov", "a"), wireRef("prov", "b")] }),
    )
  }
  const sessions = Array.from({ length: count }, () => new FakeSupervisorSession())
  const supervisors = sessions.map((session) =>
    makeSupervisor({ storage, session, ledger: processLedger(holder) }),
  )
  return { storage, sessions, supervisors, holder }
}

describe("duplicate plugin instances admit one prompt once", () => {
  it("switches and records once when every instance hears the same prompt hook", async () => {
    const { storage, sessions, supervisors } = instances(5)
    await Promise.all(supervisors.map((supervisor) => supervisor.settings()))

    const prompt = { kind: "prompt", sessionID: "s1", messageID: "msg_1" } as const
    await Promise.all(supervisors.map((supervisor) => supervisor.handleReport(prompt)))
    const started = { kind: "execution-started", sessionID: "s1", at: 10 } as const
    await Promise.all(supervisors.map((supervisor) => supervisor.handleReport(started)))

    const switches = sessions.flatMap((session) =>
      session.log.filter((e) => e.startsWith("switch:")),
    )
    expect(switches).toEqual(["switch:s1:prov/a"])
    const receipts = parseReceiptsPayload(storedReceipts(storage))
    expect(receipts).toHaveLength(1)
    expect(receipts[0]).toMatchObject({
      unitID: "s1#1",
      decision: { kind: "apply", model: { providerID: "prov", id: "a" } },
    })
  })

  it("routes an execution-started unit once when every instance pumps the event", async () => {
    const { storage, sessions, supervisors } = instances(5)
    await Promise.all(supervisors.map((supervisor) => supervisor.settings()))
    // Slash commands and shell runs skip the prompt hook: five instances hear
    // the same execution-started event with no shared prompt admission.
    const started = { kind: "execution-started", sessionID: "s1", at: 10 } as const
    await Promise.all(supervisors.map((supervisor) => supervisor.handleReport(started)))

    const switches = sessions.flatMap((session) =>
      session.log.filter((entry) => entry.startsWith("switch:")),
    )
    expect(switches).toEqual(["switch:s1:prov/a"])
    expect(parseReceiptsPayload(storedReceipts(storage))).toHaveLength(1)
  })

  it("skips the other instances' event-pump routing for an observe admission", async () => {
    const { storage, sessions, supervisors } = instances(5, "observe")
    await Promise.all(supervisors.map((supervisor) => supervisor.settings()))

    const prompt = { kind: "prompt", sessionID: "s1", messageID: "msg_2" } as const
    await Promise.all(supervisors.map((supervisor) => supervisor.handleReport(prompt)))
    const started = { kind: "execution-started", sessionID: "s1", at: 10 } as const
    await Promise.all(supervisors.map((supervisor) => supervisor.handleReport(started)))

    expect(sessions.flatMap((session) => session.log)).toEqual([])
    const receipts = parseReceiptsPayload(storedReceipts(storage))
    expect(receipts).toHaveLength(1)
    expect(receipts[0]).toMatchObject({
      unitID: "s1#1",
      decision: { kind: "observe-only" },
    })
  })

  it("carries another instance's continuation admission without routing again", async () => {
    const { sessions, supervisors, holder } = instances(2)
    await Promise.all(supervisors.map((supervisor) => supervisor.settings()))
    // A third view publishes an owned continuation before the host prompt.
    processLedger(holder).noteContinuation(
      "s1",
      { route: { kind: "tier", tier: "standard" } },
      1000,
    )

    const prompt = { kind: "prompt", sessionID: "s1", messageID: "msg_3" } as const
    for (const supervisor of supervisors) await supervisor.handleReport(prompt)
    const started = { kind: "execution-started", sessionID: "s1", at: 10 } as const
    await Promise.all(supervisors.map((supervisor) => supervisor.handleReport(started)))

    expect(sessions.flatMap((session) => session.log)).toEqual([])
  })
})
