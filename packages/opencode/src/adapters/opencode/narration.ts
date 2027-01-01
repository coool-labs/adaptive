/**
 * Model-facing narration for orchestrators (ADP-031/ADP-052).
 *
 * A parent session learns about a subagent only through the host's terminal
 * task result, and that result is delivered before Adaptive's recovery lands.
 * The field failure this closes: the parent saw "subagent quota exhausted",
 * concluded the worker had died without edits, and re-dispatched it while the
 * original child was still running. Two bounded facts prevent that reading:
 * one standing note per orchestrator, and one notice per applied recovery.
 *
 * Structural session surface only — no host package import, so a fake exercises
 * the narration without branding.
 */

/** Key of the standing orchestrator note (idempotent per session). */
export const SUBAGENT_NOTE_KEY = "adaptive-subagents"

/**
 * One short note installed once per orchestrator. It states what the host
 * cannot: a report is a final result and a failed attempt may already have been
 * continued. It carries no routing metadata (ADP-052).
 */
export const SUBAGENT_NOTE =
  "Subagents run independently in their own sessions; their report is delivered when they finish. A failure report means that attempt ended, not that the work was lost — the environment may resume it on another model. Do not re-dispatch a subagent or take over its scope until it has reported a final result."

/** Key of the standing model-set selection note (idempotent per session). */
export const MODEL_SETS_NOTE_KEY = "adaptive-model-sets"

/**
 * One standing note telling the agent how model sets work (ADP-055): the
 * catalog and one-shot selection tools are explicit, infrastructure failures
 * recover within the selected set, and there is no automatic escalation.
 */
export const MODEL_SETS_NOTE =
  "You may choose any available model set for a task unless the user pinned a model or model set. Call adaptive_model_sets to inspect the usable sets and adaptive_select_set to choose one for your next work unit (target self), or for the next direct subagent on OpenCode (target nextChild). A selection applies once and is not sticky. When a provider fails with a quota, rate limit, timeout, or outage, Adaptive recovers horizontally within the selected set, parking and resuming when needed; never assume the task moved to another set automatically, and there is no automatic capability escalation. If work output is poor, surface the problem to the user or explicitly choose another available set."

/** Provider/model/variant label as the user sees it in receipts. */
export function modelLabel(model: {
  readonly providerID: string
  readonly id: string
  readonly variant?: string | undefined
}): string {
  return `${model.providerID}/${model.id}${model.variant === undefined ? "" : `#${model.variant}`}`
}

/** Structural slice of `context.session` standing instructions need. */
export interface InstructionsSession {
  instructions: {
    entry: {
      put(input: { sessionID: string; key: string; value: string }): Promise<void>
    }
  }
}

/** Structural slice of `context.session` the narration needs. */
export interface NarrationSession extends InstructionsSession {
  synthetic(input: {
    sessionID: string
    text: string
    description: string
    resume: boolean
  }): Promise<unknown>
}

/** The supervisor's parent-narration port over the host session domain. */
export interface ParentNarrationPort {
  instruct(parentID: string): Promise<void>
  resumed(
    parentID: string,
    model: {
      readonly providerID: string
      readonly id: string
      readonly variant?: string | undefined
    },
  ): Promise<void>
}

/** The supervisor's standing model-set instruction port. */
export interface AgentInstructionsPort {
  modelSets(sessionID: string): Promise<void>
}

/** Build the standing model-set instruction port (ADP-055). */
export function modelSetInstructions(session: InstructionsSession): AgentInstructionsPort {
  return {
    async modelSets(sessionID) {
      await session.instructions.entry.put({
        sessionID,
        key: MODEL_SETS_NOTE_KEY,
        value: MODEL_SETS_NOTE,
      })
    },
  }
}

/**
 * Build the port. Both calls are awaited by the supervisor's fire-and-forget
 * wrapper, which logs and continues on failure: narration must never block or
 * undo a recovery.
 */
export function parentNarration(session: NarrationSession): ParentNarrationPort {
  return {
    async instruct(parentID) {
      await session.instructions.entry.put({
        sessionID: parentID,
        key: SUBAGENT_NOTE_KEY,
        value: SUBAGENT_NOTE,
      })
    },
    async resumed(parentID, model) {
      await session.synthetic({
        sessionID: parentID,
        text: `A subagent hit an availability limit and was resumed on ${modelLabel(model)}. It is still working; its report will arrive when it finishes.`,
        description: "Subagent resumed",
        resume: false,
      })
    },
  }
}
