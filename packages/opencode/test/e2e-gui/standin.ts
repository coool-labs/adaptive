import { expect } from "vitest"
import { adaptiveRpc } from "../../src/rpc.js"
import { defineAdaptivePlugin } from "../../src/ui/gui/desktop.js"
import type {
  DialogServiceLike,
  HostServices,
  ModelEntryLike,
  ScriptSignalLike,
  ServerServiceLike,
  SessionLike,
  ToastSpecLike,
  UiChild,
  UiLibraryLike,
  UiNode,
  WindowContextLike,
} from "../../src/ui/gui/host.js"
import type { DesktopResponse } from "../../src/ui/gui/rpc.js"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { StartedHost } from "../runtime-e2e/helpers.js"
import { REPO_ROOT } from "../runtime-e2e/helpers.js"
import { assertUiProps } from "../ui/gui/fakes.js"

/** What a GUI plugin module exports: a window half with `setup(context)`. */
export interface GuiPlugin {
  setup?: (context: never) => unknown
}

const isCleanup = (value: unknown): value is () => void => typeof value === "function"

/** One option of a host select, as the user sees it. */
interface ShownOption {
  title: string
  description?: string
  value: unknown
}

type Kind = "select" | "confirm" | "alert" | "custom" | "input"

/** A dialog the flow put on screen, with the ways a user can answer it. */
export interface Shown {
  readonly kind: Kind
  readonly title: string
  readonly description: string | undefined
  readonly placeholder: string | undefined
  readonly current: unknown
  readonly options: readonly ShownOption[]
  /** Rendered text of a custom dialog (the status table). */
  text(): string
  /** Pick a select row by its exact title. */
  choose(label: string): void
  /** Escape on a select (resolves `undefined`) or Cancel on a confirm. */
  dismiss(): void
  /** Confirm / Cancel on a confirm dialog. */
  answer(yes: boolean): void
  /** OK on an alert. */
  ok(): void
  /** Press a footer button of a custom dialog. */
  press(label: string): void
  /** Escape on a custom dialog: closes it without any button. */
  escape(): void
  /** Type into the flow's search field (model picker) and refresh its options. */
  search(text: string): void
  /** Type into the flow's text field (model-set names) without submitting it. */
  fill(text: string): void
  /** Submit an input screen with its primary Save button. */
  submit(): void
}

interface CatalogModel {
  readonly providerID: string
  readonly modelID: string
  readonly name: string
  readonly variants: readonly { readonly id: string }[]
}

interface FlowNodeState {
  readonly nodes: readonly UiNodeRecord[]
  readonly kind: "select" | "confirm" | "alert" | "table" | "input"
  readonly title: string
  readonly description: string | undefined
  readonly placeholder: string | undefined
  readonly optionNodes: readonly UiNodeRecord[]
  readonly options: readonly ShownOption[]
}

interface FlowHolder {
  state: FlowNodeState
  consumed: boolean
}

type TestSignal = ScriptSignalLike & {
  Fire(): void
  Version(): number
}

export interface StandInOptions {
  /** The session the user is looking at; undefined is the Home screen. */
  session?: { id: string; builtin?: boolean; located?: boolean } | undefined
  /** Make the model catalog refuse to load (offline picker). */
  catalogFails?: boolean
  /** Leave the plugin's own server out of the server list. */
  noServer?: boolean
  /** Override the `/api/model` JSON payload (catalog parser tests). */
  catalogPayload?: unknown
  /** Make the first select reject like a broken dialog layer. */
  selectFails?: boolean
  /** Return a malformed success envelope for this RPC method. */
  malformedRpc?: string
  /** The malformed `json` payload (defaults to an unexpected object). */
  malformedRpcJson?: unknown
  /** Return a failure envelope for this RPC method. */
  rpcFailure?: {
    readonly method: string
    readonly error?: string
    readonly text?: string
    readonly status?: number
  }
  /** Override the RPC client (a host that has gone away). */
  client?: StartedHost["client"]
}

interface Connection {
  Disconnect(): void
}

interface Signal<TArgs extends unknown[] = []> {
  Connect(callback: (...args: TArgs) => void): Connection
}

function signal<TArgs extends unknown[] = []>(): {
  signal: Signal<TArgs>
  connections: Connection[]
  fire(...args: TArgs): void
} {
  const callbacks: ((...args: TArgs) => void)[] = []
  const connections: Connection[] = []
  return {
    signal: {
      Connect(callback) {
        callbacks.push(callback)
        const connection: Connection = {
          Disconnect: () => {
            const index = callbacks.indexOf(callback)
            if (index >= 0) callbacks.splice(index, 1)
            connections.splice(connections.indexOf(connection), 1)
          },
        }
        connections.push(connection)
        return connection
      },
    },
    connections,
    fire(...args) {
      for (const callback of [...callbacks]) callback(...args)
    },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Parses one server catalog entry into the shape the Desktop adapter reads. */
function parseCatalogModel(value: unknown): CatalogModel | undefined {
  if (!isRecord(value)) return undefined
  const providerID = value["providerID"] ?? value["providerId"]
  const modelID = value["modelID"] ?? value["modelId"]
  const name = value["name"]
  if (typeof providerID !== "string" || typeof modelID !== "string" || typeof name !== "string") {
    return undefined
  }
  const variantsRaw = value["variants"]
  const variants: { id: string }[] = []
  if (Array.isArray(variantsRaw)) {
    for (const variant of variantsRaw) {
      if (isRecord(variant) && typeof variant["id"] === "string")
        variants.push({ id: variant["id"] })
    }
  }
  return { providerID, modelID, name, variants }
}

function parseDirectory(path: string): string | undefined {
  const query = path.split("?")[1]
  if (query === undefined) return undefined
  const match = /^location%5Bdirectory%5D=(.*)$/.exec(query)
  return match?.[1] === undefined ? undefined : decodeURIComponent(match[1])
}

/** Recording host UI library returning inspectable plain node records. */
interface UiNodeRecord {
  readonly kind: string
  readonly props: Readonly<Record<string, unknown>>
  readonly children: readonly UiNodeRecord[]
  readonly control?: UiNodeRecord
}

function createUi(): UiLibraryLike {
  const make = (
    kind: string,
    props: Readonly<Record<string, unknown>>,
    kids: readonly UiChild[] = [],
    control?: unknown,
  ): UiNode => {
    assertUiProps(kind, props)
    return {
      kind,
      props,
      children: kids.filter(
        (value): value is UiNodeRecord => typeof value === "object" && value !== null,
      ),
      ...(control === undefined ? {} : { control: control as UiNodeRecord }),
    }
  }
  return {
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
}

function walk(node: UiNodeRecord): UiNodeRecord[] {
  return [
    node,
    ...node.children.flatMap(walk),
    ...(node.control === undefined ? [] : walk(node.control)),
  ]
}

export class StandIn {
  readonly toasts: { title: string; variant: string | undefined }[] = []
  readonly added: { registry: string; item: unknown }[] = []
  readonly dialogOpens: string[] = []
  private readonly queue: Shown[] = []
  private readonly waiting: ((dialog: Shown) => void)[] = []
  private catalog: CatalogModel[] = []
  private catalogReady: Promise<void> = Promise.resolve()
  private flow: Promise<void> | undefined
  private flowEnded: Promise<never> | undefined
  private session: StandInOptions["session"]
  private cleanup: (() => void) | undefined
  private readonly client: StartedHost["client"]
  private readonly eventConnections: Connection[] = []
  private readonly eventSignals: { connections: Connection[] }[] = []
  private readonly disposing = signal()
  private readonly routedChanged = signal()
  private readonly connected = signal<[boolean]>()
  private pageSpec: (Record<string, unknown> & { render: (view: never) => unknown }) | undefined
  private commandSpec: (Record<string, unknown> & { run: () => Promise<void> }) | undefined
  private slotSpec: Record<string, unknown> | undefined
  private searchEditor: { SetText(text: string): void } | undefined
  private pillSpec:
    | (Record<string, unknown> & {
        show: (props: { sessionId: string }) => unknown
      })
    | undefined
  private readonly dialogSpecs = new Map<
    string,
    Record<string, unknown> & {
      render?: (view: never, props: { readonly data?: unknown }) => unknown
      onDismiss?: () => void
    }
  >()
  private openDialog: { id: string; data: unknown } | undefined
  private inFlightRequests = 0
  private openFlow: FlowHolder | undefined
  private readonly memoCache = new Map<
    string,
    { readonly version: unknown; readonly node: UiNodeRecord | null }
  >()
  private flowSignal: TestSignal | undefined
  private capturingSignal = false
  private capturedSignal: TestSignal | undefined

  constructor(
    private readonly host: StartedHost,
    private readonly options: StandInOptions = {},
  ) {
    this.session = options.session
    this.client = options.client ?? host.client
    this.catalogReady = this.loadCatalog()
  }

  private async loadCatalog(): Promise<void> {
    if (this.options.catalogFails === true || this.options.noServer === true) {
      this.catalog = []
      return
    }
    try {
      const listed = await this.client.model.list({ location: { directory: this.host.project } })
      const data: unknown = listed.data
      this.catalog = Array.isArray(data)
        ? data.flatMap((entry) => {
            const model = parseCatalogModel(entry)
            return model === undefined ? [] : [model]
          })
        : []
    } catch {
      this.catalog = []
    }
  }

  /** Switch the session slot (undefined = Home). */
  show(session: StandInOptions["session"]): void {
    this.session = session
    this.routedChanged.fire()
  }

  /** The server came back online. */
  reconnect(): void {
    this.connected.fire(true)
  }

  /** Register the plugin against this host. */
  install(plugin: GuiPlugin): {
    command: CommandItem
    page: PageItem
    pill: PillItem
    flowDialog: Record<string, unknown>
    slot: Record<string, unknown>
  } {
    if (plugin.setup === undefined) throw new Error("the GUI plugin defines no setup")
    const result = plugin.setup(this.context() as never)
    const cleanup = isCleanup(result) ? result : undefined
    this.cleanup = () => {
      cleanup?.()
      this.disposing.fire()
      for (const connection of this.eventConnections.splice(0)) connection.Disconnect()
      for (const eventSignal of this.eventSignals.splice(0)) {
        for (const connection of eventSignal.connections.splice(0)) connection.Disconnect()
      }
      for (const connection of this.routedChanged.connections.splice(0)) connection.Disconnect()
      for (const connection of this.connected.connections.splice(0)) connection.Disconnect()
    }
    const pageSpec = this.pageSpec
    const commandSpec = this.commandSpec
    const pillSpec = this.pillSpec
    const slotSpec = this.slotSpec
    const flowSpec = this.dialogSpecs.get("flow")
    if (pageSpec === undefined) throw new Error("the plugin did not register a settings page")
    if (commandSpec === undefined) throw new Error("the plugin did not register a command")
    if (pillSpec === undefined) throw new Error("the plugin did not register a composer pill")
    if (slotSpec === undefined) throw new Error("the plugin did not register the footer slot")
    if (flowSpec === undefined) throw new Error("the plugin did not register the flow dialog")
    const page: PageItem = {
      id: String(pageSpec["id"]),
      title: String(pageSpec["title"]),
      ...(typeof pageSpec["description"] === "string"
        ? { description: pageSpec["description"] }
        : {}),
      ...(typeof pageSpec["icon"] === "string" ? { icon: pageSpec["icon"] } : {}),
      entries: pageSpec["entries"] as readonly {
        id: string
        title: string
        description?: string
      }[],
      render: () =>
        pageSpec.render({
          Memo: (_key: string, _version: unknown, build: () => unknown) => build() ?? null,
        } as never),
    }
    return {
      command: {
        id: String(commandSpec["id"]),
        title: String(commandSpec["title"]),
        ...(typeof commandSpec["description"] === "string"
          ? { description: commandSpec["description"] }
          : {}),
        ...(typeof commandSpec["group"] === "string" ? { group: commandSpec["group"] } : {}),
        ...(commandSpec["slash"] === undefined
          ? {}
          : { slash: commandSpec["slash"] as { name: string } }),
        ...(commandSpec["suggested"] === undefined
          ? {}
          : { suggested: commandSpec["suggested"] as boolean }),
        run: () => Promise.resolve(commandSpec.run()),
      },
      page,
      pill: {
        id: String(pillSpec["id"]),
        show: (input) => {
          const sessionId = "sessionId" in input ? input.sessionId : input.session.id
          return pillSpec.show({ sessionId }) as
            { label: string; icon?: string; tone?: string; title?: string } | undefined
        },
      },
      flowDialog: flowSpec,
      slot: slotSpec,
    }
  }

  /** Unload the plugin the way the app does. */
  dispose(): void {
    this.cleanup?.()
    this.cleanup = undefined
    this.closeOpenDialog()
    this.queue.length = 0
    this.waiting.length = 0
    this.memoCache.clear()
  }

  /** Mount the composer toolbar footer slot and read/press its chip. */
  mountFooter(props: { readonly sessionId?: string } = {}): SlotMount {
    return new SlotMount(() => {
      const spec = this.slotSpec
      if (spec === undefined || typeof spec["render"] !== "function") return undefined
      const render = spec["render"] as (view: unknown, props: unknown) => unknown
      const view = {
        Memo: (_key: string, _version: unknown, build: () => unknown) => build() ?? null,
      }
      const rendered = render(view, { compact: false, ...props })
      return typeof rendered === "object" && rendered !== null
        ? (rendered as UiNodeRecord)
        : undefined
    })
  }

  /** Start the command like the palette would; dialogs arrive through `next()`. */
  open(command: CommandItem): void {
    this.queue.length = 0
    this.waiting.length = 0
    const flow = command.run()
    this.flow = flow
    this.flowEnded = flow.then(() => {
      throw new Error("the flow ended while another dialog was expected")
    })
    // The rejection is consumed by whichever next() races it; unhandled otherwise.
    this.flowEnded.catch(() => undefined)
  }

  /** True while the flow modal is open (used for settings-page entry points). */
  isFlowOpen(): boolean {
    return this.openDialog?.id === "flow"
  }

  /**
   * Wait until no host request is in flight and no dialog is open. Settings
   * page buttons launch the flow directly (not through `open()`), so this is
   * how tests confirm the previous flow finished unwinding before the next
   * button press.
   */
  private isQuiet(): boolean {
    return this.inFlightRequests === 0 && this.openDialog === undefined
  }

  async quiet(timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      await new Promise((resolve) => setImmediate(resolve))
      if (this.isQuiet()) {
        await new Promise((resolve) => setImmediate(resolve))
        if (this.isQuiet()) return
      }
      if (Date.now() >= deadline) throw new Error("GUI host did not become quiet")
    }
  }

  /** The flow's next dialog, asserted by title. */
  async next(title: string | RegExp): Promise<Shown> {
    const queued = this.queue.shift()
    const dialog =
      queued ??
      (await Promise.race([
        new Promise<Shown>((resolve) => this.waiting.push(resolve)),
        this.flowEnded ?? new Promise<never>(() => undefined),
      ]))
    if (typeof title === "string") expect(dialog.title).toBe(title)
    else expect(dialog.title).toMatch(title)
    return dialog
  }

  /** Wait for the flow to finish; no dialog may be left on screen. */
  async finished(): Promise<void> {
    await this.flow
    expect(this.queue.map((dialog) => dialog.title)).toEqual([])
  }

  /** Run `answer` on the next select titled `title`, picking `label`. */
  async pick(title: string | RegExp, label: string): Promise<Shown> {
    const dialog = await this.next(title)
    dialog.choose(label)
    return dialog
  }

  private push(dialog: Shown): void {
    const waiter = this.waiting.shift()
    if (waiter === undefined) this.queue.push(dialog)
    else waiter(dialog)
  }

  private closeOpenDialog(): void {
    const open = this.openDialog
    if (open === undefined) return
    this.openDialog = undefined
    if (open.id === "flow") this.openFlow = undefined
    this.dialogSpecs.get(open.id)?.onDismiss?.()
  }

  private memoView(): {
    Memo: (key: string, version: unknown, build: () => unknown) => UiNodeRecord | null
  } {
    return {
      Memo: (key, version, build) => {
        const cached = this.memoCache.get(key)
        if (cached !== undefined && cached.version === version) return cached.node
        const built = build()
        const node = typeof built === "object" && built !== null ? (built as UiNodeRecord) : null
        this.memoCache.set(key, { version, node })
        return node
      },
    }
  }

  private flowStateFrom(nodes: UiNodeRecord[]): FlowNodeState {
    const header = nodes.find((node) => node.kind === "dialogHeader")
    const title =
      typeof header?.props["title"] === "string" ? header.props["title"] : "OpenCode Adaptive"
    const message = nodes.find(
      (node) => node.kind === "text" && node.props["key"] === "adaptive-flow-message",
    )
    const description =
      typeof message?.props["content"] === "string" ? message.props["content"] : undefined
    const field = nodes.find((node) => node.kind === "field")
    const placeholder =
      typeof field?.props["placeholder"] === "string" ? field.props["placeholder"] : undefined
    const optionNodes = nodes.filter((node) => node.kind === "option")
    const options: ShownOption[] = optionNodes.map((node) => {
      const texts = walk(node).filter((entry) => entry.kind === "text")
      const titleText = texts[0]?.props["content"]
      const descText = texts[1]?.props["content"]
      return {
        title: typeof titleText === "string" ? titleText : "",
        ...(typeof descText === "string" ? { description: descText } : {}),
        value: node.props["key"],
      }
    })
    let kind: "select" | "confirm" | "alert" | "table" | "input" = "confirm"
    if (field?.props["key"] === "adaptive-flow-input") {
      // A single-line text prompt: no options, no listbox.
      kind = "input"
    } else if (field !== undefined || nodes.some((node) => node.kind === "listbox")) {
      kind = "select"
    } else if (nodes.some((node) => node.props["key"] === "adaptive-flow-table-scroll")) {
      kind = "table"
    } else if (
      nodes.some((node) => node.kind === "button" && node.props["text"] === "Close") &&
      !nodes.some(
        (node) =>
          node.kind === "button" &&
          (node.props["text"] === "Cancel" || node.props["text"] === "Back"),
      )
    ) {
      kind = "alert"
    }
    return { nodes, kind, title, description, placeholder, optionNodes, options }
  }

  private makeFlowShown(holder: FlowHolder): Shown {
    const findButton = (label: string): UiNodeRecord | undefined =>
      holder.state.nodes.find((node) => node.kind === "button" && node.props["text"] === label)
    const invoke = (node: UiNodeRecord | undefined): void => {
      const onPress = node?.props["onPress"]
      if (typeof onPress === "function") (onPress as () => void)()
    }
    const pressButton = (label: string): void => {
      const node = findButton(label)
      if (node === undefined) throw new Error(`no button "${label}"`)
      holder.consumed = true
      invoke(node)
    }
    const dismiss = (): void => {
      const target = findButton("Back") ?? findButton("Cancel")
      if (target !== undefined) {
        holder.consumed = true
        invoke(target)
      } else {
        this.closeOpenDialog()
      }
    }
    return {
      get kind() {
        return holder.state.kind === "table" ? "custom" : holder.state.kind
      },
      get title() {
        return holder.state.title
      },
      get description() {
        return holder.state.description
      },
      get placeholder() {
        return holder.state.placeholder
      },
      current: undefined,
      get options() {
        return holder.state.options
      },
      text: () =>
        holder.state.nodes
          .filter((node) => node.kind === "text")
          .map((node) => (typeof node.props["content"] === "string" ? node.props["content"] : ""))
          .join("\n"),
      choose: (label) => {
        const index = holder.state.options.findIndex((option) => option.title === label)
        if (index < 0) {
          throw new Error(
            `no option "${label}" in "${holder.state.title}": ${holder.state.options
              .map((entry) => entry.title)
              .join(" | ")}`,
          )
        }
        holder.consumed = true
        invoke(holder.state.optionNodes[index])
      },
      dismiss,
      answer: (yes) => {
        holder.consumed = true
        if (yes) {
          invoke(
            holder.state.nodes.find(
              (node) => node.kind === "button" && node.props["variant"] === "primary",
            ),
          )
        } else {
          const target = findButton("Back") ?? findButton("Cancel")
          invoke(target)
        }
      },
      ok: () => {
        const close = findButton("Close")
        holder.consumed = true
        if (close !== undefined) invoke(close)
        else dismiss()
      },
      press: pressButton,
      escape: () => {
        this.closeOpenDialog()
      },
      search: (text) => {
        this.searchEditor?.SetText(text)
      },
      fill: (text) => {
        this.searchEditor?.SetText(text)
      },
      submit: () => {
        pressButton("Save")
      },
    }
  }

  private refreshFlow(holder: FlowHolder): void {
    const open = this.openDialog
    if (open?.id !== "flow") return
    const spec = this.dialogSpecs.get("flow")
    const rendered = spec?.render?.(this.memoView() as never, { data: open.data })
    const nodes =
      typeof rendered === "object" && rendered !== null ? walk(rendered as UiNodeRecord) : []
    if (nodes.some((node) => node.props["key"] === "adaptive-flow-loading")) {
      holder.consumed = true
      return
    }
    holder.state = this.flowStateFrom(nodes)
    if (holder.consumed) {
      holder.consumed = false
      this.push(this.makeFlowShown(holder))
    }
  }

  private onSignalFire(signal: TestSignal): void {
    if (signal !== this.flowSignal || this.openFlow === undefined) return
    this.refreshFlow(this.openFlow)
  }

  private context(): unknown {
    const dialog: DialogServiceLike = {
      Open: (id, data) => {
        if (id === "flow" && this.options.selectFails === true) throw new Error("dialog broke")
        if (id === "flow" && this.openDialog?.id === "flow" && this.openFlow !== undefined) {
          this.openDialog = { id, data }
          this.refreshFlow(this.openFlow)
          return
        }
        if (this.openDialog !== undefined) this.closeOpenDialog()
        this.openDialog = { id, data }
        this.dialogOpens.push(id)
        const spec = this.dialogSpecs.get(id)
        const view = this.memoView()
        this.capturingSignal = id === "flow"
        this.capturedSignal = undefined
        const rendered = spec?.render?.(view as never, { data })
        this.capturingSignal = false
        const nodes =
          typeof rendered === "object" && rendered !== null ? walk(rendered as UiNodeRecord) : []
        if (id === "flow" && spec?.render !== undefined) {
          this.flowSignal = this.capturedSignal
          const loading = nodes.some((node) => node.props["key"] === "adaptive-flow-loading")
          const holder: FlowHolder = {
            state: loading
              ? {
                  nodes,
                  kind: "confirm",
                  title: "Adaptive",
                  description: undefined,
                  placeholder: undefined,
                  optionNodes: [],
                  options: [],
                }
              : this.flowStateFrom(nodes),
            consumed: loading,
          }
          this.openFlow = holder
          if (!loading) this.push(this.makeFlowShown(holder))
          return
        }
        const invoke = (node: UiNodeRecord | undefined): void => {
          const onPress = node?.props["onPress"]
          if (typeof onPress === "function") (onPress as () => void)()
        }
        const buttonNode = (label: string): UiNodeRecord | undefined =>
          nodes.find((node) => node.kind === "button" && node.props["text"] === label)
        const tableData = isRecord(data) ? data : {}
        const title = typeof tableData["title"] === "string" ? tableData["title"] : "Adaptive"
        const lines = Array.isArray(tableData["lines"])
          ? tableData["lines"].map((line) => String(line))
          : []
        const close = buttonNode("Close")
        const pressClose = (): void => {
          if (close !== undefined) invoke(close)
          else this.closeOpenDialog()
        }
        this.push({
          kind: "custom",
          title,
          description: undefined,
          placeholder: undefined,
          current: undefined,
          options: [],
          text: () => lines.join("\n"),
          choose: (label) => {
            throw new Error(`no option "${label}" in "${title}"`)
          },
          dismiss: () => {
            this.closeOpenDialog()
          },
          answer: () => undefined,
          ok: () => undefined,
          press: (label) => {
            if (label === "Close") pressClose()
          },
          escape: () => {
            this.closeOpenDialog()
          },
          search: () => undefined,
          fill: () => undefined,
          submit: () => undefined,
        })
      },
      Close: () => {
        this.closeOpenDialog()
      },
    }
    const track = async <T>(run: () => Promise<T>): Promise<T> => {
      this.inFlightRequests += 1
      try {
        return await run()
      } finally {
        this.inFlightRequests -= 1
      }
    }
    const server: ServerServiceLike = {
      RequestAsync: (method, path, body) => track(() => this.request(method, path, body)),
      RpcAsync: (rpcId, method, input, options) => {
        const query =
          options?.directory === undefined
            ? ""
            : `?location%5Bdirectory%5D=${encodeURIComponent(options.directory)}`
        return track(() =>
          this.request(
            "POST",
            `/api/rpc/${rpcId}/${method}${query}`,
            input === undefined ? {} : { input },
          ),
        )
      },
      EncodeUri: (text) => encodeURIComponent(text),
      OnEvent: (prefix) => {
        const eventSignal = signal<[unknown]>()
        const rpc = this.client.rpc(adaptiveRpc)
        const names = ["settings-changed", "session-mode-changed", "session-pin-changed"] as const
        for (const name of names) {
          if (`rpc.coool.adaptive.${name}`.startsWith(prefix)) {
            const off = rpc.events.on(name, () => {
              eventSignal.fire({ type: `rpc.coool.adaptive.${name}` })
            })
            this.eventConnections.push({ Disconnect: off })
          }
        }
        this.eventSignals.push(eventSignal)
        return eventSignal.signal
      },
      Connected: this.connected.signal,
    }
    const services: HostServices = {
      sessions: {
        Routed: () => this.routedSession(),
        RoutedChanged: this.routedChanged.signal,
      },
      servers: {
        Current: () => "local",
      },
      models: {
        List: () => this.modelEntries(),
      },
      dialog,
      toast: {
        Show: (spec: ToastSpecLike) => {
          this.toasts.push({ title: spec.title, variant: spec.variant })
        },
      },
      server: {
        RequestAsync: (method, path, body) => server.RequestAsync(method, path, body),
        RpcAsync: (rpcId, method, input, options) => server.RpcAsync(rpcId, method, input, options),
        EncodeUri: (text) => server.EncodeUri(text),
        OnEvent: (prefix) => server.OnEvent(prefix),
        Connected: server.Connected,
      },
      system: {
        Now: () => Date.now(),
      },
    }
    const context = {
      CreateSignal: () => {
        let version = 0
        const sig: TestSignal = {
          Fire: () => {
            version += 1
            this.onSignalFire(sig)
          },
          Version: () => {
            if (this.capturingSignal) this.capturedSignal = sig
            return version
          },
        }
        return sig
      },
      CreateEditor: () => {
        let text = ""
        const callbacks: ((value: string) => void)[] = []
        const editor = {
          Text: () => text,
          SetText: (next: string) => {
            text = next
            for (const callback of [...callbacks]) callback(next)
          },
          Focus: () => undefined,
          Changed: {
            Connect: (callback: (value: string) => void) => {
              callbacks.push(callback)
              return { Disconnect: () => undefined }
            },
          },
        }
        this.searchEditor = editor
        return editor
      },
      Disposing: this.disposing.signal,
      GetService: (name: string): unknown => {
        const map: Record<string, unknown> = {
          Sessions: services.sessions,
          Servers: services.servers,
          Models: services.models,
          Dialog: services.dialog,
          Toast: services.toast,
          Server: services.server,
          System: services.system,
        }
        return map[name]
      },
      AddSettingsPage: (spec: Record<string, unknown>) => {
        this.pageSpec = spec as typeof this.pageSpec
        this.added.push({ registry: "SettingsPage", item: spec })
        return { Withdraw: () => undefined }
      },
      AddCommand: (spec: Record<string, unknown>) => {
        this.commandSpec = spec as typeof this.commandSpec
        this.added.push({ registry: "Command", item: spec })
        return { Withdraw: () => undefined }
      },
      AddDialog: (spec: Record<string, unknown>) => {
        const id = String(spec["id"])
        this.dialogSpecs.set(id, spec)
        this.added.push({ registry: "Dialog", item: spec })
        return { Withdraw: () => undefined }
      },
      AddComposerPill: (spec: Record<string, unknown>) => {
        this.pillSpec = spec as typeof this.pillSpec
        this.added.push({ registry: "ComposerPill", item: spec })
        return { Withdraw: () => undefined }
      },
      AddSlot: (spec: Record<string, unknown>) => {
        this.slotSpec = spec
        this.added.push({ registry: "Slot", item: spec })
        return { Withdraw: () => undefined }
      },
    } satisfies WindowContextLike
    return context
  }

  private routedSession(): SessionLike | undefined {
    if (this.session === undefined) return undefined
    return {
      id: this.session.id,
      serverId: this.session.builtin === false ? "other" : "local",
      directory:
        this.session.located === false ? (undefined as unknown as string) : this.host.project,
    }
  }

  private modelEntries(): ModelEntryLike[] {
    if (this.options.catalogFails === true || this.options.noServer === true) return []
    return this.catalog.map((entry) => ({
      providerId: entry.providerID,
      modelId: entry.modelID,
      name: entry.name,
    }))
  }

  private async request(method: string, path: string, body?: unknown): Promise<DesktopResponse> {
    if (method === "GET" && path.startsWith("/api/model")) {
      if (this.options.catalogPayload !== undefined) {
        await this.catalogReady
        return { ok: true, status: 200, json: this.options.catalogPayload }
      }
      if (this.options.catalogFails === true) {
        return { ok: false, status: 503, error: "catalog unavailable", text: "" }
      }
      if (this.options.noServer === true) throw new Error("catalog unavailable")
      await this.catalogReady
      return {
        ok: true,
        status: 200,
        json: {
          data: this.catalog.map((entry) => ({
            providerID: entry.providerID,
            modelID: entry.modelID,
            name: entry.name,
            variants: entry.variants,
          })),
        },
      }
    }
    if (method !== "POST" || !path.startsWith("/api/rpc/coool.adaptive/")) {
      return { ok: false, status: 404, error: `unexpected request ${method} ${path}`, text: "" }
    }
    const methodName = path.split("?")[0]?.split("/").at(-1)
    if (methodName === undefined)
      return { ok: false, status: 400, error: "missing RPC method", text: "" }
    if (this.options.malformedRpc === methodName) {
      return {
        ok: true,
        status: 200,
        json:
          this.options.malformedRpcJson === undefined
            ? { unexpected: true }
            : this.options.malformedRpcJson,
      }
    }
    const failure = this.options.rpcFailure
    if (failure?.method === methodName) {
      return {
        ok: false,
        status: failure.status ?? 500,
        ...(failure.error === undefined ? {} : { error: failure.error }),
        ...(failure.text === undefined ? {} : { text: failure.text }),
      }
    }
    const directory = parseDirectory(path)
    const input = isRecord(body) ? body["input"] : undefined
    const rpc = this.client.rpc(adaptiveRpc) as unknown as Record<
      string,
      ((input: unknown, options: unknown) => Promise<unknown>) | undefined
    >
    const call = rpc[methodName]
    if (call === undefined) {
      return { ok: false, status: 404, error: `unknown RPC method ${methodName}`, text: "" }
    }
    const result = await call(input, directory === undefined ? {} : { location: { directory } })
    return {
      ok: true,
      status: 200,
      json: result === undefined ? {} : { output: result },
    }
  }
}

/**
 * The real client with a fault injected at the RPC seam: `intercept` sees each
 * Adaptive RPC call by method name and may answer for it or call through. The
 * server and the wire stay real for every call that is let through.
 */
export function interceptRpc(
  client: StartedHost["client"],
  intercept: (method: string, call: () => Promise<unknown>) => Promise<unknown>,
): StartedHost["client"] {
  return new Proxy(client, {
    get(target, property) {
      if (property !== "rpc") return Reflect.get(target, property) as unknown
      return (definition: never) => {
        const real = target.rpc(definition)
        return new Proxy(real, {
          get(rpcTarget, method) {
            const value: unknown = Reflect.get(rpcTarget, method)
            if (typeof method !== "string" || typeof value !== "function") return value
            return (...args: unknown[]) =>
              intercept(method, () => value.apply(rpcTarget, args) as Promise<unknown>)
          },
        })
      }
    },
  })
}

export interface CommandItem {
  id: string
  title: string
  description?: string
  group?: string
  slash?: { name: string }
  suggested?: boolean
  run: () => Promise<void>
}

export interface PillItem {
  id: string
  show: (
    input: { session: { id: string } } | { sessionId: string },
  ) => { label: string; icon?: string; tone?: string; title?: string } | undefined
}

export interface PageItem {
  id: string
  title: string
  description?: string
  icon?: string
  entries: readonly { id: string; title: string; description?: string }[]
  render: () => unknown
}

/** Mount the composer footer slot through a synchronous host view. */
export class SlotMount {
  constructor(private readonly render: () => UiNodeRecord | undefined) {}

  tree(): UiNodeRecord | undefined {
    return this.render()
  }

  text(): string {
    const root = this.render()
    if (root === undefined) return ""
    return walk(root)
      .map((node) =>
        [node.props["text"], node.props["title"], node.props["description"], node.props["content"]]
          .filter((value) => typeof value === "string")
          .join(" "),
      )
      .filter((line) => line.length > 0)
      .join("\n")
  }

  press(): void {
    const root = this.render()
    if (root === undefined) return
    const node = walk(root).find((entry) => typeof entry.props["onPress"] === "function")
    const onPress = node?.props["onPress"]
    if (typeof onPress === "function") (onPress as () => void)()
  }
}

/** Mount a settings page body through a synchronous host view; access refreshes it. */
export function mountPage(page: PageItem): PageMount {
  return new PageMount(page)
}

export class PageMount {
  private node: UiNodeRecord | undefined
  constructor(private readonly page: PageItem) {}

  private refresh(): UiNodeRecord | undefined {
    const rendered = this.page.render()
    this.node =
      typeof rendered === "object" && rendered !== null ? (rendered as UiNodeRecord) : undefined
    return this.node
  }

  /** The rendered node tree. */
  tree(): UiNodeRecord | undefined {
    return this.refresh()
  }

  nodes(): readonly UiNodeRecord[] {
    const root = this.refresh()
    return root === undefined ? [] : walk(root)
  }

  /** All visible text-like strings in the tree. */
  text(): string {
    const root = this.refresh()
    if (root === undefined) return ""
    return walk(root)
      .map((node) =>
        [node.props["title"], node.props["description"], node.props["content"], node.props["text"]]
          .filter((value) => typeof value === "string")
          .join(" "),
      )
      .filter((line) => line.length > 0)
      .join("\n")
  }

  rows(): UiNodeRecord[] {
    const root = this.refresh()
    if (root === undefined) return []
    return walk(root).filter((node) => node.kind === "settingsRow")
  }

  select(): UiNodeRecord | undefined {
    const root = this.refresh()
    if (root === undefined) return undefined
    return walk(root).find((node) => node.kind === "select")
  }

  modeValue(): string | undefined {
    const value = this.select()?.props["value"]
    return typeof value === "string" ? value : undefined
  }

  setMode(value: string | undefined): void {
    const change = this.select()?.props["onChange"]
    if (typeof change === "function") {
      ;(change as (event: { value?: string }) => void)(value === undefined ? {} : { value })
    }
  }

  receiptLines(): string[] {
    const root = this.refresh()
    if (root === undefined) return []
    return walk(root)
      .filter(
        (node) =>
          node.kind === "settingsRow" &&
          typeof node.props["key"] === "string" &&
          node.props["key"].startsWith("adaptive-receipt-") &&
          node.props["key"] !== "adaptive-receipt-empty",
      )
      .map((node) => (typeof node.props["title"] === "string" ? node.props["title"] : ""))
  }

  buttons(): UiNodeRecord[] {
    const root = this.refresh()
    if (root === undefined) return []
    return walk(root).filter((node) => node.kind === "button")
  }

  /** Press a settings-page button by its visible text ("Edit…", "Open…"). */
  pressButton(text: string): void {
    const node = this.buttons().find((entry) => entry.props["text"] === text)
    if (node === undefined) {
      throw new Error(`no page button "${text}"`)
    }
    const onPress = node.props["onPress"]
    if (typeof onPress !== "function") throw new Error(`page button "${text}" has no handler`)
    ;(onPress as () => void)()
  }

  /** Press a settings-page button by its stable key. */
  pressButtonKey(key: string): void {
    const node = this.buttons().find((entry) => entry.props["key"] === key)
    if (node === undefined) throw new Error(`no page button key "${key}"`)
    const onPress = node.props["onPress"]
    if (typeof onPress !== "function") throw new Error(`page button "${key}" has no handler`)
    ;(onPress as () => void)()
  }

  rowByKey(key: string): UiNodeRecord | undefined {
    return this.rows().find((node) => node.props["key"] === key)
  }

  dispose(): void {
    this.node = undefined
  }
}

/** The source-built window half (V8 coverage attribution). */
export function loadSourcePlugin(): GuiPlugin {
  const pluginLib = {
    defineWindow(setup: (context: WindowContextLike) => void) {
      return { setup }
    },
  }
  return defineAdaptivePlugin(pluginLib, createUi()) as GuiPlugin
}

/**
 * The built Desktop plugin folder's `dist/gui/init.js`, evaluated the way the
 * app loads a Psychoscript plugin folder.
 */
export function loadBuiltBundle(): Promise<GuiPlugin> {
  const file = join(REPO_ROOT, "dist", "gui", "init.js")
  if (!existsSync(file)) {
    throw new Error("dist/gui/init.js is missing - run `npm run build` first")
  }
  const shared: Record<string, unknown> = {
    "@opencode/plugin": {
      defineWindow(setup: (context: WindowContextLike) => void) {
        return { setup }
      },
    },
    "@opencode/ui": createUi(),
  }
  const load = (name: string): unknown => {
    const module = shared[name]
    if (module === undefined) throw new Error(`the bundle requires an unshared module: ${name}`)
    return module
  }
  const module = { exports: {} as GuiPlugin }
  // eslint-disable-next-line @typescript-eslint/no-implied-eval -- evaluating the bundled plugin folder entry is the test
  const evaluate = new Function("require", "module", "exports", readFileSync(file, "utf8")) as (
    ...args: unknown[]
  ) => void
  evaluate(load, module, module.exports)
  const plugin = module.exports
  if (plugin.setup === undefined) throw new Error("the bundle has no window half setup")
  return Promise.resolve(plugin)
}
