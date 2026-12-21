import { GUI_PAGE_ID, SETTINGS_TARGET_ID } from "../src/ui/gui/constants.js"

/**
 * Renders `plugin.toml` for the package version. The build writes it next to
 * the bundled `init.js` and the host's JSON schema under `dist/gui/`.
 */
export function pluginManifest(version: string): string {
  return `#:schema ./plugin.schema.json
id = "coool-adaptive"
name = "OpenCode Adaptive"
version = "${version}"
contract = "1.22"
description = "Capability-tier routing, structured-evidence escalation, horizontal failure recovery, and resource health tracking for OpenCode."
entry = "init.js"
capabilities = ["server-rpc"]
authors = ["coool-labs"]
homepage = "https://github.com/coool-labs/adaptive"
license = "MIT"
settings_search = [
  { id = "${SETTINGS_TARGET_ID}", page = "${GUI_PAGE_ID}", title = "OpenCode Adaptive", description = "Execution tier routing, operating mode and resource health", keywords = "adaptive mode observe active models pin tier receipts" },
]
`
}
