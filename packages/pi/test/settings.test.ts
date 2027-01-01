// covers: ["ADP-029", "ADP-032", "ADP-051", "ADP-059", "ADP-063"]
import { expect, it } from "vitest"
import { defaultSettings } from "@coool/adaptive-core/state/settings/parse"
import { parseSettings, readSettings, updateSettings } from "../src/settings.js"
import { parsePreferences, readPreferences, updatePreferences } from "../src/preferences.js"
import { memoryFile } from "./support/memory-file.js"

const a = { providerID: "p", id: "a" }
const b = { providerID: "p", id: "b" }

it("defaults to observe without writing, and migrates legacy control", async () => {
  const file = memoryFile()
  expect(await readSettings(file)).toEqual(defaultSettings())
  expect(file.value()).toBeUndefined()
  expect(parseSettings({ mode: "control" }).mode).toBe("active")
  expect(parseSettings({ version: 0 }).mode).toBe("observe")
})

it("patches the latest locked snapshot rather than a cached settings object", async () => {
  const file = memoryFile()
  await Promise.all([
    updateSettings(file, { inviteDismissed: true }),
    updateSettings(file, { mode: "off" }),
  ])
  expect(await readSettings(file)).toMatchObject({ mode: "off", inviteDismissed: true })
  const before = file.value()
  expect(await updateSettings(file, { mode: "wrong" })).toEqual({
    ok: false,
    errors: ["invalid mode"],
  })
  expect(file.value()).toBe(before)
  expect(await updateSettings(file, { extra: true })).toEqual({
    ok: false,
    errors: ["invalid extra"],
  })
  expect(await updateSettings(file, null)).toEqual({ ok: false, errors: ["invalid patch"] })
  expect(await updateSettings(file, { defaultSetId: null })).toMatchObject({ ok: true })
  expect((await readSettings(file)).defaultSetId).toBeNull()
  expect(await updateSettings(file, { pin: { kind: "set", setId: "missing" } })).toMatchObject({
    ok: false,
  })
  expect(await updateSettings(file, { pin: { kind: "set", setId: "standard" } })).toMatchObject({
    ok: false,
    errors: [expect.stringContaining("has no models") as unknown],
  })
  const badDefault = await updateSettings(file, { defaultSetId: "missing" })
  expect(badDefault).toMatchObject({ ok: false })
  const sets = defaultSettings().sets
  expect(
    await updateSettings(file, { sets, defaultSetId: "standard", pin: { kind: "off" } }),
  ).toMatchObject({ ok: true })
  expect(file.value()).toMatchObject({ version: 3, defaultSetId: "standard" })
})

it("rejects corrupt, unknown-version and malformed v3 settings without rewriting", async () => {
  for (const raw of [
    null,
    [],
    1,
    { version: 3 },
    { version: 4 },
    { extra: true },
    { mode: "bad" },
    { inviteDismissed: "true" },
    { pin: {} },
    { tiers: {} },
    { tiers: { quick: [], standard: [], advanced: [null] } },
    { tiers: { quick: [], standard: [], advanced: [{ providerID: "p", id: "a", variant: 1 }] } },
    { tiers: null },
    { tiers: { other: [] } },
    { version: 3, sets: [], pin: {} },
    { version: 3, sets: [], mode: "bad" },
    { version: 3, sets: [], inviteDismissed: 1 },
    { version: 3, sets: [], defaultSetId: "missing" },
    { version: 3, sets: [], retiredSetIds: "nope" },
    {
      version: 3,
      sets: [],
      retiredSetIds: Array.from({ length: 257 }, (_, index) => `old-${String(index)}`),
    },
    { version: 3, sets: [], retiredSetIds: ["ok", "ok"] },
    { version: 3, sets: [], retiredSetIds: ["Bad Id"] },
    { version: 3, sets: [{ id: "x", label: "X" }] },
    { version: 3, sets: [], defaultSetId: "bad id" },
    {
      version: 3,
      sets: [{ id: "x", label: "X", description: "", models: [], agentSelectable: true }],
      defaultSetId: null,
      pin: { kind: "off" },
      mode: "observe",
      inviteDismissed: false,
      extra: 1,
    },
  ]) {
    const file = memoryFile(raw)
    await expect(updateSettings(file, { inviteDismissed: true })).rejects.toThrow(
      "Adaptive settings",
    )
    expect(file.value()).toBe(raw)
  }
  expect(parseSettings({ agentTiers: { worker: "quick" } }).sets.length).toBeGreaterThan(0)
  expect(parseSettings({ pin: null, version: 1 }).pin).toEqual({ kind: "off" })
})

it("strictly validates legacy refs, lists and manual set entries", () => {
  const ref = { providerID: "p", id: "m", variant: "high" }
  expect(
    parseSettings({ tiers: { quick: [ref], standard: [], advanced: [] } }).sets[0],
  ).toMatchObject({
    id: "quick",
    models: [ref],
    agentSelectable: true,
  })
  const refs: unknown[] = [
    { providerID: "", id: "m" },
    { providerID: "p", id: " " },
    { providerID: "p", id: "m", secret: "x" },
    { providerID: "p", id: "m", variant: "" },
  ]
  for (const bad of refs) expect(() => parseSettings({ version: 1, pin: bad })).toThrow("pin")
  expect(() =>
    parseSettings({
      version: 1,
      tiers: { quick: Array.from({ length: 33 }, () => ref), standard: [], advanced: [] },
    }),
  ).toThrow("quick")
  expect(() =>
    parseSettings({ version: 1, tiers: { quick: [ref, { ...ref }], standard: [], advanced: [] } }),
  ).toThrow("quick")
  const set = { id: "opus", label: "Opus", resources: [ref] }
  expect(
    parseSettings({ version: 2, sets: [set] }).sets.find((entry) => entry.id === "opus"),
  ).toMatchObject({
    agentSelectable: false,
    models: [ref],
  })
  for (const bad of [
    null,
    { id: "a", label: "A", resources: [], extra: true },
    { id: "Not A Slug", label: "A", resources: [] },
    { id: "standard", label: "A", resources: [] },
    { id: "auto", label: "A", resources: [] },
    { id: "a", label: "", resources: [] },
    { id: "a", label: "x".repeat(49), resources: [] },
    { id: "a", label: "A", resources: null },
    { id: "a", label: "A", resources: [{ providerID: "p", id: "m", secret: true }] },
    { id: "a", label: "A", resources: [ref, ref] },
  ])
    expect(() => parseSettings({ version: 2, sets: [bad] })).toThrow("sets")
  expect(() =>
    parseSettings({
      version: 2,
      sets: Array.from({ length: 17 }, (_, index) => ({ ...set, id: `s${String(index)}` })),
    }),
  ).toThrow("sets")
  expect(() => parseSettings({ version: 2, sets: [set, set] })).toThrow("sets")
})

it("validates and writes v3 model sets through the shared patch parser", async () => {
  const file = memoryFile()
  const ref = { providerID: "p", id: "m", variant: "high" }
  const sets = [
    { id: "custom", label: "Custom", description: " desc ", models: [ref], agentSelectable: true },
  ]
  expect(await updateSettings(file, { sets, defaultSetId: null })).toMatchObject({ ok: true })
  expect(await readSettings(file)).toMatchObject({
    sets: [
      { id: "custom", label: "Custom", description: "desc", models: [ref], agentSelectable: true },
    ],
    defaultSetId: null,
  })
  for (const bad of [
    [{ id: "custom", label: "Custom" }],
    [{ id: "custom", label: "Custom", description: "", models: [], agentSelectable: "yes" }],
    [
      { id: "custom", label: "Custom", description: "", models: [ref], agentSelectable: true },
      { id: "custom", label: "Other", description: "", models: [], agentSelectable: true },
    ],
  ])
    expect(await updateSettings(file, { sets: bad })).toMatchObject({ ok: false })
  expect(
    await updateSettings(file, {
      sets: [
        { id: "pin-only", label: "Pin", description: "", models: [a], agentSelectable: false },
      ],
      defaultSetId: "pin-only",
    }),
  ).toMatchObject({ ok: false })
  expect(
    await updateSettings(file, {
      sets: [
        { id: "usable", label: "Usable", description: "", models: [a], agentSelectable: true },
      ],
      defaultSetId: "usable",
      pin: { kind: "set", setId: "usable" },
    }),
  ).toMatchObject({ ok: true })
})

it("migrates old Pi tiers, manual sets, pin and defaults into unified v3 sets", () => {
  const migrated = parseSettings({
    version: 2,
    mode: "active",
    inviteDismissed: true,
    tiers: {
      quick: [a],
      standard: [b],
      advanced: [{ providerID: "p", id: "c" }],
    },
    sets: [{ id: "opus-only", label: "Opus only", resources: [a] }],
    pin: { providerID: "p", id: "a", variant: "high" },
  })
  expect(migrated).toMatchObject({
    version: 3,
    mode: "active",
    defaultSetId: "standard",
    pin: { kind: "model", model: { providerID: "p", id: "a", variant: "high" } },
    inviteDismissed: true,
  })
  expect(migrated.sets).toMatchObject([
    { id: "quick", agentSelectable: true, models: [a] },
    { id: "standard", agentSelectable: true, models: [b] },
    { id: "advanced", agentSelectable: true, models: [{ providerID: "p", id: "c" }] },
    { id: "opus-only", agentSelectable: false, models: [a] },
  ])
  expect(
    parseSettings({ tiers: { quick: [], standard: [], advanced: [] }, pin: null }).pin,
  ).toEqual({ kind: "off" })
})

it("keeps Pi-only preferences separate and patches without lost updates", async () => {
  const file = memoryFile()
  expect(await readPreferences(file)).toEqual({ version: 1, verbosity: "changes" })
  expect(file.value()).toBeUndefined()
  await Promise.all([
    updatePreferences(file, { verbosity: "quiet" }),
    updatePreferences(file, { verbosity: "all" }),
  ])
  expect(await readPreferences(file)).toEqual({ version: 1, verbosity: "all" })
  const before = file.value()
  for (const patch of [null, { verbosity: "bad" }, { escalateFromPinned: true }, { secret: true }])
    await expect(updatePreferences(file, patch)).rejects.toThrow("Adaptive preferences")
  expect(file.value()).toBe(before)
  for (const raw of [
    null,
    [],
    { version: 3 },
    { verbosity: 1 },
    { escalateFromPinned: "yes" },
    { version: 1, extra: true },
  ])
    expect(() => parsePreferences(raw)).toThrow("Adaptive preferences")
  expect(parsePreferences({ version: 1, verbosity: "quiet", escalateFromPinned: true })).toEqual({
    version: 1,
    verbosity: "quiet",
  })
  expect(parsePreferences({ version: 1 })).toEqual({ version: 1, verbosity: "changes" })
})

it("reads a full v3 settings file and keeps forward-compatible fields validated", () => {
  const settings = defaultSettings()
  expect(parseSettings({ ...settings, pin: { kind: "set", setId: "standard" } })).toMatchObject({
    version: 3,
    pin: { kind: "set", setId: "standard" },
  })
  expect(() => parseSettings({ ...settings, pin: { kind: "set", setId: "bad id" } })).toThrow("pin")
})
