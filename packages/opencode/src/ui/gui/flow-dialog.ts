/**
 * Desktop's own modal for the shared `/adaptive` flow. Native host prompts
 * have no Back action and treat Cancel as "this step", so the adapter renders
 * a padded, scrollable dialog with explicit Back (nested screens), Cancel
 * (close the whole flow) and labelled confirmation/alert actions.
 */
import { OPENCODE_COPY } from "../copy.js"
import type {
  EditorLike,
  HostServices,
  ScriptSignalLike,
  UiChild,
  UiLibraryLike,
  UiNode,
} from "./host.js"

interface FlowOption {
  readonly key: string
  readonly title: string
  readonly description: string
}

type FlowScreen =
  | {
      readonly kind: "select"
      readonly title: string
      readonly placeholder?: string
      readonly options: readonly FlowOption[]
      readonly showBack: boolean
    }
  | {
      readonly kind: "confirm"
      readonly title: string
      readonly message: string
      readonly confirmLabel: string
      readonly showBack: boolean
    }
  | {
      readonly kind: "alert"
      readonly title: string
      readonly message: string
    }
  | {
      readonly kind: "table"
      readonly title: string
      readonly lines: readonly string[]
      readonly showBack: boolean
    }
  | {
      readonly kind: "input"
      readonly title: string
      readonly placeholder: string
      readonly value?: string
      readonly showBack: boolean
    }

interface RequestResult<R> {
  readonly key: (key: string) => R
  readonly back: () => R
  readonly cancel: () => R
}

interface ActiveRequest {
  readonly key: (key: string) => void
  readonly back: () => void
  readonly cancel: (close: boolean) => void
  readonly abort: () => void
}

export interface FlowDialog {
  select<Value>(spec: {
    readonly title: string
    readonly placeholder?: string
    readonly options: readonly {
      readonly title: string
      readonly value: Value
      readonly description?: string
    }[]
  }): Promise<Value | undefined>
  selectPaged<Value>(spec: {
    readonly title: string
    readonly options: readonly { readonly title: string; readonly value: Value }[]
    readonly actions: readonly {
      readonly title: string
      readonly value: string
      readonly bind: string
    }[]
  }): Promise<{ readonly picked: Value | undefined; readonly action: string | undefined }>
  confirm(spec: {
    readonly title: string
    readonly message: string
    readonly confirmLabel?: string
  }): Promise<boolean | undefined>
  /** A single-line text prompt (ADP-066: model-set names). */
  input(spec: {
    readonly title: string
    readonly placeholder: string
    readonly value?: string
  }): Promise<string | undefined>
  alert(spec: { readonly title: string; readonly message: string }): Promise<undefined>
  table(spec: { readonly title: string; readonly lines: readonly string[] }): Promise<undefined>
  render(props?: { readonly data?: unknown }): UiNode | null
  dismiss(): void
  begin(): void
  reset(): void
  finish(): void
}

const OPTION_TITLE = Object.freeze({
  size: 13,
  weight: "medium",
  lineHeight: 18,
  color: "text-chrome",
  wrap: true,
  shrink: true,
  minW: 0,
})

const OPTION_DESCRIPTION = Object.freeze({
  size: 12,
  weight: "regular",
  lineHeight: 16,
  color: "text-muted",
  wrap: true,
  shrink: true,
  minW: 0,
})

const BODY_TEXT = Object.freeze({
  size: 13,
  weight: "regular",
  lineHeight: 20,
  color: "text-base",
  wrap: true,
})

const EMPTY_TEXT = Object.freeze({
  size: 13,
  weight: "regular",
  lineHeight: 18,
  color: "text-muted",
  wrap: true,
})

const TABLE_TEXT = Object.freeze({
  size: 12,
  lineHeight: 18,
  mono: true,
  noWrap: true,
  color: "text-base",
  selectable: true,
})

/** Unwinds the controller after Cancel so no screen can apply a delayed side effect. */
export const FLOW_CANCELLED = new Error("flow cancelled")

export function isFlowCancelled(error: unknown): boolean {
  return error === FLOW_CANCELLED
}

function isRootScreen(title: string): boolean {
  return title === OPENCODE_COPY.inviteTitle || title.startsWith("Adaptive (")
}

function optionNode(ui: UiLibraryLike, option: FlowOption, press: () => void): UiNode {
  const children: UiChild[] = [
    ui.text(option.title, { ...OPTION_TITLE, key: `adaptive-flow-option-${option.key}-title` }),
  ]
  if (option.description !== "") {
    children.push(
      ui.text(option.description, {
        ...OPTION_DESCRIPTION,
        key: `adaptive-flow-option-${option.key}-description`,
      }),
    )
  }
  return ui.option(
    {
      key: `adaptive-flow-option-${option.key}`,
      label: option.title,
      w: "full",
      px: 10,
      py: 8,
      gap: 4,
      radius: 6,
      hover: "surface-hover",
      hoverTransition: "instant",
      onPress: press,
    },
    children,
  )
}

function selectBody(
  ui: UiLibraryLike,
  screen: Extract<FlowScreen, { readonly kind: "select" }>,
  editor: EditorLike,
  request: ActiveRequest,
): UiChild[] {
  const children: UiChild[] = []
  if (screen.placeholder !== undefined) {
    children.push(
      ui.field({
        key: "adaptive-flow-search",
        editor,
        placeholder: screen.placeholder,
        icon: "magnifying-glass",
        clearable: true,
        size: "large",
        w: "full",
        focusDown: "adaptive-flow-options",
      }),
    )
  }
  const query = screen.placeholder === undefined ? "" : editor.Text().trim().toLowerCase()
  const visible =
    query === ""
      ? screen.options
      : screen.options.filter((option) =>
          `${option.title} ${option.description}`.toLowerCase().includes(query),
        )
  const options: UiChild[] =
    visible.length === 0
      ? [ui.text("No matches.", { ...EMPTY_TEXT, key: "adaptive-flow-empty" })]
      : visible.map((option) =>
          optionNode(ui, option, () => {
            request.key(option.key)
          }),
        )
  children.push(
    ui.listbox(
      {
        key: "adaptive-flow-options",
        label: screen.title,
        w: "full",
        maxH: 320,
        shrink: true,
        minH: 0,
        scrollY: true,
        clip: true,
        gap: 2,
        px: 4,
        py: 4,
        radius: 6,
        fill: "surface-3",
        focusGroup: true,
      },
      options,
    ),
  )
  return children
}

function footerButtons(
  ui: UiLibraryLike,
  screen: FlowScreen,
  request: ActiveRequest,
): readonly UiChild[] {
  if (screen.kind === "alert") {
    return [
      ui.button({
        key: "adaptive-flow-close",
        text: "Close",
        variant: "primary",
        size: "normal",
        autofocus: true,
        shrink: false,
        onPress: () => {
          request.key("close")
        },
      }),
    ]
  }
  const buttons: UiChild[] = []
  if (screen.showBack) {
    buttons.push(
      ui.button({
        key: "adaptive-flow-back",
        text: "Back",
        variant: "neutral",
        size: "normal",
        shrink: false,
        onPress: () => {
          request.back()
        },
      }),
    )
  }
  buttons.push(
    ui.button({
      key: "adaptive-flow-cancel",
      text: "Cancel",
      variant: "neutral",
      size: "normal",
      shrink: false,
      onPress: () => {
        request.cancel(true)
      },
    }),
  )
  if (screen.kind === "confirm") {
    buttons.push(
      ui.button({
        key: "adaptive-flow-confirm",
        text: screen.confirmLabel,
        variant: "primary",
        size: "normal",
        shrink: false,
        onPress: () => {
          request.key("confirm")
        },
      }),
    )
  }
  if (screen.kind === "input") {
    buttons.push(
      ui.button({
        key: "adaptive-flow-submit",
        text: "Save",
        variant: "primary",
        size: "normal",
        shrink: false,
        onPress: () => {
          request.key("submit")
        },
      }),
    )
  }
  return buttons
}

/** The Desktop flow modal controller: one dialog, one request at a time. */
export function createFlowDialog(
  host: HostServices,
  ui: UiLibraryLike,
  editor: EditorLike,
  rerender: ScriptSignalLike,
): FlowDialog {
  let screen: FlowScreen | undefined
  let active: ActiveRequest | undefined
  let dialogOpen = false
  let opening = false
  let cancelled = false
  let resettingEditor = false

  editor.Changed.Connect(() => {
    if (!resettingEditor) rerender.Fire()
  })

  const closeDialog = (): void => {
    if (!dialogOpen) return
    dialogOpen = false
    host.dialog.Close()
  }

  const request = <R>(next: FlowScreen, result: RequestResult<R>): Promise<R> => {
    if (cancelled) return Promise.reject(FLOW_CANCELLED)
    return new Promise<R>((resolve, reject) => {
      active = {
        key: (key) => {
          resolve(result.key(key))
        },
        back: () => {
          resolve(result.back())
        },
        cancel: (close) => {
          cancelled = true
          screen = undefined
          active = undefined
          if (close) closeDialog()
          else dialogOpen = false
          resolve(result.cancel())
        },
        abort: () => {
          reject(FLOW_CANCELLED)
        },
      }
      screen = next
      opening = false
      if (next.kind === "select" && next.placeholder !== undefined) {
        resettingEditor = true
        editor.SetText("")
        resettingEditor = false
      }
      if (next.kind === "input") {
        resettingEditor = true
        editor.SetText(next.value ?? "")
        resettingEditor = false
      }
      dialogOpen = true
      rerender.Fire()
      host.dialog.Open("flow", next)
    })
  }

  const dialog: FlowDialog = {
    select(spec) {
      const values = new Map<string, (typeof spec.options)[number]["value"]>()
      const options = spec.options.map((option, index) => {
        const key = `pick:${String(index)}`
        values.set(key, option.value)
        return { key, title: option.title, description: option.description ?? "" }
      })
      const next: FlowScreen = {
        kind: "select",
        title: spec.title,
        options,
        showBack: !isRootScreen(spec.title),
        ...(spec.placeholder === undefined ? {} : { placeholder: spec.placeholder }),
      }
      return request<(typeof spec.options)[number]["value"] | undefined>(next, {
        key: (key) => values.get(key),
        back: () => undefined,
        cancel: () => undefined,
      })
    },
    selectPaged(spec) {
      const empty = (): {
        readonly picked: (typeof spec.options)[number]["value"] | undefined
        readonly action: string | undefined
      } => ({ picked: undefined, action: undefined })
      const picks = new Map<string, (typeof spec.options)[number]["value"]>()
      const actions = new Map<string, string>()
      const options: FlowOption[] = []
      spec.options.forEach((option, index) => {
        const key = `pick:${String(index)}`
        picks.set(key, option.value)
        options.push({ key, title: option.title, description: "" })
      })
      spec.actions.forEach((action, index) => {
        const key = `action:${String(index)}`
        actions.set(key, action.value)
        options.push({ key, title: action.title, description: "" })
      })
      const next: FlowScreen = {
        kind: "select",
        title: spec.title,
        options,
        showBack: !isRootScreen(spec.title),
      }
      return request(next, {
        key: (key) => {
          const action = actions.get(key)
          if (action !== undefined) return { picked: undefined, action }
          return { picked: picks.get(key), action: undefined }
        },
        back: empty,
        cancel: empty,
      })
    },
    confirm(spec) {
      const next: FlowScreen = {
        kind: "confirm",
        title: spec.title,
        message: spec.message,
        confirmLabel: spec.confirmLabel ?? "Confirm",
        showBack: !isRootScreen(spec.title),
      }
      return request<boolean>(next, {
        key: () => true,
        back: () => false,
        cancel: () => false,
      })
    },
    input(spec) {
      const next: FlowScreen = {
        kind: "input",
        title: spec.title,
        placeholder: spec.placeholder,
        showBack: !isRootScreen(spec.title),
        ...(spec.value === undefined ? {} : { value: spec.value }),
      }
      return request<string | undefined>(next, {
        key: () => editor.Text(),
        back: () => undefined,
        cancel: () => undefined,
      })
    },
    alert(spec) {
      const close = (): undefined => undefined
      const next: FlowScreen = { kind: "alert", title: spec.title, message: spec.message }
      return request<undefined>(next, {
        key: close,
        back: close,
        cancel: close,
      })
    },
    table(spec) {
      const close = (): undefined => undefined
      const next: FlowScreen = {
        kind: "table",
        title: spec.title,
        lines: [...spec.lines],
        showBack: !isRootScreen(spec.title),
      }
      return request<undefined>(next, {
        key: close,
        back: close,
        cancel: close,
      })
    },
    render() {
      const current = screen
      const requestState = active
      if (current === undefined || requestState === undefined) {
        if (!opening) return null
        return ui.col({ key: "adaptive-flow-loading", w: "full", shrink: true, minH: 0 }, [
          ui.dialogHeader({ key: "adaptive-flow-header", title: "Adaptive" }),
          ui.text("Loading…", { key: "adaptive-flow-loading-text", size: 13, color: "text-muted" }),
        ])
      }
      let body: UiChild[]
      if (current.kind === "select") {
        body = selectBody(ui, current, editor, requestState)
      } else if (current.kind === "input") {
        body = [
          ui.field({
            key: "adaptive-flow-input",
            editor,
            placeholder: current.placeholder,
            size: "large",
            w: "full",
            autofocus: true,
            clearable: true,
          }),
        ]
      } else if (current.kind === "table") {
        body = [
          ui.box(
            {
              key: "adaptive-flow-table-scroll",
              w: "full",
              maxH: 320,
              shrink: true,
              minH: 0,
              scrollY: true,
              scrollX: true,
              py: 8,
              px: 12,
              radius: 6,
              fill: "surface-3",
            },
            [
              ui.text(current.lines.join("\n"), {
                ...TABLE_TEXT,
                key: "adaptive-flow-table-text",
              }),
            ],
          ),
        ]
      } else {
        body = [
          ui.text(current.message, {
            ...BODY_TEXT,
            key: "adaptive-flow-message",
          }),
        ]
      }
      const children: UiChild[] = [
        ui.dialogHeader({ key: "adaptive-flow-header", title: current.title }),
        ui.col(
          {
            key: "adaptive-flow-body",
            w: "full",
            shrink: true,
            minH: 0,
            gap: 12,
            px: 16,
            pb: 16,
          },
          body,
        ),
        ui.row(
          {
            key: "adaptive-flow-actions",
            w: "full",
            px: 16,
            py: 12,
            gap: 8,
            justify: "end",
            align: "center",
            shrink: false,
          },
          footerButtons(ui, current, requestState),
        ),
      ]
      return ui.col({ key: "adaptive-flow", w: "full", shrink: true, minH: 0, gap: 0 }, children)
    },
    dismiss() {
      if (!dialogOpen || active === undefined) return
      active.cancel(false)
    },
    begin() {
      screen = undefined
      active = undefined
      opening = true
      cancelled = false
      if (!dialogOpen) {
        dialogOpen = true
        rerender.Fire()
        host.dialog.Open("flow")
      }
    },
    reset() {
      const pending = active
      screen = undefined
      active = undefined
      opening = false
      closeDialog()
      cancelled = false
      pending?.abort()
    },
    finish() {
      const pending = active
      active = undefined
      if (pending !== undefined) pending.cancel(true)
      else closeDialog()
    },
  }
  return dialog
}
