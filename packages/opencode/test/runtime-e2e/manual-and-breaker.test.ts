// covers: ["ADP-001", "ADP-007", "ADP-019", "ADP-028", "ADP-069", "ADP-074"]
/**
 * Runtime E2E on a real OpenCode host: manual selection wins (ADP-028),
 * single-failure counting toward the circuit breaker (ADP-019), and same-set
 * recovery across model-only vs provider-scoped quota failures.
 *
 * Manual selection is driven through the real host surface the same way the
 * plugin's own session ops drive it: `client.session.switchModel` — verified
 * to fire `session.model.selected` for manual AND plugin switches
 * (src/adapters/opencode/session-ops.ts), so a switch issued from outside the
 * plugin attributes to the user and arms manual-selection suppression.
 */
import { afterAll, describe, expect, it } from "vitest"

import { rpc, scenarioScript, startHost, type StartedHost } from "./helpers.js"
import { configureSets, MODEL_A, MODEL_B, pinSession, setOf } from "./sets.js"
import type { Receipt } from "@coool/adaptive-core/state/receipts/types"
import type {
  FakeProviderBehavior,
  FakeProviderScript,
} from "@coool/adaptive-testkit/fake-provider/scenarios"

const hosts: StartedHost[] = []

afterAll(async () => {
  for (const host of [...hosts].reverse()) await host.close()
})

const receipts = async (host: StartedHost): Promise<Receipt[]> =>
  (await rpc(host).receipts.list()) as Receipt[]

const settle = async (ms = 500): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

/** Poll the receipt list until `predicate` holds or the deadline passes. */
const pollReceipts = async (
  host: StartedHost,
  predicate: (list: Receipt[]) => boolean,
  deadlineMs: number,
): Promise<Receipt[]> => {
  const deadline = Date.now() + deadlineMs
  for (;;) {
    const list = await receipts(host)
    if (predicate(list)) return list
    if (Date.now() > deadline) return list
    await settle(500)
  }
}

interface StatusSnapshot {
  mode: string
  parked: number
  sets: { id: string; resources: { breaker: string }[] }[]
}

const status = async (host: StartedHost): Promise<StatusSnapshot> =>
  (await rpc(host).status.get()) as StatusSnapshot

const stop = async (host: StartedHost, sessionID: string): Promise<void> => {
  try {
    await host.client.session.interrupt({ sessionID })
  } catch {
    // session already idle
  }
}

const reply = (text: string): FakeProviderScript => ({
  behaviors: [
    {
      body: JSON.stringify({
        id: "chatcmpl-fake",
        object: "chat.completion",
        created: 1_700_000_000,
        model: "fake-model",
        choices: [
          { index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    },
  ],
})

/** The model id a provider call carried (parsed from its request body). */
const callModel = (call: { body: string }): string => {
  try {
    return (JSON.parse(call.body) as { model?: string }).model ?? "?"
  } catch {
    return "?"
  }
}

const models = {
  "fake-model": { name: "Fake Model" },
  "fake-model-2": { name: "Fake Model 2" },
  "fake-model-3": { name: "Fake Model 3" },
}

describe("runtime e2e: manual selection, breaker counting and quota recovery", () => {
  it(
    "defers admission with manual-selection after an external model switch and re-enables on a session pin or mode change",
    { timeout: 180_000 },
    async () => {
      const host = await startHost({ models })
      hosts.push(host)
      await configureSets(
        host,
        [setOf("standard", "Standard", [MODEL_A]), setOf("alt", "Alt", [MODEL_B])],
        { defaultSetId: "standard" },
      )
      // Per-model queues: fake-model serves titles and re-enabled turns,
      // fake-model-2 serves the user's picked session.
      host.provider.setModelScripts({
        "fake-model": { behaviors: scenarioScript("success").behaviors },
        "fake-model-2": { behaviors: reply("user pick").behaviors },
      })

      // The user picks a model on the session from OUTSIDE the plugin: the
      // same host session API the TUI uses. The resulting
      // `session.model.selected` attributes to the user (no pending
      // own-switch note), arming manual-selection suppression.
      const session = await host.client.session.create()
      await host.client.session.switchModel({
        sessionID: session.id,
        model: { providerID: "fake", id: "fake-model-2" },
      })
      // The selection event reaches the plugin through the async event pump;
      // give it time to land before the admission that must observe it.
      await settle(2_000)

      const pickedCalls = host.provider.calls.filter(
        (call) => callModel(call) === "fake-model-2",
      ).length
      const run = await host.run({ text: "on the user's pick", sessionID: session.id })

      // The next prompt admission defers with detail "manual-selection".
      const list = await pollReceipts(
        host,
        (all) =>
          all.some(
            (r) =>
              r.sessionID === session.id &&
              r.decision.kind === "defer" &&
              r.decision.reason === "routing-defer" &&
              r.decision.detail === "manual-selection",
          ),
        30_000,
      )
      expect(
        list.some(
          (r) =>
            r.sessionID === session.id &&
            r.decision.kind === "defer" &&
            r.decision.reason === "routing-defer" &&
            r.decision.detail === "manual-selection",
        ),
      ).toBe(true)

      // The user's model is used: Adaptive applied nothing for this session,
      // and the turn executed on fake-model-2.
      expect(list.some((r) => r.sessionID === session.id && r.decision.kind === "apply")).toBe(
        false,
      )
      const afterPick = host.provider.calls.filter(
        (call) => callModel(call) === "fake-model-2",
      ).length
      expect(afterPick).toBeGreaterThan(pickedCalls)
      await stop(host, run.sessionID)

      // A session pin is the user steering Adaptive back (ADP-028):
      // suppression lifts and the next admission routes the standard set.
      await pinSession(host, session.id, { kind: "set", setId: "standard" })
      const steered = await host.run({ text: "route again", sessionID: session.id })
      const steeredList = await pollReceipts(
        host,
        (all) =>
          all.some(
            (r) =>
              r.sessionID === session.id &&
              r.decision.kind === "apply" &&
              r.decision.model.id === "fake-model",
          ),
        30_000,
      )
      const applied = steeredList.find(
        (r) =>
          r.sessionID === session.id &&
          r.decision.kind === "apply" &&
          r.decision.model.id === "fake-model",
      )
      expect(applied).toBeDefined()
      if (applied?.decision.kind === "apply") expect(applied.decision.reason).toBe("preferred")
      expect(steered).toBeDefined()
      await stop(host, session.id)

      // A session-mode change is the user steering Adaptive explicitly too.
      const second = await host.client.session.create()
      await host.client.session.switchModel({
        sessionID: second.id,
        model: { providerID: "fake", id: "fake-model-2" },
      })
      await settle(2_000)
      const suppressed = await host.run({ text: "still picked", sessionID: second.id })
      const suppressedList = await pollReceipts(
        host,
        (all) =>
          all.some(
            (r) =>
              r.sessionID === second.id &&
              r.decision.kind === "defer" &&
              r.decision.reason === "routing-defer" &&
              r.decision.detail === "manual-selection",
          ),
        30_000,
      )
      expect(
        suppressedList.some(
          (r) =>
            r.sessionID === second.id &&
            r.decision.kind === "defer" &&
            r.decision.reason === "routing-defer" &&
            r.decision.detail === "manual-selection",
        ),
      ).toBe(true)
      const modeChange = (await rpc(host).sessionMode.set(second.id, "active")) as {
        ok: boolean
      }
      expect(modeChange.ok).toBe(true)
      await host.run({ text: "mode change re-enables", sessionID: second.id })
      const reEnabled = await pollReceipts(
        host,
        (all) =>
          all.some(
            (r) =>
              r.sessionID === second.id &&
              r.decision.kind === "apply" &&
              r.decision.model.id === "fake-model",
          ),
        30_000,
      )
      expect(
        reEnabled.some(
          (r) =>
            r.sessionID === second.id &&
            r.decision.kind === "apply" &&
            r.decision.model.id === "fake-model",
        ),
      ).toBe(true)
      await stop(host, suppressed.sessionID)
    },
  )

  it(
    "counts one failed attempt once toward the breaker: the breaker opens only at the threshold-th countable attempt",
    { timeout: 180_000 },
    async () => {
      // Default breaker threshold is 5 consecutive countable failures
      // (DEFAULT_BREAKER_CONFIG.failureThreshold). Countable here is outage
      // (503): context-overflow/content-policy evidence is request-level and
      // deliberately never breaker-counted.
      const outageFast: FakeProviderBehavior = {
        ...scenarioScript("outage").behaviors[0],
        headers: { "retry-after": "1" },
      }
      const host = await startHost({ models })
      hosts.push(host)
      await configureSets(host, [setOf("standard", "Standard", [MODEL_A, MODEL_B])], {
        defaultSetId: "standard",
      })
      host.provider.setModelScripts({
        "fake-model": { behaviors: scenarioScript("success").behaviors },
        "fake-model-2": { behaviors: scenarioScript("success").behaviors },
      })

      const breaker = (snap: StatusSnapshot): string =>
        snap.sets.find((set) => set.id === "standard")?.resources[0]?.breaker ?? "closed"

      // One session for every turn: the fresh-session title is consumed by
      // the warmup turn, so no auxiliary title call can pollute the count.
      const session = await host.client.session.create()
      await host.run({ text: "warmup turn", sessionID: session.id })
      const warmList = await pollReceipts(
        host,
        (all) =>
          all.some(
            (r) =>
              r.sessionID === session.id &&
              r.decision.kind === "apply" &&
              r.outcome?.status === "succeeded",
          ),
        60_000,
      )
      expect(
        warmList.some(
          (r) =>
            r.sessionID === session.id &&
            r.decision.kind === "apply" &&
            r.outcome?.status === "succeeded",
        ),
      ).toBe(true)

      // Every main call on the preferred resource now fails with a definitive
      // outage; the set sibling stays healthy for the owned recovery.
      host.provider.setModelScripts({
        "fake-model": { behaviors: [outageFast] },
        "fake-model-2": { behaviors: scenarioScript("success").behaviors },
      })

      // The host natively retries a 503 (v2 caps retries with a ~1s
      // Retry-After honored), so one user turn carries several attempts —
      // each must count ONCE (the ADP-019 dedup across the http-response
      // signal, the retry hook, and the terminal). Drive one failing turn
      // and sample (outage attempts, breaker state) concurrently: the
      // breaker must first read open only at the 5th attempt. Double
      // counting trips it at attempt 3.
      const samples: { attempts: number; breaker: string }[] = []
      const promptPromise = host.client.session
        .prompt({ sessionID: session.id, text: "tripping turn" })
        .catch(() => undefined)
      const samplingDeadline = Date.now() + 90_000
      for (;;) {
        const snap = await status(host)
        const attempts =
          // The warmup turn consumed exactly two fake-model calls (the
          // session's title and its main completion) before the outage
          // queue was installed; the difference is the outage attempts.
          host.provider.calls.filter((call) => callModel(call) === "fake-model").length - 2
        samples.push({ attempts, breaker: breaker(snap) })
        if (breaker(snap) === "open" || attempts > 8 || Date.now() > samplingDeadline) break
        await settle(250)
      }
      await promptPromise
      await host.client.session.wait({ sessionID: session.id }).catch(() => undefined)
      await stop(host, session.id)
      const firstOpen = samples.findIndex((sample) => sample.breaker === "open")
      expect(firstOpen).toBeGreaterThan(-1)
      expect(samples[firstOpen]?.attempts).toBeGreaterThanOrEqual(5)
    },
  )

  it(
    "steering an in-flight turn preserves its model and completes the steering work, then applies the new pin at the next episode",
    { timeout: 180_000 },
    async () => {
      const host = await startHost({ models })
      hosts.push(host)
      await configureSets(
        host,
        [setOf("standard", "Standard", [MODEL_A]), setOf("alt", "Alt", [MODEL_B])],
        { defaultSetId: "standard" },
      )
      host.provider.setModelScripts({
        "fake-model": { behaviors: reply("warmup").behaviors },
        "fake-model-2": { behaviors: reply("next episode").behaviors },
      })
      const session = await host.run({ text: "warm up a titled session" })
      host.provider.setModelScripts({
        "fake-model": {
          behaviors: [{ ...reply("initial work").behaviors[0], delayMs: 4_000 }],
        },
        "fake-model-2": { behaviors: reply("next episode").behaviors },
      })
      const before = host.provider.requestCount()
      await host.client.session.prompt({
        sessionID: session.sessionID,
        text: "original in-flight work",
      })
      const deadline = Date.now() + 30_000
      while (host.provider.requestCount() === before && Date.now() < deadline) await settle(50)
      expect(host.provider.requestCount()).toBeGreaterThan(before)
      const prior = (await receipts(host)).filter((r) => r.sessionID === session.sessionID).length
      await pinSession(host, session.sessionID, { kind: "set", setId: "alt" })
      await host.client.session.prompt({
        sessionID: session.sessionID,
        text: "steering-marker: finish this too",
        delivery: "steer",
      })
      await host.client.session.wait({ sessionID: session.sessionID })
      const list = await pollReceipts(
        host,
        (all) =>
          all.some(
            (r) =>
              r.sessionID === session.sessionID && r.outcome?.status === "succeeded" && r.id > 1,
          ),
        30_000,
      )
      expect(list.filter((r) => r.sessionID === session.sessionID)).toHaveLength(prior)
      const calls = host.provider.calls.slice(before)
      expect(calls.every((call) => callModel(call) === "fake-model")).toBe(true)
      expect(calls.some((call) => call.body.includes("steering-marker"))).toBe(true)
      expect(
        list
          .filter((r) => r.sessionID === session.sessionID)
          .every((r) => r.outcome?.status === "succeeded"),
      ).toBe(true)
      // The session pin applies only at the next fresh boundary.
      await host.run({ text: "a new episode", sessionID: session.sessionID })
      const routed = await pollReceipts(
        host,
        (all) =>
          all.some(
            (r) =>
              r.sessionID === session.sessionID &&
              r.decision.kind === "apply" &&
              r.decision.model.id === "fake-model-2" &&
              r.decision.route?.id === "alt",
          ),
        30_000,
      )
      expect(
        routed.some(
          (r) =>
            r.sessionID === session.sessionID &&
            r.decision.kind === "apply" &&
            r.decision.model.id === "fake-model-2" &&
            r.decision.route?.id === "alt",
        ),
      ).toBe(true)
    },
  )

  it(
    "continues through two exhausted models to the third without another user prompt",
    { timeout: 180_000 },
    async () => {
      const host = await startHost({ models })
      hosts.push(host)
      await configureSets(
        host,
        [
          setOf("standard", "Standard", [
            MODEL_A,
            MODEL_B,
            { providerID: "fake", id: "fake-model-3" },
          ]),
        ],
        { defaultSetId: "standard" },
      )
      const exhausted: FakeProviderScript = {
        behaviors: [
          {
            status: 400,
            body: JSON.stringify({
              error: { message: "Model quota exhausted", type: "quota_error" },
            }),
          },
        ],
      }
      host.provider.setModelScripts({
        "fake-model": exhausted,
        "fake-model-2": exhausted,
        "fake-model-3": reply("third model completed the task"),
      })
      const run = await host.run({ text: "original-task-marker: complete this once" })
      const list = await pollReceipts(
        host,
        (all) =>
          all.some(
            (r) =>
              r.sessionID === run.sessionID &&
              r.decision.kind === "apply" &&
              r.decision.model.id === "fake-model-3" &&
              r.outcome?.status === "succeeded",
          ),
        60_000,
      )
      const applied = list
        .filter((r) => r.sessionID === run.sessionID && r.decision.kind === "apply")
        .sort((left, right) => left.id - right.id)
      expect(applied.map((r) => (r.decision.kind === "apply" ? r.decision.model.id : ""))).toEqual([
        "fake-model",
        "fake-model-2",
        "fake-model-3",
      ])
      expect(applied.map((r) => r.outcome?.status)).toEqual(["failed", "failed", "succeeded"])
      expect(
        host.provider.calls.some(
          (call) =>
            callModel(call) === "fake-model-3" &&
            JSON.stringify(call.body).includes("original-task-marker"),
        ),
      ).toBe(true)
      await stop(host, run.sessionID)
    },
  )

  it.each([
    {
      message: "Model quota exhausted",
      target: "fake-model",
      providerID: "fake",
      reason: "preferred",
    },
    {
      message: "You've hit your session limit · resets 6:10pm (Europe/Budapest)",
      target: "fake-model-3",
      providerID: "other",
      reason: "fallback",
    },
  ])(
    "a picked model that fails while deferred recovers with the correct quota scope: $message",
    { timeout: 180_000 },
    async ({ message, target, providerID, reason }) => {
      // A shared subscription limit must skip healthy-looking siblings on
      // the same provider; model-only quota must leave those siblings usable.
      const host = await startHost({ models, additionalProviderIDs: ["other"] })
      hosts.push(host)
      await configureSets(
        host,
        [
          setOf("standard", "Standard", [
            MODEL_A,
            MODEL_B,
            { providerID: "other", id: "fake-model-3" },
          ]),
        ],
        { defaultSetId: "standard" },
      )
      host.provider.setModelScripts({
        "fake-model": { behaviors: scenarioScript("success").behaviors },
        "fake-model-2": {
          behaviors: [
            { status: 400, body: JSON.stringify({ error: { message, type: "quota_error" } }) },
          ],
        },
        "fake-model-3": { behaviors: reply("recovered across providers").behaviors },
      })

      const session = await host.client.session.create()
      await host.client.session.switchModel({
        sessionID: session.id,
        model: { providerID: "fake", id: "fake-model-2" },
      })
      await settle(2_000)

      // A terminal subscription error, not a bare 429 (which means rate limiting).
      await host.run({ text: "on the user's pick", sessionID: session.id })
      const failedList = await pollReceipts(
        host,
        (all) =>
          all.some(
            (r) =>
              r.sessionID === session.id &&
              r.decision.kind === "defer" &&
              r.decision.reason === "routing-defer" &&
              r.decision.detail === "manual-selection" &&
              r.outcome?.status === "failed" &&
              r.outcome.category === "quota_exhausted",
          ),
        60_000,
      )
      expect(
        failedList.some(
          (r) =>
            r.sessionID === session.id &&
            r.decision.kind === "defer" &&
            r.decision.reason === "routing-defer" &&
            r.decision.detail === "manual-selection" &&
            r.outcome?.status === "failed" &&
            r.outcome.category === "quota_exhausted",
        ),
      ).toBe(true)

      // No second user prompt: the terminal failure must continue the same
      // work from durable session state on the first usable set model.
      const recoveredList = await pollReceipts(
        host,
        (all) =>
          all.some(
            (r) =>
              r.sessionID === session.id &&
              r.decision.kind === "apply" &&
              r.decision.model.id === target &&
              r.decision.model.providerID === providerID &&
              r.outcome?.status === "succeeded",
          ),
        60_000,
      )
      const applied = recoveredList.find(
        (r) =>
          r.sessionID === session.id &&
          r.decision.kind === "apply" &&
          r.decision.model.id === target &&
          r.decision.model.providerID === providerID,
      )
      expect(applied).toBeDefined()
      if (applied?.decision.kind === "apply") expect(applied.decision.reason).toBe(reason)
      await stop(host, session.id)
    },
  )
})
