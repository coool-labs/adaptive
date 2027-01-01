import { isDeepStrictEqual } from "node:util"
import { buildStatus, type StatusSnapshot } from "@coool/adaptive-core/status"
import { DEFAULT_HEALTH_CONFIG, ResourceHealthRegistry } from "@coool/adaptive-core/health/index"
import type { RouteRef } from "@coool/adaptive-core/routing/set-policy/types"
import type { Settings } from "@coool/adaptive-core/state/settings/types"
import type { OperatingMode } from "@coool/adaptive-core/routing/scheduler/types"
import { readCapacity, type SharedCapacity } from "../capacity.js"
import { readSharedHealth } from "../health-actions.js"
import type { SharedHealth } from "../health.js"
import { readReceipts } from "../receipts.js"
import { object } from "../settings.js"
import { parseParked, type Parked } from "../parking.js"
import type { JsonFile, JsonTransactionFile } from "../store.js"

export async function readParked(file: Pick<JsonFile, "read">): Promise<Parked[]> {
  const raw = await file.read()
  if (raw === undefined) return []
  if (!(object(raw) && Array.isArray(raw["records"])) || raw["records"].length > 512)
    throw new Error("Adaptive parked: invalid parked.json payload")
  const records = raw["records"].map((entry: unknown) => parseParked(entry))
  const canonical = { version: 1, records }
  if (!isDeepStrictEqual(raw, canonical)) {
    // Legacy tier records are accepted and migrated in memory; nothing else is repaired.
    const legacy = records.map((record) => ({
      session: record.session,
      token: record.token,
      tier: record.route.id,
      due: record.due,
      wakes: record.wakes,
      claimed: record.claimed,
    }))
    if (!isDeepStrictEqual(raw, { version: 1, records: legacy }))
      throw new Error("Adaptive parked: invalid parked.json payload")
  }
  return records.filter((record) => !record.claimed)
}

interface StatusSources {
  settings(): Promise<Settings>
  readonly health: SharedHealth
  readonly capacity: SharedCapacity
  readonly receipts: JsonTransactionFile
  readonly parked: JsonFile
  effectiveMode(global: OperatingMode): OperatingMode
  /** Routes named by live per-session pins, so deleted sets stay visible. */
  readonly requestedRoutes?: () => readonly RouteRef[]
}

function stateRoutes(settings: Settings, parked: readonly Parked[]): RouteRef[] {
  const routes: RouteRef[] = []
  if (settings.pin.kind === "set") routes.push({ kind: "set", id: settings.pin.setId })
  for (const record of parked) routes.push(record.route)
  return routes
}

export async function readStatus(sources: StatusSources): Promise<StatusSnapshot> {
  const [settings, health, receipts, parked] = await Promise.all([
    sources.settings(),
    readSharedHealth(sources.health.file),
    readReceipts(sources.receipts),
    readParked(sources.parked),
  ])
  const refs = settings.sets.flatMap((set) => [...set.models])
  const capacity = await readCapacity(sources.capacity, refs)
  const registry = new ResourceHealthRegistry(
    sources.health.clock,
    DEFAULT_HEALTH_CONFIG,
    sources.health.newId,
  )
  registry.restore(health)
  // Core status rows are leaf-keyed. Project inherited blockers to each row,
  // without changing the shared health or claiming a half-open probe.
  const projected = refs.flatMap((ref) => {
    const key = {
      providerID: ref.providerID,
      modelID: ref.id,
      ...(ref.variant === undefined ? {} : { variantID: ref.variant }),
    }
    const assessment = registry.evaluate(key)
    const record = registry.recordFor(assessment.kind === "blocked" ? assessment.key : key)
    return record === undefined ? [] : [{ ...record, key }]
  })
  const heldReason = (record: Parked): boolean =>
    record.reason === "broken-pin" ||
    !settings.sets.some((set) => set.id === record.route.id && set.models.length > 0)
  return buildStatus({
    settings: { ...settings, mode: sources.effectiveMode(settings.mode) },
    health: projected,
    capacity: capacity.readings,
    parked: parked.length,
    waiting: parked
      .filter((record) => !heldReason(record))
      .map((record) => ({
        sessionID: record.session,
        route: record.route,
        resumeAt: record.due,
      })),
    held: parked
      .filter((record) => heldReason(record))
      .map((record) => ({ sessionID: record.session, route: record.route })),
    requestedRoutes: [...stateRoutes(settings, parked), ...(sources.requestedRoutes?.() ?? [])],
    receipts: receipts.length,
  })
}
