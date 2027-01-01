// covers: ["ADP-055"]
import { describe, expect, it, vi } from "vitest"
import {
  activeStorage,
  FakeSupervisorSession,
  flush,
  makeSupervisor,
  seed,
  settingsJSON,
} from "./helpers.js"

describe("standing model-set instructions", () => {
  it("installs the note once per session on the first prompt", async () => {
    const calls: string[] = []
    const supervisor = makeSupervisor({
      storage: activeStorage(),
      session: new FakeSupervisorSession(),
      instructions: {
        modelSets: (sessionID) => {
          calls.push(sessionID)
          return Promise.resolve()
        },
      },
    })
    await supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    await supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    await supervisor.handleReport({ kind: "prompt", sessionID: "s2" })
    await flush()
    expect(calls).toEqual(["s1", "s2"])
  })

  it("installs the note in Observe mode too", async () => {
    const storage = activeStorage()
    seed(storage, "coool.adaptive/settings", settingsJSON("observe"))
    const calls: string[] = []
    const supervisor = makeSupervisor({
      storage,
      session: new FakeSupervisorSession(),
      instructions: {
        modelSets: (sessionID) => {
          calls.push(sessionID)
          return Promise.resolve()
        },
      },
    })
    await supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    await flush()
    expect(calls).toEqual(["s1"])
  })

  it("stays inert in OFF mode", async () => {
    const storage = activeStorage()
    seed(storage, "coool.adaptive/settings", settingsJSON("off"))
    const calls: string[] = []
    const supervisor = makeSupervisor({
      storage,
      session: new FakeSupervisorSession(),
      instructions: {
        modelSets: (sessionID) => {
          calls.push(sessionID)
          return Promise.resolve()
        },
      },
    })
    await supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    await flush()
    expect(calls).toEqual([])
  })

  it("skips the host port when the surface is absent", async () => {
    const supervisor = makeSupervisor({
      storage: activeStorage(),
      session: new FakeSupervisorSession(),
    })
    await supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
    await flush()
    expect((await supervisor.status()).mode).toBe("active")
  })

  it("stops instructing past the bounded session cache", async () => {
    const calls: string[] = []
    const supervisor = makeSupervisor({
      storage: activeStorage(),
      session: new FakeSupervisorSession(),
      instructions: {
        modelSets: (sessionID) => {
          calls.push(sessionID)
          return Promise.resolve()
        },
      },
    })
    for (let index = 0; index < 1025; index += 1) {
      await supervisor.handleReport({ kind: "prompt", sessionID: `s${String(index)}` })
    }
    await flush()
    expect(calls).toHaveLength(1024)
    expect(calls).not.toContain("s1024")
  })

  it("logs a failed instruction write and still handles the prompt", async () => {
    const supervisor = makeSupervisor({
      storage: activeStorage(),
      session: new FakeSupervisorSession(),
      instructions: { modelSets: () => Promise.reject(new Error("no instruction surface")) },
    })
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined)
    try {
      await supervisor.handleReport({ kind: "prompt", sessionID: "s1" })
      await flush()
    } finally {
      logged.mockRestore()
    }
    expect((await supervisor.status()).mode).toBe("active")
  })
})
