// covers: ["ADP-033", "ADP-066", "ADP-070", "ADP-073", "ADP-074"]
/**
 * Runtime E2E on a real OpenCode host: status and diagnostics surface the
 * setup states and attention rows (empty default, no default with usable
 * sets, only Pin-only usable sets, no sets, deleted pinned set) with the new
 * model-set/pin vocabulary.
 */
import { afterAll, describe, expect, it } from "vitest"

import { rpc, startHost, type StartedHost } from "./helpers.js"
import { MODEL_A, MODEL_B, MODELS, configureSets, setOf, status } from "./sets.js"
import type { DoctorCheck } from "@coool/adaptive-core/flow/doctor"

const hosts: StartedHost[] = []

afterAll(async () => {
  for (const host of [...hosts].reverse()) await host.close()
})

const checkMessages = async (host: StartedHost): Promise<DoctorCheck[]> =>
  (await rpc(host).doctor.run()) as DoctorCheck[]

describe("runtime e2e: status and attention diagnostics (ADP-070)", () => {
  it(
    "reports setup diagnostics for empty default, no-default, pin-only, and no-set states",
    { timeout: 180_000 },
    async () => {
      const host = await startHost({ models: MODELS })
      hosts.push(host)

      // Fresh install: starter sets exist, Standard is default but empty.
      const fresh = await status(host)
      expect(fresh.mode).toBe("observe")
      expect(fresh.pin).toEqual({ kind: "off" })
      expect(fresh.defaultSetId).toBe("standard")
      expect(fresh.sets.map((set) => set.id)).toEqual(["quick", "standard", "advanced"])
      expect(fresh.sets.find((set) => set.id === "standard")).toMatchObject({
        isDefault: true,
        exists: true,
        agentSelectable: true,
        resources: [],
      })
      expect(fresh.parked).toBe(0)
      expect(fresh.waiting).toEqual([])
      expect(fresh.held).toEqual([])
      let checks = await checkMessages(host)
      expect(
        checks.some(
          (check) =>
            check.state === "warning" &&
            check.message === 'default set "Standard": no configured models',
        ),
      ).toBe(true)

      // No default, but a usable Agent-selectable set exists.
      await configureSets(host, [setOf("standard", "Standard", [MODEL_A])], {
        defaultSetId: null,
      })
      const noDefault = await status(host)
      expect(noDefault.defaultSetId).toBeNull()
      expect(noDefault.sets.some((set) => set.isDefault)).toBe(false)
      checks = await checkMessages(host)
      expect(
        checks.some(
          (check) =>
            check.state === "warning" &&
            check.message === "No default set: the agent may choose one, or set a default",
        ),
      ).toBe(true)

      // Only a usable Pin-only set: the agent has no set it may choose.
      await configureSets(
        host,
        [setOf("premium", "Premium", [MODEL_B], { agentSelectable: false })],
        { defaultSetId: null },
      )
      checks = await checkMessages(host)
      expect(
        checks.some(
          (check) =>
            check.state === "warning" &&
            check.message === "No set the agent can choose: pin a set to use Adaptive",
        ),
      ).toBe(true)

      // No model sets at all.
      await configureSets(host, [], { defaultSetId: null })
      const empty = await status(host)
      expect(empty.sets).toEqual([])
      expect(empty.defaultSetId).toBeNull()
      checks = await checkMessages(host)
      expect(
        checks.some(
          (check) =>
            check.state === "warning" &&
            check.message === "No model sets: Adaptive defers to OpenCode",
        ),
      ).toBe(true)
    },
  )

  it(
    "keeps a deleted pinned set visible in status and diagnostics",
    { timeout: 120_000 },
    async () => {
      const host = await startHost({ models: MODELS })
      hosts.push(host)
      await configureSets(
        host,
        [setOf("standard", "Standard", [MODEL_A]), setOf("premium", "Premium", [MODEL_B])],
        { defaultSetId: "standard", pin: { kind: "set", setId: "premium" } },
      )
      // Delete the pinned set: the pin remains and the missing set stays visible.
      const deleted = (await rpc(host).settings.set({
        sets: [setOf("standard", "Standard", [MODEL_A])],
      })) as { ok: boolean }
      expect(deleted.ok).toBe(true)

      const snap = await status(host)
      expect(snap.pin).toEqual({ kind: "set", setId: "premium" })
      expect(snap.sets.find((set) => set.id === "premium")).toMatchObject({
        id: "premium",
        label: "premium",
        description: "",
        exists: false,
        isDefault: false,
        agentSelectable: false,
        resources: [],
      })
      const checks = await checkMessages(host)
      expect(
        checks.some(
          (check) =>
            check.state === "error" &&
            check.message === 'set "premium": deleted but still referenced by a pin or parked work',
        ),
      ).toBe(true)
      // Healthy status rows remain available (health + no parked work OK).
      expect(
        checks.some(
          (check) => check.state === "ok" && check.message === "Health: no models limited",
        ),
      ).toBe(true)
      expect(
        checks.some((check) => check.state === "ok" && check.message === "No parked work"),
      ).toBe(true)
    },
  )
})
