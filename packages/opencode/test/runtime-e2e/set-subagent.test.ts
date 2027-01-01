// covers: ["ADP-066", "ADP-067", "ADP-068", "ADP-069", "ADP-074"]
/**
 * Runtime E2E on a real OpenCode host: a subagent session inherits its
 * parent's manual model set, so the child is admitted on the set's own
 * resource rather than the default ladder (ADP-068). The parent spawns the
 * child through the host's real `subagent` tool; neither side is faked.
 */
import { afterAll, describe, expect, it } from "vitest"
import type { FakeProviderBehavior } from "@coool/adaptive-testkit/fake-provider/scenarios"
import type { Receipt } from "@coool/adaptive-core/state/receipts/types"

import { startHost, type StartedHost } from "./helpers.js"
import {
  MODEL_A,
  MODEL_B,
  MODELS,
  configureSets,
  poll,
  receipts,
  reply,
  pinSession,
  setOf,
} from "./sets.js"

const hosts: StartedHost[] = []

afterAll(async () => {
  for (const host of [...hosts].reverse()) await host.close()
})

const toolCall = (name: string, args: string): FakeProviderBehavior => ({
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
          tool_calls: [{ id: "call_t", type: "function", function: { name, arguments: args } }],
        },
        finish_reason: "tool_calls",
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }),
})

describe("runtime e2e: subagents inherit a manual model set (ADP-068)", () => {
  it("admits a spawned subagent on its parent's set route", { timeout: 180_000 }, async () => {
    const host = await startHost({ models: MODELS })
    hosts.push(host)
    await configureSets(
      host,
      [setOf("standard", "Standard", [MODEL_A]), setOf("opus-only", "Opus only", [MODEL_B])],
      { defaultSetId: "standard" },
    )
    host.provider.setModelScripts({
      // The parent is admitted on the set, so its title, model call, the
      // subagent launch, the child's own turn, and the parent's completion
      // all come from this queue in that order.
      "fake-model-2": {
        behaviors: [
          reply("title").behaviors[0],
          toolCall(
            "subagent",
            '{"agent":"general","description":"set inheritance","prompt":"say which model you run"}',
          ),
          reply("child on the set").behaviors[0],
          reply("parent complete").behaviors[0],
        ],
      },
    })
    const parent = await host.client.session.create()
    await pinSession(host, parent.id, { kind: "set", setId: "opus-only" })
    await host.client.session.prompt({ sessionID: parent.id, text: "spawn one subagent" })
    await host.client.session.wait({ sessionID: parent.id })

    const childSucceeded = (receipt: Receipt): boolean =>
      receipt.sessionID !== parent.id &&
      receipt.decision.kind === "apply" &&
      receipt.route?.kind === "set" &&
      receipt.outcome?.status === "succeeded"
    const all = await poll(
      () => receipts(host),
      (list) => list.some(childSucceeded),
      60_000,
    )
    const child = all.find(childSucceeded)
    const diagnostic = JSON.stringify({
      parent: parent.id,
      receipts: all.map((receipt) => ({
        sessionID: receipt.sessionID,
        route: receipt.route,
        decision: receipt.decision.kind,
        model: receipt.decision.kind === "apply" ? receipt.decision.model : undefined,
        outcome: receipt.outcome,
      })),
      requests: host.provider.calls.map((call) => {
        const body = JSON.parse(call.body) as { model?: string }
        return body.model
      }),
      stderr: host.stderrLines().slice(-12),
    })
    expect(child, diagnostic).toBeDefined()
    expect(child?.route).toEqual({ kind: "set", id: "opus-only" })
    expect(child?.decision).toMatchObject({
      kind: "apply",
      model: { providerID: "fake", id: "fake-model-2" },
    })
    expect(child?.outcome?.status).toBe("succeeded")
  })
})
