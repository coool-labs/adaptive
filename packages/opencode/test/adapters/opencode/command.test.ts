/**
 * Web command tests (ADP-034, ADP-069): `/web-adaptive` is the browser and
 * mobile surface for global/session mode and pin controls. Behavior is
 * asserted through the replies it posts, the form it opens and the typed RPC
 * calls it makes.
 */
// covers: ["ADP-034", "ADP-069"]
import { afterEach, describe, expect, it, vi } from "vitest"

import { adaptiveCommand, parseCommand } from "../../../src/adapters/opencode/command.js"
import type { CommandSource } from "../../../src/adapters/opencode/command.js"
import type { Settings } from "@coool/adaptive-core/state/settings/index"
import type { OperatingMode } from "@coool/adaptive-core/routing/scheduler/types"
import type { Pin } from "@coool/adaptive-core/routing/set-policy/types"
import type { StatusSnapshot, ResourceStatus, SetStatus } from "@coool/adaptive-core/status"
import { defaultSettings } from "@coool/adaptive-core/state/settings/index"

function modeExplanation(mode: "off" | "observe" | "active"): string {
  if (mode === "off")
    return "Adaptive does nothing; saved pins and defaults resume when turned back on"
  if (mode === "observe") return "Record decisions without applying them"
  return "Apply routing and recovery decisions at the next safe boundary"
}

const modeHelp = (mode: "off" | "observe" | "active") =>
  `/web-adaptive ${mode === "active" ? "on" : mode} — ${modeExplanation(mode)} (default for sessions without an override)`

const HELP_TAIL = [
  "Change the mode:",
  modeHelp("off"),
  modeHelp("observe"),
  modeHelp("active"),
  "/web-adaptive global mode <off|observe|active> — default for sessions without an override",
  "/web-adaptive session mode <follow|off|observe|active> — this session only",
  "/web-adaptive global pin off|set <set-id>|model <provider/model[@variant]> — every session",
  "/web-adaptive session pin off|set <set-id>|model <provider/model[@variant]> — this session",
  "/web-adaptive — show this status again",
]

const DESCRIPTION = {
  off: "Adaptive does nothing; saved pins and defaults resume when turned back on (default for sessions without an override).",
  observe: "Record decisions without applying them (default for sessions without an override).",
  active:
    "Apply routing and recovery decisions at the next safe boundary (default for sessions without an override).",
} as const

const REF = { providerID: "prov", id: "a" }

function makeSettings(overrides: Partial<Settings> = {}): Settings {
  return {
    ...defaultSettings(),
    inviteDismissed: true,
    sets: [
      {
        id: "standard",
        label: "Standard",
        description: "Everyday work",
        models: [REF],
        agentSelectable: true,
      },
    ],
    defaultSetId: "standard",
    ...overrides,
  }
}

function resource(overrides: Partial<ResourceStatus> = {}): ResourceStatus {
  return {
    ref: REF,
    health: "healthy",
    breaker: "closed",
    windowed: false,
    windowUntil: null,
    usedPercent: null,
    resetAt: null,
    ...overrides,
  }
}

function makeSet(
  resources: readonly ResourceStatus[],
  overrides: Partial<SetStatus> = {},
): SetStatus {
  return {
    id: "standard",
    label: "Standard",
    description: "Everyday work",
    exists: true,
    isDefault: true,
    agentSelectable: true,
    resources,
    ...overrides,
  }
}

function makeSnapshot(
  mode: OperatingMode,
  resources: readonly Partial<ResourceStatus>[] = [{}],
  pin: Pin = { kind: "off" },
  overrides: Partial<StatusSnapshot> = {},
): StatusSnapshot {
  return {
    mode,
    pin,
    defaultSetId: "standard",
    sets: [makeSet(resources.map((entry) => resource(entry)))],
    parked: 0,
    waiting: [],
    held: [],
    receipts: 0,
    ...overrides,
  }
}

function setup(
  options: {
    settings?: Settings
    snapshot?: StatusSnapshot
    overrides?: Partial<CommandSource>
  } = {},
) {
  const said: { sessionID: string; text: string }[] = []
  const defaultSnapshot = options.snapshot ?? makeSnapshot("active")
  const settings = options.settings ?? makeSettings({ mode: defaultSnapshot.mode })
  const setMode = vi.fn<CommandSource["setMode"]>(() =>
    Promise.resolve({ ok: true as const, settings }),
  )
  const setSessionMode = vi.fn<CommandSource["setSessionMode"]>(() =>
    Promise.resolve({ ok: true as const }),
  )
  const setGlobalPin = vi.fn<CommandSource["setGlobalPin"]>(() =>
    Promise.resolve({ ok: true as const, settings }),
  )
  const setSessionPin = vi.fn<CommandSource["setSessionPin"]>(() =>
    Promise.resolve({ ok: true as const }),
  )
  const source: CommandSource = {
    status: () => Promise.resolve(defaultSnapshot),
    settings: () => Promise.resolve(settings),
    setMode,
    setSessionMode,
    setGlobalPin,
    setSessionPin,
    ...options.overrides,
  }
  const command = adaptiveCommand(source, (sessionID, text) => {
    said.push({ sessionID, text })
    return Promise.resolve()
  })
  const run = async (text: string): Promise<string[]> => {
    const before = said.length
    await command.execute({ sessionID: "s1", prompt: { text } })
    return said.slice(before).map((message) => message.text)
  }
  return { command, run, said, setMode, setSessionMode, setGlobalPin, setSessionPin, source }
}

describe("web command parsing", () => {
  it("parses every supported action and rejects ambiguous extras", () => {
    expect(parseCommand("/web-adaptive")).toEqual({ kind: "status" })
    expect(parseCommand("help")).toEqual({ kind: "help" })
    expect(parseCommand("/web-adaptive ON")).toEqual({ kind: "global-mode", mode: "active" })
    expect(parseCommand("global mode active")).toEqual({ kind: "global-mode", mode: "active" })
    expect(parseCommand("session mode follow")).toEqual({ kind: "session-mode", mode: null })
    expect(parseCommand("session mode active")).toEqual({
      kind: "session-mode",
      mode: "active",
    })
    expect(parseCommand("global pin off")).toEqual({
      kind: "global-pin",
      pin: { kind: "off" },
    })
    expect(parseCommand("session pin set quick")).toEqual({
      kind: "session-pin",
      pin: { kind: "set", setId: "quick" },
    })
    expect(parseCommand("global pin model prov/a@high")).toEqual({
      kind: "global-pin",
      pin: { kind: "model", model: { providerID: "prov", id: "a", variant: "high" } },
    })
    expect(parseCommand("session pin model prov/a")).toEqual({
      kind: "session-pin",
      pin: { kind: "model", model: { providerID: "prov", id: "a" } },
    })
  })

  it("explains invalid commands precisely", () => {
    expect(parseCommand("off now")).toEqual({
      kind: "error",
      message: "unexpected arguments after off",
    })
    expect(parseCommand("global mode")).toEqual({
      kind: "error",
      message: "mode command takes exactly one value",
    })
    expect(parseCommand("global mode sideways")).toEqual({
      kind: "error",
      message: 'unknown mode "sideways"',
    })
    expect(parseCommand("global mode follow")).toEqual({
      kind: "error",
      message: 'unknown mode "follow"',
    })
    expect(parseCommand("session mode sideways")).toEqual({
      kind: "error",
      message: 'unknown mode "sideways"',
    })
    expect(parseCommand("global pin")).toEqual({
      kind: "error",
      message: "pin must be off, set <set-id>, or model <provider/model[@variant]>",
    })
    expect(parseCommand("global pin off extra")).toEqual({
      kind: "error",
      message: "pin must be off, set <set-id>, or model <provider/model[@variant]>",
    })
    expect(parseCommand("global pin set")).toEqual({
      kind: "error",
      message: "pin must be off, set <set-id>, or model <provider/model[@variant]>",
    })
    expect(parseCommand("global pin set BAD")).toEqual({
      kind: "error",
      message: "set pin needs a model set id (lowercase letters, digits, dashes)",
    })
    expect(parseCommand("global pin set auto")).toEqual({
      kind: "error",
      message: "set pin needs a model set id (lowercase letters, digits, dashes)",
    })
    expect(parseCommand("global pin set a b")).toEqual({
      kind: "error",
      message: "pin must be off, set <set-id>, or model <provider/model[@variant]>",
    })
    expect(parseCommand("global pin model")).toEqual({
      kind: "error",
      message: "pin must be off, set <set-id>, or model <provider/model[@variant]>",
    })
    for (const bad of ["prov", "/a", "prov/", "prov/a@"]) {
      expect(parseCommand(`global pin model ${bad}`)).toEqual({
        kind: "error",
        message: "model pin needs <provider/model[@variant]>",
      })
    }
    const unknown = parseCommand("prov/x".repeat(200))
    expect(unknown.kind).toBe("error")
    if (unknown.kind === "error") expect(unknown.message).toContain("unknown command")
    expect(parseCommand(`global pin model prov/${"x".repeat(1025)}`)).toEqual({
      kind: "error",
      message: "model pin needs <provider/model[@variant]>",
    })
    expect(parseCommand("banana")).toEqual({
      kind: "error",
      message: 'unknown command "banana"',
    })
  })
})

describe("web command replies", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("is named apart from the TUI's /adaptive", () => {
    const { command } = setup()
    expect(command.name).toBe("web-adaptive")
    expect(command.description).toContain("global|session mode|pin")
  })

  it.each(["/web-adaptive", "/web-adaptive status", "status", "  /WEB-ADAPTIVE   Status "])(
    "reports the mode, pins, default and model health for %j",
    async (text) => {
      const { run, said } = setup()
      expect(await run(text)).toEqual([
        "Adaptive: active — Apply routing and recovery decisions at the next safe boundary (default for sessions without an override).",
        "Summary: Active · default set Standard",
        "Global pin: Off — agent chooses · default: Standard",
        "Default set: Standard",
        "prov/a (Standard, healthy)",
        ...HELP_TAIL,
      ])
      expect(said.every((message) => message.sessionID === "s1")).toBe(true)
    },
  )

  it("shows mode lists, missing/empty set status and health states", async () => {
    const settings = makeSettings({
      mode: "observe",
      defaultSetId: null,
      pin: { kind: "set", setId: "standard" },
      sets: [
        {
          id: "standard",
          label: "Standard",
          description: "Everyday work",
          models: [],
          agentSelectable: true,
        },
        {
          id: "empty",
          label: "Empty",
          description: "",
          models: [],
          agentSelectable: false,
        },
      ],
    })
    const snapshot = makeSnapshot(
      "observe",
      [{ health: "unavailable", breaker: "open" }, { usedPercent: 40 }],
      { kind: "model", model: REF },
      {
        defaultSetId: null,
        sets: [
          makeSet(
            [
              resource({ health: "unavailable", breaker: "open" }),
              resource({ ref: { providerID: "prov", id: "b", variant: "high" }, usedPercent: 40 }),
            ],
            { label: "Standard", isDefault: false },
          ),
          makeSet([], { id: "empty", label: "Empty", exists: false, isDefault: false }),
        ],
      },
    )
    const { run } = setup({
      settings,
      snapshot,
      overrides: { status: () => Promise.resolve(snapshot) },
    })
    const lines = await run("/web-adaptive")
    expect(lines).toContain("prov/a (Standard, unavailable, breaker open (pinned))")
    expect(lines).toContain("prov/b@high (Standard, healthy, used 40%)")
    expect(lines).toContain("Global pin: Model set: Standard (no models)")
    expect(lines).toContain("Default set: none")
    expect(lines[0]).toBe(
      "Adaptive: observe — Record decisions without applying them (default for sessions without an override).",
    )
    expect(lines.join("\n")).not.toContain("No models configured yet.")
  })

  it("says so when no models are configured and counts parked work", async () => {
    const settings = makeSettings({ mode: "off", defaultSetId: null, sets: [] })
    const snapshot = makeSnapshot(
      "off",
      [],
      { kind: "off" },
      {
        defaultSetId: null,
        sets: [],
        parked: 2,
      },
    )
    const { run } = setup({
      settings,
      snapshot,
      overrides: { status: () => Promise.resolve(snapshot) },
    })
    expect(await run("/web-adaptive")).toEqual([
      "Adaptive: off — Adaptive does nothing; saved pins and defaults resume when turned back on (default for sessions without an override).",
      "Summary: Adaptive is off — OpenCode handles routing",
      "Global pin: Off — agent chooses · default: none",
      "Default set: none",
      "No models configured yet.",
      "Parked work: 2",
      ...HELP_TAIL,
    ])
  })

  it("posts the native picker in place of the text status (ADP-069)", async () => {
    const form = vi.fn(() => Promise.resolve(true))
    const { run } = setup({ overrides: { form } })
    expect(await run("/web-adaptive")).toEqual([])
    expect(form).toHaveBeenCalledWith("s1")
  })

  it("uses the text status when the picker could not be posted", async () => {
    const { run } = setup({ overrides: { form: () => Promise.resolve(false) } })
    expect((await run("/web-adaptive"))[0]).toBe(
      "Adaptive: active — Apply routing and recovery decisions at the next safe boundary (default for sessions without an override).",
    )
  })

  it("returns the long help for help", async () => {
    const { run } = setup()
    expect((await run("help")).slice(0, 2)).toEqual([
      expect.stringContaining("Usage: /web-adaptive"),
      "Change the mode:",
    ])
    expect((await run("help")).at(-1)).toBe(HELP_TAIL.at(-1))
  })

  it.each([
    ["off", "off"],
    ["observe", "observe"],
    ["active", "active"],
    ["on", "active"],
    ["/web-adaptive OFF", "off"],
  ] as const)("switches the global mode for %j", async (text, mode) => {
    const { run, setMode, setSessionMode } = setup()
    expect(await run(text)).toEqual([`Adaptive switched to ${mode} — ${DESCRIPTION[mode]}`])
    expect(setMode).toHaveBeenCalledExactlyOnceWith(mode)
    expect(setSessionMode).not.toHaveBeenCalled()
  })

  it("switches the global mode with an explicit command and reports failures", async () => {
    const { run, setMode } = setup()
    await run("global mode active")
    expect(setMode).toHaveBeenCalledWith("active")
    const failed = setup({
      overrides: {
        setMode: () => Promise.resolve({ ok: false, errors: ["mode: nope", "internal error"] }),
      },
    })
    expect(await failed.run("off")).toEqual([
      "Adaptive could not update: mode: nope; internal error",
    ])
  })

  it("switches and clears the session mode", async () => {
    const { run, setSessionMode } = setup()
    expect(await run("session mode active")).toEqual([
      "Adaptive session mode switched to active — Apply routing and recovery decisions at the next safe boundary.",
    ])
    expect(setSessionMode).toHaveBeenLastCalledWith("s1", "active")
    expect(await run("session mode follow")).toEqual(["Adaptive session mode now follows global."])
    expect(setSessionMode).toHaveBeenLastCalledWith("s1", null)
    const failed = setup({
      overrides: {
        setSessionMode: () => Promise.resolve({ ok: false, errors: ["sessionID: bad"] }),
      },
    })
    expect(await failed.run("session mode off")).toEqual([
      "Adaptive could not update: sessionID: bad",
    ])
  })

  it("applies global and session pins with the typed payloads", async () => {
    const { run, setGlobalPin, setSessionPin } = setup()
    expect(await run("global pin off")).toEqual([
      "Adaptive global pin: Off — agent chooses · default: Standard.",
    ])
    expect(setGlobalPin).toHaveBeenLastCalledWith({ kind: "off" })
    await run("global pin set standard")
    expect(setGlobalPin).toHaveBeenLastCalledWith({ kind: "set", setId: "standard" })
    await run("global pin model prov/a@high")
    expect(setGlobalPin).toHaveBeenLastCalledWith({
      kind: "model",
      model: { providerID: "prov", id: "a", variant: "high" },
    })
    expect(await run("session pin off")).toEqual(["Adaptive session pin: off."])
    expect(setSessionPin).toHaveBeenLastCalledWith("s1", { kind: "off" })
    await run("session pin set standard")
    expect(setSessionPin).toHaveBeenLastCalledWith("s1", { kind: "set", setId: "standard" })
    expect(await run("session pin model prov/a@low")).toEqual(["Adaptive session pin: prov/a@low."])
    expect(setSessionPin).toHaveBeenLastCalledWith("s1", {
      kind: "model",
      model: { providerID: "prov", id: "a", variant: "low" },
    })
    const failed = setup({
      overrides: {
        setGlobalPin: () => Promise.resolve({ ok: false, errors: ["pin: nope"] }),
      },
    })
    expect(await failed.run("global pin off")).toEqual(["Adaptive could not update: pin: nope"])
    const sessionFailed = setup({
      overrides: {
        setSessionPin: () => Promise.resolve({ ok: false, errors: ["pin: bad"] }),
      },
    })
    expect(await sessionFailed.run("session pin off")).toEqual([
      "Adaptive could not update: pin: bad",
    ])
  })

  it("explains usage for invalid input without changing anything", async () => {
    const { run, setMode, setGlobalPin, setSessionPin } = setup()
    const lines = await run("/web-adaptive banana")
    expect(lines[0]).toBe('unknown command "banana"')
    expect(lines[1]).toContain("Usage: /web-adaptive")
    expect(setMode).not.toHaveBeenCalled()
    expect(setGlobalPin).not.toHaveBeenCalled()
    expect(setSessionPin).not.toHaveBeenCalled()
  })

  it("answers failed calls instead of throwing (fail-open)", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const failed = setup({
      overrides: { status: () => Promise.reject(new Error("storage down")) },
    })
    expect(await failed.run("/web-adaptive")).toEqual(["Adaptive could not complete that command."])
    expect(failed.said.every((message) => message.sessionID === "s1")).toBe(true)
    expect(errors.mock.calls.some((call) => String(call[0]).includes("command"))).toBe(true)
  })
})
