// @vitest-environment jsdom
// covers: ["ADP-066", "ADP-067", "ADP-069", "ADP-071"]
// The TUI has no host text prompt, so the view renders a custom single-line
// <input> dialog (src/tui.tsx input()). These tests drive the real dialog
// render (solid-dom mounts the JSX tree) and submit typed text through the
// element's own input/submit handlers, proving the model-set flows work end
// to end without a terminal renderer.
import { describe, expect, it } from "vitest"
import { render } from "solid-js/web"

import tuiPlugin from "../../../src/tui.js"
import { fakeTuiContext } from "../../tui/fake-context.js"
import { set, setStatus, settings, status } from "../../tui/fixtures.js"

/**
 * The terminal host calls the input element's `onInput` with the typed string
 * and `onSubmit` with no argument; solid-dom would hand `onInput` a DOM event
 * instead. Capture the listeners registered on the mounted input so the test
 * invokes them with the host's own call shape.
 */
function mountedView(view: { render: () => unknown }): {
  container: HTMLElement
  type: (text: string) => void
  submit: () => void
  dispose: () => void
} {
  const listeners = new Map<string, EventListener>()
  const descriptor = Object.getOwnPropertyDescriptor(EventTarget.prototype, "addEventListener")
  if (descriptor === undefined) throw new Error("EventTarget.addEventListener is not patchable")
  // Tests never dispatch real DOM events, so registration is only recorded;
  // the native implementation is restored before the view is rendered.
  Object.defineProperty(EventTarget.prototype, "addEventListener", {
    configurable: true,
    value(this: EventTarget, type: string, listener: EventListenerOrEventListenerObject) {
      if (this instanceof HTMLInputElement && typeof listener === "function") {
        listeners.set(type, listener)
      }
    },
  })
  const container = document.createElement("div")
  document.body.appendChild(container)
  let dispose: () => void
  try {
    dispose = render(() => view.render() as Node, container)
  } finally {
    Object.defineProperty(EventTarget.prototype, "addEventListener", descriptor)
  }
  return {
    container,
    type: (text) => {
      const input = container.querySelector("input")
      if (!(input instanceof HTMLInputElement)) throw new Error("no input element rendered")
      input.value = text
      // Solid stores delegated handlers on the element as `$$<event>`; the
      // terminal host calls this one with the typed string.
      const delegated = (input as unknown as { $$input?: (value: string) => void }).$$input
      if (delegated !== undefined) {
        delegated(text)
        return
      }
      const listener = listeners.get("input")
      if (listener === undefined) throw new Error("the input element has no input handler")
      listener.call(input, new Event("input"))
    },
    submit: () => {
      const input = container.querySelector("input")
      if (!(input instanceof HTMLInputElement)) throw new Error("no input element rendered")
      const listener = listeners.get("submit")
      if (listener === undefined) throw new Error("the input element has no submit handler")
      listener.call(input, new Event("submit"))
    },
    dispose: () => {
      dispose()
      container.remove()
    },
  }
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

function commandRun(layers: unknown[]): () => void {
  const run = (layers[0] as { commands: { run: () => void }[] } | undefined)?.commands[0]?.run
  if (run === undefined) throw new Error("slash command was not registered")
  return run
}

describe("tui model-set name prompt", () => {
  it("creates a set from text typed into the input dialog", async () => {
    const patches: Record<string, unknown>[] = []
    const { context, dialogs, layers } = fakeTuiContext({
      settings: settings("active", { sets: [], defaultSetId: null }),
      clientPatches: patches,
    })
    await tuiPlugin.setup(context)
    const run = commandRun(layers)
    // models -> New model set -> exit set editor -> exit Models -> main
    dialogs.selectQueue.push("models", { kind: "new-set" }, undefined, undefined, undefined)
    run()
    await tick()

    const show = dialogs.shows.at(-1)
    if (show === undefined) throw new Error("the input dialog did not open")
    const dialog = mountedView({ render: show.render })
    expect(dialog.container.textContent).toContain("New model set")
    const input = dialog.container.querySelector("input")
    if (!(input instanceof HTMLInputElement)) throw new Error("no input element rendered")
    expect(input.placeholder).toBe("Set name (for example: Opus only)")

    dialog.type("Opus only")
    dialog.submit()
    // The host may also fire the close callback after the clear; the second
    // settle is a no-op rather than a duplicate answer.
    show.onClose?.()
    await tick()

    // The optional description prompt is backed out of: the set is still created.
    const description = dialogs.shows.at(-1)
    if (description === undefined || description === show) {
      throw new Error("the description prompt did not open")
    }
    const descriptionDialog = mountedView({ render: description.render })
    expect(descriptionDialog.container.textContent).toContain("Set description")
    description.onClose?.()
    await tick()

    expect(patches).toEqual([
      {
        sets: [
          {
            id: "opus-only",
            label: "Opus only",
            description: "",
            models: [],
            agentSelectable: true,
          },
        ],
      },
    ])
    descriptionDialog.dispose()
    dialog.dispose()
  })

  it("renames a set with the existing label prefilled and keeps the id stable", async () => {
    const patches: Record<string, unknown>[] = []
    const existing = set("opus-only", "Opus only", [], {
      description: "Hard",
      agentSelectable: false,
    })
    const { context, dialogs, layers } = fakeTuiContext({
      settings: settings("active", { sets: [existing], defaultSetId: null }),
      clientPatches: patches,
      status: status({
        mode: "active",
        sets: [
          setStatus("opus-only", "Opus only", [], {
            description: "Hard",
            agentSelectable: false,
          }),
        ],
      }),
    })
    await tuiPlugin.setup(context)
    const run = commandRun(layers)
    // models -> the set -> Rename set -> exit the set -> exit Models -> main
    dialogs.selectQueue.push(
      "models",
      { kind: "set", id: "opus-only" },
      { kind: "rename" },
      undefined,
      undefined,
      undefined,
    )
    run()
    await tick()

    const show = dialogs.shows.at(-1)
    if (show === undefined) throw new Error("the input dialog did not open")
    const dialog = mountedView({ render: show.render })
    expect(dialog.container.textContent).toContain("Rename set")
    const input = dialog.container.querySelector("input")
    if (!(input instanceof HTMLInputElement)) throw new Error("no input element rendered")
    expect(input.value).toBe("Opus only")

    dialog.type("Opus Prime")
    dialog.submit()
    await tick()

    expect(patches).toEqual([
      {
        sets: [
          {
            id: "opus-only",
            label: "Opus Prime",
            description: "Hard",
            models: [],
            agentSelectable: false,
          },
        ],
      },
    ])
    dialog.dispose()
  })

  it("treats closing the input dialog as cancelling the step", async () => {
    const patches: Record<string, unknown>[] = []
    const { context, dialogs, layers } = fakeTuiContext({
      settings: settings("active", { sets: [], defaultSetId: null }),
      clientPatches: patches,
    })
    await tuiPlugin.setup(context)
    const run = commandRun(layers)
    dialogs.selectQueue.push("models", { kind: "new-set" }, undefined, undefined, undefined)
    run()
    await tick()

    const show = dialogs.shows.at(-1)
    if (show === undefined) throw new Error("the input dialog did not open")
    const { dispose } = mountedView({ render: show.render })
    show.onClose?.()
    await tick()

    expect(patches).toEqual([])
    dispose()
  })
})
