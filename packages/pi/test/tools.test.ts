import { expect, it } from "vitest"
import { defaultSettings } from "@coool/adaptive-core/state/settings/parse"
import type { Settings } from "@coool/adaptive-core/state/settings/types"
import {
  ADAPTIVE_SETS_TOOL,
  AGENT_PROMPT,
  SELECT_SET_TOOL,
  selectSetTool,
  selectedVirtual,
  setsTool,
  setCatalog,
  type ToolContext,
} from "../src/host/tools.js"
import type { BranchEntry } from "../src/task.js"
import type { Pin } from "@coool/adaptive-core/routing/set-policy/types"

const ref = { providerID: "p", id: "m", variant: "high" }
const active: Settings = {
  ...defaultSettings(),
  mode: "active",
  sets: [
    {
      id: "quick",
      label: "Quick",
      description: "",
      models: [ref],
      agentSelectable: true,
    },
    {
      id: "standard",
      label: "Standard",
      description: "Everyday work",
      models: [{ providerID: "p", id: "s" }],
      agentSelectable: true,
    },
    {
      id: "pinned",
      label: "Pinned only",
      description: "",
      models: [{ providerID: "p", id: "x" }],
      agentSelectable: false,
    },
    {
      id: "empty",
      label: "Empty",
      description: "",
      models: [],
      agentSelectable: true,
    },
  ],
}
const auto = { provider: "adaptive", id: "auto" }

function context(model: ToolContext["model"], branch: readonly BranchEntry[] = []): ToolContext {
  return { model, sessionManager: { getBranch: () => branch } }
}
function run(
  tool: ReturnType<typeof setsTool> | ReturnType<typeof selectSetTool>,
  params: unknown,
  ctx: ToolContext,
) {
  return tool.execute("call", params, undefined, undefined, ctx)
}
function entry(data: unknown): BranchEntry {
  return { type: "custom", customType: "adaptive.session", data }
}
function pin(pin: Pin): BranchEntry[] {
  return [entry({ version: 2, pin })]
}

it("recognises Adaptive virtual selections and the prompt instructions", () => {
  expect(selectedVirtual(undefined)).toBeUndefined()
  expect(selectedVirtual({ provider: "local", id: "auto" })).toBeUndefined()
  expect(selectedVirtual({ provider: "adaptive", id: "other" })).toBeUndefined()
  expect(selectedVirtual({ provider: "adaptive", id: "quick" })).toBe("auto")
  expect(selectedVirtual(auto)).toBe("auto")
  expect(ADAPTIVE_SETS_TOOL).toBe("adaptive_model_sets")
  expect(SELECT_SET_TOOL).toBe("adaptive_select_set")
  expect(AGENT_PROMPT).toContain("adaptive_model_sets")
  expect(AGENT_PROMPT).toContain("surface the problem to the user")
  expect(AGENT_PROMPT).toContain("never assume the task can be moved")
})

it("lists only usable agent-selectable sets with label, description, models and state", async () => {
  const tool = setsTool(() => Promise.resolve(active))
  expect(tool.name).toBe("adaptive_model_sets")
  const result = await run(tool, {}, context(auto))
  expect(result.content[0].text).toContain("Mode: active")
  expect(result.content[0].text).toContain("Lock: unlocked")
  expect(result.content[0].text).toContain("- Quick: No description")
  expect(result.content[0].text).toContain("Models: p/m@high")
  expect(result.content[0].text).toContain("- Standard (default): Everyday work")
  expect(result.content[0].text).not.toContain("Pinned only")
  expect(result.content[0].text).not.toContain("Empty")
  expect(result.details).toMatchObject({
    mode: "active",
    locked: false,
    defaultSetId: "standard",
  })
  const empty = await run(
    setsTool(() =>
      Promise.resolve({
        ...active,
        sets: active.sets.filter((set) => set.id === "pinned" || set.id === "empty"),
      }),
    ),
    {},
    context(auto),
  )
  expect(empty.content[0].text).toContain("No agent-selectable model sets")
  const locked = await run(
    setsTool(() => Promise.resolve(active)),
    {},
    context(auto, pin({ kind: "set", setId: "standard" })),
  )
  expect(locked.content[0].text).toContain("Lock: pinned to model set Standard")
  expect(locked.content[0].text).toContain("- Standard (default, pinned): Everyday work")
  const modelPin = await run(
    setsTool(() => Promise.resolve(active)),
    {},
    context(auto, pin({ kind: "model", model: { providerID: "p", id: "s" } })),
  )
  expect(modelPin.content[0].text).toContain("Lock: pinned to model p/s")
  expect(modelPin.content[0].text).toContain("Lock: pinned to model p/s")
  const idPin = await run(
    setsTool(() =>
      Promise.resolve({ ...active, sets: active.sets, pin: { kind: "set", setId: "missing" } }),
    ),
    {},
    context(auto),
  )
  expect(idPin.content[0].text).toContain("model set missing")
  const offPin = await run(
    setsTool(() => Promise.resolve(active)),
    {},
    context(auto, pin({ kind: "off" })),
  )
  expect(offPin.content[0].text).toContain("Lock: unlocked")
  const observing = await run(
    setsTool(() => Promise.resolve({ ...active, mode: "observe" })),
    {},
    context(auto),
  )
  expect(observing.details).toMatchObject({ mode: "observe" })
  const override = await run(
    setsTool(() => Promise.resolve({ ...active, mode: "observe" })),
    {},
    context(auto, [entry({ version: 2, mode: "active" })]),
  )
  expect(override.details).toMatchObject({ mode: "active" })
  expect(setCatalog(active, [], auto).sets.map((set) => set.id)).toEqual(["quick", "standard"])
})

it("records an active one-shot set selection only when routing is unpinned", async () => {
  const tool = selectSetTool(() => Promise.resolve(active))
  expect(tool.name).toBe("adaptive_select_set")
  expect(await run(tool, { setId: "standard" }, context(auto))).toEqual({
    content: [
      {
        type: "text",
        text: 'Model set "Standard" selected for the next prompt. It applies once and is not sticky.',
      },
    ],
    details: { setId: "standard" },
  })
  expect(await run(tool, { setId: "standard", target: "self" }, context(auto))).toMatchObject({
    details: { setId: "standard" },
  })
  expect(
    await run(tool, { setId: "quick" }, context(auto, [entry({ version: 2, mode: "active" })])),
  ).toMatchObject({
    details: { setId: "quick" },
  })
  expect(await run(tool, null, context(auto))).toEqual({
    content: [
      { type: "text", text: "adaptive_select_set rejected: setId must be a valid model set id." },
    ],
    details: {},
    isError: true,
  })
  expect(await run(tool, { setId: "bad id" }, context(auto))).toEqual({
    content: [
      { type: "text", text: "adaptive_select_set rejected: setId must be a valid model set id." },
    ],
    details: {},
    isError: true,
  })
  expect(await run(tool, { setId: "standard", target: "nextChild" }, context(auto))).toEqual({
    content: [
      {
        type: "text",
        text: 'adaptive_select_set rejected: target must be "self" (Pi has no next child session).',
      },
    ],
    details: {},
    isError: true,
  })
  expect(await run(tool, { setId: "standard" }, context({ provider: "local", id: "m" }))).toEqual({
    content: [
      {
        type: "text",
        text: "Adaptive is not routing this session: the user picked a model. No set was selected.",
      },
    ],
    details: {},
  })
})

it("is a no-op in Off/Observe, under any active pin, and for unusable/invalid sets", async () => {
  const tool = (settings: Settings = active) => selectSetTool(() => Promise.resolve(settings))
  for (const mode of ["off", "observe"] as const) {
    expect(await run(tool({ ...active, mode }), { setId: "standard" }, context(auto))).toEqual({
      content: [{ type: "text", text: `Adaptive is ${mode}; no set was selected.` }],
      details: {},
    })
  }
  expect(
    await run(
      tool({ ...active, pin: { kind: "model", model: { providerID: "p", id: "m" } } }),
      { setId: "standard" },
      context(auto),
    ),
  ).toEqual({
    content: [{ type: "text", text: "The user pinned model p/m. No set was selected." }],
    details: {},
  })
  expect(
    await run(tool(), { setId: "standard" }, context(auto, pin({ kind: "set", setId: "std" }))),
  ).toEqual({
    content: [{ type: "text", text: "The user pinned model set std. No set was selected." }],
    details: {},
  })
  expect(
    await run(tool(), { setId: "standard" }, context(auto, pin({ kind: "set", setId: "quick" }))),
  ).toEqual({
    content: [{ type: "text", text: "The user pinned model set Quick. No set was selected." }],
    details: {},
  })
  expect(await run(tool(), { setId: "missing" }, context(auto))).toEqual({
    content: [
      { type: "text", text: 'adaptive_select_set rejected: no model set named "missing".' },
    ],
    details: {},
    isError: true,
  })
  expect(await run(tool(), { setId: "pinned" }, context(auto))).toEqual({
    content: [
      {
        type: "text",
        text: 'adaptive_select_set rejected: "Pinned only" is Pin only; the agent cannot choose it.',
      },
    ],
    details: {},
    isError: true,
  })
  expect(await run(tool(), { setId: "empty" }, context(auto))).toEqual({
    content: [
      {
        type: "text",
        text: 'adaptive_select_set rejected: "Empty" has no models yet.',
      },
    ],
    details: {},
    isError: true,
  })
  expect(
    await run(
      tool({ ...active, pin: { kind: "set", setId: "pinned" } }),
      { setId: "standard" },
      context(auto),
    ),
  ).toMatchObject({ details: {} })
})
