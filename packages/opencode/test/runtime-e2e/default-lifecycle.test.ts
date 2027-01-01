// covers: ["ADP-066", "ADP-069", "ADP-071", "ADP-074"]
/**
 * Runtime E2E on a real OpenCode host: default-set lifecycle. Creating a set
 * never makes it default; marking a default atomically clears the previous;
 * an empty default keeps its marker with a setup warning and admissions defer;
 * adding models later never auto-assigns a default; deleting the default uses
 * the promotion rule (first usable selectable, else first selectable, else
 * none) and invalid replacement defaults are named field errors.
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
  sessionPinOf,
  setOf,
  status,
} from "./sets.js"
import type { DoctorCheck } from "@coool/adaptive-core/flow/doctor"
import type { Settings } from "@coool/adaptive-core/state/settings/types"

const hosts: StartedHost[] = []

afterAll(async () => {
  for (const host of [...hosts].reverse()) await host.close()
})

const waitForReceipt = async (
  host: StartedHost,
  predicate: (receipt: Awaited<ReturnType<typeof receipts>>[number]) => boolean,
) => {
  const list = await poll(
    () => receipts(host),
    (all) => all.some(predicate),
    60_000,
  )
  return list.find(predicate)
}

const modelOf = (call: { body: string }): string | undefined => {
  try {
    const parsed = JSON.parse(call.body) as { model?: unknown }
    return typeof parsed.model === "string" ? parsed.model : undefined
  } catch {
    return undefined
  }
}

describe("runtime e2e: default set lifecycle (ADP-071)", () => {
  it(
    "creating a set never makes it default; marking a default clears the previous marker",
    { timeout: 120_000 },
    async () => {
      const host = await startHost({ models: MODELS })
      hosts.push(host)
      const standard = setOf("standard", "Standard", [MODEL_A])
      const extra = setOf("extra", "Extra", [MODEL_B])
      const created = setOf("created", "Created", [MODEL_B])
      await configureSets(host, [standard, extra], { defaultSetId: "standard" })

      // Adding a new set keeps the current default.
      const add = (await rpc(host).settings.set({ sets: [standard, extra, created] })) as {
        ok: boolean
      }
      expect(add.ok).toBe(true)
      const afterAdd = (await rpc(host).settings.get()) as Settings
      expect(afterAdd.defaultSetId).toBe("standard")
      expect((await status(host)).sets.find((set) => set.id === "created")).toMatchObject({
        isDefault: false,
      })

      // Marking another default atomically moves the marker.
      const marked = (await rpc(host).settings.set({ defaultSetId: "extra" })) as {
        ok: boolean
      }
      expect(marked.ok).toBe(true)
      const snap = await status(host)
      expect(snap.defaultSetId).toBe("extra")
      expect(snap.sets.filter((set) => set.isDefault).map((set) => set.id)).toEqual(["extra"])
    },
  )

  it(
    "keeps an empty default marker with a setup warning, defers, then routes once a model is added",
    { timeout: 180_000 },
    async () => {
      const host = await startHost({ models: MODELS })
      hosts.push(host)
      const standard = setOf("standard", "Standard", [])
      await configureSets(host, [standard], { defaultSetId: "standard" })
      host.provider.setModelScripts({ "fake-model": reply("default model") })

      const snap = await status(host)
      expect(snap.defaultSetId).toBe("standard")
      expect(snap.sets.find((set) => set.id === "standard")).toMatchObject({
        id: "standard",
        isDefault: true,
        resources: [],
      })
      const checks = (await rpc(host).doctor.run()) as DoctorCheck[]
      expect(
        checks.some(
          (check) =>
            check.state === "warning" &&
            check.message === 'default set "Standard": no configured models',
        ),
      ).toBe(true)

      const run = await host.run({ text: "empty default defers" })
      const deferred = await waitForReceipt(
        host,
        (receipt) =>
          receipt.sessionID === run.sessionID &&
          receipt.decision.kind === "defer" &&
          receipt.decision.detail === "default-empty",
      )
      expect(deferred).toBeDefined()
      expect((await receipts(host)).some((receipt) => receipt.decision.kind === "apply")).toBe(
        false,
      )

      // Adding a model later makes the already-marked default routable.
      const filled = (await rpc(host).settings.set({
        sets: [setOf("standard", "Standard", [MODEL_A])],
      })) as { ok: boolean }
      expect(filled.ok).toBe(true)
      expect(((await rpc(host).settings.get()) as Settings).defaultSetId).toBe("standard")
      const second = await host.run({ text: "now the default routes", sessionID: run.sessionID })
      const applied = await waitForReceipt(
        host,
        (receipt) =>
          receipt.sessionID === second.sessionID &&
          receipt.decision.kind === "apply" &&
          receipt.route?.kind === "set" &&
          receipt.route.id === "standard",
      )
      expect(applied).toBeDefined()
    },
  )

  it(
    "never auto-assigns a default when no default is set, even after models are added; an explicit pin still routes",
    { timeout: 180_000 },
    async () => {
      const host = await startHost({ models: MODELS })
      hosts.push(host)
      await configureSets(host, [setOf("standard", "Standard", [])], { defaultSetId: null })
      host.provider.setModelScripts({ "fake-model": reply("pinned after no-default") })

      const first = await host.run({ text: "no default" })
      const deferred = await waitForReceipt(
        host,
        (receipt) =>
          receipt.sessionID === first.sessionID &&
          receipt.decision.kind === "defer" &&
          receipt.decision.detail === "no-default",
      )
      expect(deferred).toBeDefined()

      const filled = (await rpc(host).settings.set({
        sets: [setOf("standard", "Standard", [MODEL_A])],
      })) as { ok: boolean }
      expect(filled.ok).toBe(true)
      expect(((await rpc(host).settings.get()) as Settings).defaultSetId).toBeNull()

      const second = await host.run({ text: "still no default", sessionID: first.sessionID })
      const stillDeferred = await waitForReceipt(
        host,
        (receipt) =>
          receipt.sessionID === second.sessionID &&
          receipt.id > (deferred?.id ?? 0) &&
          receipt.decision.kind === "defer" &&
          receipt.decision.detail === "no-default",
      )
      expect(stillDeferred).toBeDefined()

      // With no default the agent/user may still select a usable set explicitly.
      await pinSession(host, first.sessionID, { kind: "set", setId: "standard" })
      expect(await sessionPinOf(host, first.sessionID)).toEqual({
        kind: "set",
        setId: "standard",
      })
      const third = await host.run({ text: "explicit pin routes", sessionID: first.sessionID })
      const applied = await waitForReceipt(
        host,
        (receipt) =>
          receipt.sessionID === third.sessionID &&
          receipt.decision.kind === "apply" &&
          receipt.route?.kind === "set" &&
          receipt.route.id === "standard",
      )
      expect(applied).toBeDefined()
      if (applied?.decision.kind !== "apply") return
      expect(applied.decision.model).toEqual({ providerID: "fake", id: "fake-model" })
      expect(host.provider.calls.map(modelOf)).toContain("fake-model")
    },
  )

  it(
    "deleting the default requires a valid replacement and follows the promotion rule",
    { timeout: 120_000 },
    async () => {
      const host = await startHost({ models: MODELS })
      hosts.push(host)
      const quick = setOf("quick", "Quick", [])
      const standard = setOf("standard", "Standard", [MODEL_A])
      const extra = setOf("extra", "Extra", [MODEL_B])
      const pinOnly = setOf("pin", "Pin only", [MODEL_B], { agentSelectable: false })
      await configureSets(host, [quick, standard, extra], { defaultSetId: "standard" })

      // Deleting the default without naming a replacement is a field error.
      const missingReplacement = (await rpc(host).settings.set({
        sets: [quick, extra],
      })) as { ok: boolean; errors: string[] }
      expect(missingReplacement.ok).toBe(false)
      expect(missingReplacement.errors.join(" ")).toContain("defaultSetId")

      // Replacing with a pin-only default is rejected.
      const pinOnlyDefault = (await rpc(host).settings.set({
        sets: [pinOnly],
        defaultSetId: "pin",
      })) as { ok: boolean; errors: string[] }
      expect(pinOnlyDefault.ok).toBe(false)
      expect(pinOnlyDefault.errors.join(" ")).toContain("Pin only")

      // Promotion rule 1: first remaining usable selectable set in list order.
      const toExtra = (await rpc(host).settings.set({
        sets: [quick, extra],
        defaultSetId: "extra",
      })) as { ok: boolean }
      expect(toExtra.ok).toBe(true)
      expect(((await rpc(host).settings.get()) as Settings).defaultSetId).toBe("extra")

      // Promotion rule 2: only an empty selectable set remains -> it becomes default.
      const toQuick = (await rpc(host).settings.set({
        sets: [quick],
        defaultSetId: "quick",
      })) as { ok: boolean }
      expect(toQuick.ok).toBe(true)
      const snap = await status(host)
      expect(snap.defaultSetId).toBe("quick")
      expect(snap.sets.find((set) => set.id === "quick")?.isDefault).toBe(true)

      // Promotion rule 3: only a pin-only set remains -> no default.
      const toNone = (await rpc(host).settings.set({
        sets: [pinOnly],
        defaultSetId: null,
      })) as { ok: boolean }
      expect(toNone.ok).toBe(true)
      const final = await status(host)
      expect(final.defaultSetId).toBeNull()
      expect(final.sets.some((set) => set.isDefault)).toBe(false)
    },
  )
})
