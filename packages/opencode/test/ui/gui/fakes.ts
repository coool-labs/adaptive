import type {
  DialogServiceLike,
  EditorLike,
  HostServices,
  ModelEntryLike,
  ScriptSignalLike,
  ServerServiceLike,
  SessionLike,
  SignalLike,
  ToastSpecLike,
  UiChild,
  UiLibraryLike,
  UiNode,
  WindowContextLike,
} from "../../../src/ui/gui/host.js"
import type { DesktopResponse } from "../../../src/ui/gui/rpc.js"
import { createFlowDialog, type FlowDialog } from "../../../src/ui/gui/flow-dialog.js"

export interface SelectSpecLike {
  readonly title: string
  readonly body?: string
  readonly placeholder?: string
  readonly options: readonly {
    readonly value: string
    readonly label: string
    readonly description?: string
  }[]
  readonly value?: string
}

export interface ConfirmSpecLike {
  readonly title: string
  readonly body?: string
}

export interface AlertSpecLike {
  readonly title: string
  readonly body?: string
}

export interface UiNodeRecord {
  readonly kind: string
  readonly props: Readonly<Record<string, unknown>>
  readonly children: readonly UiNodeRecord[]
  readonly control?: UiNodeRecord
}

function record(value: unknown): UiNodeRecord {
  return value as UiNodeRecord
}

function children(values?: readonly UiChild[]): UiNodeRecord[] {
  if (values === undefined) return []
  return values.filter(
    (value): value is UiNodeRecord => typeof value === "object" && value !== null,
  )
}

const BOOLEAN_UI_PROPS = [
  "shrink",
  "wrap",
  "scrollY",
  "scrollX",
  "focusGroup",
  "autofocus",
  "selectable",
  "noWrap",
  "mono",
  "clearable",
] as const

const NUMBER_UI_PROPS = [
  "grow",
  "gap",
  "px",
  "py",
  "pt",
  "pr",
  "pb",
  "pl",
  "minH",
  "minW",
  "maxH",
  "maxW",
  "m",
  "mx",
  "my",
  "mt",
  "mr",
  "mb",
  "ml",
  "radius",
  "lineHeight",
] as const

/** Reject host-invalid UI prop types before the real Deskop validator does. */
export function assertUiProps(kind: string, props: Readonly<Record<string, unknown>>): void {
  for (const name of BOOLEAN_UI_PROPS) {
    if (props[name] !== undefined && typeof props[name] !== "boolean") {
      throw new Error(`${kind}.${name} must be a boolean, got ${typeof props[name]}`)
    }
  }
  for (const name of NUMBER_UI_PROPS) {
    if (props[name] !== undefined && typeof props[name] !== "number") {
      throw new Error(`${kind}.${name} must be a number, got ${typeof props[name]}`)
    }
  }
  if (kind === "text" && props["size"] !== undefined && typeof props["size"] !== "number") {
    throw new Error(`text.size must be a number, got ${typeof props["size"]}`)
  }
}

/** Recording UI library: each constructor returns a plain inspectable tree node. */
export function fakeUi(): { ui: UiLibraryLike; created: UiNodeRecord[] } {
  const created: UiNodeRecord[] = []
  const make = (
    kind: string,
    props: Readonly<Record<string, unknown>>,
    kids: readonly UiChild[] = [],
    control?: unknown,
  ): UiNode => {
    assertUiProps(kind, props)
    const node: UiNodeRecord = {
      kind,
      props,
      children: children(kids),
      ...(control === undefined ? {} : { control: record(control) }),
    }
    created.push(node)
    return node
  }
  const ui: UiLibraryLike = {
    col: (props, kids) => make("col", props, kids),
    row: (props, kids) => make("row", props, kids),
    box: (props, kids) => make("box", props, kids),
    text: (content, props) => make("text", { ...(props ?? {}), content }),
    settingsList: (props, rows) => make("settingsList", props, rows),
    settingsRow: (props, control) => make("settingsRow", props, [], control),
    select: (props) => make("select", props),
    badge: (props) => make("badge", props),
    button: (props) => make("button", props),
    dialogHeader: (props) => make("dialogHeader", props),
    field: (props) => make("field", props),
    listbox: (props, kids) => make("listbox", props, kids),
    option: (props, kids) => make("option", props, kids),
    pill: (props) => make("pill", props),
  }
  return { ui, created }
}

export function walk(node: UiNodeRecord): UiNodeRecord[] {
  return [
    node,
    ...node.children.flatMap(walk),
    ...(node.control === undefined ? [] : walk(node.control)),
  ]
}

export interface RecordedRequest {
  readonly method: string
  readonly path: string
  readonly body: unknown
}

export interface SignalRecorder<TArgs extends unknown[] = unknown[]> {
  readonly signal: SignalLike<TArgs>
  readonly callbacks: ((...args: TArgs) => void)[]
  fire(...args: TArgs): void
}

export function signalRecorder<TArgs extends unknown[] = []>(): SignalRecorder<TArgs> {
  const callbacks: ((...args: TArgs) => void)[] = []
  return {
    signal: {
      Connect: (callback) => {
        callbacks.push(callback)
      },
    },
    callbacks,
    fire: (...args) => {
      for (const callback of [...callbacks]) callback(...args)
    },
  }
}

export interface FakeHostOptions {
  readonly session?: SessionLike | null | undefined
  readonly serverKey?: string | null | undefined
  readonly currentServer?: string | null | undefined
  readonly models?: readonly ModelEntryLike[]
  readonly now?: number
  readonly rpc?: (
    method: string,
    path: string,
    body?: unknown,
  ) => DesktopResponse | Promise<DesktopResponse>
  readonly select?: (
    spec: SelectSpecLike,
  ) => string | null | undefined | Promise<string | null | undefined>
  readonly confirm?: (spec: ConfirmSpecLike) => boolean | Promise<boolean>
  readonly alert?: (spec: AlertSpecLike) => void | Promise<void>
  readonly onDialogClose?: () => void
}

export interface FakeHost {
  readonly host: HostServices
  readonly requests: RecordedRequest[]
  readonly selectSpecs: SelectSpecLike[]
  readonly confirmSpecs: ConfirmSpecLike[]
  readonly alertSpecs: AlertSpecLike[]
  readonly toasts: ToastSpecLike[]
  readonly dialogOpened: { id: string; data: unknown }[]
  closeCalls: number
  readonly eventPrefixes: string[]
  readonly events: SignalRecorder<[unknown]>
  readonly connected: SignalRecorder<[boolean]>
  readonly routedChanged: SignalRecorder
  setSession(session: SessionLike | null | undefined): void
  setCurrentServer(server: string | null | undefined): void
  setNow(now: number): void
  setFlowRenderer(render: ((data: unknown) => UiNode | null) | undefined): void
  redriveFlow(): void
  flowNode(): UiNode | null
  pressFlowButton(label: string): void
}

/** Fakes for the Desktop window services used by the GUI adapter. */
export function fakeHost(options: FakeHostOptions = {}): FakeHost {
  let session = options.session
  let currentServer = options.currentServer ?? options.serverKey
  let now = options.now ?? Date.UTC(2026, 10, 7, 14, 5)
  const requests: RecordedRequest[] = []
  const selectSpecs: SelectSpecLike[] = []
  const confirmSpecs: ConfirmSpecLike[] = []
  const alertSpecs: AlertSpecLike[] = []
  const toasts: ToastSpecLike[] = []
  const dialogOpened: { id: string; data: unknown }[] = []
  const eventPrefixes: string[] = []
  const events = signalRecorder<[unknown]>()
  const connected = signalRecorder<[boolean]>()
  const routedChanged = signalRecorder()
  const state = {
    closeCalls: 0,
    flowRenderer: undefined as ((data: unknown) => UiNode | null) | undefined,
    flowOpen: false,
    flowConsumed: false,
    flowData: undefined as unknown,
    lastFlowNode: undefined as UiNode | null | undefined,
  }
  const requestAsync = async (
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<DesktopResponse> => {
    requests.push({ method, path, body })
    if (options.rpc === undefined) return { ok: true, status: 200, json: { output: {} } }
    return options.rpc(method, path, body)
  }
  const serverService: ServerServiceLike = {
    RequestAsync: requestAsync,
    // Emulates the host's RpcAsync transport by routing through the fake wire handler.
    RpcAsync: (rpcId, method, input, options) => {
      const query =
        options?.directory === undefined
          ? ""
          : `?location%5Bdirectory%5D=${encodeURIComponent(options.directory)}`
      return requestAsync(
        "POST",
        `/api/rpc/${rpcId}/${method}${query}`,
        input === undefined ? {} : { input },
      )
    },
    EncodeUri: (text) => encodeURIComponent(text),
    OnEvent: (prefix) => {
      eventPrefixes.push(prefix)
      return events.signal
    },
    Connected: connected.signal,
  }
  const driveFlow = (node: UiNode): void => {
    state.lastFlowNode = node
    const nodes = walk(record(node))
    if (nodes.some((entry) => entry.props["key"] === "adaptive-flow-loading")) {
      state.flowConsumed = true
      return
    }
    const findButton = (label: string): UiNodeRecord | undefined =>
      nodes.find((entry) => entry.kind === "button" && entry.props["text"] === label)
    const press = (target: UiNodeRecord | undefined): void => {
      const onPress = target?.props["onPress"]
      if (typeof onPress === "function") {
        state.flowConsumed = true
        ;(onPress as () => void)()
      }
    }
    const fallback = (): void => {
      press(findButton("Back") ?? findButton("Cancel"))
    }
    if (nodes.some((entry) => entry.props["key"] === "adaptive-flow-table-scroll")) return
    const header = nodes.find((entry) => entry.kind === "dialogHeader")
    const title =
      typeof header?.props["title"] === "string" ? header.props["title"] : "OpenCode Adaptive"
    const message = nodes.find(
      (entry) => entry.kind === "text" && entry.props["key"] === "adaptive-flow-message",
    )
    const description =
      typeof message?.props["content"] === "string" ? message.props["content"] : ""
    const field = nodes.find((entry) => entry.kind === "field")
    const optionNodes = nodes.filter((entry) => entry.kind === "option")
    const optionByKey = new Map<string, UiNodeRecord>()
    const parsedOptions = optionNodes.map((optionNode) => {
      const texts = walk(optionNode).filter((entry) => entry.kind === "text")
      const titleText = texts[0]?.props["content"]
      const descText = texts[1]?.props["content"]
      const rawKey = typeof optionNode.props["key"] === "string" ? optionNode.props["key"] : ""
      const key = rawKey.startsWith("adaptive-flow-option-")
        ? rawKey.slice("adaptive-flow-option-".length)
        : rawKey
      optionByKey.set(key, optionNode)
      return {
        key,
        label: typeof titleText === "string" ? titleText : "",
        ...(typeof descText === "string" ? { description: descText } : {}),
      }
    })
    if (field !== undefined || nodes.some((entry) => entry.kind === "listbox")) {
      const spec: SelectSpecLike = {
        title,
        options: parsedOptions.map((option) => ({
          value: option.key,
          label: option.label,
          ...(option.description === undefined ? {} : { description: option.description }),
        })),
        ...(typeof field?.props["placeholder"] === "string"
          ? { placeholder: field.props["placeholder"] }
          : {}),
      }
      selectSpecs.push(spec)
      const apply = (picked: string | null | undefined): void => {
        if (picked === null || picked === undefined) {
          fallback()
          return
        }
        const chosen = optionByKey.get(picked)
        if (chosen === undefined) fallback()
        else press(chosen)
      }
      const answer = options.select?.(spec)
      if (answer instanceof Promise) void answer.then(apply)
      else apply(answer)
      return
    }
    if (findButton("Close") !== undefined && findButton("Cancel") === undefined) {
      const spec: AlertSpecLike = { title, body: description }
      alertSpecs.push(spec)
      const close = (): void => {
        press(findButton("Close"))
      }
      const answer = options.alert?.(spec)
      if (answer instanceof Promise) void answer.then(close)
      else close()
      return
    }
    const spec: ConfirmSpecLike = { title, body: description }
    confirmSpecs.push(spec)
    const apply = (confirmed: boolean): void => {
      if (!confirmed) {
        fallback()
        return
      }
      const confirm = nodes.find(
        (entry) => entry.kind === "button" && entry.props["variant"] === "primary",
      )
      press(confirm)
    }
    const answer = options.confirm?.(spec) ?? false
    if (answer instanceof Promise) void answer.then(apply)
    else apply(answer)
  }
  const dialog: DialogServiceLike = {
    Open: (id, data) => {
      dialogOpened.push({ id, data })
      if (id === "flow" && state.flowRenderer !== undefined) {
        if (state.flowOpen) {
          state.flowData = data
          return
        }
        state.flowOpen = true
        state.flowConsumed = false
        state.flowData = data
        const node = state.flowRenderer(data)
        if (node !== null) driveFlow(node)
      } else {
        state.flowOpen = false
      }
    },
    Close: () => {
      state.flowOpen = false
      state.lastFlowNode = undefined
      state.closeCalls += 1
      options.onDialogClose?.()
    },
  }
  const host: HostServices = {
    sessions: {
      Routed: () => session,
      RoutedChanged: routedChanged.signal,
    },
    servers: {
      Current: () => currentServer,
    },
    models: {
      List: () => options.models ?? [],
    },
    dialog,
    toast: {
      Show: (spec) => {
        toasts.push(spec)
      },
    },
    server: serverService,
    system: {
      Now: () => now,
    },
  }
  return {
    host,
    requests,
    selectSpecs,
    confirmSpecs,
    alertSpecs,
    toasts,
    dialogOpened,
    get closeCalls() {
      return state.closeCalls
    },
    set closeCalls(value: number) {
      state.closeCalls = value
    },
    eventPrefixes,
    events,
    connected,
    routedChanged,
    setSession: (next) => {
      session = next
      routedChanged.fire()
    },
    setCurrentServer: (next) => {
      currentServer = next
    },
    setNow: (next) => {
      now = next
    },
    setFlowRenderer: (render) => {
      state.flowRenderer = render
    },
    redriveFlow: () => {
      if (!state.flowOpen) return
      if (!state.flowConsumed) return
      const renderer = state.flowRenderer
      if (renderer === undefined) return
      state.flowConsumed = false
      const node = renderer(state.flowData)
      if (node !== null) driveFlow(node)
    },
    flowNode: () => state.lastFlowNode ?? null,
    pressFlowButton: (label) => {
      const node = state.lastFlowNode
      if (node === undefined || node === null) throw new Error("no flow screen")
      const button = walk(record(node)).find(
        (entry) => entry.kind === "button" && entry.props["text"] === label,
      )
      const onPress = button?.props["onPress"]
      if (typeof onPress !== "function") throw new Error(`no button ${label}`)
      state.flowConsumed = true
      ;(onPress as () => void)()
    },
  }
}

/** Convenience response builders for the RPC envelope. */
export const ok = (output: unknown): DesktopResponse => ({
  ok: true,
  status: 200,
  json: { output },
})
export const voidOk = (): DesktopResponse => ({ ok: true, status: 200, json: {} })
export const fail = (message: string, status = 500): DesktopResponse => ({
  ok: false,
  status,
  error: message,
})

export interface RecordedSettingsPage {
  readonly spec: Record<string, unknown> & {
    render: (view: {
      Memo: (key: string, version: unknown, build: () => UiNode | null | undefined) => UiNode | null
    }) => UiNode | null
  }
}

export interface RecordedDialog {
  readonly spec: Record<string, unknown> & {
    render: (view: unknown, props: { readonly data?: unknown }) => UiNode | null
    onDismiss?: () => void
  }
}

export interface FakeEditor extends EditorLike {
  readonly changed: SignalRecorder<[string]>
}

export interface FakeContext {
  readonly context: WindowContextLike
  readonly services: Record<string, unknown>
  readonly registrations: { kind: string; spec: Record<string, unknown> }[]
  readonly editor: FakeEditor
  readonly disposing: SignalRecorder
  readonly dialogState: { open: boolean; id: string | undefined; data: unknown }
  readSignal<T>(fn: () => T): { readonly result: T; readonly signal: ScriptSignalLike | undefined }
  onSignalFire(listener: (signal: ScriptSignalLike) => void): void
}

export function fakeContext(services: Record<string, unknown>): FakeContext {
  const registrations: { kind: string; spec: Record<string, unknown> }[] = []
  const disposing = signalRecorder()
  let capturing = false
  let captured: ScriptSignalLike | undefined
  const signalListeners: ((signal: ScriptSignalLike) => void)[] = []
  const makeSignal = (): ScriptSignalLike => {
    let version = 0
    const sig: ScriptSignalLike = {
      Fire: () => {
        version += 1
        for (const listener of [...signalListeners]) listener(sig)
      },
      Version: () => {
        if (capturing) captured = sig
        return version
      },
    }
    return sig
  }
  let editorText = ""
  const editorChanged = signalRecorder<[string]>()
  const editor: FakeEditor = {
    Text: () => editorText,
    SetText: (next) => {
      editorText = next
      editorChanged.fire(next)
    },
    Focus: () => undefined,
    Changed: editorChanged.signal,
    changed: editorChanged,
  }
  const dialogState: FakeContext["dialogState"] = { open: false, id: undefined, data: undefined }
  // Wire the fake context's Dialog service so Open/Close drive the recorded
  // dialog's render and onDismiss the way the host does.
  const dialog = services["Dialog"] as DialogServiceLike | undefined
  if (dialog !== undefined) {
    const originalOpen = dialog.Open.bind(dialog)
    const originalClose = dialog.Close.bind(dialog)
    dialog.Open = (id, data) => {
      dialogState.open = true
      dialogState.id = id
      dialogState.data = data
      originalOpen(id, data)
    }
    dialog.Close = () => {
      const id = dialogState.id
      dialogState.open = false
      originalClose()
      const spec = registrations.find((entry) => entry.kind === "dialog" && entry.spec["id"] === id)
        ?.spec as RecordedDialog["spec"] | undefined
      spec?.onDismiss?.()
    }
  }
  const context: WindowContextLike = {
    CreateSignal: () => makeSignal(),
    CreateEditor: () => editor,
    Disposing: disposing.signal,
    GetService: (name) => services[name],
    AddSettingsPage: (spec) => {
      registrations.push({ kind: "settingsPage", spec })
      return { Withdraw: () => undefined }
    },
    AddCommand: (spec) => {
      registrations.push({ kind: "command", spec })
      return { Withdraw: () => undefined }
    },
    AddDialog: (spec) => {
      registrations.push({ kind: "dialog", spec })
      return { Withdraw: () => undefined }
    },
    AddComposerPill: (spec) => {
      registrations.push({ kind: "composerPill", spec })
      return { Withdraw: () => undefined }
    },
    AddSlot: (spec) => {
      registrations.push({ kind: "slot", spec })
      return { Withdraw: () => undefined }
    },
  }
  return {
    context,
    services,
    registrations,
    editor,
    disposing,
    dialogState,
    readSignal: (fn) => {
      const priorCapture = capturing
      const priorCaptured = captured
      capturing = true
      captured = undefined
      try {
        return { result: fn(), signal: captured }
      } finally {
        capturing = priorCapture
        captured = priorCaptured
      }
    },
    onSignalFire: (listener) => {
      signalListeners.push(listener)
    },
  }
}

/** Create a flow dialog bound to the fake host and auto-driven by its option scripts. */
export function fakeFlow(
  f: FakeHost,
  ui: UiLibraryLike = fakeUi().ui,
): { flow: FlowDialog; editor: FakeEditor } {
  let editorText = ""
  const editorChanged = signalRecorder<[string]>()
  const editor: FakeEditor = {
    Text: () => editorText,
    SetText: (next) => {
      editorText = next
      editorChanged.fire(next)
    },
    Focus: () => undefined,
    Changed: editorChanged.signal,
    changed: editorChanged,
  }
  let version = 0
  const signal: ScriptSignalLike = {
    Fire: () => {
      version += 1
      f.redriveFlow()
    },
    Version: () => version,
  }
  const flow = createFlowDialog(f.host, ui, editor, signal)
  f.setFlowRenderer((data) => flow.render({ data }))
  return { flow, editor }
}
