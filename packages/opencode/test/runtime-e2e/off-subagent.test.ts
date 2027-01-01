// covers: ["ADP-054", "ADP-068", "ADP-069", "ADP-074"]
/**
 * Runtime E2E on a real OpenCode host: a session switched OFF keeps its
 * spawned subagent off too (ADP-054/ADP-068). The default set names a
 * different model than the child inherits, so any Adaptive admission of the
 * child would move it onto `fake-model-2` — which this test would catch. The
 * parent spawns the child through the host's real `subagent` tool; neither
 * side is faked.
 */
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import type { FakeProviderBehavior } from "@coool/adaptive-testkit/fake-provider/scenarios"

import { rpc, startHost, type StartedHost } from "./helpers.js"
import { MODELS, MODEL_B, callPrompt, configureSets, poll, reply, setOf } from "./sets.js"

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

const CHILD_PROMPT = "say which model you run"

describe("runtime e2e: a parent switched off keeps its subagent off (ADP-054/ADP-068)", () => {
  it("never switches a subagent spawned by an off parent", { timeout: 180_000 }, async () => {
    const host = await startHost({ models: MODELS })
    hosts.push(host)
    // The default set is MODEL_B: any routed admission of the child would
    // switch it, so a clean run proves the child inherited the parent's OFF.
    await configureSets(host, [setOf("standard", "Standard", [MODEL_B])], {
      defaultSetId: "standard",
    })
    const parent = await host.client.session.create()
    await rpc(host).sessionMode.set(parent.id, "off")
    host.provider.setModelScripts({
      // Parent title, the subagent launch, the child's own turn, the parent's
      // completion — both sessions stay on the host's default model.
      "fake-model": {
        behaviors: [
          reply("title").behaviors[0],
          toolCall(
            "subagent",
            JSON.stringify({
              agent: "general",
              description: "off inheritance",
              prompt: CHILD_PROMPT,
            }),
          ),
          reply("child on its inherited model").behaviors[0],
          reply("parent complete").behaviors[0],
        ],
      },
    })
    await host.client.session.prompt({ sessionID: parent.id, text: "spawn one subagent" })
    await host.client.session.wait({ sessionID: parent.id })

    // The parent's wait can settle while the spawned child is still being
    // admitted; poll for the child's own turn before judging the run.
    const calls = await poll(
      () =>
        Promise.resolve(
          host.provider.calls.map((call) => {
            const body = JSON.parse(call.body) as { model?: string }
            return { model: body.model, prompt: callPrompt(call) }
          }),
        ),
      (seen) => seen.some((call) => call.prompt.includes(CHILD_PROMPT)),
      60_000,
    )
    const logPath = join(host.home, "data", "opencode", "log", "opencode.log")
    const log = existsSync(logPath)
      ? readFileSync(logPath, "utf8")
          .split("\n")
          .filter((line) => line.length > 0)
      : []
    const diagnostic = JSON.stringify({
      parent: parent.id,
      requests: calls,
      stderr: host.stderrLines().slice(-12),
      log: log.slice(-20),
    })
    // The child really ran: its own prompt reached the provider.
    expect(
      calls.some((call) => call.prompt.includes(CHILD_PROMPT)),
      diagnostic,
    ).toBe(true)
    // Nothing was switched: every turn, parent and child, stayed on the
    // host's default model instead of the ladder's MODEL_B.
    expect(
      calls.map((call) => call.model),
      diagnostic,
    ).not.toContain(MODEL_B.id)
  })
})
