/**
 * Shared runtime fixtures for model sets and pins (ADP-066/067/068/069):
 * the fake model inventory, settings patches that install sets, quota scripts,
 * and the polling helpers the set scenarios reuse.
 */
import { expect } from "vitest"

import type { FakeProviderScript } from "@coool/adaptive-testkit/fake-provider/scenarios"
import { CONTINUATION_PROMPT } from "@coool/adaptive-core/execution/index"
import type { Pin } from "@coool/adaptive-core/routing/set-policy/types"
import type { SettingsPatch, ModelSet } from "@coool/adaptive-core/state/settings/types"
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
  description: string
  models: readonly ModelRefFixture[]
  agentSelectable: boolean
}

export interface SetOptions {
  description?: string
  agentSelectable?: boolean
}

export const MODEL_A: ModelRefFixture = { providerID: "fake", id: "fake-model" }
export const MODEL_B: ModelRefFixture = { providerID: "fake", id: "fake-model-2" }
export const MODEL_C: ModelRefFixture = { providerID: "fake", id: "fake-model-3" }

export const setOf = (
  id: string,
  label: string,
  models: readonly ModelRefFixture[],
  options: SetOptions = {},
): ModelSetFixture => ({
  id,
  label,
  description: options.description ?? `${label} model set`,
  models,
  agentSelectable: options.agentSelectable ?? true,
})

export type ModeFixture = "active" | "observe" | "off"

export interface ConfigureOptions {
  mode?: ModeFixture
  /** Explicit default set id; null means no default. Derived from the sets when omitted. */
  defaultSetId?: string | null
  /** Global explicit pin. */
  pin?: Pin
  /** Applied after the settings patch, keyed by session id. */
  sessionPins?: Readonly<Record<string, Pin>>
}

const normalizeSet = (set: ModelSetFixture): ModelSet => ({
  id: set.id,
  label: set.label,
  description: set.description,
  models: set.models,
  agentSelectable: set.agentSelectable,
})

function deriveDefault(sets: readonly ModelSet[]): string | null {
  const standard = sets.find((set) => set.id === "standard" && set.agentSelectable)
  if (standard !== undefined) return standard.id
  const selectable = sets.filter((set) => set.agentSelectable)
  const usable = selectable.find((set) => set.models.length > 0)
  return usable?.id ?? selectable[0]?.id ?? null
}

/** Install settings (v3) carrying the given sets; active mode by default. */
export async function configureSets(
  host: StartedHost,
  sets: readonly ModelSetFixture[] = [],
  options: ConfigureOptions = {},
): Promise<void> {
  const normalized = sets.map(normalizeSet)
  const defaultSetId =
    options.defaultSetId === undefined ? deriveDefault(normalized) : options.defaultSetId
  const patch: SettingsPatch = {
    mode: options.mode ?? "active",
    sets: normalized,
    defaultSetId,
    ...(options.pin === undefined ? {} : { pin: options.pin }),
  }
  const result = (await rpc(host).settings.set(patch)) as {
    ok: boolean
    errors?: readonly string[]
  }
  expect(result.ok, JSON.stringify(result)).toBe(true)
  for (const [sessionID, pin] of Object.entries(options.sessionPins ?? {})) {
    await pinSession(host, sessionID, pin)
  }
}

/** Set one session's sticky pin through the RPC surface. */
export async function pinSession(host: StartedHost, sessionID: string, pin: Pin): Promise<void> {
  const result = (await rpc(host).sessionPin.set(sessionID, pin)) as {
    ok: boolean
    errors?: readonly string[]
  }
  expect(result.ok, JSON.stringify(result)).toBe(true)
}

export const sessionPinOf = async (host: StartedHost, sessionID: string): Promise<Pin> => {
  const output = (await rpc(host).sessionPin.get(sessionID)) as { pin: Pin }
  return output.pin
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
