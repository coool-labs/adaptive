// covers: ["ADP-006", "ADP-017", "ADP-063"]
import { expect, it } from "vitest"
import type { Message } from "@earendil-works/pi-ai"
import { defaultSettings } from "@coool/adaptive-core/state/settings/parse"
import type { ModelRef } from "@coool/adaptive-core/routing/work-unit/types"
import type { Settings } from "@coool/adaptive-core/state/settings/types"
import { prepareAdmission, virtualModels } from "../src/host/routing.js"
import { routingFixture } from "./routing-fixture.js"

function withStandard(models: readonly ModelRef[], extra: Partial<Settings> = {}): Settings {
  return {
    ...defaultSettings(),
    ...extra,
    sets: defaultSettings().sets.map((set) => (set.id === "standard" ? { ...set, models } : set)),
  }
}

it("dispatches configured thinking variants through the publicly registered route", async () => {
  const f = routingFixture(withStandard([{ providerID: "local", id: "a", variant: "high" }]))
  const ctx = {
    modelRegistry: { getAvailable: () => f.faux.models },
    sessionManager: { getBranch: () => [] },
  }
  const prepared = await prepareAdmission(
    "auto",
    { model: f.a, reason: "user", thinkingLevel: "off", messages: [] },
    ctx,
    f.sources,
    () => [],
  )
  expect((await prepared.choose()).decision).toMatchObject({
    kind: "apply",
    model: { variant: "high" },
  })
  const result = await f.route()(
    { model: f.a, reason: "user", thinkingLevel: "off", messages: [] },
    ctx,
  )
  expect(result).toMatchObject({ model: { id: "a" }, thinkingLevel: "high" })
})

it("retains the physical variant through tool continuations instead of reapplying virtual thinking", async () => {
  const f = routingFixture(withStandard([{ providerID: "local", id: "b" }]))
  const result = await f.route()(
    {
      model: f.a,
      reason: "continuation",
      thinkingLevel: "off",
      messages: [],
      previous: { model: f.a, thinkingLevel: "high" },
    },
    {
      modelRegistry: { getAvailable: () => f.faux.models },
      sessionManager: { getBranch: () => [] },
    },
  )
  expect(result).toMatchObject({ model: { id: "a" }, thinkingLevel: "high" })
})

it("gates variants for tools, context and images, and never treats an unsupported variant as its base", async () => {
  for (const scenario of ["tools", "context", "images", "variant"] as const) {
    const f = routingFixture(
      withStandard([
        { providerID: "local", id: "a", variant: scenario === "variant" ? "imaginary" : "high" },
      ]),
    )
    const [route] = virtualModels(f.sources, () => (scenario === "tools" ? ["read"] : []))
    if (route === undefined) throw new Error("missing route")
    const messages: Message[] = []
    if (scenario === "context")
      messages.push({ role: "user", timestamp: 0, content: "x".repeat(1000) })
    if (scenario === "images")
      messages.push({
        role: "user",
        timestamp: 0,
        content: [{ type: "image", data: "AA==", mimeType: "image/png" }],
      })
    await expect(
      route.route(
        {
          model: f.a,
          reason: "user",
          thinkingLevel: "off",
          messages,
        },
        {
          modelRegistry: {
            getAvailable: () =>
              f.faux.models.map((model) => ({
                ...model,
                input: ["text"],
                contextWindow: scenario === "context" ? 1 : 100_000,
              })),
          },
          sessionManager: { getBranch: () => [] },
        },
      ),
    ).rejects.toThrow("no-compatible-resource")
  }
})

it("dispatches exact model pins without failover and clamps variantless dispatch", async () => {
  const f = routingFixture(
    withStandard([{ providerID: "local", id: "a", variant: "high" }], {
      pin: { kind: "model", model: { providerID: "local", id: "a", variant: "high" } },
    }),
  )
  const ctx = {
    modelRegistry: { getAvailable: () => f.faux.models },
    sessionManager: { getBranch: () => [] },
  }
  expect(
    await f.route()({ model: f.a, reason: "user", thinkingLevel: "off", messages: [] }, ctx),
  ).toMatchObject({ thinkingLevel: "high" })
  const ghost = routingFixture(
    withStandard([{ providerID: "local", id: "a" }], {
      pin: { kind: "model", model: { providerID: "local", id: "missing" } },
    }),
  )
  await expect(
    ghost.route()({ model: ghost.a, reason: "user", thinkingLevel: "off", messages: [] }, ctx),
  ).rejects.toThrow("pin-unverifiable")
  const plain = routingFixture(withStandard([{ providerID: "local", id: "a" }]))
  expect(
    await plain.route()(
      { model: plain.a, reason: "user", thinkingLevel: "high", messages: [] },
      {
        ...ctx,
        modelRegistry: {
          getAvailable: () => plain.faux.models.map((model) => ({ ...model, reasoning: false })),
        },
      },
    ),
  ).toMatchObject({ thinkingLevel: "off" })
})
