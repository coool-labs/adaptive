import { Plugin } from "@opencode/plugin"
import { isCodexHeaderName } from "@coool/adaptive-core/sensors/codex-capacity/index"
import {
  adaptiveCommand,
  goalSurface,
  formSurface,
  modeForms,
  modelSetCatalogTool,
  modelSetInstructions,
  parentNarration,
  phoneNotifications,
  pushDomain,
  processLedger,
  registerSessionHooks,
  selectModelSetTool,
  subscribeEvents,
  subscribeSessions,
  unrefTimeout,
} from "./adapters/opencode/index.js"
import type {
  FormReplyEvent,
  ModeFormSource,
  SessionSubscription,
} from "./adapters/opencode/index.js"
import type { Pin } from "@coool/adaptive-core/routing/set-policy/types"
import type { Settings } from "@coool/adaptive-core/state/settings/index"
import type { PatchResult } from "@coool/adaptive-core/state/settings/types"
import type { SessionPinSetResult } from "@coool/adaptive-core/state/session-pins/types"
import type { SessionModeSetResult } from "@coool/adaptive-core/state/session-modes/types"
import type { OperatingMode } from "@coool/adaptive-core/routing/scheduler/types"
import { PLUGIN_ID } from "./plugin-id.js"
import { adaptiveRpc } from "./rpc/definition.js"
import { adaptiveRpcHandlers, patchSettings } from "./rpc/handlers.js"
import type { RpcRegistration } from "@opencode/plugin/promise/rpc"
import type { AdaptiveRpcEmit } from "./rpc/handlers.js"
import { Supervisor, logFailOpen } from "./supervisor/index.js"

export { PLUGIN_ID } from "./plugin-id.js"

/**
 * Entry point wired into OpenCode via `opencode.json(c)`. Setup glues the
 * adapter touchpoints (session hooks, event subscription, storage) to the
 * supervisor and returns a cleanup that disposes every registration.
 * All supervision errors are fail-open (ADP-031): the supervisor's public
 * entry points never throw; the event pump's stream errors are logged.
 */
export default Plugin.define({
  id: PLUGIN_ID,
  async setup(context) {
    // The phone surface is optional (ADP-069): hosts before the push/form
    // release omit it, and every use is feature-detected rather than assumed.
    const push = pushDomain(context)
    const phones = push === undefined ? undefined : phoneNotifications(push, Date.now)
    const supervisor = new Supervisor({
      session: context.session,
      model: context.model,
      storage: context.storage,
      clock: () => Date.now(),
      schedule: unrefTimeout,
      ledger: processLedger(),
      goal: goalSurface(context.rpc, context.session),
      parent: parentNarration(context.session),
      instructions: modelSetInstructions(context.session),
      ...(phones !== undefined ? { phones } : {}),
    })
    // Every disposal settles independently: a failing dispose is logged, never
    // allowed to mask the other disposals or (during rollback) the original
    // setup error. Disposals are awaited so a late rejection cannot land after
    // the host considers the plugin gone.
    const disposals: { name: string; dispose: () => void | Promise<void> }[] = []
    const settled = async (name: string, dispose: () => void | Promise<void>): Promise<void> => {
      try {
        await dispose()
      } catch (error) {
        logFailOpen(name, error)
      }
    }
    const settledAll = async (): Promise<void> => {
      for (const { name, dispose } of disposals) {
        await settled(name, dispose)
      }
    }
    // The supervisor arms its parked-work wake on construction, so it is
    // disposed even when a later setup step throws.
    disposals.push({
      name: "wake",
      dispose: () => {
        supervisor.dispose()
      },
    })
    const hooks = await registerSessionHooks(
      context.session,
      {
        onRetry: async (input) => {
          await supervisor.handleRetry(input)
        },
        onModelRequest: async (report) => {
          await supervisor.handleReport(report)
        },
        onHttpResponse: async (report) => {
          await supervisor.handleReport(report)
        },
        onIdle: async (report) => {
          await supervisor.handleReport(report)
        },
        onPrompt: async (report) => {
          await supervisor.handleReport(report)
        },
      },
      { capture: isCodexHeaderName },
    ).catch(async (error: unknown) => {
      await settledAll()
      throw error
    })
    const subscription = subscribeSessions(
      context.event,
      (report) => {
        void supervisor.handleReport(report)
      },
      (error) => {
        logFailOpen("events", error)
      },
    )
    for (const [index, hookRegistration] of hooks.entries()) {
      disposals.push({ name: `hook ${String(index)}`, dispose: () => hookRegistration.dispose() })
    }
    disposals.push({
      name: "events",
      dispose: () => {
        subscription.dispose()
      },
    })
    // Agent-facing model-set catalog and one-shot selection (ADP-069).
    // Typed RPC (ADP-034/036): the only channel to the control surfaces.
    // The settings-changed emitter resolves the registration lazily: handlers
    // only run after `register` resolves, so the holder is always populated.
    const rpcHolder: { registration?: RpcRegistration<typeof adaptiveRpc> } = {}
    const emit: AdaptiveRpcEmit = (...args) =>
      // The correlated tuple pairing is checked by the handler types; the
      // registration forwards it to the host emitter untouched.
      rpcHolder.registration?.events.emit(...args)
    try {
      const toolRegistration = await context.tool.transform((editor) => {
        editor.add(modelSetCatalogTool((sessionID) => supervisor.agentCatalog(sessionID)))
        editor.add(
          selectModelSetTool((sessionID, setId, target) =>
            supervisor.noteAgentSelection(sessionID, setId, target),
          ),
        )
      })
      disposals.push({ name: "tools", dispose: () => toolRegistration.dispose() })
      const rpcRegistration = await context.rpc.register(
        adaptiveRpc,
        adaptiveRpcHandlers(supervisor, emit),
      )
      rpcHolder.registration = rpcRegistration
      disposals.push({ name: "rpc", dispose: () => rpcRegistration.dispose() })
      // The web UI never mounts plugin GUI bundles, but it lists server
      // commands in the composer's slash menu (ADP-034), and the mobile apps
      // render the status as a native form when the host exposes one
      // (ADP-069).
      const say = (sessionID: string, text: string): Promise<unknown> =>
        // The timeline shows a synthetic message as a notice only when it has
        // a description, and labels it with that description.
        context.session.synthetic({ sessionID, text, description: text, resume: false })
      const checkPin = (
        pin: Pin,
        settings: Settings,
      ): { ok: true; pin: Pin } | { ok: false; errors: readonly string[] } => {
        if (pin.kind === "set") {
          const set = settings.sets.find((candidate) => candidate.id === pin.setId)
          if (set === undefined) {
            return { ok: false, errors: [`no model set ${JSON.stringify(pin.setId)}`] }
          }
          if (set.models.length === 0) {
            return {
              ok: false,
              errors: [`model set ${JSON.stringify(set.label)} has no models — add a model first`],
            }
          }
        }
        return { ok: true, pin }
      }
      const setGlobalPin = async (pin: Pin): Promise<PatchResult> => {
        try {
          const checked = checkPin(pin, await supervisor.settings())
          if (!checked.ok) return { ok: false, errors: checked.errors }
          return await patchSettings(supervisor, emit, { pin: checked.pin })
        } catch (error: unknown) {
          logFailOpen("pin", error)
          return { ok: false, errors: ["internal error"] }
        }
      }
      const setSessionMode = async (
        sessionID: string,
        mode: OperatingMode | null,
      ): Promise<SessionModeSetResult> => {
        try {
          await supervisor.setSessionMode(sessionID, mode)
          // The session-mode event is the RPC path's announcement; command
          // replies are immediate, so emit it here for the same live refresh.
          void emit("session-mode-changed", { sessionID })
          return { ok: true }
        } catch (error: unknown) {
          logFailOpen("session-mode", error)
          return { ok: false, errors: ["internal error"] }
        }
      }
      const setSessionPin = async (sessionID: string, pin: Pin): Promise<SessionPinSetResult> => {
        try {
          const checked = checkPin(pin, await supervisor.settings())
          if (!checked.ok) return { ok: false, errors: checked.errors }
          await supervisor.setSessionPin(sessionID, checked.pin)
          void emit("session-pin-changed", { sessionID })
          return { ok: true }
        } catch (error: unknown) {
          logFailOpen("session-pin", error)
          return { ok: false, errors: ["internal error"] }
        }
      }
      const modeSurface: ModeFormSource = {
        status: () => supervisor.status(),
        settings: () => supervisor.settings(),
        setMode: (mode) => patchSettings(supervisor, emit, { mode }),
      }
      const formApi = formSurface(context.session)
      const forms =
        formApi === undefined ? undefined : modeForms({ form: formApi }, modeSurface, say)
      const formSubscription: SessionSubscription | undefined =
        forms === undefined
          ? undefined
          : subscribeEvents<FormReplyEvent>(
              context.event,
              ["form.replied"] as const, // The picker is the only form we read.
              (event) => event as FormReplyEvent,
              (event) => {
                void forms.replied(event).catch((error: unknown) => {
                  logFailOpen("form", error)
                })
              },
              (error) => {
                logFailOpen("form-events", error)
              },
            )
      if (formSubscription !== undefined) {
        disposals.push({
          name: "forms",
          dispose: () => {
            formSubscription.dispose()
          },
        })
      }
      const commandRegistration = await context.command.transform((editor) => {
        editor.add(
          adaptiveCommand(
            {
              ...modeSurface,
              setGlobalPin,
              setSessionMode,
              setSessionPin,
              ...(forms !== undefined
                ? { form: (sessionID: string) => forms.open(sessionID) }
                : {}),
            },
            say,
          ),
        )
      })
      disposals.push({ name: "command", dispose: () => commandRegistration.dispose() })
    } catch (error) {
      // Roll back everything already registered so a failure at the tool or
      // rpc stage does not leak live hooks and the event pump.
      await settledAll()
      throw error
    }
    return () => settledAll()
  },
})
