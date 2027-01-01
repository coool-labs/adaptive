/**
 * Desktop adapter for the shared `/adaptive` dialog flow (ADP-034): host
 * dialogs, toasts and the model catalog mapped onto the same controller the
 * TUI runs. No routing logic lives here.
 */
import { runAdaptive } from "@coool/adaptive-core/flow/controller"
import type { AdaptiveActions } from "@coool/adaptive-core/flow/actions"
import type {
  AdaptiveApi,
  AdaptiveView,
  MainMenuChoice,
} from "@coool/adaptive-core/flow/controller"
import { errorText } from "@coool/adaptive-core/flow/options"
import type { ModelSummary } from "@coool/adaptive-core/flow/tiers"
import { OPENCODE_COPY } from "../copy.js"
import { createAdaptiveActions, createAdaptiveApi } from "./api.js"
import { FLOW_CANCELLED, isFlowCancelled, type FlowDialog } from "./flow-dialog.js"
import type { HostServices, SessionLike } from "./host.js"
import { createRpcClient } from "./rpc.js"

/** The session the flow steers: only a session owned by this window's server. */
export function ownSession(host: HostServices): SessionLike | undefined {
  const session = host.sessions.Routed()
  if (session === null || session === undefined) return undefined
  const current = host.servers.Current()
  if (
    current !== null &&
    current !== undefined &&
    current !== "" &&
    session.serverId !== undefined &&
    session.serverId !== current
  ) {
    return undefined
  }
  return session
}

/** RPC location: the routed session's workspace for project-local installs. */
export function rpcDirectory(host: HostServices): string | undefined {
  return ownSession(host)?.directory
}

export function modelSummaries(host: Pick<HostServices, "models">): ModelSummary[] {
  return host.models.List().map((entry) => ({
    providerID: entry.providerId,
    modelID: entry.modelId,
    name: entry.name,
    variants: [],
  }))
}

function parseModelCatalog(json: unknown): ModelSummary[] | undefined {
  if (typeof json !== "object" || json === null || !("data" in json) || !Array.isArray(json.data)) {
    return undefined
  }
  const summaries: ModelSummary[] = []
  for (const item of json.data) {
    if (typeof item !== "object" || item === null) continue
    const record = item as Record<string, unknown>
    const providerID = record["providerID"]
    const modelID = record["modelID"]
    const name = record["name"]
    if (typeof providerID !== "string" || typeof modelID !== "string" || typeof name !== "string") {
      continue
    }
    const variants: string[] = []
    const rawVariants = record["variants"]
    if (Array.isArray(rawVariants)) {
      for (const variant of rawVariants) {
        if (
          typeof variant === "object" &&
          variant !== null &&
          typeof (variant as Record<string, unknown>)["id"] === "string"
        ) {
          variants.push((variant as { readonly id: string }).id)
        }
      }
    }
    summaries.push({ providerID, modelID, name, variants })
  }
  return summaries
}

/**
 * Reads the server's model catalog with variants (the Desktop `Models.List`
 * summary omits them), falling back to the window catalog when the read fails.
 */
export async function fetchModelSummaries(host: HostServices): Promise<ModelSummary[]> {
  const directory = rpcDirectory(host)
  const query =
    directory === undefined ? "" : `?location%5Bdirectory%5D=${host.server.EncodeUri(directory)}`
  try {
    const response = await host.server.RequestAsync("GET", `/api/model${query}`)
    if (response.ok) {
      const parsed = parseModelCatalog(response.json)
      if (parsed !== undefined) return parsed
    }
  } catch {
    // Fall back to the host catalog below.
  }
  return modelSummaries(host)
}

export function guiView(host: HostServices, flow: FlowDialog): AdaptiveView {
  return {
    select: (spec) => flow.select(spec),
    selectPaged: (spec) => flow.selectPaged(spec),
    confirm: (spec) => flow.confirm(spec),
    input: (spec) => flow.input(spec),
    alert: (spec) => flow.alert(spec),
    table: (spec) => flow.table({ title: spec.title, lines: spec.lines }),
    toast: (message, variant) => {
      host.toast.Show({ title: message, variant })
    },
  }
}

/** Optional Desktop cache layer; the plain typed-RPC adapter is the default. */
export interface AdaptiveFlowDeps {
  readonly api: AdaptiveApi
  readonly actions: AdaptiveActions
  readonly models: () => readonly ModelSummary[]
  /** False before the cache has hydrated; the first flow then uses live RPC. */
  readonly ready?: () => boolean
}

const flowTokens = new WeakMap<FlowDialog, object>()

/** Rejects late dialog calls from an invocation that has been superseded. */
export function guardedView(baseView: AdaptiveView, active: () => boolean): AdaptiveView {
  const guarded = <T>(run: () => Promise<T>): Promise<T> =>
    active() ? run() : Promise.reject(FLOW_CANCELLED)
  return {
    select: (spec) => guarded(() => baseView.select(spec)),
    selectPaged: (spec) => guarded(() => baseView.selectPaged(spec)),
    confirm: (spec) => guarded(() => baseView.confirm(spec)),
    input: (spec) => guarded(() => baseView.input(spec)),
    alert: (spec) => guarded(() => baseView.alert(spec)),
    table: (spec) => guarded(() => baseView.table(spec)),
    toast: (message, variant) => {
      if (active()) baseView.toast(message, variant)
    },
  }
}

/** Runs the `/adaptive` flow; every failure becomes an error toast, never a throw. */
export async function openAdaptive(
  host: HostServices,
  flow: FlowDialog,
  initial?: MainMenuChoice,
  deps?: AdaptiveFlowDeps,
): Promise<void> {
  const token = {}
  flowTokens.set(flow, token)
  const view = guardedView(guiView(host, flow), () => flowTokens.get(flow) === token)
  const rpc = createRpcClient(host.server)
  const directory = (): string | undefined => rpcDirectory(host)
  const session = ownSession(host)
  let loadedDeps: AdaptiveFlowDeps
  if (deps !== undefined && (deps.ready === undefined || deps.ready())) {
    loadedDeps = deps
  } else {
    const models = await fetchModelSummaries(host)
    loadedDeps = {
      api: createAdaptiveApi(rpc, directory),
      actions: createAdaptiveActions(rpc, directory),
      models: () => models,
    }
  }
  try {
    flow.reset()
    flow.begin()
    await runAdaptive(
      {
        copy: OPENCODE_COPY,
        api: loadedDeps.api,
        view,
        clock: () => host.system.Now(),
        actions: loadedDeps.actions,
        models: loadedDeps.models,
        ...(session === undefined ? {} : { sessionID: session.id }),
      },
      initial,
    )
  } catch (error: unknown) {
    if (!isFlowCancelled(error)) host.toast.Show({ title: errorText(error), variant: "error" })
  } finally {
    if (flowTokens.get(flow) === token) {
      flowTokens.delete(flow)
      flow.finish()
    }
  }
}
