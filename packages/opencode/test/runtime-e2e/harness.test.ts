/**
 * Runtime E2E harness: a host serve process must never outlive its test.
 * Leaked servers keep their ports and deleted state open, and later suites
 * collide with them (observed: EADDRINUSE in the TUI suite's sidecar).
 */
import { describe, expect, it } from "vitest"
import { closeAllHosts, startHost } from "./helpers.js"

const alive = (pid: number | undefined): boolean => {
  if (pid === undefined) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe("runtime e2e harness", () => {
  it(
    "reaps every started host even after a host was closed twice",
    { timeout: 180_000 },
    async () => {
      const kept = await startHost()
      const twice = await startHost()
      await twice.close()
      await twice.close()

      await closeAllHosts()

      expect(alive(twice.pid)).toBe(false)
      expect(alive(kept.pid)).toBe(false)
    },
  )
})
