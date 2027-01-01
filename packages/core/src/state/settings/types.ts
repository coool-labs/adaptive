/**
 * Durable settings (ADP-036, ADP-069): versioned, migrated on read, persisted
 * through `ctx.storage` under a single key. The server plugin owns the store;
 * TUI and GUI surfaces only read snapshots and send patches (ADP-034/036).
 */
import type { OperatingMode } from "../../routing/scheduler/types.js"
import type { Pin } from "../../routing/set-policy/types.js"
import type { ModelRef } from "../../routing/work-unit/types.js"

/** Storage key for the settings record (see architecture "Persistence ownership"). */
export const SETTINGS_KEY = "coool.adaptive/settings"

/** Current settings schema version. v3 unifies model sets (ADP-069). */
export const SETTINGS_VERSION = 3

/**
 * Product bounds, not user knobs: they keep a hostile or buggy write from
 * growing state without limit.
 */
export const MAX_SETS = 16
export const MAX_SET_MODELS = 32
export const MAX_SET_LABEL = 48
export const MAX_SET_DESCRIPTION = 160
export const MAX_RETIRED_SET_IDS = 256

/**
 * One user-named model set (ADP-069). A set owns an ordered list of models
 * (failover order), a bounded description the agent may read, and whether the
 * agent is allowed to choose it. `id` is stable across renames (parked work,
 * pins and receipts reference it); `label` and `description` are editable.
 */
export interface ModelSet {
  readonly id: string
  readonly label: string
  /** What this set is good at / when to choose it. Bounded user text. */
  readonly description: string
  /** Ordered models; order is user failover policy within the set. */
  readonly models: readonly ModelRef[]
  /** True: the agent may choose this set and it may be the default. False: Pin only. */
  readonly agentSelectable: boolean
}

export interface Settings {
  readonly version: typeof SETTINGS_VERSION
  /** OFF does nothing; OBSERVE is the safe default after install (ADP-029/032). */
  readonly mode: OperatingMode
  /** User-named model sets, in display order (ADP-069). */
  readonly sets: readonly ModelSet[]
  /** Deleted set ids (bounded) so a later set can never reuse one (ADP-066). */
  readonly retiredSetIds: readonly string[]
  /**
   * The set used when nothing pins a model or set and the agent has no
   * pending selection. Null means no default: Adaptive defers to the host.
   * A non-null id must reference an existing `agentSelectable` set; it may be
   * temporarily empty (setup needed).
   */
  readonly defaultSetId: string | null
  /** Global explicit user pin. `off` = no global pin. */
  readonly pin: Pin
  /** First-install invitation dismissed (ADP-032: shown once, never nagged). */
  readonly inviteDismissed: boolean
}

/**
 * Partial update as sent by surfaces over RPC. Field absence means "leave
 * unchanged"; `pin: {kind:"off"}` explicitly clears the pin, and `sets: []`
 * explicitly removes every set. `defaultSetId: null` explicitly clears the
 * default set marker.
 */
export interface SettingsPatch {
  readonly mode?: OperatingMode | undefined
  readonly sets?: readonly ModelSet[] | undefined
  readonly defaultSetId?: string | null | undefined
  readonly pin?: Pin | undefined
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
