/**
 * Durable settings (ADP-036): versioned, migrated on read, persisted through
 * `ctx.storage` under a single key. The server plugin owns the store; TUI and
 * GUI surfaces only read snapshots and send patches (ADP-034/036).
 */
import type { OperatingMode } from "../../routing/scheduler/types.js"
import type { TierName } from "../../routing/tier-policy/types.js"
import type { ModelRef } from "../../routing/work-unit/types.js"

/** Storage key for the settings record (see architecture "Persistence ownership"). */
export const SETTINGS_KEY = "coool.adaptive/settings"

/** Current settings schema version. v2 adds manual model sets (ADP-066). */
export const SETTINGS_VERSION = 2

/**
 * Product bounds, not user knobs: they keep a hostile or buggy write from
 * growing state without limit. (Patch error lists need no cap: at most one
 * error per field, and the patch has six fields.)
 */
export const MAX_TIER_RESOURCES = 32
export const MAX_AGENT_TIERS = 64
/** Manual sets are named, ordered resource lists; the bound keeps status scannable. */
export const MAX_SETS = 16
export const MAX_SET_RESOURCES = 32
export const MAX_SET_LABEL = 48

/**
 * A user-named manual model set (ADP-066). Structurally the same ordered
 * resource list as a tier, semantically different: it is only ever reached
 * through an explicit per-session request, never auto-selected, and never an
 * escalation target. `id` is stable across renames (parked work and receipts
 * reference it); `label` is user-visible text.
 */
export interface ModelSet {
  readonly id: string
  readonly label: string
  /** Ordered resources; order is user failover policy within the set. */
  readonly resources: readonly ModelRef[]
}

export interface Settings {
  readonly version: typeof SETTINGS_VERSION
  /** OFF does nothing; OBSERVE is the safe default after install (ADP-029/032). */
  readonly mode: OperatingMode
  /** Ordered per-tier resource lists; order is user policy and never reordered (ADP-005). */
  readonly tiers: Readonly<Record<TierName, readonly ModelRef[]>>
  /** User-named manual sets, in display order (ADP-066). */
  readonly sets: readonly ModelSet[]
  /**
   * Global explicit user pin. `null` = no pin. A pin names a concrete model
   * and outranks every other routing input (ADP-002).
   */
  readonly pin: ModelRef | null
  /** User-configured agent → tier hints (role level of the ladder, ADP-002). */
  readonly agentTiers: Readonly<Record<string, TierName>>
  /** First-install invitation dismissed (ADP-032: shown once, never nagged). */
  readonly inviteDismissed: boolean
}

/**
 * Partial update as sent by surfaces over RPC. Field absence means "leave
 * unchanged"; `pin: null` explicitly clears the pin, and `sets: []` explicitly
 * removes every manual set.
 */
export interface SettingsPatch {
  readonly mode?: OperatingMode | undefined
  readonly tiers?: Readonly<Record<TierName, readonly ModelRef[]>> | undefined
  readonly sets?: readonly ModelSet[] | undefined
  readonly pin?: ModelRef | null | undefined
  readonly agentTiers?: Readonly<Record<string, TierName>> | undefined
  readonly inviteDismissed?: boolean | undefined
}

export type PatchResult =
  | { readonly ok: true; readonly settings: Settings }
  | {
      readonly ok: false
      readonly errors: readonly string[]
    }

/**
 * Narrow storage seam so the store stays decoupled from `@opencode/plugin`
 * (only `adapters/opencode` may touch the host API). The adapter binds the
 * settings key and translates `ctx.storage`.
 */
export interface SettingsStorage {
  read(): Promise<unknown>
  write(settings: Settings): Promise<void>
}
