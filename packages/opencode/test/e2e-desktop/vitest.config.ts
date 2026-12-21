import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    include: ["test/e2e-desktop/**/*.spec.ts"],
    environment: "node",
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 180_000,
  },
})
