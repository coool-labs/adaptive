// covers: ["ADP-020", "ADP-056"]
// Capacity in the status snapshot, end to end on a real host: a completed
// turn whose response carries x-codex usage headers feeds the passive sensor,
// and the very next status.get reports the used percent and reset time for a
// configured openai resource — no second admission needed (the response
// handler persists the reading to the capacity mirror that status reads).
import { afterAll, expect, test } from "vitest"

import { rpc, scenarioScript, startHost, type StartedHost } from "./helpers.js"

const hosts: StartedHost[] = []

afterAll(async () => {
  for (const host of [...hosts].reverse()) await host.close()
})

test(
  "a sensed subscription capacity window shows in status with its reset time",
  { timeout: 180_000 },
  async () => {
    const host = await startHost({
      models: { "fake-model": { name: "Fake Model" } },
      script: scenarioScript("success"),
    })
    hosts.push(host)
    const patch = (await rpc(host).settings.set({
      mode: "active",
      sets: [
        {
          id: "standard",
          label: "Standard",
          description: "Codex subscription model",
          models: [{ providerID: "openai", id: "probe-codex" }],
          agentSelectable: true,
        },
      ],
      defaultSetId: "standard",
    })) as { ok: boolean }
    expect(patch.ok).toBe(true)

    await host.run({ text: "say done" })

    const status = (await rpc(host).status.get()) as {
      sets: { id: string; resources: { usedPercent: number | null; resetAt: number | null }[] }[]
    }
    const standard = status.sets.find((set) => set.id === "standard")
    expect(standard?.resources).toHaveLength(1)
    expect(standard?.resources[0]?.usedPercent).toBe(72)
    expect(standard?.resources[0]?.resetAt).not.toBeNull()
  },
)
