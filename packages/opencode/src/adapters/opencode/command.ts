import { OPERATING_MODES } from "@coool/adaptive-core/routing/scheduler/types"
import type { OperatingMode } from "@coool/adaptive-core/routing/scheduler/types"
import type { Pin } from "@coool/adaptive-core/routing/set-policy/types"
import type { ModelRef } from "@coool/adaptive-core/routing/work-unit/types"
import type { StatusSnapshot } from "@coool/adaptive-core/status"
import type { PatchResult, Settings } from "@coool/adaptive-core/state/settings/index"
import type { SessionModeSetResult } from "@coool/adaptive-core/state/session-modes/types"
import type { SessionPinSetResult } from "@coool/adaptive-core/state/session-pins/types"
import { logFailOpen } from "@coool/adaptive-core/log"
import {
  defaultLabel,
  describePin,
  modeDescription,
  statusSummary,
} from "@coool/adaptive-core/flow/menu"
import { healthEntries, stateCell } from "@coool/adaptive-core/flow/status"
import { resourceLabel } from "@coool/adaptive-core/flow/tiers"

const COMMAND_NAME = "web-adaptive"
const MODE_WORDS = ["on", "off", "observe", "active"] as const
const USAGE =
  `Usage: /${COMMAND_NAME} [status | help | "${MODE_WORDS.join(" | ")}" | ` +
  `global mode <off|observe|active> | session mode <follow|off|observe|active> | ` +
  `global pin <off|set <id>|model <provider/model[@variant]>> | ` +
  `session pin <off|set <id>|model <provider/model[@variant]>>]`

const HELP = [
  "Change the mode:",
  ...OPERATING_MODES.map(
    (mode) =>
      `/${COMMAND_NAME} ${mode === "active" ? "on" : mode} — ${modeDescription(mode, "global")}`,
  ),
  `/${COMMAND_NAME} global mode <off|observe|active> — default for sessions without an override`,
  `/${COMMAND_NAME} session mode <follow|off|observe|active> — this session only`,
  `/${COMMAND_NAME} global pin off|set <set-id>|model <provider/model[@variant]> — every session`,
  `/${COMMAND_NAME} session pin off|set <set-id>|model <provider/model[@variant]> — this session`,
  `/${COMMAND_NAME} — show this status again`,
]

export interface CommandSource {
  status(): Promise<StatusSnapshot>
  settings(): Promise<Settings>
  setMode(mode: OperatingMode): Promise<PatchResult>
  setSessionMode(sessionID: string, mode: OperatingMode | null): Promise<SessionModeSetResult>
  setGlobalPin(pin: Pin): Promise<PatchResult>
  setSessionPin(sessionID: string, pin: Pin): Promise<SessionPinSetResult>
  /**
   * Post the native mode picker instead of the text status (ADP-069). False
   * means the host has no form surface or the post failed: use the text.
   */
  form?(sessionID: string): Promise<boolean>
}

type Action =
  | { kind: "status" }
  | { kind: "help" }
  | { kind: "global-mode"; mode: OperatingMode }
  | { kind: "session-mode"; mode: OperatingMode | null }
  | { kind: "global-pin"; pin: Pin }
  | { kind: "session-pin"; pin: Pin }
  | { kind: "error"; message: string }

function parseModeWord(word: string): OperatingMode | undefined {
  switch (word) {
    case "on":
    case "active":
      return "active"
    case "off":
      return "off"
    case "observe":
      return "observe"
    default:
      return undefined
  }
}

function parsePin(words: readonly string[]): Pin | string {
  const [kind, ...rest] = words
  if (kind === "off" && rest.length === 0) return { kind: "off" }
  if (kind === "set" && rest.length === 1) {
    const setId = rest.join("")
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(setId) || setId === "auto") {
      return "set pin needs a model set id (lowercase letters, digits, dashes)"
    }
    return { kind: "set", setId }
  }
  if (kind === "model" && rest.length === 1) {
    const parsed = parseModelRefText(rest.join(""))
    if (parsed === undefined) return "model pin needs <provider/model[@variant]>"
    return { kind: "model", model: parsed }
  }
  return "pin must be off, set <set-id>, or model <provider/model[@variant]>"
}

function parseModelRefText(raw: string): ModelRef | undefined {
  const slash = raw.indexOf("/")
  if (slash <= 0 || slash === raw.length - 1) return undefined
  const providerID = raw.slice(0, slash)
  const rest = raw.slice(slash + 1)
  const at = rest.lastIndexOf("@")
  const id = at === -1 ? rest : rest.slice(0, at)
  const variant = at === -1 ? undefined : rest.slice(at + 1)
  if (id.length === 0 || variant?.length === 0) return undefined
  if (providerID.length > 1024 || id.length > 1024 || (variant?.length ?? 0) > 1024)
    return undefined
  return variant === undefined ? { providerID, id } : { providerID, id, variant }
}

/** Parse one slash-command invocation without touching host state. */
export function parseCommand(text: string): Action {
  const argument = text
    .trim()
    .replace(new RegExp(`^/${COMMAND_NAME}\\b\\s*`, "i"), "")
    .trim()
  const words = argument === "" ? [] : argument.split(/\s+/)
  const [first = "", ...rest] = words
  const lower = first.toLowerCase()
  if (lower === "" || lower === "status") return { kind: "status" }
  if (lower === "help") return { kind: "help" }
  const direct = parseModeWord(lower)
  if (direct !== undefined) {
    if (rest.length !== 0) return { kind: "error", message: `unexpected arguments after ${lower}` }
    return { kind: "global-mode", mode: direct }
  }
  if ((lower === "global" || lower === "session") && rest[0]?.toLowerCase() === "mode") {
    const value = (rest[1] ?? "").toLowerCase()
    if (rest.length !== 2) return { kind: "error", message: "mode command takes exactly one value" }
    if (lower === "session" && value === "follow") return { kind: "session-mode", mode: null }
    const mode = parseModeWord(value)
    if (mode === undefined)
      return { kind: "error", message: `unknown mode ${JSON.stringify(value)}` }
    return lower === "global" ? { kind: "global-mode", mode } : { kind: "session-mode", mode }
  }
  if ((lower === "global" || lower === "session") && rest[0]?.toLowerCase() === "pin") {
    const pin = parsePin(rest.slice(1))
    if (typeof pin === "string") return { kind: "error", message: pin }
    return lower === "global" ? { kind: "global-pin", pin } : { kind: "session-pin", pin }
  }
  return { kind: "error", message: `unknown command ${JSON.stringify(argument)}` }
}

export function modeLine(prefix: string, mode: OperatingMode): string {
  return `${prefix} ${mode} — ${modeDescription(mode, "global")}.`
}

function modelLine(entry: ReturnType<typeof healthEntries>[number], pin: StatusSnapshot["pin"]) {
  const state = stateCell(entry.status, pin)
  const detail = state === "-" ? entry.status.health : `${entry.status.health}, ${state}`
  return `${resourceLabel(entry.status.ref)} (${entry.label}, ${detail})`
}

function statusLines(snapshot: StatusSnapshot, settings: Settings): string[] {
  const lines = [
    modeLine("Adaptive:", snapshot.mode),
    `Summary: ${statusSummary(snapshot, settings, settings.pin)}`,
    `Global pin: ${describePin(settings.pin, settings)}`,
    `Default set: ${defaultLabel(settings)}`,
  ]
  const entries = healthEntries(snapshot)
  if (entries.length === 0) lines.push("No models configured yet.")
  else lines.push(...entries.map((entry) => modelLine(entry, snapshot.pin)))
  if (snapshot.parked > 0) lines.push(`Parked work: ${String(snapshot.parked)}`)
  return [...lines, ...HELP]
}

function pinResultLines(result: PatchResult | SessionPinSetResult, success: string): string[] {
  return result.ok ? [success] : [`Adaptive could not update: ${result.errors.join("; ")}`]
}

async function reply(source: CommandSource, sessionID: string, text: string): Promise<string[]> {
  const action = parseCommand(text)
  if (action.kind === "error") return [action.message, USAGE]
  if (action.kind === "help") return [USAGE, ...HELP]
  if (action.kind === "status") {
    if (source.form !== undefined && (await source.form(sessionID))) return []
    return statusLines(await source.status(), await source.settings())
  }
  if (action.kind === "global-mode") {
    return pinResultLines(
      await source.setMode(action.mode),
      modeLine("Adaptive switched to", action.mode),
    )
  }
  if (action.kind === "session-mode") {
    const result = await source.setSessionMode(sessionID, action.mode)
    const success =
      action.mode === null
        ? "Adaptive session mode now follows global."
        : `Adaptive session mode switched to ${action.mode} — ${modeDescription(action.mode, "session")}.`
    return pinResultLines(result, success)
  }
  if (action.kind === "global-pin") {
    const result = await source.setGlobalPin(action.pin)
    if (!result.ok) return pinResultLines(result, "")
    return pinResultLines(
      result,
      `Adaptive global pin: ${describePin(action.pin, await source.settings())}.`,
    )
  }
  const result = await source.setSessionPin(sessionID, action.pin)
  let label: string
  if (action.pin.kind === "off") label = "off"
  else if (action.pin.kind === "model") label = resourceLabel(action.pin.model)
  else label = `set ${action.pin.setId}`
  return pinResultLines(result, `Adaptive session pin: ${label}.`)
}

export function adaptiveCommand(
  source: CommandSource,
  say: (sessionID: string, text: string) => Promise<unknown>,
) {
  return {
    name: COMMAND_NAME,
    description: `Adaptive mode, pins and status: /${COMMAND_NAME} | status | help | mode <on|off|observe|active> | global|session mode|pin ...`,
    execute: async (input: { sessionID: string; prompt: { text: string } }): Promise<void> => {
      const lines = await reply(source, input.sessionID, input.prompt.text).catch(
        (error: unknown) => {
          logFailOpen("command", error)
          return ["Adaptive could not complete that command."]
        },
      )
      for (const line of lines) await say(input.sessionID, line)
    },
  }
}
