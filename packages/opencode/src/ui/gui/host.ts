/**
 * Narrow structural mirror of the OpenCode Desktop Psychoscript window host
 * (contract 1.22). The adapter only names the services and declarations it
 * uses, so the same code can run inside Desktop and be exercised with fakes.
 */
import type { DesktopResponse, DesktopRpcServer } from "./rpc.js"

export type UiNode = object
export type UiChild = UiNode | string | number | boolean | null | undefined

/** Props are passed through to the host's declarative UI constructors. */
export type UiProps = Readonly<Record<string, unknown>>

export interface UiLibraryLike {
  col(props: UiProps, children?: readonly UiChild[]): UiNode
  row(props: UiProps, children?: readonly UiChild[]): UiNode
  box(props: UiProps, children?: readonly UiChild[]): UiNode
  text(content: string | number, props?: UiProps): UiNode
  settingsList(props: UiProps, rows: readonly UiChild[]): UiNode
  settingsRow(props: UiProps, control?: UiNode): UiNode
  select(props: UiProps): UiNode
  badge(props: UiProps): UiNode
  button(props: UiProps): UiNode
  dialogHeader(props: UiProps): UiNode
  field(props: UiProps): UiNode
  listbox(props: UiProps, children?: readonly UiChild[]): UiNode
  option(props: UiProps, children?: readonly UiChild[]): UiNode
  pill(props: UiProps): UiNode
}

export interface SignalLike<TArgs extends unknown[] = []> {
  Connect(callback: (...args: TArgs) => void): unknown
}

export interface ScriptSignalLike {
  Fire(...args: unknown[]): void
  Version(): number
}

export interface ViewLike {
  Memo(
    key: string,
    version: string | number | boolean | null | undefined,
    build: () => UiNode | null | undefined,
  ): UiNode | null
}

export interface ContributionLike {
  Withdraw(): void
}

export interface SessionLike {
  readonly id: string
  readonly serverId?: string
  readonly directory: string
}

export interface SessionsServiceLike {
  Routed(): SessionLike | null | undefined
  readonly RoutedChanged: SignalLike
}

export interface ServersServiceLike {
  Current(): string | null | undefined
}

export interface ModelEntryLike {
  readonly providerId: string
  readonly modelId: string
  readonly name: string
}

export interface ModelsServiceLike {
  List(): readonly ModelEntryLike[]
}

export interface DialogServiceLike {
  Open(id: string, data?: unknown): void
  Close(): void
}

export interface ToastSpecLike {
  readonly title: string
  readonly description?: string
  readonly variant?: "default" | "success" | "error" | "loading"
}

export interface ToastServiceLike {
  Show(spec: ToastSpecLike): unknown
}

export interface ServerServiceLike extends DesktopRpcServer {
  RequestAsync(method: "GET" | "POST", path: string, body?: unknown): Promise<DesktopResponse>
  EncodeUri(text: string): string
  OnEvent(prefix: string): SignalLike<[unknown]>
  readonly Connected: SignalLike<[boolean]>
}

export interface SystemServiceLike {
  Now(): number
}

export interface HostServices {
  readonly sessions: SessionsServiceLike
  readonly servers: ServersServiceLike
  readonly models: ModelsServiceLike
  readonly dialog: DialogServiceLike
  readonly toast: ToastServiceLike
  readonly server: ServerServiceLike
  readonly system: SystemServiceLike
}

export interface EditorLike {
  Text(): string
  SetText(text: string): void
  Focus(): void
  readonly Changed: SignalLike<[string]>
}

export interface WindowContextLike {
  CreateSignal(): ScriptSignalLike
  CreateEditor(initial?: string): EditorLike
  readonly Disposing: SignalLike
  GetService(name: string): unknown
  AddSettingsPage(spec: Record<string, unknown>): ContributionLike
  AddCommand(spec: Record<string, unknown>): ContributionLike
  AddDialog(spec: Record<string, unknown>): ContributionLike
  AddComposerPill(spec: Record<string, unknown>): ContributionLike
  AddSlot(spec: Record<string, unknown>): ContributionLike
}

export interface PluginLibraryLike {
  defineWindow(setup: (context: WindowContextLike) => void): unknown
}

/** Resolve the services the GUI uses once per window setup. */
export function hostServices(context: WindowContextLike): HostServices {
  return {
    sessions: context.GetService("Sessions") as SessionsServiceLike,
    servers: context.GetService("Servers") as ServersServiceLike,
    models: context.GetService("Models") as ModelsServiceLike,
    dialog: context.GetService("Dialog") as DialogServiceLike,
    toast: context.GetService("Toast") as ToastServiceLike,
    server: context.GetService("Server") as ServerServiceLike,
    system: context.GetService("System") as SystemServiceLike,
  }
}
