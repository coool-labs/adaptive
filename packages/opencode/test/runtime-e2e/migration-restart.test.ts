// covers: ["ADP-024", "ADP-030", "ADP-036", "ADP-067", "ADP-069", "ADP-072", "ADP-074"]
/**
 * Runtime E2E on a real OpenCode host: persisted v2 state (tiers + manual
 * sets + single-model pin + legacy route requests + legacy parked route) is
 * migrated deterministically on read across a host restart. Historical
 * receipts keep their legacy tier/escalation labels verbatim. The migrated
 * settings, session pins and parked work all remain effective.
 */
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"

import { rpc, startHost, type StartedHost } from "./helpers.js"
import {
  MODEL_A,
  MODEL_B,
  MODELS,
  callPrompt,
  continuationCalls,
  poll,
  receipts,
  recovered,
  status,
  succeededFor,
} from "./sets.js"
import { CONTINUATION_PROMPT } from "@coool/adaptive-core/execution/index"
import type { Receipt } from "@coool/adaptive-core/state/receipts/types"
import type { Settings } from "@coool/adaptive-core/state/settings/types"

const hosts: StartedHost[] = []

afterAll(async () => {
  for (const host of [...hosts].reverse()) await host.close()
})

const hex = (text: string): string => {
  let out = ""
  for (const char of text) out += char.charCodeAt(0).toString(16).padStart(4, "0")
  return out
}

const storageKey = (key: string): string => `plugin:${hex("coool.adaptive")}:${key}`

const sqlString = (value: string): string => `'${value.replaceAll("'", "''")}'`

const putKv = (dbPath: string, key: string, value: unknown, at: number): void => {
  execFileSync(
    "sqlite3",
    [
      dbPath,
      `INSERT OR REPLACE INTO kv (key, value, time_created, time_updated) VALUES (${sqlString(key)}, ${sqlString(JSON.stringify(value))}, ${String(at)}, ${String(at)})`,
    ],
    { encoding: "utf8" },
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

describe("runtime e2e: persisted model-set migration and restart (ADP-072)", () => {
  it(
    "migrates v2 tiers/sets/pin/route-requests/parked routes on read and keeps legacy receipts",
    { timeout: 300_000 },
    async () => {
      const home = mkdtempSync(join(tmpdir(), "adaptive-e2e-home-"))
      const project = mkdtempSync(join(tmpdir(), "adaptive-e2e-proj-"))
      try {
        // Seed the host database (schema + real session records) with one host.
        const seedHost = await startHost({ models: MODELS, paths: { home, project } })
        hosts.push(seedHost)
        const tierPinned = await seedHost.client.session.create()
        const setPinned = await seedHost.client.session.create()
        const parkedSession = await seedHost.client.session.create()
        await seedHost.close()

        const db = join(home, "data/opencode/opencode.db")
        const now = Date.now()
        putKv(
          db,
          storageKey("coool.adaptive/settings"),
          {
            version: 2,
            mode: "active",
            tiers: {
              quick: [MODEL_B],
              standard: [MODEL_A],
              advanced: [],
            },
            sets: [
              {
                id: "custom",
                label: "Custom",
                resources: [MODEL_B],
              },
            ],
            pin: MODEL_B,
            agentTiers: { build: "advanced" },
            inviteDismissed: true,
          },
          now,
        )
        putKv(
          db,
          storageKey("coool.adaptive/tier-requests"),
          {
            version: 2,
            records: [
              {
                sessionID: tierPinned.id,
                route: { kind: "tier", tier: "quick" },
                updatedAt: now,
              },
              {
                sessionID: setPinned.id,
                route: { kind: "set", id: "custom" },
                updatedAt: now,
              },
            ],
          },
          now,
        )
        putKv(
          db,
          storageKey("coool.adaptive/parked"),
          {
            version: 2,
            parked: [
              {
                id: `${parkedSession.id}#1`,
                sessionID: parkedSession.id,
                route: { kind: "tier", tier: "standard" },
                reason: "all-blocked",
                detail: "legacy parked",
                parkedAt: now,
              },
            ],
          },
          now,
        )
        putKv(
          db,
          storageKey("coool.adaptive/receipts"),
          {
            version: 2,
            receipts: [
              {
                id: 1,
                at: now - 10_000,
                sessionID: tierPinned.id,
                route: { kind: "tier", tier: "quick" },
                decision: {
                  kind: "escalate",
                  target: MODEL_B,
                  step: "tier",
                  tier: "advanced",
                  evidence: [{ kind: "agent-request", detail: "legacy escalation" }],
                  budgetRemaining: 1,
                },
                outcome: { status: "succeeded" },
              },
            ],
          },
          now,
        )

        const host = await startHost({ models: MODELS, paths: { home, project } })
        hosts.push(host)

        // Settings migrate to v3: tiers become selectable starter sets, manual
        // sets stay Pin-only, the single-model pin becomes a model pin, and
        // agentTiers is retired without mapping.
        const settings = (await rpc(host).settings.get()) as Settings
        expect(settings).toEqual({
          version: 3,
          mode: "active",
          sets: [
            {
              id: "quick",
              label: "Quick",
              description: "Routine edits, mechanical steps, and quick lookups.",
              models: [MODEL_B],
              agentSelectable: true,
            },
            {
              id: "standard",
              label: "Standard",
              description: "The everyday default for implementation, debugging, and reviews.",
              models: [MODEL_A],
              agentSelectable: true,
            },
            {
              id: "advanced",
              label: "Advanced",
              description: "Multi-step design, broad refactors, and hard debugging.",
              models: [],
              agentSelectable: true,
            },
            {
              id: "custom",
              label: "Custom",
              description: "",
              models: [MODEL_B],
              agentSelectable: false,
            },
          ],
          defaultSetId: "standard",
          pin: { kind: "model", model: MODEL_B },
          inviteDismissed: true,
          retiredSetIds: [],
        })
        expect(Object.hasOwn(settings, "agentTiers")).toBe(false)

        // Legacy route requests migrate to set session pins.
        const pinTier = (await rpc(host).sessionPin.get(tierPinned.id)) as { pin: unknown }
        expect(pinTier.pin).toEqual({ kind: "set", setId: "quick" })
        const pinSet = (await rpc(host).sessionPin.get(setPinned.id)) as { pin: unknown }
        expect(pinSet.pin).toEqual({ kind: "set", setId: "custom" })

        // Historical receipt keeps legacy tier/escalation labels verbatim.
        const list = (await rpc(host).receipts.list()) as Receipt[]
        const legacy = list.find((receipt) => receipt.id === 1)
        expect(legacy?.route).toEqual({ kind: "tier", tier: "quick" })
        expect(legacy?.decision).toMatchObject({
          kind: "escalate",
          step: "tier",
          tier: "advanced",
          target: MODEL_B,
        })

        // Clear the migrated global model pin so the parked work resolves
        // through its migrated set route rather than the global pin.
        const clearPin = (await rpc(host).settings.set({ pin: { kind: "off" } })) as {
          ok: boolean
        }
        expect(clearPin.ok).toBe(true)

        // The migrated parked record resumes once on its migrated set route.
        host.provider.setModelScripts(recovered("migrated parked resume"))
        await host.run({ text: "trigger idle for migrated parked work" })
        const afterResume = await poll(() => receipts(host), succeededFor(parkedSession.id), 90_000)
        expect(succeededFor(parkedSession.id)(afterResume), JSON.stringify(afterResume)).toBe(true)
        const parkedApply = afterResume.find(
          (receipt) =>
            receipt.sessionID === parkedSession.id &&
            receipt.decision.kind === "apply" &&
            receipt.outcome?.status === "succeeded",
        )
        expect(parkedApply?.route).toEqual({ kind: "set", id: "standard" })
        if (parkedApply?.decision.kind === "apply") {
          expect(parkedApply.decision.model).toEqual(MODEL_A)
        }
        const continuation = afterResume.find(
          (receipt) =>
            receipt.sessionID === parkedSession.id &&
            receipt.decision.kind === "apply" &&
            receipt.outcome?.status === "succeeded",
        )
        expect(continuation).toBeDefined()
        const continuations = host.provider.calls.filter(
          (call) => callPrompt(call) === CONTINUATION_PROMPT,
        )
        expect(continuations.length).toBeGreaterThanOrEqual(1)
        expect(continuationCalls(host.provider.calls)).toBeGreaterThanOrEqual(1)
        expect(continuations.some((call) => modelOf(call) === MODEL_A.id)).toBe(true)

        // The migrated session pin actually routes.
        host.provider.setModelScripts(recovered("migrated session pin"))
        await host.client.session.prompt({ sessionID: tierPinned.id, text: "migrated pin routes" })
        await host.client.session.wait({ sessionID: tierPinned.id })
        const routed = await poll(
          () => receipts(host),
          (all) =>
            all.some(
              (receipt) =>
                receipt.sessionID === tierPinned.id &&
                receipt.decision.kind === "apply" &&
                receipt.route?.kind === "set" &&
                receipt.route.id === "quick",
            ),
          60_000,
        )
        expect(
          routed.some(
            (receipt) =>
              receipt.sessionID === tierPinned.id &&
              receipt.decision.kind === "apply" &&
              receipt.route?.kind === "set" &&
              receipt.route.id === "quick" &&
              receipt.decision.model.id === MODEL_B.id,
          ),
        ).toBe(true)
        const snap = await status(host)
        expect(snap.defaultSetId).toBe("standard")
        expect(snap.sets.some((set) => set.id === "custom" && !set.agentSelectable)).toBe(true)
      } finally {
        rmSync(home, { recursive: true, force: true })
        rmSync(project, { recursive: true, force: true })
      }
    },
  )
})
