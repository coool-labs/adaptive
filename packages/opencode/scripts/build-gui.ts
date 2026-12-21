/**
 * Builds the OpenCode Desktop Psychoscript plugin folder under `dist/gui/`:
 * the bundled window half (`init.js`), the versioned `plugin.toml` manifest,
 * and the host's manifest JSON schema for editor validation.
 */
import { build } from "esbuild"
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { pluginManifest } from "./gui-manifest.js"

const directory = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const outdir = join(directory, "dist", "gui")
const manifest: unknown = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"))
if (
  typeof manifest !== "object" ||
  manifest === null ||
  !("version" in manifest) ||
  typeof manifest.version !== "string"
) {
  throw new Error("package.json must declare a string version")
}

mkdirSync(outdir, { recursive: true })
await build({
  entryPoints: [join(directory, "scripts", "gui-entry.ts")],
  outfile: join(outdir, "init.js"),
  bundle: true,
  format: "cjs",
  platform: "neutral",
  target: "es2022",
  external: ["@opencode/plugin", "@opencode/ui"],
  legalComments: "none",
  logLevel: "info",
  logOverride: { "commonjs-variable-in-esm": "silent" },
})

writeFileSync(join(outdir, "plugin.toml"), pluginManifest(manifest.version), "utf8")
const nodeRequire = createRequire(import.meta.url)
const schema = nodeRequire.resolve("@opencode/plugin/gui-experimental/plugin.schema.json")
copyFileSync(schema, join(outdir, "plugin.schema.json"))
