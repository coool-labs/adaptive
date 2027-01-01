// covers: ["ADP-066", "ADP-068", "ADP-069", "ADP-074"]
/**
 * Runtime E2E on a real OpenCode host: `adaptive_select_set` with
 * target=nextChild steers only the next spawned child session, applies once,
 * and never changes the parent's own admission (ADP-068/069).
 */
import { afterAll, describe, expect, it } from "vitest"
import type { FakeProviderBehavior } from "@coool/adaptive-testkit/fake-provider/scenarios"
import type { Receipt } from "@coool/adaptive-core/state/receipts/types"

import { startHost, type StartedHost } from "./helpers.js"
import { MODEL_A, MODEL_B, MODELS, configureSets, poll, receipts, reply, setOf } from "./sets.js"

const hosts: StartedHost[] = []

afterAll(async () => {
  for (const host of [...hosts].reverse()) await host.close()
})

const toolCall = (name: string, args: string, id: string): FakeProviderBehavior => ({
  body: JSON.stringify({
    id: `chatcmpl-${id}`,
    object: "chat.completion",
    created: 1_700_000_000,
    model: "fake-model",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: [{ id, type: "function", function: { name, arguments: args } }],
        },
        finish_reason: "tool_calls",
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }),
})

const waitFor = async (
  host: StartedHost,
  predicate: (list: Receipt[]) => boolean,
  timeoutMs = 60_000,
): Promise<Receipt[]> => poll(() => receipts(host), predicate, timeoutMs)

describe("runtime e2e: nextChild agent selection (ADP-068)", () => {
  it("routes only the next child on the chosen set once, leaving the parent on its default", async () => {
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
          toolCall(
            "adaptive_select_set",
            JSON.stringify({ setId: "quick", target: "nextChild" }),
            "call_select_next",
          ),
          toolCall(
            "subagent",
            JSON.stringify({
              agent: "general",
              description: "next child target",
              prompt: "say child one",
            }),
            "call_subagent_one",
          ),
          reply("parent complete").behaviors[0],
        ],
      },
      "fake-model-2": reply("child one on quick"),
    })

    const parent = await host.client.session.create()
    await host.client.session.prompt({ sessionID: parent.id, text: "spawn one child" })
    await host.client.session.wait({ sessionID: parent.id })

    const childOne = (receipt: Receipt): boolean =>
      receipt.sessionID !== parent.id &&
      receipt.decision.kind === "apply" &&
      receipt.route?.kind === "set" &&
      receipt.route.id === "quick" &&
      receipt.outcome?.status === "succeeded"
    const all = await waitFor(host, (list) => list.some(childOne))
    const childReceipt = all.find(childOne)
    expect(childReceipt, JSON.stringify(all)).toBeDefined()
    if (childReceipt === undefined) return
    const childID = childReceipt.sessionID
    expect(childReceipt.decision).toMatchObject({
      kind: "apply",
      model: { providerID: "fake", id: "fake-model-2" },
    })

    // The parent never ran on the quick set.
    expect(
      all
        .filter((receipt) => receipt.sessionID === parent.id)
        .every((receipt) => !(receipt.route?.kind === "set" && receipt.route.id === "quick")),
    ).toBe(true)

    // The selection was consumed by the first child. A second parent turn
    // spawning a second child routes it on the default standard set.
    host.provider.setModelScripts({
      "fake-model": {
        behaviors: [
          toolCall(
            "subagent",
            JSON.stringify({
              agent: "general",
              description: "second child target",
              prompt: "say child two",
            }),
            "call_subagent_two",
          ),
          reply("parent second complete").behaviors[0],
        ],
      },
      "fake-model-2": reply("child one still running"),
    })
    await host.client.session.prompt({ sessionID: parent.id, text: "spawn second child" })
    await host.client.session.wait({ sessionID: parent.id })

    const childTwo = (receipt: Receipt): boolean =>
      receipt.sessionID !== parent.id &&
      receipt.sessionID !== childID &&
      receipt.decision.kind === "apply" &&
      receipt.route?.kind === "set" &&
      receipt.route.id === "standard" &&
      receipt.outcome?.status === "succeeded"
    const after = await waitFor(host, (list) => list.some(childTwo))
    expect(after.find(childTwo), JSON.stringify(after)).toBeDefined()
    expect(
      after.some(
        (receipt) =>
          receipt.sessionID !== parent.id &&
          receipt.sessionID !== childID &&
          receipt.route?.kind === "set" &&
          receipt.route.id === "quick",
      ),
    ).toBe(false)
  })
})
