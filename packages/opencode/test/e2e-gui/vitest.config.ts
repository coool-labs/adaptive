import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    include: ["test/e2e-gui/**/*.spec.ts"],
    environment: "node",
    testTimeout: 120_000,
    hookTimeout: 180_000,
    fileParallelism: false,
    coverage: {
      provider: "v8",
      include: ["src/ui/gui/**"],
      reporter: ["text"],
      thresholds: { statements: 100, branches: 100, functions: 100, lines: 100 },
    },
  },
})
