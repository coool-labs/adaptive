// covers: ["ADP-001", "ADP-002", "ADP-003", "ADP-005", "ADP-008", "ADP-009", "ADP-010", "ADP-013", "ADP-014", "ADP-015", "ADP-016", "ADP-017", "ADP-018", "ADP-019", "ADP-022", "ADP-023", "ADP-024", "ADP-028", "ADP-029", "ADP-030", "ADP-031", "ADP-032", "ADP-044", "ADP-051", "ADP-054", "ADP-055", "ADP-057", "ADP-058", "ADP-059", "ADP-060", "ADP-061", "ADP-062", "ADP-063", "ADP-064", "ADP-066", "ADP-067", "ADP-070", "ADP-071", "ADP-073", "ADP-074"]
import assert from "node:assert/strict"
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dispatchedModels, object, traceEvents, waitForTrace } from "../matrix/trace.js"
import {
  adaptiveFile,
  launchPi,
  limitStandard,
  resetState,
  selectModel,
  settings,
  submit,
  turn,
  writeJson,
  type PiTerminal,
  type PiTerminalOptions,
} from "./harness.js"
import {
  SIZES,
  assertFits,
  assertFooter,
  assertWhole,
  capture,
  choose,
  lines,
  openMenu,
  settle,
  slash,
  squash,
  type ScreenSize,
} from "./screen.js"

function savedSettings(options: PiTerminalOptions): Record<string, unknown> {
  const raw: unknown = JSON.parse(readFileSync(adaptiveFile(options, "settings.json"), "utf8"))
  assert.ok(object(raw))
  return raw
}
function savedSetModels(options: PiTerminalOptions, id: string): string[] | undefined {
  const raw = savedSettings(options)
  const sets = raw["sets"]
  if (!Array.isArray(sets)) return undefined
  const found = sets.find((set: unknown) => object(set) && set["id"] === id) as unknown
  if (!(object(found) && Array.isArray(found["models"]))) return undefined
  return found["models"].map((ref) => {
    assert.ok(object(ref) && typeof ref["id"] === "string")
    return ref["id"]
  })
}
function savedField(options: PiTerminalOptions, field: string): unknown {
  return savedSettings(options)[field]
}

/** Esc is "back" everywhere; each press is awaited on the screen it should reveal. */
async function back(terminal: PiTerminal, revealed: string | RegExp): Promise<void> {
  await terminal.press("Escape")
  await settle(terminal, revealed)
}

/** Status must be the actual persistent footer, not matching transcript copy. */
async function routingStatus(
  terminal: PiTerminal,
  size: ScreenSize,
  text: string,
  label: string,
): Promise<void> {
  await settle(terminal, text)
  assertFits(terminal, size, label)
  assert.equal(
    lines(terminal).at(-1)?.trim(),
    text,
    `${label}: routing footer missing or truncated`,
  )
}

function noRoutingStatus(terminal: PiTerminal, label: string): void {
  assert.doesNotMatch(
    lines(terminal).slice(-3).join("\n"),
    /(?:^|[\n])(?:Recovering )?[a-z0-9-]+ \||Observing \||Adaptive degraded \||Adaptive: set up model sets/,
    `${label}: stale routing status survived`,
  )
}

async function firstRun(options: PiTerminalOptions, size: ScreenSize): Promise<void> {
  const trace = options.env["PI_MATRIX_TRACE"] ?? ""
  resetState(options)
  rmSync(adaptiveFile(options, "settings.json"), { force: true })
  const terminal = await launchPi({ ...options, ...size })
  const label = `first-run ${String(size.columns)}x${String(size.rows)}`
  try {
    await settle(terminal, "Enter select · Esc back")
    assertFits(terminal, size, label)
    assertFooter(terminal, "Enter select · Esc back", label)
    assertWhole(terminal, "Adaptive is installed", label)
    assert.ok(lines(terminal).some((line) => line.includes("no models yet")))
    capture(terminal, options, size, "first-run-proposal")
    assert.ok(!existsSync(adaptiveFile(options, "settings.json")), "defaults saved before consent")

    await terminal.press("Enter")
    await settle(terminal, "Save these model sets?")
    assertFits(terminal, size, `${label} confirm`)
    capture(terminal, options, size, "first-run-confirm")
    assert.ok(
      !existsSync(adaptiveFile(options, "settings.json")),
      "nothing may save before the user confirms",
    )

    await terminal.press("Enter")
    await settle(terminal, "Defaults saved")
    assert.equal(savedField(options, "mode"), "observe", "first run must default to observe")
    assert.equal(savedField(options, "inviteDismissed"), true)
    assert.equal(savedField(options, "defaultSetId"), "standard")
    assert.deepEqual(savedField(options, "pin"), { kind: "off" })
    const saved = savedSettings(options)
    assert.ok(Array.isArray(saved["sets"]))
    for (const set of saved["sets"]) {
      assert.ok(object(set) && Array.isArray(set["models"]))
      assert.equal(set["models"].length, 0, "first run guessed model sets from inventory")
    }

    // Setup attention stays visible until a usable default is configured.
    await openMenu(terminal)
    await settle(terminal, "Setup needed")
    await choose(terminal, "Model sets", "New model set…")
    await choose(terminal, "Standard", "Set: Standard")
    await choose(terminal, "Models (0)", "Models: Standard")
    await choose(terminal, "Add model…", "Add model")
    await choose(terminal, "adaptive-faux/standard", "Variant:")
    await choose(terminal, "(model default)", "Done")
    await choose(terminal, "Done", "Set: Standard")
    await back(terminal, "New model set…")
    await back(terminal, "Adaptive (")
    await terminal.press("Escape")
    await settle(terminal, "(adaptive) auto")
    assert.deepEqual(savedSetModels(options, "standard"), ["standard"])

    await turn(terminal, trace, "First routed turn")
    assert.deepEqual(dispatchedModels(trace), ["standard"])
    await settle(terminal, "Adaptive · set standard → adaptive-faux/standard")
    await routingStatus(terminal, size, "standard | standard", `${label} routed status`)
    assertFits(terminal, size, `${label} note`)
    capture(terminal, options, size, "routed-note")
  } finally {
    await terminal.close()
  }
}

/** Parked card, picker, status and doctor at one geometry, then a routed turn's note. */
async function screens(options: PiTerminalOptions, size: ScreenSize): Promise<void> {
  const trace = options.env["PI_MATRIX_TRACE"] ?? ""
  const label = `${String(size.columns)}x${String(size.rows)}`
  resetState(options)
  const health = JSON.parse(readFileSync(adaptiveFile(options, "health.json"), "utf8")) as unknown
  const terminal = await launchPi({ ...options, ...size, model: "adaptive/auto" })
  try {
    await settle(terminal, "(adaptive) auto")
    writeJson(adaptiveFile(options, "health.json"), {
      version: 1,
      records: ["standard", "standard-b"].map((id) => ({
        key: { providerID: "adaptive-faux", modelID: id },
        health: "quota_exhausted",
        breaker: { state: "closed", failures: 0, openCount: 0 },
        window: { kind: "quota", until: Date.now() + 600_000 },
        updatedAt: Date.now(),
      })),
    })
    await submit(terminal, "Park this")
    await settle(terminal, "Send a message or pick a model to cancel.")
    await settle(terminal, /standard parked · resumes \d\d:\d\d/)
    assertFits(terminal, size, `parked ${label}`)
    assertFooter(terminal, "/adaptive resume tries now", `parked ${label}`)
    assert.ok(
      lines(terminal).some((line) => line.includes("Parked: no available model in set standard")),
      `parked ${label}: card title missing`,
    )
    assert.match(lines(terminal).at(-1)?.trim() ?? "", /^standard parked · resumes /)
    noRoutingStatus(terminal, `park overrides routing ${label}`)
    capture(terminal, options, size, "parked-card")
    writeJson(adaptiveFile(options, "health.json"), health)

    await openMenu(terminal)
    await settle(terminal, "Parked work (1)")
    assertFits(terminal, size, `menu ${label}`)
    assertFooter(terminal, "Enter select · Esc back", `menu ${label}`)
    capture(terminal, options, size, "menu-picker")

    await choose(terminal, "Status", "Enter or Esc back")
    assertFits(terminal, size, `status ${label}`)
    assertFooter(terminal, "↑/↓ scroll · Enter or Esc back", `status ${label}`)
    assertWhole(terminal, "Status", `status ${label}`)
    capture(terminal, options, size, "status")
    await back(terminal, "Enter select · Esc back")

    await choose(terminal, "Diagnostics", "Doctor")
    await choose(terminal, "Doctor", "Enter or Esc back")
    assertFits(terminal, size, `doctor ${label}`)
    assertFooter(terminal, "↑/↓ scroll · Enter or Esc back", `doctor ${label}`)
    assertWhole(terminal, "Adaptive doctor", `doctor ${label}`)
    capture(terminal, options, size, "doctor")
    await back(terminal, "Enter select · Esc back")
    await choose(terminal, "Receipts", /Receipts \(\d+, newest first\)/)
    await back(terminal, "Enter select · Esc back")
    await terminal.press("Escape")
    await settle(terminal, "(adaptive) auto")

    await turn(terminal, trace, "Routed after the park")
    await settle(terminal, "Adaptive · set standard → adaptive-faux/standard")
    await routingStatus(terminal, size, "standard | standard", `after park ${label}`)
    assert.doesNotMatch(lines(terminal).slice(-3).join("\n"), /parked|Waiting for a model/)
    assertFits(terminal, size, `note ${label}`)
    capture(terminal, options, size, "routed-note-after-park")

    limitStandard(options, Date.now() + 60_000)
    await submit(terminal, "Wait instead of dispatching")
    await settle(terminal, "Esc cancels")
    assertFits(terminal, size, `wait ${label}`)
    assert.match(
      lines(terminal).at(-1)?.trim() ?? "",
      /^Waiting for a model · \d+:\d{2} · Esc cancels$/,
      `wait ${label}: countdown must own the footer`,
    )
    noRoutingStatus(terminal, `wait overrides routing ${label}`)
    capture(terminal, options, size, "waiting-status")
    await terminal.press("Escape")
    await waitForTrace(trace, (events) =>
      events.some((event) => event["kind"] === "settled" && event["aborted"] === true),
    )
    writeJson(adaptiveFile(options, "health.json"), health)
    await turn(terminal, trace, "Routed after cancelling the wait")
    await routingStatus(terminal, size, "standard | standard", `after wait ${label}`)
    assert.doesNotMatch(lines(terminal).slice(-3).join("\n"), /parked|Waiting for a model/)
  } catch (error) {
    capture(terminal, options, size, "failed-status-screen")
    throw error
  } finally {
    await terminal.close()
  }
}

/** A 429 redirects within the set; the note says it was a fallback. */
async function recovery(options: PiTerminalOptions): Promise<void> {
  const trace = options.env["PI_MATRIX_TRACE"] ?? ""
  resetState(options)
  const terminal = await launchPi({
    ...options,
    env: { ...options.env, PI_MATRIX_SCENARIO: "429" },
  })
  try {
    await settle(terminal, "(adaptive) auto")
    await turn(terminal, trace, "Hit the rate limit")
    assert.deepEqual(dispatchedModels(trace), ["standard", "standard-b"])
    await settle(terminal, "MATRIX_OK standard-b")
    await settle(terminal, "Adaptive · set standard → adaptive-faux/standard-b · retry")
    await routingStatus(
      terminal,
      { columns: 80, rows: 40 },
      "Recovering standard | standard-b",
      "429 recovery",
    )
    assert.ok(
      readFileSync(adaptiveFile(options, "health.json"), "utf8").includes("rate_limited"),
      "the 429 was not shared as health",
    )
    capture(terminal, options, { columns: 80, rows: 40 }, "recovery-note")
  } finally {
    await terminal.close()
  }
}

/** Picking a physical model hands control back at once and says so. */
async function manualPick(options: PiTerminalOptions): Promise<void> {
  const trace = options.env["PI_MATRIX_TRACE"] ?? ""
  resetState(options)
  settings(options, { mode: "off" })
  const terminal = await launchPi(options)
  try {
    await settle(terminal, "(adaptive) auto")
    await turn(terminal, trace, "Routed first")
    await routingStatus(
      terminal,
      { columns: 80, rows: 40 },
      "standard | standard",
      "before manual pick",
    )
    await selectModel(terminal, "adaptive-faux/manual-physical")
    await settle(terminal, "Adaptive · Paused · you picked adaptive-faux/manual-physical")
    noRoutingStatus(terminal, "manual pick")
    await turn(terminal, trace, "Manual now")
    assert.deepEqual(dispatchedModels(trace), ["standard", "manual-physical"])
    noRoutingStatus(terminal, "manual turn")
    capture(terminal, options, { columns: 80, rows: 40 }, "paused-note")
  } finally {
    await terminal.close()
  }
}

/** Quiet suppresses notes, never the footer; observing never replaces the manual model. */
async function quietStatus(options: PiTerminalOptions, size: ScreenSize): Promise<void> {
  const trace = options.env["PI_MATRIX_TRACE"] ?? ""
  const label = `quiet ${String(size.columns)}x${String(size.rows)}`
  resetState(options)
  settings(options, { mode: "observe" })
  writeJson(adaptiveFile(options, "preferences.json"), { version: 1, verbosity: "quiet" })
  const terminal = await launchPi({ ...options, ...size })
  try {
    await settle(terminal, "(adaptive) auto")
    await turn(terminal, trace, "Quiet routed turn")
    await routingStatus(terminal, size, "standard | standard", `${label} routing`)
    assert.ok(!lines(terminal).some((line) => line.includes("Adaptive ·")), "quiet wrote a note")
    capture(terminal, options, size, "quiet-routing-status")

    await terminal.press("Control+l")
    await settle(terminal, "Only showing models from configured providers.")
    await terminal.type("adaptive-faux/manual-physical")
    await settle(terminal, "Enter to select")
    assertFits(terminal, size, `${label} narrowed model picker`)
    await terminal.press("Enter")
    await settle(terminal, "(adaptive-faux) manual-physical")
    await turn(terminal, trace, "Quiet observed manual turn")
    await routingStatus(terminal, size, "Observing | would use standard", `${label} observing`)
    assert.deepEqual(dispatchedModels(trace), ["standard", "manual-physical"])
    assert.ok(!lines(terminal).some((line) => line.includes("Adaptive ·")), "quiet wrote a note")
    capture(terminal, options, size, "quiet-observing-status")

    await slash(terminal, "observe off", "Observation setting saved")
    noRoutingStatus(terminal, `${label} observation disabled`)
    await turn(terminal, trace, "Quiet manual turn with observation off")
    await settle(terminal, "MATRIX_OK manual-physical")
    assert.deepEqual(dispatchedModels(trace), ["standard", "manual-physical", "manual-physical"])
    noRoutingStatus(terminal, `${label} off manual turn`)
    assertFits(terminal, size, `${label} off`)
    capture(terminal, options, size, "quiet-manual-off-status")
  } finally {
    await terminal.close()
  }
}

/** Model-set order is user configuration: a reorder survives a restart and steers the next turn. */
async function reorder(options: PiTerminalOptions): Promise<void> {
  const trace = options.env["PI_MATRIX_TRACE"] ?? ""
  resetState(options)
  let terminal = await launchPi(options)
  try {
    await settle(terminal, "(adaptive) auto")
    await openMenu(terminal)
    await choose(terminal, "Model sets", "New model set…")
    await choose(terminal, "Standard", "Set: Standard")
    await choose(terminal, "Models (2)", "Models: Standard")
    await choose(terminal, "standard-b", "Move or remove")
    await choose(terminal, "Move to top", "Done")
    await choose(terminal, "Done", "Set: Standard")
    assert.deepEqual(savedSetModels(options, "standard"), ["standard-b", "standard"])
    await back(terminal, "New model set…")
    await back(terminal, "Adaptive (")
    await terminal.press("Escape")
    await settle(terminal, "(adaptive) auto")
  } finally {
    await terminal.close()
  }
  terminal = await launchPi(options)
  try {
    await settle(terminal, "(adaptive) auto")
    await openMenu(terminal)
    await choose(terminal, "Model sets", "New model set…")
    await choose(terminal, "Standard", "Set: Standard")
    await choose(terminal, "Models (2)", "Models: Standard")
    await settle(terminal, /adaptive-faux\/standard-b/)
    await back(terminal, "Set: Standard")
    await back(terminal, "New model set…")
    await back(terminal, "Adaptive (")
    await terminal.press("Escape")
    await settle(terminal, "(adaptive) auto")
    await turn(terminal, trace, "After the restart")
    assert.deepEqual(dispatchedModels(trace), ["standard-b"])
  } finally {
    await terminal.close()
  }
}

/** A configured model without credentials is the first thing doctor says, with its remedy. */
async function doctor(options: PiTerminalOptions): Promise<void> {
  const trace = options.env["PI_MATRIX_TRACE"] ?? ""
  const size = { columns: 80, rows: 24 }
  resetState(options)
  const terminal = await launchPi({ ...options, ...size })
  try {
    await settle(terminal, "(adaptive) auto")
    await waitForTrace(trace, (events) => events.some((event) => event["kind"] === "keyless"))
    const keyless = traceEvents(trace).find((event) => event["kind"] === "keyless")
    const provider = keyless?.["provider"]
    const model = keyless?.["model"]
    assert.ok(typeof provider === "string" && typeof model === "string", "no keyless catalog model")
    const original: unknown = JSON.parse(
      readFileSync(adaptiveFile(options, "settings.json"), "utf8"),
    )
    assert.ok(object(original) && object(original["tiers"]))
    const quick: unknown = original["tiers"]["quick"]
    assert.ok(Array.isArray(quick))
    const entries: unknown[] = quick
    settings(options, {
      tiers: { ...original["tiers"], quick: [...entries, { providerID: provider, id: model }] },
    })
    try {
      await slash(terminal, "doctor", "Enter or Esc back")
      assertFits(terminal, size, "doctor missing credential")
      assertFooter(terminal, "↑/↓ scroll · Enter or Esc back", "doctor missing credential")
      const screen = squash(lines(terminal).join("\n"))
      assert.ok(screen.includes("1tofix"), "the summary does not lead with the problem")
      assert.ok(
        screen.includes(squash(`FIX ${provider}/${model} (quick): no credentials configured`)),
        "the missing credential is not reported on the first screen",
      )
      assert.ok(screen.includes(squash(`Run /login ${provider}`)), "the remedy is missing")
      const rows = lines(terminal)
      assert.ok(
        rows.findIndex((line) => line.startsWith("FIX ")) <
          rows.findIndex((line) => line.startsWith("OK ")),
        "problems must precede passing checks",
      )
      capture(terminal, options, size, "doctor-missing-credential")
      await back(terminal, "(adaptive) auto")
    } finally {
      writeFileSync(adaptiveFile(options, "settings.json"), `${JSON.stringify(original)}\n`)
    }
  } finally {
    await terminal.close()
  }
}

/** A second live Pi sees the first one's 429 on its very first turn. */
async function sharedHealth(options: PiTerminalOptions): Promise<void> {
  const trace = options.env["PI_MATRIX_TRACE"] ?? ""
  const other = `${trace}.second`
  resetState(options)
  writeFileSync(other, "")
  const first = await launchPi({ ...options, env: { ...options.env, PI_MATRIX_SCENARIO: "429" } })
  try {
    await settle(first, "(adaptive) auto")
    await turn(first, trace, "Rate limited here")
    assert.deepEqual(dispatchedModels(trace), ["standard", "standard-b"])
    const second = await launchPi({
      ...options,
      env: { ...options.env, PI_MATRIX_TRACE: other, PI_MATRIX_SCENARIO: "success" },
    })
    try {
      await settle(second, "(adaptive) auto")
      await turn(second, other, "Never touch the limited model")
      assert.deepEqual(dispatchedModels(other), ["standard-b"])
      await settle(second, "Adaptive · set standard → adaptive-faux/standard-b · fallback")
      await settle(second, "MATRIX_OK standard-b")
    } finally {
      await second.close()
    }
  } finally {
    await first.close()
    rmSync(other, { force: true })
  }
}

/** Pins are tri-state, global overrides session, and a broken pin waits visibly. */
async function pinsAndBrokenPin(options: PiTerminalOptions): Promise<void> {
  const size = { columns: 100, rows: 30 }
  resetState(options)
  const v3 = (pin: unknown) => ({
    version: 3,
    mode: "active",
    inviteDismissed: true,
    defaultSetId: "standard",
    pin,
    sets: [
      {
        id: "quick",
        label: "Quick",
        description: "Routine work",
        models: [{ providerID: "adaptive-faux", id: "quick" }],
        agentSelectable: true,
      },
      {
        id: "standard",
        label: "Standard",
        description: "Everyday work",
        models: [
          { providerID: "adaptive-faux", id: "standard" },
          { providerID: "adaptive-faux", id: "standard-b" },
        ],
        agentSelectable: true,
      },
      {
        id: "advanced",
        label: "Advanced",
        description: "Hard work",
        models: [{ providerID: "adaptive-faux", id: "advanced" }],
        agentSelectable: false,
      },
    ],
  })
  writeJson(adaptiveFile(options, "settings.json"), v3({ kind: "off" }))
  const terminal = await launchPi({
    ...options,
    ...size,
    model: "adaptive/auto",
    sessionDirectory: `${options.cwd}/pin-sessions`,
  })
  try {
    await settle(terminal, "(adaptive) auto")
    await openMenu(terminal)
    await choose(terminal, "Pin", "This session's pin")
    await choose(terminal, "Global pin", "Pin a model set…")
    await choose(terminal, "Pin a model set…", "New model set…")
    await choose(terminal, "Standard", "Adaptive (")
    // Session pin remains editable while global pin is active.
    await choose(terminal, "Pin", "This session's pin")
    await choose(terminal, "This session's pin", "Pin a model set…")
    await choose(terminal, "Pin a model set…", "New model set…")
    await choose(terminal, "Quick", "Overridden by global pin")
    // Global pin stays active over the session pin and shows dormant override copy.
    assert.equal((savedField(options, "pin") as { kind: string; setId?: string }).setId, "standard")
    await terminal.press("Escape")
    await settle(terminal, "(adaptive) auto")

    // A missing pinned set is an explicit broken pin with no reroute.
    writeJson(adaptiveFile(options, "settings.json"), v3({ kind: "set", setId: "gone" }))
    await settle(terminal, "(adaptive) auto")
    await openMenu(terminal)
    await settle(terminal, "Fix global pin")
    await settle(terminal, 'Pinned model set "gone" no longer exists')
    assertFits(terminal, size, "broken pin attention")
    capture(terminal, options, size, "broken-pin-attention")
    await terminal.press("Escape")
    await settle(terminal, "(adaptive) auto")
    await submit(terminal, "Broken pin prompt")
    await settle(terminal, "Held: broken pin")
    assert.match(lines(terminal).join("\n"), /gone held · broken pin/)
    capture(terminal, options, size, "broken-pin-held")
  } finally {
    await terminal.close()
  }
}

/** Model-set CRUD, description, pin-only, default lifecycle and delete promotion in the TUI. */
async function modelSetLifecycle(options: PiTerminalOptions): Promise<void> {
  const size = { columns: 100, rows: 32 }
  resetState(options)
  writeJson(adaptiveFile(options, "settings.json"), {
    version: 3,
    mode: "active",
    inviteDismissed: true,
    defaultSetId: "standard",
    pin: { kind: "off" },
    sets: [
      {
        id: "quick",
        label: "Quick",
        description: "Routine work",
        models: [{ providerID: "adaptive-faux", id: "quick" }],
        agentSelectable: true,
      },
      {
        id: "standard",
        label: "Standard",
        description: "Everyday work",
        models: [{ providerID: "adaptive-faux", id: "standard" }],
        agentSelectable: true,
      },
      {
        id: "advanced",
        label: "Advanced",
        description: "Hard work",
        models: [{ providerID: "adaptive-faux", id: "advanced" }],
        agentSelectable: true,
      },
    ],
  })
  const terminal = await launchPi({ ...options, ...size, model: "adaptive/auto" })
  try {
    await settle(terminal, "(adaptive) auto")
    await openMenu(terminal)
    await choose(terminal, "Model sets", "New model set…")
    await choose(terminal, "New model set…", /submit/i)
    await terminal.type("Focus")
    await terminal.press("Enter")
    await terminal.waitForText("Set description", { timeout: 10_000 })
    await terminal.type("Focused work")
    await terminal.press("Enter")
    await settle(terminal, "Set: Focus")
    await choose(terminal, "Models (0)", "Models: Focus")
    await choose(terminal, "Add model…", "Add model")
    await choose(terminal, "adaptive-faux/standard-b", "Variant:")
    await choose(terminal, "(model default)", "Done")
    await choose(terminal, "Done", "Set: Focus")
    await choose(terminal, "Description", "Set description")
    await terminal.type("Focused work updated")
    await terminal.press("Enter")
    await settle(terminal, "Focused work updated")
    await choose(terminal, "Agent can choose: Yes", "Agent can choose: No — Pin only")
    await choose(terminal, "Agent can choose: No — Pin only", "Agent can choose: Yes")
    await choose(terminal, "Make default", "Default set: Yes")
    await choose(terminal, "Agent can choose: Yes", "Choose a replacement default")
    await choose(terminal, "No default", "Agent can choose: No — Pin only")
    await choose(terminal, "Agent can choose: No — Pin only", "Agent can choose: Yes")
    await choose(terminal, "Make default", "Default set: Yes")
    await choose(terminal, "Rename set…", /submit/i)
    await terminal.type("Focus Renamed")
    await terminal.press("Enter")
    await settle(terminal, "Set: Focus Renamed")
    assert.equal(
      (savedSettings(options)["sets"] as { id: string; label: string; description: string }[]).find(
        (set) => set.id === "focus",
      )?.description,
      "Focused work updated",
    )
    await choose(terminal, "Delete set…", "Delete set")
    await settle(terminal, 'The default moves to "Quick".')
    assertFits(terminal, size, "delete set confirm")
    capture(terminal, options, size, "model-set-delete")
    await terminal.press("Enter")
    await settle(terminal, "New model set…")
    const saved = savedSettings(options)
    assert.equal(saved["defaultSetId"], "quick")
    assert.equal(
      (saved["sets"] as { id: string }[]).some((set) => set.id === "focus"),
      false,
    )
    await back(terminal, "Adaptive (")
    await terminal.press("Escape")
    await settle(terminal, "(adaptive) auto")
  } finally {
    await terminal.close()
  }
}

export async function exerciseJourneys(options: PiTerminalOptions): Promise<void> {
  const original = readFileSync(adaptiveFile(options, "settings.json"), "utf8")
  const restore = () => {
    writeFileSync(adaptiveFile(options, "settings.json"), original)
    resetState(options)
  }
  try {
    for (const size of SIZES) {
      await firstRun(options, size)
      restore()
      await screens(options, size)
      restore()
      await quietStatus(options, size)
      restore()
    }
    await recovery(options)
    restore()
    await manualPick(options)
    restore()
    await reorder(options)
    restore()
    await doctor(options)
    restore()
    await sharedHealth(options)
    restore()
    await pinsAndBrokenPin(options)
    restore()
    await modelSetLifecycle(options)
    console.log(
      JSON.stringify({
        surface: "tui",
        journey:
          "first-run-setup-status-quiet-observe-recovery-pause-reorder-doctor-shared-health-pins-broken-layouts",
        sizes: SIZES.map((size) => `${String(size.columns)}x${String(size.rows)}`),
        result: "PASS",
      }),
    )
  } finally {
    restore()
  }
}
