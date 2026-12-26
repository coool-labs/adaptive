/**
 * Shared runtime fixtures for manual model sets (ADP-066/067/068): the fake
 * model inventory, a settings patch that installs a set, quota scripts, and
 * the polling helpers the set scenarios reuse.
 */
import { expect } from "vitest"

import type { FakeProviderScript } from "@coool/adaptive-testkit/fake-provider/scenarios"
import { CONTINUATION_PROMPT } from "@coool/adaptive-core/execution/index"
import type { RouteRef } from "@coool/adaptive-core/routing/tier-policy/types"
import type { Receipt } from "@coool/adaptive-core/state/receipts/types"
import type { StatusSnapshot } from "@coool/adaptive-core/status"

import { rpc, type StartedHost } from "./helpers.js"

export const MODELS = {
  "fake-model": { name: "Fake Model" },
  "fake-model-2": { name: "Fake Model 2" },
}

export interface ModelRefFixture {
  providerID: string
  id: string
}

export interface ModelSetFixture {
  id: string
  label: string
  resources: readonly ModelRefFixture[]
}

export const MODEL_A: ModelRefFixture = { providerID: "fake", id: "fake-model" }
export const MODEL_B: ModelRefFixture = { providerID: "fake", id: "fake-model-2" }

export const setOf = (
  id: string,
  label: string,
  resources: readonly ModelRefFixture[],
): ModelSetFixture => ({ id, label, resources })

export type ModeFixture = "active" | "observe" | "off"

export interface ConfigureOptions {
  mode?: ModeFixture
  tiers?: {
    quick?: readonly ModelRefFixture[]
    standard?: readonly ModelRefFixture[]
    advanced?: readonly ModelRefFixture[]
  }
}

/** Install settings (v2) carrying the given sets; standard defaults to MODEL_A. */
export async function configureSets(
  host: StartedHost,
  sets: readonly ModelSetFixture[] = [],
  options: ConfigureOptions = {},
): Promise<void> {
  const result = (await rpc(host).settings.set({
    version: 2,
    mode: options.mode ?? "active",
    tiers: {
      quick: options.tiers?.quick ?? [],
      standard: options.tiers?.standard ?? [MODEL_A],
      advanced: options.tiers?.advanced ?? [],
    },
    sets,
  })) as { ok: boolean; errors?: readonly string[] }
  expect(result.ok, JSON.stringify(result)).toBe(true)
}

/** Set (or clear) one session's sticky route request through the RPC surface. */
export async function routeSession(
  host: StartedHost,
  sessionID: string,
  route: RouteRef | null,
): Promise<void> {
  const result = (await rpc(host).routeRequest.set(sessionID, route)) as {
    ok: boolean
    errors?: readonly string[]
  }
  expect(result.ok, JSON.stringify(result)).toBe(true)
}

export const status = async (host: StartedHost): Promise<StatusSnapshot> =>
  (await rpc(host).status.get()) as StatusSnapshot

export const receipts = async (host: StartedHost): Promise<Receipt[]> =>
  (await rpc(host).receipts.list()) as Receipt[]

export const settle = async (ms: number): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

export const poll = async <T>(
  read: () => Promise<T>,
  predicate: (value: T) => boolean,
  deadlineMs: number,
): Promise<T> => {
  const deadline = Date.now() + deadlineMs
  for (;;) {
    const value = await read()
    if (predicate(value) || Date.now() > deadline) return value
    await settle(250)
  }
}

export const QUOTA_RESET_SECONDS = 4

export const exhausted: FakeProviderScript = {
  behaviors: [
    {
      status: 429,
      headers: { "retry-after": String(QUOTA_RESET_SECONDS) },
      body: JSON.stringify({
        error: { message: "You exceeded your current quota", type: "insufficient_quota" },
      }),
    },
  ],
}

export const reply = (text: string): FakeProviderScript => ({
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

/** Both fake models answer successfully. */
export const recovered = (text: string): Record<string, FakeProviderScript> => ({
  "fake-model": reply(text),
  "fake-model-2": reply(text),
})

export const callPrompt = (call: { body: string }): string => {
  try {
    const parsed = JSON.parse(call.body) as { messages?: { role?: string; content?: string }[] }
    const last = [...(parsed.messages ?? [])].reverse().find((m) => m.role === "user")
    return typeof last?.content === "string" ? last.content : ""
  } catch {
    return ""
  }
}

export const continuationCalls = (calls: readonly { body: string }[]): number =>
  calls.filter((call) => callPrompt(call) === CONTINUATION_PROMPT).length

export const succeededFor =
  (sessionID: string) =>
  (all: Receipt[]): boolean =>
    all.some(
      (receipt) =>
        receipt.sessionID === sessionID &&
        receipt.decision.kind === "apply" &&
        receipt.outcome?.status === "succeeded",
    )

export const appliedModel = (all: Receipt[], sessionID: string): ModelRefFixture | undefined => {
  for (const receipt of [...all].reverse()) {
    if (receipt.sessionID !== sessionID) continue
    if (receipt.decision.kind !== "apply") continue
    const { providerID, id } = receipt.decision.model
    return { providerID, id }
  }
  return undefined
}
