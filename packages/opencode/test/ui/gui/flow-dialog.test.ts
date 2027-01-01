import { describe, expect, it } from "vitest"

import { createFlowDialog } from "../../../src/ui/gui/flow-dialog.js"
import type { EditorLike, ScriptSignalLike } from "../../../src/ui/gui/host.js"
import { fakeHost, fakeUi, signalRecorder, walk, type UiNodeRecord } from "./fakes.js"

function scriptSignal(): ScriptSignalLike {
  let version = 0
  return {
    Fire: () => {
      version += 1
    },
    Version: () => version,
  }
}

function testEditor(): {
  editor: EditorLike
  changed: ReturnType<typeof signalRecorder<[string]>>
} {
  let text = ""
  const changed = signalRecorder<[string]>()
  return {
    editor: {
      Text: () => text,
      SetText: (next) => {
        text = next
        changed.fire(next)
      },
      Focus: () => undefined,
      Changed: changed.signal,
    },
    changed,
  }
}

function setup() {
  const f = fakeHost()
  const { ui } = fakeUi()
  const { editor, changed } = testEditor()
  const rerender = scriptSignal()
  const flow = createFlowDialog(f.host, ui, editor, rerender)
  return { f, ui, editor, changed, rerender, flow }
}

const button = (node: UiNodeRecord, text: string): (() => void) => {
  const found = walk(node).find((entry) => entry.kind === "button" && entry.props["text"] === text)
  const press = found?.props["onPress"]
  if (typeof press !== "function") throw new Error(`no button ${text}`)
  return press as () => void
}

const options = (node: UiNodeRecord): UiNodeRecord[] =>
  walk(node).filter((entry) => entry.kind === "option")

const buttonTexts = (node: UiNodeRecord): string[] =>
  walk(node)
    .filter((entry) => entry.kind === "button")
    .map((entry) => String(entry.props["text"]))

describe("createFlowDialog", () => {
  it("renders a padded searchable select, filters options and returns the pick", async () => {
    const { f, editor, changed, flow } = setup()
    expect(flow.render()).toBeNull()
    const pending = flow.select({
      title: "Add model",
      placeholder: "Search provider / model / name",
      options: [
        { title: "prov/a", value: "a" },
        { title: "prov/b", value: "b", description: "second choice" },
      ],
    })
    expect(f.dialogOpened).toHaveLength(1)
    const screen = flow.render() as UiNodeRecord
    expect(screen.props).toMatchObject({
      key: "adaptive-flow",
      w: "full",
      shrink: true,
      minH: 0,
      gap: 0,
    })
    const listbox = walk(screen).find((entry) => entry.kind === "listbox")
    expect(listbox?.props).toMatchObject({
      key: "adaptive-flow-options",
      maxH: 320,
      shrink: true,
      minH: 0,
      scrollY: true,
      fill: "surface-3",
    })
    expect(walk(screen).find((entry) => entry.kind === "dialogHeader")?.props["title"]).toBe(
      "Add model",
    )
    expect(walk(screen).find((entry) => entry.kind === "field")?.props).toMatchObject({
      key: "adaptive-flow-search",
      placeholder: "Search provider / model / name",
      focusDown: "adaptive-flow-options",
    })
    expect(options(screen).map((entry) => entry.props["label"])).toEqual(["prov/a", "prov/b"])
    expect(buttonTexts(screen)).toEqual(["Back", "Cancel"])
    expect(changed.callbacks).toHaveLength(1)

    const before = flow.render() as UiNodeRecord
    expect(options(before)).toHaveLength(2)
    editor.SetText("second")
    const filtered = flow.render() as UiNodeRecord
    expect(options(filtered).map((entry) => entry.props["label"])).toEqual(["prov/b"])
    editor.SetText("zzz")
    const empty = flow.render() as UiNodeRecord
    expect(options(empty)).toHaveLength(0)
    expect(
      walk(empty).find((entry) => entry.props["key"] === "adaptive-flow-empty")?.props["content"],
    ).toBe("No matches.")
    editor.SetText("PROV/A")
    const matchedTitle = flow.render() as UiNodeRecord
    expect(options(matchedTitle).map((entry) => entry.props["label"])).toEqual(["prov/a"])
    editor.SetText("")
    const pick = options(flow.render() as UiNodeRecord)[1]?.props["onPress"]
    if (typeof pick !== "function") throw new Error("no option handler")
    ;(pick as () => void)()
    await expect(pending).resolves.toBe("b")
    expect(f.closeCalls).toBe(0)
    flow.finish()
    expect(f.closeCalls).toBe(1)
    expect(flow.render()).toBeNull()
  })

  it("renders nested Back and Cancel, while a root screen has only Cancel", async () => {
    const { flow } = setup()
    const root = flow.select({
      title: "Adaptive (observe)",
      options: [{ title: "Status", value: "status" }],
    })
    const rootNode = flow.render() as UiNodeRecord
    expect(buttonTexts(rootNode)).toEqual(["Cancel"])
    button(rootNode, "Cancel")()
    await expect(root).resolves.toBeUndefined()

    // Cancelled flows unwind the controller instead of taking further actions.
    await expect(
      flow.select({ title: "Ignored", options: [{ title: "A", value: "a" }] }),
    ).rejects.toThrow("flow cancelled")
    await expect(
      flow.selectPaged({
        title: "Ignored",
        options: [{ title: "A", value: "a" }],
        actions: [],
      }),
    ).rejects.toThrow("flow cancelled")
    await expect(flow.confirm({ title: "Ignored", message: "m" })).rejects.toThrow("flow cancelled")
    await expect(flow.alert({ title: "Ignored", message: "m" })).rejects.toThrow("flow cancelled")

    flow.reset()
    const nested = flow.select({
      title: "Tier",
      options: [{ title: "standard", value: "standard" }],
    })
    const nestedNode = flow.render() as UiNodeRecord
    expect(buttonTexts(nestedNode)).toEqual(["Back", "Cancel"])
    button(nestedNode, "Back")()
    await expect(nested).resolves.toBeUndefined()
  })

  it("maps paged picks, actions, back and cancel", async () => {
    const { flow } = setup()
    const spec = {
      title: "Receipts",
      options: [{ title: "one", value: 7 }],
      actions: [{ title: "Next page", value: "next", bind: "ctrl+f" }],
    }
    const first = flow.selectPaged(spec)
    const firstNode = flow.render() as UiNodeRecord
    expect(options(firstNode).map((entry) => entry.props["label"])).toEqual(["one", "Next page"])
    const choose = (node: UiNodeRecord, index: number): void => {
      const onPress = options(node)[index]?.props["onPress"]
      if (typeof onPress !== "function") throw new Error("no option")
      ;(onPress as () => void)()
    }
    choose(firstNode, 1)
    await expect(first).resolves.toEqual({ picked: undefined, action: "next" })

    const second = flow.selectPaged(spec)
    choose(flow.render() as UiNodeRecord, 0)
    await expect(second).resolves.toEqual({ picked: 7, action: undefined })

    const third = flow.selectPaged(spec)
    button(flow.render() as UiNodeRecord, "Back")()
    await expect(third).resolves.toEqual({ picked: undefined, action: undefined })

    const fourth = flow.selectPaged(spec)
    button(flow.render() as UiNodeRecord, "Cancel")()
    await expect(fourth).resolves.toEqual({ picked: undefined, action: undefined })
  })

  it("renders confirm actions with explicit and default labels, back and cancel", async () => {
    const { flow } = setup()
    const remove = flow.confirm({
      title: "Remove resource",
      message: "Remove prov/a from standard?",
      confirmLabel: "Remove",
    })
    const removeNode = flow.render() as UiNodeRecord
    expect(removeNode.props).toMatchObject({
      key: "adaptive-flow",
      w: "full",
      shrink: true,
      minH: 0,
      gap: 0,
    })
    expect(
      walk(removeNode).find((entry) => entry.props["key"] === "adaptive-flow-message")?.props[
        "content"
      ],
    ).toBe("Remove prov/a from standard?")
    expect(buttonTexts(removeNode)).toEqual(["Back", "Cancel", "Remove"])
    button(removeNode, "Back")()
    await expect(remove).resolves.toBe(false)

    const cancelled = flow.confirm({
      title: "Remove resource",
      message: "Remove it?",
      confirmLabel: "Remove",
    })
    button(flow.render() as UiNodeRecord, "Cancel")()
    await expect(cancelled).resolves.toBe(false)

    flow.reset()
    const rootInvite = flow.confirm({
      title: "OpenCode Adaptive",
      message: "Start with observe?",
      confirmLabel: "Continue",
    })
    const inviteNode = flow.render() as UiNodeRecord
    expect(buttonTexts(inviteNode)).toEqual(["Cancel", "Continue"])
    button(inviteNode, "Continue")()
    await expect(rootInvite).resolves.toBe(true)

    const defaultLabel = flow.confirm({ title: "Remove?", message: "Gone?" })
    const defaultNode = flow.render() as UiNodeRecord
    expect(buttonTexts(defaultNode)).toContain("Confirm")
    button(defaultNode, "Confirm")()
    await expect(defaultLabel).resolves.toBe(true)
  })

  it("renders alerts with a Close action and dismisses through the host callback", async () => {
    const { flow } = setup()
    const told = flow.alert({ title: "Oops", message: "details" })
    const node = flow.render() as UiNodeRecord
    expect(
      walk(node).find((entry) => entry.props["key"] === "adaptive-flow-message")?.props["content"],
    ).toBe("details")
    expect(buttonTexts(node)).toEqual(["Close"])
    const close = walk(node).find((entry) => entry.kind === "button")
    expect(close?.props).toMatchObject({ variant: "primary", autofocus: true })
    button(node, "Close")()
    await expect(told).resolves.toBeUndefined()

    const dismissed = flow.alert({ title: "Oops", message: "details" })
    flow.dismiss()
    await expect(dismissed).resolves.toBeUndefined()
  })

  it("renders scrollable tables inside the same modal with Back and Cancel", async () => {
    const { flow } = setup()
    const shown = flow.table({ title: "Status", lines: ["A  B", "1  2"] })
    const node = flow.render() as UiNodeRecord
    expect(node.props).toMatchObject({
      key: "adaptive-flow",
      w: "full",
      shrink: true,
      minH: 0,
      gap: 0,
    })
    expect(walk(node).find((entry) => entry.kind === "dialogHeader")?.props["title"]).toBe("Status")
    const scroll = walk(node).find(
      (entry) => entry.kind === "box" && entry.props["key"] === "adaptive-flow-table-scroll",
    )
    expect(scroll?.props).toMatchObject({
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
    })
    const text = walk(node).find(
      (entry) => entry.kind === "text" && entry.props["key"] === "adaptive-flow-table-text",
    )
    expect(text?.props).toMatchObject({
      content: "A  B\n1  2",
      size: 12,
      lineHeight: 18,
      mono: true,
      noWrap: true,
      selectable: true,
    })
    expect(buttonTexts(node)).toEqual(["Back", "Cancel"])
    const back = walk(node).find(
      (entry) => entry.kind === "button" && entry.props["key"] === "adaptive-flow-back",
    )
    const cancel = walk(node).find(
      (entry) => entry.kind === "button" && entry.props["key"] === "adaptive-flow-cancel",
    )
    expect(back?.props).toMatchObject({ variant: "neutral", shrink: false })
    expect(cancel?.props).toMatchObject({ variant: "neutral", shrink: false })
    button(node, "Back")()
    await expect(shown).resolves.toBeUndefined()

    const cancelled = flow.table({ title: "Doctor", lines: ["check"] })
    button(flow.render() as UiNodeRecord, "Cancel")()
    await expect(cancelled).resolves.toBeUndefined()
    expect(flow.render()).toBeNull()
  })

  it("supports reset, finish, idle dismiss and plain selects without a search field", async () => {
    const { flow } = setup()
    flow.dismiss()
    flow.finish()
    const plain = flow.select({ title: "Pin", options: [{ title: "No pin", value: "none" }] })
    const node = flow.render() as UiNodeRecord
    expect(walk(node).find((entry) => entry.kind === "field")).toBeUndefined()
    expect(buttonTexts(node)).toEqual(["Back", "Cancel"])
    flow.finish()
    await expect(plain).resolves.toBeUndefined()
    expect(flow.render()).toBeNull()

    flow.reset()
    expect(flow.render()).toBeNull()
    flow.begin()
    flow.begin()
    expect(flow.render()).not.toBeNull()
    const aborted = flow.select({ title: "Pin", options: [{ title: "No pin", value: "none" }] })
    flow.reset()
    await expect(aborted).rejects.toThrow("flow cancelled")
    expect(flow.render()).toBeNull()
  })
})
