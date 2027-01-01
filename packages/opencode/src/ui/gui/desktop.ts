/**
 * OpenCode Desktop Psychoscript window half (ADP-024/034/035).
 * Thin adapter: registers the native settings page, the palette/`/adaptive`
 * command that drives the shared dialog controller, and the composer pill for
 * sessions parked until quota returns. All state comes from the server over
 * typed RPC; no routing logic lives here.
 */
import type { Receipt } from "@coool/adaptive-core/state/receipts/index"

import type { StatusSnapshot } from "@coool/adaptive-core/status"
import type { OperatingMode } from "@coool/adaptive-core/routing/scheduler/types"
import { waitingLabel, waitingSessions } from "@coool/adaptive-core/flow/waiting"
import type { MainMenuChoice } from "@coool/adaptive-core/flow/controller"
import type { Pin } from "@coool/adaptive-core/routing/set-policy/types"
import { defaultSettings } from "@coool/adaptive-core/state/settings/parse"
import type { Settings } from "@coool/adaptive-core/state/settings/types"
import { adaptiveGuiApi, type GuiApi } from "./api.js"
import { cacheModels, createGuiCache, type GuiCacheState } from "./cache.js"
import { createFlowDialog } from "./flow-dialog.js"
import {
  fetchModelSummaries,
  modelSummaries,
  openAdaptive,
  ownSession,
  rpcDirectory,
  type AdaptiveFlowDeps,
} from "./flow.js"
import type {
  HostServices,
  PluginLibraryLike,
  UiChild,
  UiLibraryLike,
  UiNode,
  ViewLike,
  WindowContextLike,
} from "./host.js"
import { hostServices } from "./host.js"
import { GUI_PAGE_ID, SETTINGS_TARGET_ID } from "./constants.js"
import { createRpcClient } from "./rpc.js"
import {
  footerChip,
  modeChoices,
  parseModeValue,
  parseSessionMode,
  receiptLines,
  statusRows,
  type FooterChip,
} from "./view.js"

const RECEIPTS_PREVIEW_LIMIT = 5
const EVENT_PREFIX = "rpc.coool.adaptive."
const PAGE_DESCRIPTION = "Model sets, pins, operating mode and resource health"

export interface SettingsPageState {
  readonly snapshot: StatusSnapshot | undefined
  readonly receipts: readonly Receipt[]
  readonly saved: boolean
  readonly onModeChange: (mode: OperatingMode) => void
  readonly onOpen: (initial?: MainMenuChoice) => void
}

function settingsRowNode(
  ui: UiLibraryLike,
  row: ReturnType<typeof statusRows>[number],
  snapshot: StatusSnapshot | undefined,
  onModeChange: (mode: OperatingMode) => void,
): UiNode {
  const key = `adaptive-row-${row.id}`
  const id = row.id === "mode" ? SETTINGS_TARGET_ID : `adaptive-${row.id}`
  if (row.id === "mode" && snapshot !== undefined) {
    return ui.settingsRow(
      { key, id, title: row.label, description: "Global operating mode" },
      ui.select({
        key: "adaptive-mode-select",
        value: snapshot.mode,
        options: modeChoices(snapshot.mode).map((choice) => ({
          value: choice.value,
          label: choice.title,
        })),
        onChange: (event: { readonly value?: string }) => {
          const value = parseModeValue(event.value ?? "")
          if (value !== undefined) onModeChange(value)
        },
      }),
    )
  }
  if (row.tone === "warning") {
    return ui.settingsRow(
      { key, id, title: row.label },
      ui.badge({
        key: `adaptive-${row.id}-value`,
        text: row.value,
        variant: "warning",
      }),
    )
  }
  return ui.settingsRow({ key, id, title: row.label, description: row.value })
}

function settingsActionRow(
  ui: UiLibraryLike,
  key: string,
  title: string,
  description: string,
  buttonText: string,
  onOpen: (initial?: MainMenuChoice) => void,
): UiChild {
  const initial = key === "all" ? undefined : key
  return ui.settingsRow(
    {
      key: `adaptive-open-${key}`,
      id: `adaptive-open-${key}`,
      title,
      description,
    },
    ui.button({
      key: `adaptive-open-${key}-button`,
      text: buttonText,
      onPress: () => {
        onOpen(initial as MainMenuChoice | undefined)
      },
    }),
  )
}

/** Pure view builder for the native settings page (testable without the host). */
export function renderSettingsPage(ui: UiLibraryLike, state: SettingsPageState): UiNode {
  const rows = statusRows(state.snapshot).map((row) =>
    settingsRowNode(ui, row, state.snapshot, state.onModeChange),
  )
  const children: UiChild[] = [
    ui.settingsList({ key: "adaptive-status-list", title: "Status" }, rows),
    ui.settingsList({ key: "adaptive-controls-list", title: "Settings" }, [
      settingsActionRow(ui, "pin", "Global pin", "Pin a model or model set", "Edit…", state.onOpen),
      settingsActionRow(
        ui,
        "models",
        "Model sets",
        "Models, descriptions, default and pin-only",
        "Edit…",
        state.onOpen,
      ),
      settingsActionRow(ui, "mode", "Mode", "Off, Observe or Active", "Edit…", state.onOpen),
      settingsActionRow(
        ui,
        "all",
        "All Adaptive controls",
        "Pins, diagnostics, parked work and receipts",
        "Open…",
        state.onOpen,
      ),
    ]),
  ]
  if (state.saved) {
    children.push(
      ui.text("Saved", {
        key: "adaptive-saved",
        role: "status",
        size: 12,
        color: "status-success",
      }),
    )
  }
  if (state.snapshot !== undefined) {
    const lines = receiptLines(state.receipts).slice(0, RECEIPTS_PREVIEW_LIMIT)
    const receiptRows: UiChild[] =
      lines.length === 0
        ? [
            ui.settingsRow({
              key: "adaptive-receipt-empty",
              id: "adaptive-receipt-empty",
              title: "No decisions recorded yet.",
            }),
          ]
        : lines.map((line, index) =>
            ui.settingsRow({
              key: `adaptive-receipt-${String(index)}`,
              id: `adaptive-receipt-${String(index)}`,
              title: line,
            }),
          )
    children.push(
      ui.settingsList({ key: "adaptive-receipts-list", title: "Recent receipts" }, receiptRows),
    )
  }
  return ui.col({ key: "adaptive-page", w: "full", gap: 16 }, children)
}

/** Pure view builder for the composer toolbar footer chip. */
export function renderFooterChip(
  ui: UiLibraryLike,
  chip: FooterChip | null,
  onPress: () => void,
): UiNode | null {
  if (chip === null) return null
  return ui.pill({
    key: "adaptive-footer-chip",
    text: chip.text,
    icon: "sliders",
    ...(chip.tone === undefined ? {} : { tone: chip.tone }),
    onPress,
  })
}

function registerWindow(context: WindowContextLike, ui: UiLibraryLike): void {
  const host: HostServices = hostServices(context)
  const rpc = createRpcClient(host.server)
  const directory = (): string | undefined => rpcDirectory(host)
  const panel: GuiApi = adaptiveGuiApi(rpc, directory)
  const changed = context.CreateSignal()
  const flowChanged = context.CreateSignal()
  const editor = context.CreateEditor("")
  const flow = createFlowDialog(host, ui, editor, flowChanged)
  let disposed = false
  let saved = false
  let pageRead = 0
  let cacheReady = false
  const cacheState: GuiCacheState = {
    settings: defaultSettings(),
    snapshot: undefined,
    receipts: [],
    models: modelSummaries(host),
    doctor: [],
    overrides: new Map<string, OperatingMode | null>(),
    pins: new Map<string, Pin>(),
  }

  const waiting: {
    sessions: Record<string, number | null>
    now: number
    mode: OperatingMode | null
    configured: boolean | undefined
  } = {
    sessions: {},
    now: 0,
    mode: null,
    configured: undefined,
  }
  const applyStatus = (next: StatusSnapshot | undefined): void => {
    if (next === undefined) return
    waiting.sessions = waitingSessions(next)
    waiting.now = host.system.Now()
    waiting.mode = next.mode
    waiting.configured = next.sets.some((set) => set.exists && set.resources.length > 0)
  }

  const cache = createGuiCache({
    rpc,
    directory,
    state: cacheState,
    isDisposed: () => disposed,
    onWriteDone: () => {
      void refreshPage()
      cache.refreshDoctor()
    },
  })

  const refreshPage = async (): Promise<void> => {
    pageRead += 1
    const read = pageRead
    const [nextSnapshot, nextReceipts] = await Promise.all([panel.status(), panel.receipts()])
    const nextSettings =
      nextSnapshot === undefined
        ? undefined
        : await rpc.call<Settings>("settings.get", undefined, directory()).catch(() => undefined)
    if (disposed || read !== pageRead) return
    if (nextSettings !== undefined) {
      cacheState.settings = nextSettings
      cacheReady = nextSnapshot !== undefined
    }
    cacheState.snapshot = nextSnapshot
    cacheState.receipts = nextReceipts ?? []
    applyStatus(cacheState.snapshot)
    changed.Fire()
  }

  const updateMode = async (mode: OperatingMode): Promise<void> => {
    const ok = await panel.update({ mode })
    if (disposed) return
    saved = ok
    await refreshPage()
  }

  let waitingRead = 0
  const refreshWaiting = async (): Promise<void> => {
    waitingRead += 1
    const read = waitingRead
    try {
      const next = await rpc.call<StatusSnapshot>("status.get", undefined, directory())
      if (disposed || read !== waitingRead) return
      applyStatus(next)
      changed.Fire()
    } catch {
      // Keep the last known wait across a failed read.
    }
  }

  const trackedOverrides = new Set<string>()
  const pendingOverrides = new Set<string>()
  const refreshOverride = (sessionID: string): void => {
    if (pendingOverrides.has(sessionID)) return
    pendingOverrides.add(sessionID)
    void rpc
      .call<{ readonly mode?: unknown }>("session-mode.get", { sessionID }, directory())
      .then((result) => {
        pendingOverrides.delete(sessionID)
        if (disposed) return
        cacheState.overrides.set(sessionID, parseSessionMode(result.mode))
        changed.Fire()
      })
      .catch(() => {
        pendingOverrides.delete(sessionID)
      })
  }
  const ensureOverride = (sessionID: string): void => {
    trackedOverrides.add(sessionID)
    if (!cacheState.overrides.has(sessionID)) refreshOverride(sessionID)
    if (!cacheState.pins.has(sessionID)) cache.refreshSessionPin(sessionID)
  }

  const hostModels = modelSummaries(host)
  const flowDeps: AdaptiveFlowDeps = {
    api: cache.api,
    actions: cache.actions,
    models: () => cacheModels(cacheState, hostModels),
    ready: () => cacheReady,
  }

  const openFlow = (initial?: MainMenuChoice): Promise<void> => {
    const sessionID = ownSession(host)?.id
    if (sessionID !== undefined) {
      trackedOverrides.add(sessionID)
      if (!cacheState.overrides.has(sessionID)) refreshOverride(sessionID)
      if (!cacheState.pins.has(sessionID)) cache.refreshSessionPin(sessionID)
    }
    return openAdaptive(host, flow, initial, flowDeps)
  }

  context.AddSettingsPage({
    id: GUI_PAGE_ID,
    title: "OpenCode Adaptive",
    description: PAGE_DESCRIPTION,
    icon: "sliders",
    entries: [
      { id: SETTINGS_TARGET_ID, title: "OpenCode Adaptive", description: PAGE_DESCRIPTION },
    ],
    render: (view: ViewLike) =>
      view.Memo("adaptive-page", changed.Version(), () =>
        renderSettingsPage(ui, {
          snapshot: cacheState.snapshot,
          receipts: cacheState.receipts,
          saved,
          onModeChange: (mode) => {
            void updateMode(mode)
          },
          onOpen: (initial) => {
            void openFlow(initial)
          },
        }),
      ),
  })

  context.AddCommand({
    id: "open",
    title: "OpenCode Adaptive",
    description: PAGE_DESCRIPTION,
    group: "Adaptive",
    suggested: true,
    slash: { name: "adaptive" },
    run: () => openFlow(),
  })

  context.AddDialog({
    id: "flow",
    title: "OpenCode Adaptive",
    size: "tall",
    layer: "standard",
    render: (view: ViewLike, props: { readonly data?: unknown }) =>
      view.Memo("adaptive-flow", flowChanged.Version(), () => flow.render(props)),
    onDismiss: () => {
      flow.dismiss()
    },
  })

  // Work parks and resumes on the server without any GUI action (a failed
  // execution, the wake timer), so the pill polls; a failed read keeps the
  // last known state.
  context.AddComposerPill({
    id: "waiting",
    show: (props: { readonly sessionId: string }) => {
      const resumeAt = waiting.sessions[props.sessionId]
      if (resumeAt === undefined) return undefined
      const label = waitingLabel(resumeAt, waiting.now)
      return {
        label: label.charAt(0).toUpperCase() + label.slice(1),
        icon: "status",
        tone: "warning",
        title: "Waiting for quota: Adaptive continues this session automatically",
      }
    },
  })

  context.AddSlot({
    id: "adaptive-footer",
    at: "composer.toolbar",
    render: (view: ViewLike, props: { readonly sessionId?: string }) => {
      const sessionID = props.sessionId
      if (sessionID !== undefined) ensureOverride(sessionID)
      return view.Memo("adaptive-footer", changed.Version(), () => {
        const override = sessionID === undefined ? undefined : cacheState.overrides.get(sessionID)
        const resumeAt = sessionID === undefined ? undefined : waiting.sessions[sessionID]
        return renderFooterChip(
          ui,
          footerChip({
            mode: waiting.mode,
            override,
            resumeAt,
            configured: waiting.configured,
            now: waiting.now,
          }),
          () => {
            void openFlow()
          },
        )
      })
    },
  })

  const refreshAll = (): void => {
    void refreshPage()
    void refreshWaiting()
    cache.refreshDoctor()
    void fetchModelSummaries(host).then((models) => {
      cacheState.models = [...models]
    })
    for (const sessionID of trackedOverrides) {
      refreshOverride(sessionID)
      cache.refreshSessionPin(sessionID)
    }
  }
  host.server.OnEvent(EVENT_PREFIX).Connect(refreshAll)
  host.server.Connected.Connect(refreshAll)
  host.sessions.RoutedChanged.Connect(refreshAll)
  refreshAll()
  const poll = setInterval(() => {
    void refreshWaiting()
    void refreshPage()
  }, 1000)
  const heartbeat = setInterval(() => {
    changed.Fire()
  }, 300)
  context.Disposing.Connect(() => {
    disposed = true
    clearInterval(poll)
    clearInterval(heartbeat)
    flow.finish()
  })
}

/** Recovery surfaces never throw; a broken window simply contributes nothing. */
export function defineAdaptivePlugin(plugin: PluginLibraryLike, ui: UiLibraryLike): unknown {
  return plugin.defineWindow((context) => {
    try {
      registerWindow(context, ui)
    } catch (error: unknown) {
      console.error("OpenCode Adaptive GUI failed to register", error)
    }
  })
}
