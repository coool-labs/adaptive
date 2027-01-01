/**
 * Agent model-set tools (ADP-069): a read-only dynamic catalog and a
 * one-shot selection tool. Inputs are plain JSON Schema because the host
 * silently drops Standard Schema tools on the pinned floor; both tools
 * re-validate untrusted model output.
 */
// covers: ["ADP-066", "ADP-069"]
import { describe, expect, it } from "vitest"

import {
  MODEL_SETS_TOOL_NAME,
  SELECT_MODEL_SET_TOOL_NAME,
  modelSetCatalogTool,
  selectModelSetTool,
  type AgentCatalog,
} from "../../../src/adapters/opencode/model-set-tool.js"

const CATALOG: AgentCatalog = {
  mode: "active",
  locked: false,
  lockReason: null,
  sets: [
    {
      id: "standard",
      label: "Standard",
      description: "Everyday work",
      models: [{ providerID: "prov", id: "a" }],
      isDefault: true,
    },
  ],
}

describe("model-set catalog tool", () => {
  it("pins the tool shape and plain JSON schema with code mode disabled", () => {
    const tool = modelSetCatalogTool(() => Promise.resolve(CATALOG))
    expect(tool.name).toBe(MODEL_SETS_TOOL_NAME)
    expect(tool.description).toContain("description")
    expect(tool.description).toContain("actual models")
    expect(tool.description).toContain("pin")
    expect(tool.input).toMatchObject({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      additionalProperties: false,
    })
    expect(tool.options).toEqual({ codemode: false })
  })

  it("returns the live catalog as JSON for the calling session", async () => {
    const calls: string[] = []
    const tool = modelSetCatalogTool((sessionID) => {
      calls.push(sessionID)
      return Promise.resolve(CATALOG)
    })
    const result = await tool.execute({}, { sessionID: "s1" })
    expect(calls).toEqual(["s1"])
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual(CATALOG)
  })

  it("reports a temporary catalog failure as JSON instead of throwing", async () => {
    const tool = modelSetCatalogTool(() => Promise.reject(new Error("busy")))
    const result = await tool.execute({}, { sessionID: "s1" })
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
      error: "model set catalog is temporarily unavailable",
    })
  })
})

describe("model-set selection tool", () => {
  it("pins the tool shape, targets and options", () => {
    const tool = selectModelSetTool(() => Promise.resolve({ accepted: true, message: "ok" }))
    expect(tool.name).toBe(SELECT_MODEL_SET_TOOL_NAME)
    expect(tool.description).toContain("applies once")
    expect(tool.description).toContain("never sticky")
    expect(tool.description).toContain("nextChild")
    expect(tool.input).toMatchObject({
      type: "object",
      properties: {
        setId: { type: "string", minLength: 1, maxLength: 64 },
        target: { type: "string", enum: ["self", "nextChild"] },
      },
      required: ["setId"],
      additionalProperties: false,
    })
    expect(tool.options).toEqual({ codemode: false })
  })

  it("records a valid set selection for the default self target", async () => {
    const calls: [string, string, string][] = []
    const tool = selectModelSetTool((sessionID, setId, target) => {
      calls.push([sessionID, setId, target])
      return Promise.resolve({ accepted: true, message: "Selected standard." })
    })
    const result = await tool.execute({ setId: " standard " }, { sessionID: "s1" })
    expect(calls).toEqual([["s1", "standard", "self"]])
    expect(result).toEqual({ content: [{ type: "text", text: "Selected standard." }] })
  })

  it("passes nextChild through to the recorder", async () => {
    const calls: string[] = []
    const tool = selectModelSetTool((_sessionID, _setId, target) => {
      calls.push(target)
      return Promise.resolve({ accepted: false, message: "Locked by a user pin." })
    })
    const result = await tool.execute(
      { setId: "standard", target: "nextChild" },
      { sessionID: "s2" },
    )
    expect(calls).toEqual(["nextChild"])
    expect(result.content[0]?.text).toBe("Locked by a user pin.")
  })

  it("reports a recorder rejection without throwing", async () => {
    const tool = selectModelSetTool(() => Promise.reject(new Error("down")))
    const result = await tool.execute({ setId: "standard" }, { sessionID: "s1" })
    expect(result.content[0]?.text).toBe(
      `${SELECT_MODEL_SET_TOOL_NAME} rejected: the selection could not be recorded.`,
    )
  })

  it("rejects invalid input before recording", async () => {
    let calls = 0
    const tool = selectModelSetTool(() => {
      calls += 1
      return Promise.resolve({ accepted: true, message: "ok" })
    })
    for (const input of [
      { setId: "sideways", target: "other" },
      { setId: "   " },
      { setId: "x".repeat(65) },
      { setId: 7 },
      {},
      "standard",
      null,
      undefined,
    ]) {
      const result = await tool.execute(input, { sessionID: "s1" })
      expect(result.content[0]?.text).toBe(
        `${SELECT_MODEL_SET_TOOL_NAME} rejected: setId is required and target must be self or nextChild.`,
      )
    }
    expect(calls).toBe(0)
  })
})
