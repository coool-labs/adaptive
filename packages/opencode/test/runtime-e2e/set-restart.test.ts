// covers: ["ADP-024", "ADP-066", "ADP-067", "ADP-069", "ADP-072", "ADP-074"]
/**
 * Runtime E2E on a real OpenCode host: a session parked on a manual model set
 * survives a host restart. The restarted process has no event for the session;
 * only the persisted parked record (and the set's persisted route) brings the
 * work back, once, on the set's model.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"

import { CONTINUATION_PROMPT } from "@coool/adaptive-core/execution/index"

import { startHost, type StartedHost } from "./helpers.js"
import {
  MODEL_A,
  MODEL_B,
  MODELS,
  appliedModel,
  callPrompt,
  configureSets,
  continuationCalls,
  exhausted,
  poll,
  receipts,
  recovered,
  pinSession,
  setOf,
  status,
  succeededFor,
} from "./sets.js"

const hosts: StartedHost[] = []

afterAll(async () => {
  for (const host of [...hosts].reverse()) await host.close()
})

/** The chat-completion model a captured provider call asked for, if any. */
const modelOf = (call: { body: string }): string | undefined => {
  try {
    const parsed: unknown = JSON.parse(call.body)
    if (typeof parsed !== "object" || parsed === null || !("model" in parsed)) return undefined
    const value = (parsed as Record<string, unknown>)["model"]
    return typeof value === "string" ? value : undefined
  } catch {
    return undefined
  }
}

/** Install the sets, pin a fresh session to the manual set, exhaust it, and wait for the park. */
const parkOnSet = async (host: StartedHost): Promise<string> => {
  await configureSets(
    host,
    [setOf("standard", "Standard", [MODEL_B]), setOf("opus-only", "Opus only", [MODEL_A])],
    { defaultSetId: "standard" },
  )
  const session = await host.client.session.create()
  await pinSession(host, session.id, { kind: "set", setId: "opus-only" })
  host.provider.setModelScripts({ "fake-model": exhausted, "fake-model-2": exhausted })
  await host.client.session.prompt({ sessionID: session.id, text: "set-check: finish this" })
  await poll(
    () => status(host),
    (value) => value.waiting.some((entry) => entry.sessionID === session.id),
    60_000,
  )
  return session.id
}

describe("runtime e2e: a set parked across a restart resumes once", () => {
  it(
    "re-arms the set's parked work from persistence after a host restart",
    { timeout: 240_000 },
    async () => {
      const home = mkdtempSync(join(tmpdir(), "adaptive-e2e-home-"))
      const project = mkdtempSync(join(tmpdir(), "adaptive-e2e-proj-"))
      try {
        const first = await startHost({ models: MODELS, paths: { home, project } })
        hosts.push(first)
        const sessionID = await parkOnSet(first)
        await first.close()

        // The restarted process sees no event for this session: only the
        // persisted parked record (carrying the set route) can bring it back.
        const second = await startHost({ models: MODELS, paths: { home, project } })
        hosts.push(second)
        second.provider.setModelScripts(recovered("resumed after the host restart"))
        const after = await poll(() => receipts(second), succeededFor(sessionID), 60_000)
        expect(succeededFor(sessionID)(after), JSON.stringify(after)).toBe(true)

        expect(continuationCalls(second.provider.calls)).toBe(1)
        const continuations = second.provider.calls.filter(
          (call) => callPrompt(call) === CONTINUATION_PROMPT,
        )
        expect(continuations).toHaveLength(1)
        expect(continuations[0] === undefined ? undefined : modelOf(continuations[0])).toBe(
          MODEL_A.id,
        )
        expect(appliedModel(after, sessionID)).toEqual(MODEL_A)
        const snap = await status(second)
        expect(snap.waiting).toEqual([])
        expect(second.provider.calls.filter((call) => modelOf(call) === MODEL_B.id)).toHaveLength(0)
      } finally {
        rmSync(home, { recursive: true, force: true })
        rmSync(project, { recursive: true, force: true })
      }
    },
  )
})
