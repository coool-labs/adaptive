/** Build entry for the Desktop window half (`dist/gui/init.js`). */
import { defineAdaptivePlugin } from "../src/ui/gui/desktop.js"
import type { PluginLibraryLike, UiLibraryLike } from "../src/ui/gui/host.js"

// The Psychoscript host injects require/module for CommonJS entry modules.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const plugin = require("@opencode/plugin") as PluginLibraryLike
// eslint-disable-next-line @typescript-eslint/no-require-imports
const ui = require("@opencode/ui") as UiLibraryLike

module.exports = defineAdaptivePlugin(plugin, ui)
