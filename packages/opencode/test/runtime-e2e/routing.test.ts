/**
 * Runtime E2E: default-set routing and defer behaviors on a real OpenCode host
 * (ADP-002, ADP-003, ADP-005, ADP-017, ADP-028, ADP-029, ADP-031, ADP-036,
 * ADP-041, ADP-066, ADP-069).
 *
 * Covers: default set routing, no-default and default-empty defer, pin-only
 * exclusion from default, compatibility skip (not-in-inventory), and
 * fail-open on corrupt persisted settings.
 */
// covers: ["ADP-002", "ADP-003", "ADP-005", "ADP-017", "ADP-028", "ADP-029", "ADP-031", "ADP-036", "ADP-041", "ADP-066", "ADP-069", "ADP-071", "ADP-074"]
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { rpc, scenarioScript, startHost, type StartedHost } from "./helpers.js"
import { configureSets, MODEL_A, MODEL_B, MODELS, setOf } from "./sets.js"
import type { Receipt } from "@coool/adaptive-core/state/receipts/types"
import type { Settings } from "@coool/adaptive-core/state/settings/types"

const hosts: StartedHost[] = []

afterAll(async () => {
  for (const host of [...hosts].reverse()) await host.close()
})

const receipts = async (host: StartedHost): Promise<Receipt[]> => {
  const list = await rpc(host).receipts.list()
  return list as Receipt[]
}

const waitForReceipt = async (
  host: StartedHost,
  predicate: (receipt: Receipt) => boolean,
  timeoutMs = 60_000,
): Promise<Receipt | undefined> => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const found = (await receipts(host)).find(predicate)
    if (found !== undefined || Date.now() > deadline) return found
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
}

const modelIds = (host: StartedHost): string[] =>
  host.provider.calls
    .map((call) => {
      try {
        const parsed = JSON.parse(call.body) as { model?: unknown }
        return typeof parsed.model === "string" ? parsed.model : "?"
      } catch {
        return "?"
      }
    })
    .filter((model) => model !== "?")

describe("runtime e2e: model-set routing", () => {
  it(
    "routes by the default set and stamps the receipt with that set route",
    { timeout: 120_000 },
    async () => {
      const host = await startHost({
        script: scenarioScript("success"),
        models: MODELS,
      })
      hosts.push(host)
      await configureSets(host, [setOf("standard", "Standard", [MODEL_B])], {
        defaultSetId: "standard",
      })

      const run = await host.run({ script: scenarioScript("success"), text: "do routine work" })
      const applied = await waitForReceipt(
        host,
        (receipt) => receipt.sessionID === run.sessionID && receipt.decision.kind === "apply",
      )
      expect(applied, JSON.stringify(await receipts(host))).toBeDefined()
      if (applied?.decision.kind !== "apply") return
      expect(applied.route).toEqual({ kind: "set", id: "standard" })
      expect(applied.decision.reason).toBe("preferred")
      expect(applied.decision.model).toEqual({ providerID: "fake", id: "fake-model-2" })
      expect(modelIds(host)).toContain("fake-model-2")
    },
  )

  it(
    "defers with no-default when the default is explicitly cleared and leaves the host model",
    { timeout: 120_000 },
    async () => {
      const host = await startHost({ script: scenarioScript("success"), models: MODELS })
      hosts.push(host)
      await configureSets(
        host,
        [setOf("standard", "Standard", [MODEL_A]), setOf("alt", "Alt", [MODEL_B])],
        {
          defaultSetId: null,
        },
      )

      const run = await host.run({ script: scenarioScript("success"), text: "let OpenCode choose" })
      const deferred = await waitForReceipt(
        host,
        (receipt) => receipt.sessionID === run.sessionID && receipt.decision.kind === "defer",
      )
      expect(deferred, JSON.stringify(await receipts(host))).toBeDefined()
      if (deferred?.decision.kind !== "defer") return
      expect(deferred.decision).toEqual({
        kind: "defer",
        reason: "routing-defer",
        detail: "no-default",
      })
      // OpenCode's own model stands: no switch to either configured set model.
      expect(modelIds(host)).not.toContain("fake-model-2")
      expect((await receipts(host)).some((receipt) => receipt.decision.kind === "apply")).toBe(
        false,
      )
    },
  )

  it(
    "defers with default-empty when the configured default set has no models",
    { timeout: 120_000 },
    async () => {
      const host = await startHost({ script: scenarioScript("success"), models: MODELS })
      hosts.push(host)
      await configureSets(host, [setOf("standard", "Standard", [])], { defaultSetId: "standard" })

      const run = await host.run({ script: scenarioScript("success"), text: "setup pending" })
      const deferred = await waitForReceipt(
        host,
        (receipt) => receipt.sessionID === run.sessionID && receipt.decision.kind === "defer",
      )
      expect(deferred, JSON.stringify(await receipts(host))).toBeDefined()
      if (deferred?.decision.kind !== "defer") return
      expect(deferred.decision).toEqual({
        kind: "defer",
        reason: "routing-defer",
        detail: "default-empty",
      })
    },
  )

  it(
    "never defaults to a pin-only set: only an explicit pin routes it",
    { timeout: 120_000 },
    async () => {
      const host = await startHost({ script: scenarioScript("success"), models: MODELS })
      hosts.push(host)
      const pinOnly = setOf("premium", "Premium", [MODEL_B], { agentSelectable: false })
      const standard = setOf("standard", "Standard", [MODEL_A])
      // A pin-only set cannot be the default.
      const rejected = (await rpc(host).settings.set({
        mode: "active",
        sets: [standard, pinOnly],
        defaultSetId: "premium",
      })) as { ok: boolean; errors: string[] }
      expect(rejected.ok).toBe(false)
      expect(rejected.errors.join(" ")).toContain("Pin only")

      await configureSets(host, [standard, pinOnly], { defaultSetId: "standard" })
      // Ordinary admission uses the selectable default, not the pin-only set.
      const ordinary = await host.run({ script: scenarioScript("success"), text: "ordinary work" })
      const defaultApply = await waitForReceipt(
        host,
        (receipt) => receipt.sessionID === ordinary.sessionID && receipt.decision.kind === "apply",
      )
      expect(defaultApply?.route).toEqual({ kind: "set", id: "standard" })
      expect(modelIds(host)).not.toContain("fake-model-2")

      // An explicit session pin selects the pin-only set.
      const pinned = await host.client.session.create()
      const pin = (await rpc(host).sessionPin.set(pinned.id, {
        kind: "set",
        setId: "premium",
      })) as { ok: boolean }
      expect(pin.ok).toBe(true)
      await host.run({ text: "pinned premium work", sessionID: pinned.id })
      const pinnedApply = await waitForReceipt(
        host,
        (receipt) =>
          receipt.sessionID === pinned.id &&
          receipt.decision.kind === "apply" &&
          receipt.route?.kind === "set" &&
          receipt.route.id === "premium",
      )
      expect(pinnedApply).toBeDefined()
      if (pinnedApply?.decision.kind !== "apply") return
      expect(pinnedApply.decision.model).toEqual({ providerID: "fake", id: "fake-model-2" })
      expect(modelIds(host)).toContain("fake-model-2")
    },
  )

  it(
    "skips candidates that are not in the inventory and applies the next one",
    { timeout: 120_000 },
    async () => {
      const host = await startHost({ script: scenarioScript("success") })
      hosts.push(host)
      await configureSets(
        host,
        [setOf("standard", "Standard", [{ providerID: "fake", id: "ghost-model" }, MODEL_A])],
        { defaultSetId: "standard" },
      )

      await host.run({ script: scenarioScript("success"), text: "skip ghost" })

      const admission = await waitForReceipt(
        host,
        (receipt) =>
          receipt.decision.kind === "apply" && receipt.decision.evidence.skipped.length > 0,
      )
      expect(admission).toBeDefined()
      if (admission?.decision.kind !== "apply") return
      expect(admission.decision.evidence.skipped).toEqual([
        { ref: { providerID: "fake", id: "ghost-model" }, why: "not-in-inventory" },
      ])
      expect(admission.decision.model.id).toBe("fake-model")
    },
  )

  it(
    "fails open: corrupt persisted settings degrade to defaults, host keeps serving",
    { timeout: 180_000 },
    async () => {
      const home = mkdtempSync(join(tmpdir(), "adaptive-e2e-home-"))
      const project = mkdtempSync(join(tmpdir(), "adaptive-e2e-proj-"))
      for (const dir of ["config", "data", "cache"]) mkdirSync(join(home, dir))
      try {
        const first = await startHost({ paths: { home, project } })
        await rpc(first).settings.set({ mode: "active" })
        await first.close()

        // Corrupt the persisted settings row in the host's kv storage.
        execFileSync(
          "sqlite3",
          [
            join(home, "data/opencode/opencode.db"),
            `UPDATE kv SET value='{corrupt' WHERE key LIKE '%coool.adaptive/settings'`,
          ],
          { encoding: "utf8" },
        )

        const second = await startHost({ paths: { home, project } })
        hosts.push(second)
        // The read path is total: a corrupted record degrades to defaults.
        const settings = (await rpc(second).settings.get()) as Settings
        expect(settings).toMatchObject({
          version: 3,
          mode: "observe",
          defaultSetId: "standard",
          pin: { kind: "off" },
          inviteDismissed: false,
        })
        expect(settings.sets.map((set) => set.id)).toEqual(["quick", "standard", "advanced"])
        // Ordinary OpenCode behavior continues unsupervised (observe).
        await second.run({ script: scenarioScript("success"), text: "still works" })
        const status = (await rpc(second).status.get()) as { mode: string }
        expect(status.mode).toBe("observe")
      } finally {
        rmSync(home, { recursive: true, force: true })
        rmSync(project, { recursive: true, force: true })
      }
    },
  )
})
