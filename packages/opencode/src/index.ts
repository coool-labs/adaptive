import { Plugin } from "@opencode/plugin"
import { isCodexHeaderName } from "@coool/adaptive-core/sensors/codex-capacity/index"
import {
  adaptiveCommand,
  escalationTool,
  goalSurface,
  formSurface,
  modeForms,
  parentNarration,
  phoneNotifications,
  pushDomain,
  processLedger,
  registerSessionHooks,
  subscribeEvents,
  subscribeSessions,
  tierTool,
  unrefTimeout,
} from "./adapters/opencode/index.js"
import type {
  FormReplyEvent,
  ModeFormSource,
  SessionSubscription,
} from "./adapters/opencode/index.js"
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
    // The typed escalation tool (T-18, ADP-015): the agent's self-report
    // surface for stronger capability, applied at the next safe boundary.
    // The tier tool (ADP-055): the agent declares the task's tier for the next
    // admission; the declaration is one-shot and never pins the session.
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
        editor.add(
          escalationTool((sessionID, reason, evidence) =>
            supervisor.noteEscalationRequest(sessionID, reason, evidence),
          ),
        )
        editor.add(tierTool((sessionID, tier) => supervisor.noteTierRequest(sessionID, tier)))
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
      const modeSurface: ModeFormSource = {
        status: () => supervisor.status(),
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
