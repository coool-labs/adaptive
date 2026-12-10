import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    include: ["test/e2e-tui/**/*.spec.ts"],
    environment: "node",
    setupFiles: ["test/e2e-tui/setup.ts"],
    // The journeys wait up to 150s for a cold TUI boot and 30s for one
    // dialog step. Vitest's 5s default aborts an attempt before those waits
    // can settle on a loaded machine; the attempt budget reserves its
    // diagnostics and teardown time out of this timeout.
    testTimeout: 300_000,
    hookTimeout: 120_000,
  },
})
