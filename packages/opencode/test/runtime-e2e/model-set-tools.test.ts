// covers: ["ADP-002", "ADP-005", "ADP-055", "ADP-066", "ADP-067", "ADP-069", "ADP-074"]
/**
 * Runtime E2E on a real OpenCode host: the agent-facing dynamic model-set
 * catalog (`adaptive_model_sets`) and one-shot selection tool
 * (`adaptive_select_set`) through the real host tool surface and fake provider.
 * Covers catalog contents and locking, self one-shot selection applied once,
 * pin-only exclusion, rejection when a user pin locks choice, and Observe
 * no-op selection.
 */
import { afterAll, describe, expect, it } from "vitest"

import { rpc, startHost, type StartedHost } from "./helpers.js"
import {
  MODEL_A,
  MODEL_B,
  MODELS,
  configureSets,
  pinSession,
  poll,
  receipts,
  reply,
  setOf,
} from "./sets.js"
import type { FakeProviderBehavior } from "@coool/adaptive-testkit/fake-provider/scenarios"
import type { Receipt } from "@coool/adaptive-core/state/receipts/types"

const hosts: StartedHost[] = []

afterAll(async () => {
  for (const host of [...hosts].reverse()) await host.close()
})

const toolCall = (name: string, args: Record<string, unknown>): FakeProviderBehavior => ({
  body: JSON.stringify({
    id: "chatcmpl-tool",
    object: "chat.completion",
    created: 1_700_000_000,
    model: "fake-model",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: `call-${name}`,
              type: "function",
              function: { name, arguments: JSON.stringify(args) },
            },
          ],
        },
        finish_reason: "tool_calls",
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }),
})

/** All text content carried by the messages of one captured provider call. */
const messageTexts = (body: string): string[] => {
  try {
    const parsed = JSON.parse(body) as {
      messages?: { role?: string; content?: unknown; tool_call_id?: string }[]
    }
    const texts: string[] = []
    for (const message of parsed.messages ?? []) {
      if (typeof message.content === "string") {
        texts.push(message.content)
        continue
      }
      if (Array.isArray(message.content)) {
        for (const part of message.content) {
          if (
            typeof part === "object" &&
            part !== null &&
            "text" in part &&
            typeof (part as { text?: unknown }).text === "string"
          ) {
            texts.push((part as { text: string }).text)
          }
        }
      }
    }
    return texts
  } catch {
    return []
  }
}

const allTexts = (host: StartedHost): string[] =>
  host.provider.calls.flatMap((call) => messageTexts(call.body))

const waitForReceipt = async (
  host: StartedHost,
  predicate: (receipt: Receipt) => boolean,
  knownIds: Set<number> = new Set(),
): Promise<Receipt | undefined> => {
  const list = await poll(
    () => receipts(host),
    (all) =>
      all.some(
        (receipt) => (!knownIds.has(receipt.id) || knownIds.size === 0) && predicate(receipt),
      ),
    60_000,
  )
  return list.find(
    (receipt) => (!knownIds.has(receipt.id) || knownIds.size === 0) && predicate(receipt),
  )
}

const modelOf = (call: { body: string }): string | undefined => {
  try {
    const parsed = JSON.parse(call.body) as { model?: unknown }
    return typeof parsed.model === "string" ? parsed.model : undefined
  } catch {
    return undefined
  }
}

describe("runtime e2e: agent model-set tools (ADP-069)", () => {
  it(
    "exposes a dynamic catalog of usable agent-selectable sets and excludes pin-only/empty sets",
    { timeout: 180_000 },
    async () => {
      const host = await startHost({ models: MODELS })
      hosts.push(host)
      await configureSets(
        host,
        [
          setOf("standard", "Standard", [MODEL_A], { description: "Everyday work" }),
          setOf("quick", "Quick", [MODEL_B], { description: "Small edits" }),
          setOf("pin-only", "Pin only", [MODEL_B], { agentSelectable: false }),
          setOf("empty", "Empty", []),
        ],
        { defaultSetId: "standard" },
      )
      host.provider.setModelScripts({
        "fake-model": {
          behaviors: [
            reply("title").behaviors[0],
            toolCall("adaptive_model_sets", {}),
            reply("catalog read").behaviors[0],
          ],
        },
      })

      const session = await host.client.session.create()
      await host.client.session.prompt({ sessionID: session.id, text: "list the model sets" })
      await host.client.session.wait({ sessionID: session.id })

      const texts = allTexts(host)
      expect(texts.some((text) => text.includes("temporarily unavailable"))).toBe(false)
      const catalogText = texts.find((text) => text.includes('"locked"') && text.includes('"sets"'))
      expect(catalogText).toBeDefined()
      if (catalogText === undefined) return
      const catalog = JSON.parse(catalogText) as {
        mode: string
        locked: boolean
        lockReason: string | null
        sets: { id: string; label: string; description: string; isDefault: boolean }[]
      }
      expect(catalog.mode).toBe("active")
      expect(catalog.locked).toBe(false)
      expect(catalog.lockReason).toBeNull()
      expect(catalog.sets.map((set) => set.id)).toEqual(["standard", "quick"])
      expect(catalog.sets.find((set) => set.id === "standard")).toMatchObject({
        label: "Standard",
        description: "Everyday work",
        isDefault: true,
      })
      expect(catalog.sets.find((set) => set.id === "quick")?.isDefault).toBe(false)
    },
  )

  it(
    "applies adaptive_select_set self once at the next boundary and is never sticky",
    { timeout: 180_000 },
    async () => {
      const host = await startHost({ models: MODELS })
      hosts.push(host)
      await configureSets(
        host,
        [setOf("standard", "Standard", [MODEL_A]), setOf("quick", "Quick", [MODEL_B])],
        { defaultSetId: "standard" },
      )
      host.provider.setModelScripts({
        "fake-model": {
          behaviors: [
            reply("title").behaviors[0],
            toolCall("adaptive_select_set", { setId: "quick", target: "self" }),
            reply("selection recorded").behaviors[0],
          ],
        },
        "fake-model-2": reply("quick reply"),
      })

      // Turn 1 runs on the default set; the tool records a one-shot choice.
      const session = await host.client.session.create()
      await host.client.session.prompt({ sessionID: session.id, text: "do this one" })
      await host.client.session.wait({ sessionID: session.id })
      expect(allTexts(host).some((text) => text.includes("Recorded one-shot selection"))).toBe(true)

      // Turn 2 (same session) consumes the selection: routes into quick.
      await host.client.session.prompt({ sessionID: session.id, text: "next unit on quick" })
      await host.client.session.wait({ sessionID: session.id })
      const quickApply = await waitForReceipt(
        host,
        (receipt) =>
          receipt.sessionID === session.id &&
          receipt.decision.kind === "apply" &&
          receipt.route?.kind === "set" &&
          receipt.route.id === "quick",
      )
      expect(quickApply).toBeDefined()
      if (quickApply?.decision.kind !== "apply") return
      expect(quickApply.decision.reason).toBe("preferred")
      expect(quickApply.decision.model).toEqual({ providerID: "fake", id: "fake-model-2" })

      // Turn 3 is a fresh boundary: the selection was one-shot, back to standard.
      const knownIds = new Set((await receipts(host)).map((receipt) => receipt.id))
      await host.client.session.prompt({ sessionID: session.id, text: "after one-shot" })
      await host.client.session.wait({ sessionID: session.id })
      const standardApply = await waitForReceipt(
        host,
        (receipt) =>
          receipt.sessionID === session.id &&
          receipt.decision.kind === "apply" &&
          receipt.route?.kind === "set" &&
          receipt.route.id === "standard",
        knownIds,
      )
      expect(standardApply).toBeDefined()
      if (standardApply?.decision.kind !== "apply") return
      expect(standardApply.decision.model).toEqual({ providerID: "fake", id: "fake-model" })
      // The quick set was applied only once across all turns.
      const quickApplies = (await receipts(host)).filter(
        (receipt) =>
          receipt.sessionID === session.id &&
          receipt.decision.kind === "apply" &&
          receipt.route?.kind === "set" &&
          receipt.route.id === "quick",
      )
      expect(quickApplies).toHaveLength(1)
      expect(
        host.provider.calls.map(modelOf).filter((model) => model === "fake-model-2").length,
      ).toBeGreaterThan(0)
    },
  )

  it(
    "reports the catalog as locked and rejects a selection while a session pin is active, then allows it after clear",
    { timeout: 180_000 },
    async () => {
      const host = await startHost({ models: MODELS })
      hosts.push(host)
      await configureSets(
        host,
        [setOf("standard", "Standard", [MODEL_A]), setOf("quick", "Quick", [MODEL_B])],
        { defaultSetId: "standard" },
      )
      host.provider.setModelScripts({
        "fake-model": {
          behaviors: [
            reply("title").behaviors[0],
            toolCall("adaptive_model_sets", {}),
            toolCall("adaptive_select_set", { setId: "quick" }),
            reply("locked").behaviors[0],
          ],
        },
      })

      const session = await host.client.session.create()
      await pinSession(host, session.id, { kind: "set", setId: "standard" })
      await host.client.session.prompt({ sessionID: session.id, text: "try to pick a set" })
      await host.client.session.wait({ sessionID: session.id })

      const texts = allTexts(host)
      const catalogText = texts.find(
        (text) => text.includes('"locked":true') && text.includes("Session pin"),
      )
      expect(catalogText).toBeDefined()
      if (catalogText !== undefined) {
        const catalog = JSON.parse(catalogText) as {
          locked: boolean
          lockReason: string | null
          sets: { id: string }[]
        }
        expect(catalog.locked).toBe(true)
        expect(catalog.lockReason).toContain("Session pin")
      }
      expect(
        texts.some(
          (text) => text.includes("This session is pinned") || text.includes("no set was recorded"),
        ),
      ).toBe(true)
      expect(
        (await receipts(host)).some(
          (receipt) =>
            receipt.sessionID === session.id &&
            receipt.decision.kind === "apply" &&
            receipt.route?.kind === "set" &&
            receipt.route.id === "quick",
        ),
      ).toBe(false)

      // Clear the pin and record a valid selection: the next boundary routes quick.
      await pinSession(host, session.id, { kind: "off" })
      host.provider.setModelScripts({
        "fake-model": {
          behaviors: [
            toolCall("adaptive_select_set", { setId: "quick" }),
            reply("unlocked").behaviors[0],
          ],
        },
        "fake-model-2": reply("quick after unlock"),
      })
      await host.client.session.prompt({ sessionID: session.id, text: "select now" })
      await host.client.session.wait({ sessionID: session.id })
      expect(allTexts(host).some((text) => text.includes("Recorded one-shot selection"))).toBe(true)
      await host.client.session.prompt({ sessionID: session.id, text: "use the selection" })
      await host.client.session.wait({ sessionID: session.id })
      const applied = await waitForReceipt(
        host,
        (receipt) =>
          receipt.sessionID === session.id &&
          receipt.decision.kind === "apply" &&
          receipt.route?.kind === "set" &&
          receipt.route.id === "quick",
      )
      expect(applied).toBeDefined()
    },
  )

  it(
    "is an Observe no-op: the catalog reports observe and selection records nothing",
    { timeout: 180_000 },
    async () => {
      const host = await startHost({ models: MODELS })
      hosts.push(host)
      await configureSets(
        host,
        [setOf("standard", "Standard", [MODEL_A]), setOf("quick", "Quick", [MODEL_B])],
        { mode: "observe", defaultSetId: "standard" },
      )
      host.provider.setModelScripts({
        "fake-model": {
          behaviors: [
            reply("title").behaviors[0],
            toolCall("adaptive_select_set", { setId: "quick" }),
            reply("observed").behaviors[0],
          ],
        },
      })

      const session = await host.client.session.create()
      await host.client.session.prompt({ sessionID: session.id, text: "observe selection" })
      await host.client.session.wait({ sessionID: session.id })
      expect(
        allTexts(host).some((text) => text.includes("Adaptive is observing this session")),
      ).toBe(true)

      // Turning Active afterwards must still route the default set, not quick.
      const patch = (await rpc(host).settings.set({ mode: "active" })) as { ok: boolean }
      expect(patch.ok).toBe(true)
      const knownIds = new Set((await receipts(host)).map((receipt) => receipt.id))
      await host.client.session.prompt({ sessionID: session.id, text: "active next" })
      await host.client.session.wait({ sessionID: session.id })
      const applied = await waitForReceipt(
        host,
        (receipt) =>
          receipt.sessionID === session.id &&
          receipt.decision.kind === "apply" &&
          receipt.route?.kind === "set" &&
          receipt.route.id === "standard",
        knownIds,
      )
      expect(applied).toBeDefined()
      expect(
        (await receipts(host)).some(
          (receipt) =>
            receipt.sessionID === session.id &&
            receipt.decision.kind === "apply" &&
            receipt.route?.kind === "set" &&
            receipt.route.id === "quick",
        ),
      ).toBe(false)
    },
  )
})
