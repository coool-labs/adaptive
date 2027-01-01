/**
 * Agent-facing model-set tools (ADP-069): a read-only dynamic catalog of the
 * sets the agent may choose and a one-shot selection tool. Plain JSON Schema
 * keeps the tools convertible on the pinned host (a Standard Schema vendor
 * is silently dropped on 2.2.5); code mode is opted out for the same reason
 * the earlier tier tool did. Both execute functions re-validate untrusted
 * model output because the host does not.
 */
import type { OperatingMode } from "@coool/adaptive-core/routing/scheduler/types"
import type { ModelRef } from "@coool/adaptive-core/routing/work-unit/types"

export const MODEL_SETS_TOOL_NAME = "adaptive_model_sets"
export const SELECT_MODEL_SET_TOOL_NAME = "adaptive_select_set"

/** One set the agent may choose, as shown in the dynamic catalog. */
export interface CatalogSet {
  readonly id: string
  readonly label: string
  readonly description: string
  readonly models: readonly ModelRef[]
  readonly isDefault: boolean
}

/** Snapshot returned by the catalog tool source. */
export interface AgentCatalog {
  readonly mode: OperatingMode
  readonly locked: boolean
  readonly lockReason: string | null
  readonly sets: readonly CatalogSet[]
}

/** Result of recording a one-shot selection request. */
export interface SelectionResult {
  readonly accepted: boolean
  readonly message: string
}

export type CatalogSource = (sessionID: string) => Promise<AgentCatalog>
export type SelectionRecorder = (
  sessionID: string,
  setId: string,
  target: "self" | "nextChild",
) => Promise<SelectionResult>

const catalogInputSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: {},
  additionalProperties: false,
} as const

const selectInputSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: {
    setId: {
      type: "string",
      minLength: 1,
      maxLength: 64,
      description: "The model set id from adaptive_model_sets.",
    },
    target: {
      type: "string",
      enum: ["self", "nextChild"],
      description:
        "self applies to your next work unit; nextChild applies once to the next child session you start or retry.",
    },
  },
  required: ["setId"],
  additionalProperties: false,
} as const

function text(content: string): { content: { type: "text"; text: string }[] } {
  return { content: [{ type: "text", text: content }] }
}

function readSetId(input: unknown): string | null {
  if (typeof input !== "object" || input === null) return null
  const value = (input as { setId?: unknown }).setId
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > 64) return null
  return trimmed
}

function readTarget(input: unknown): "self" | "nextChild" | "invalid" {
  if (typeof input !== "object" || input === null) return "invalid"
  const value = (input as { target?: unknown }).target
  if (value === undefined || value === "self") return "self"
  if (value === "nextChild") return "nextChild"
  return "invalid"
}

/** Catalog tool: always dynamic, so stale schemas never enter context. */
export function modelSetCatalogTool(source: CatalogSource) {
  return {
    name: MODEL_SETS_TOOL_NAME,
    description:
      "List the model sets you may choose for a task, including each set's description and actual " +
      "models. Also shows whether a user pin currently locks the choice. Read this before selecting " +
      "a set; sets not listed here are unavailable to you.",
    input: catalogInputSchema,
    options: { codemode: false } as const,
    execute: async (
      _input: unknown,
      context: { sessionID: string },
    ): Promise<{ content: { type: "text"; text: string }[] }> => {
      try {
        const catalog = await source(context.sessionID)
        return text(JSON.stringify(catalog))
      } catch {
        return text(
          JSON.stringify({
            error: "model set catalog is temporarily unavailable",
          }),
        )
      }
    },
  }
}

/** Select-set tool: records a one-shot choice for the next safe boundary. */
export function selectModelSetTool(record: SelectionRecorder) {
  return {
    name: SELECT_MODEL_SET_TOOL_NAME,
    description:
      "Choose a model set from adaptive_model_sets for a task. The choice applies once at the next " +
      "safe boundary and is never sticky. Use target=self for your own next work unit, or " +
      "target=nextChild once for the next child session you start or retry (for example, to retry " +
      "poor work on another set). A user pin always wins. Changing set does not escalate capability.",
    input: selectInputSchema,
    options: { codemode: false } as const,
    execute: async (
      input: unknown,
      context: { sessionID: string },
    ): Promise<{ content: { type: "text"; text: string }[] }> => {
      const setId = readSetId(input)
      const target = readTarget(input)
      if (setId === null || target === "invalid") {
        return text(
          `${SELECT_MODEL_SET_TOOL_NAME} rejected: setId is required and target must be self or nextChild.`,
        )
      }
      try {
        const result = await record(context.sessionID, setId, target)
        return text(result.message)
      } catch {
        return text(`${SELECT_MODEL_SET_TOOL_NAME} rejected: the selection could not be recorded.`)
      }
    },
  }
}
