/**
 * Native mode picker for the mobile apps (ADP-069). The mobile client renders
 * server questions as forms with real buttons, so the mode switch arrives as a
 * tappable row instead of a typed command. This is presentation only: the
 * answer goes through the same command path, and a host without the form
 * surface keeps the text reply (fail-open, ADP-031).
 */
import { modeDescription, statusSummary } from "@coool/adaptive-core/flow/menu"
import { logFailOpen } from "@coool/adaptive-core/log"
import { OPERATING_MODES } from "@coool/adaptive-core/routing/scheduler/types"
import type { OperatingMode } from "@coool/adaptive-core/routing/scheduler/types"
import type { StatusSnapshot } from "@coool/adaptive-core/status"
import type { Settings } from "@coool/adaptive-core/state/settings/index"
import type { PatchResult } from "@coool/adaptive-core/state/settings/types"
import { modeLine } from "./command.js"

/**
 * Metadata key that marks a form as ours. Agent questions are forms too, and
 * both arrive as `form.replied`; answering someone else's question would be
 * worse than ignoring ours.
 */
export const MODE_FORM_KEY = "coool.adaptive.mode"

/** The one field the picker asks for. */
export const MODE_FIELD = "mode"

export interface ModeFormField {
  readonly key: string
  readonly type: "string"
  readonly title: string
  readonly description: string
  readonly required: true
  readonly default: string
  readonly options: readonly {
    readonly value: string
    readonly label: string
    readonly description?: string
  }[]
}

export interface ModeFormInput {
  readonly sessionID: string
  readonly title: string
  readonly metadata: Record<string, string>
  readonly fields: readonly [ModeFormField]
}

/** Structural slice of the host form surface (host types stay in the adapter). */
export interface FormSession {
  readonly form: {
    create(input: ModeFormInput): Promise<{ readonly id: string }>
    get(input: {
      readonly sessionID: string
      readonly formID: string
    }): Promise<{ readonly metadata?: Readonly<Record<string, unknown>> | undefined }>
  }
}

export interface ModeFormSource {
  status(): Promise<StatusSnapshot>
  settings(): Promise<Settings>
  setMode(mode: OperatingMode): Promise<PatchResult>
}

/** Structural `form.replied` payload the host delivers. */
export interface FormReplyEvent {
  readonly data: {
    readonly id: string
    readonly sessionID: string
    readonly answer: Readonly<Record<string, string | number | boolean | readonly string[]>>
  }
}

/** The picker for one status snapshot: mode as a default-selected option list. */
export function modeFormInput(
  sessionID: string,
  snapshot: StatusSnapshot,
  settings: Settings,
): ModeFormInput {
  return {
    sessionID,
    title: `Adaptive · ${snapshot.mode}`,
    metadata: { [MODE_FORM_KEY]: snapshot.mode },
    fields: [
      {
        key: MODE_FIELD,
        type: "string",
        title: "Mode",
        // Hosts render this as the request's header, so it carries the status
        // the text command used to post (the form title is not shown).
        description: `${snapshot.mode} — ${statusSummary(snapshot, settings, settings.pin)}`,
        required: true,
        default: snapshot.mode,
        // Mirrors the TUI's mode menu: the current mode is marked in place.
        options: OPERATING_MODES.map((mode) => ({
          value: mode,
          label: mode === snapshot.mode ? `${mode} (current)` : mode,
          description: modeDescription(mode, "global"),
        })),
      },
    ],
  }
}

/**
 * Feature-detect the form surface. The plugin's supported floor predates
 * forms, so the domain is not assumed present.
 */
export function formSurface(host: {
  readonly form?: FormSession["form"] | undefined
}): FormSession["form"] | undefined {
  return host.form
}

/**
 * The picker over the host form domain. `open` reports whether the form was
 * posted so the command can fall back to text; `replied` applies one answer
 * and confirms it in the session.
 */
export function modeForms(
  session: FormSession,
  source: ModeFormSource,
  say: (sessionID: string, text: string) => Promise<unknown>,
) {
  return {
    async open(sessionID: string): Promise<boolean> {
      try {
        await session.form.create(
          modeFormInput(sessionID, await source.status(), await source.settings()),
        )
        return true
      } catch (error) {
        logFailOpen("form", error)
        return false
      }
    },
    async replied(event: FormReplyEvent): Promise<void> {
      const { sessionID, id } = event.data
      let metadata: Readonly<Record<string, unknown>> | undefined
      try {
        metadata = (await session.form.get({ sessionID, formID: id })).metadata
      } catch (error) {
        // The form expired, was cancelled, or lives on another instance.
        logFailOpen("form", error)
        return
      }
      if (metadata?.[MODE_FORM_KEY] === undefined) return
      const picked = event.data.answer[MODE_FIELD]
      const mode = OPERATING_MODES.find((candidate) => candidate === picked)
      if (mode === undefined) return
      const result = await source.setMode(mode)
      await say(
        sessionID,
        result.ok
          ? modeLine("Adaptive switched to", mode)
          : `Adaptive could not switch mode: ${result.errors.join("; ")}`,
      )
    },
  }
}
