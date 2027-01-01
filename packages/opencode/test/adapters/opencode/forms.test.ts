/**
 * Native mode picker (ADP-069): the mobile apps render the mode switch as a
 * form with real buttons. The picker is presentation only — the answer applies
 * through the same setMode path the text command uses, and a failing or absent
 * form surface falls back to text.
 */
// covers: ["ADP-069"]
import { describe, expect, it } from "vitest"

import type { OperatingMode } from "@coool/adaptive-core/routing/scheduler/types"
import type { ResourceStatus, StatusSnapshot } from "@coool/adaptive-core/status"
import type { Settings } from "@coool/adaptive-core/state/settings/index"
import { defaultSettings } from "@coool/adaptive-core/state/settings/index"
import {
  MODE_FIELD,
  MODE_FORM_KEY,
  formSurface,
  modeFormInput,
  modeForms,
  type FormReplyEvent,
  type FormSession,
  type ModeFormInput,
  type ModeFormSource,
} from "../../../src/adapters/opencode/forms.js"

const REF = { providerID: "prov", id: "a" }

function settings(overrides: Partial<Settings> = {}): Settings {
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

function snapshot(mode: OperatingMode, resources: readonly Partial<ResourceStatus>[] = [{}]) {
  return {
    mode,
    pin: { kind: "off" },
    defaultSetId: "standard",
    sets: [
      {
        id: "standard",
        label: "Standard",
        description: "Everyday work",
        exists: true,
        isDefault: true,
        agentSelectable: true,
        resources: resources.map((resource) => ({
          ref: REF,
          health: "healthy",
          breaker: "closed",
          windowed: false,
          windowUntil: null,
          usedPercent: null,
          resetAt: null,
          ...resource,
        })),
      },
    ],
    parked: 0,
    waiting: [],
    held: [],
    receipts: 0,
  } satisfies StatusSnapshot
}

function fakeSession(
  options: { create?: (input: ModeFormInput) => Promise<{ id: string }> } = {},
): FormSession & { created: ModeFormInput[]; fetched: string[] } {
  const created: ModeFormInput[] = []
  const fetched: string[] = []
  return {
    created,
    fetched,
    form: {
      create:
        options.create ??
        ((input) => {
          created.push(input)
          return Promise.resolve({ id: "f1" })
        }),
      get: (input) => {
        fetched.push(input.formID)
        return Promise.resolve({ metadata: { [MODE_FORM_KEY]: "observe" } })
      },
    },
  }
}

function fakeSource(snapshotMode: OperatingMode = "active") {
  const calls: OperatingMode[] = []
  const currentSettings = settings()
  const source: ModeFormSource & { calls: OperatingMode[] } = {
    calls,
    status: () => Promise.resolve(snapshot(snapshotMode)),
    settings: () => Promise.resolve(currentSettings),
    setMode: (mode) => {
      calls.push(mode)
      return Promise.resolve({ ok: true, settings: currentSettings })
    },
  }
  return source
}

const reply = (answer: FormReplyEvent["data"]["answer"]): FormReplyEvent => ({
  data: { id: "f1", sessionID: "s1", answer },
})

describe("mode form", () => {
  it("offers every mode as a labelled option with the current one selected", () => {
    const form = modeFormInput("s1", snapshot("observe"), settings())
    expect(form.title).toBe("Adaptive · observe")
    expect(form.metadata).toEqual({ [MODE_FORM_KEY]: "observe" })
    const [field] = form.fields
    expect(field).toMatchObject({
      key: MODE_FIELD,
      type: "string",
      title: "Mode",
      description: "observe — Observing · default set Standard",
      required: true,
      default: "observe",
    })
    expect(field.options.map((option) => option.label)).toEqual([
      "off",
      "observe (current)",
      "active",
    ])
    expect(field.options.map((option) => option.value)).toEqual(["off", "observe", "active"])
    expect(field.options[0]?.description).toBe(
      "Adaptive does nothing; saved pins and defaults resume when turned back on (default for sessions without an override)",
    )
  })

  it("posts the picker and reports it reached the host", async () => {
    const session = fakeSession()
    const forms = modeForms(session, fakeSource(), () => Promise.resolve())
    await expect(forms.open("s1")).resolves.toBe(true)
    expect(session.created).toEqual([modeFormInput("s1", snapshot("active"), settings())])
  })

  it("falls back to text when the form cannot be posted", async () => {
    const session = fakeSession({
      create: () => Promise.reject(new Error("forms unavailable")),
    })
    const forms = modeForms(session, fakeSource(), () => Promise.resolve())
    await expect(forms.open("s1")).resolves.toBe(false)
  })

  it("falls back to text when the status cannot be read", async () => {
    const session = fakeSession()
    const source = fakeSource()
    source.status = () => Promise.reject(new Error("rpc unavailable"))
    const forms = modeForms(session, source, () => Promise.resolve())
    await expect(forms.open("s1")).resolves.toBe(false)
    expect(session.created).toEqual([])
  })

  it("feature-detects the host form surface", () => {
    expect(formSurface({})).toBeUndefined()
    const form = fakeSession().form
    expect(formSurface({ form })).toBe(form)
  })

  it("applies an answered mode and confirms it", async () => {
    const source = fakeSource()
    const said: string[] = []
    const forms = modeForms(fakeSession(), source, (_sessionID, text) => {
      said.push(text)
      return Promise.resolve()
    })
    await forms.replied(reply({ [MODE_FIELD]: "off" }))
    expect(source.calls).toEqual(["off"])
    expect(said).toEqual([
      "Adaptive switched to off — Adaptive does nothing; saved pins and defaults resume when turned back on (default for sessions without an override).",
    ])
  })

  it("reports a rejected switch", async () => {
    const source = fakeSource()
    source.setMode = () => Promise.resolve({ ok: false, errors: ["mode is invalid"] })
    const said: string[] = []
    const forms = modeForms(fakeSession(), source, (_sessionID, text) => {
      said.push(text)
      return Promise.resolve()
    })
    await forms.replied(reply({ [MODE_FIELD]: "active" }))
    expect(said).toEqual(["Adaptive could not switch mode: mode is invalid"])
  })

  it("ignores answers to forms it does not own", async () => {
    const session = fakeSession()
    session.form.get = () => Promise.resolve({ metadata: { "some.other": true } })
    const source = fakeSource()
    const forms = modeForms(session, source, () => Promise.resolve())
    await forms.replied(reply({ [MODE_FIELD]: "off" }))
    expect(source.calls).toEqual([])
  })

  it("ignores expired forms and answers that name no mode", async () => {
    const expired = fakeSession()
    expired.form.get = () => Promise.reject(new Error("form not found"))
    const source = fakeSource()
    const forms = modeForms(expired, source, () => Promise.resolve())
    await forms.replied(reply({ [MODE_FIELD]: "off" }))
    const other = fakeSession()
    const otherForms = modeForms(other, source, () => Promise.resolve())
    await otherForms.replied(reply({ [MODE_FIELD]: "sideways" }))
    await otherForms.replied(reply({ [MODE_FIELD]: 3 }))
    await otherForms.replied(reply({}))
    expect(source.calls).toEqual([])
  })
})
