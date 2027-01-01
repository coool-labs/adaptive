// covers: ["ADP-015", "ADP-055"]
import { resourceLabel } from "@coool/adaptive-core/flow/tiers"
import { isModelSetId, type Pin } from "@coool/adaptive-core/routing/set-policy/types"
import type { Settings } from "@coool/adaptive-core/state/settings/types"
import { effectiveSessionPin, selectedVirtualId, sessionModeOverride } from "../session.js"
import { SELECT_SET_TOOL, type BranchEntry } from "../task.js"
import type { VirtualID } from "../router.js"

export const ADAPTIVE_SETS_TOOL = "adaptive_model_sets"
export { SELECT_SET_TOOL }

/** Prompt instructions for Adaptive-routed sessions. */
export const AGENT_PROMPT = [
  "Adaptive model sets:",
  `- Use ${ADAPTIVE_SETS_TOOL} to read the available model sets (label, description, models, default and lock state).`,
  `- Unless the user pinned a model or set, you may select any available model set with ${SELECT_SET_TOOL} for your next prompt. A selection applies once, is not sticky, and can be replaced by a later valid call.`,
  "- Recovery after quota, rate-limit, timeout, or outage failures stays within the same model set and parks/resumes automatically; never assume the task can be moved to another model set automatically.",
  "- If the work is beyond the selected model or the results are bad, surface the problem to the user or explicitly choose another available model set.",
].join("\n")

/** The structural subset of Pi's `ExtensionToolContext` the tools read. */
export interface ToolContext {
  readonly model: { readonly provider: string; readonly id: string } | undefined
  readonly sessionManager: { getBranch(): readonly BranchEntry[] }
}

interface ToolResult {
  readonly content: [{ readonly type: "text"; readonly text: string }]
  readonly details: Record<string, unknown>
  readonly isError?: true
}

function reply(text: string, details: Record<string, unknown> = {}): ToolResult {
  return { content: [{ type: "text", text }], details }
}

function rejected(text: string): ToolResult {
  return { ...reply(text), isError: true }
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null
    ? Object.getOwnPropertyDescriptor(value, key)?.value
    : undefined
}

/** The Adaptive virtual entry the user selected, if any. */
export function selectedVirtual(model: ToolContext["model"]): VirtualID | undefined {
  return selectedVirtualId(model)
}

function pinText(pin: Exclude<Pin, { readonly kind: "off" }>, settings: Settings): string {
  switch (pin.kind) {
    case "model":
      return `model ${resourceLabel(pin.model)}`
    case "set": {
      const set = settings.sets.find((entry) => entry.id === pin.setId)
      return `model set ${set?.label ?? pin.setId}`
    }
  }
}

function activePin(
  settings: Settings,
  branch: readonly BranchEntry[],
  model: ToolContext["model"],
): Pin {
  return settings.pin.kind !== "off" ? settings.pin : effectiveSessionPin(branch, model)
}

export interface SetCatalog {
  readonly mode: Settings["mode"]
  readonly locked: boolean
  readonly pin: Pin
  readonly defaultSetId: string | null
  readonly sets: readonly {
    readonly id: string
    readonly label: string
    readonly description: string
    readonly models: readonly string[]
    readonly default: boolean
    readonly pinned: boolean
  }[]
}

export function setCatalog(
  settings: Settings,
  branch: readonly BranchEntry[],
  model: ToolContext["model"],
): SetCatalog {
  const mode = sessionModeOverride(branch) ?? settings.mode
  const pin = activePin(settings, branch, model)
  const sets = settings.sets
    .filter((set) => set.agentSelectable && set.models.length > 0)
    .map((set) => ({
      id: set.id,
      label: set.label,
      description: set.description,
      models: set.models.map(resourceLabel),
      default: settings.defaultSetId === set.id,
      pinned: pin.kind === "set" && pin.setId === set.id,
    }))
  return {
    mode,
    locked: pin.kind !== "off",
    pin,
    defaultSetId: settings.defaultSetId,
    sets,
  }
}

function catalogText(catalog: SetCatalog, settings: Settings): string {
  const lines = [
    `Mode: ${catalog.mode}`,
    `Lock: ${
      catalog.pin.kind === "off" ? "unlocked" : `pinned to ${pinText(catalog.pin, settings)}`
    }`,
  ]
  if (catalog.sets.length === 0) {
    lines.push("No agent-selectable model sets with configured models are available.")
    return lines.join("\n")
  }
  lines.push("Agent-selectable model sets:")
  for (const set of catalog.sets) {
    const badges = [...(set.default ? ["default"] : []), ...(set.pinned ? ["pinned"] : [])]
    lines.push(
      `- ${set.label}${badges.length === 0 ? "" : ` (${badges.join(", ")})`}: ${set.description || "No description"}`,
      `  Models: ${set.models.join(", ")}`,
    )
  }
  return lines.join("\n")
}

/** Read-only catalog of agent-selectable usable model sets. */
export function setsTool(settings: () => Promise<Settings>) {
  return {
    name: ADAPTIVE_SETS_TOOL,
    label: "Adaptive model sets",
    description:
      "List the agent-selectable model sets you may choose, with label, description, models, default set and whether a user pin locks set selection.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    async execute(
      _toolCallId: string,
      _params: unknown,
      _signal: unknown,
      _onUpdate: unknown,
      ctx: ToolContext,
    ): Promise<ToolResult> {
      const current = await settings()
      const catalog = setCatalog(current, ctx.sessionManager.getBranch(), ctx.model)
      return reply(catalogText(catalog, current), { ...catalog })
    },
  }
}

/** One-shot selection of an agent-selectable set for the next prompt. */
export function selectSetTool(settings: () => Promise<Settings>) {
  return {
    name: SELECT_SET_TOOL,
    label: "Adaptive select set",
    description:
      "Select an agent-selectable model set for your next prompt. Applies once to the next prompt, is not sticky, and never overrides a user pin. Requires active mode.",
    parameters: {
      type: "object",
      properties: {
        setId: {
          type: "string",
          description: "The id of an agent-selectable model set from adaptive_model_sets.",
        },
        target: {
          type: "string",
          enum: ["self"],
          description: "Use self. Pi has no next child session.",
        },
      },
      required: ["setId"],
      additionalProperties: false,
    },
    async execute(
      _toolCallId: string,
      params: unknown,
      _signal: unknown,
      _onUpdate: unknown,
      ctx: ToolContext,
    ): Promise<ToolResult> {
      const setId = field(params, "setId")
      if (typeof setId !== "string" || !isModelSetId(setId))
        return rejected(`${SELECT_SET_TOOL} rejected: setId must be a valid model set id.`)
      const target = field(params, "target")
      if (target !== undefined && target !== "self")
        return rejected(
          `${SELECT_SET_TOOL} rejected: target must be "self" (Pi has no next child session).`,
        )
      const current = await settings()
      const branch = ctx.sessionManager.getBranch()
      if (selectedVirtual(ctx.model) === undefined)
        return reply(
          "Adaptive is not routing this session: the user picked a model. No set was selected.",
        )
      const mode = sessionModeOverride(branch) ?? current.mode
      if (mode !== "active") return reply(`Adaptive is ${mode}; no set was selected.`)
      const pin = activePin(current, branch, ctx.model)
      if (pin.kind !== "off")
        return reply(`The user pinned ${pinText(pin, current)}. No set was selected.`)
      const set = current.sets.find((entry) => entry.id === setId)
      if (set === undefined)
        return rejected(`${SELECT_SET_TOOL} rejected: no model set named "${setId}".`)
      if (!set.agentSelectable)
        return rejected(
          `${SELECT_SET_TOOL} rejected: "${set.label}" is Pin only; the agent cannot choose it.`,
        )
      if (set.models.length === 0)
        return rejected(`${SELECT_SET_TOOL} rejected: "${set.label}" has no models yet.`)
      return reply(
        `Model set "${set.label}" selected for the next prompt. It applies once and is not sticky.`,
        { setId: set.id },
      )
    },
  }
}
