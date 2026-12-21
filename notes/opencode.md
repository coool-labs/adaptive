# opencode-adaptive 1.7.0

OpenCode Desktop 2.6.4+ now loads Adaptive's native GUI through the
Psychoscript plugin API. Desktop gets the **OpenCode Adaptive** settings page,
the `/adaptive` dialog flow from the command palette or composer slash menu, a
composer-toolbar chip matching the TUI footer, and the waiting pill for parked
sessions. The legacy CommonJS GUI bundle that OpenCode 2.6.4 no longer loads is
replaced by a packaged `plugin.toml` manifest and window entry.

### Added

- OpenCode Desktop 2.6.4+ support: the package exports a Psychoscript
  `./gui-experimental` manifest (`dist/gui/plugin.toml` + `init.js`) with
  `server-rpc` permission. Desktop shows the native settings page, the
  `/adaptive` command, a footer status chip (`Adaptive · observe`, `active`,
  `off`, waiting, or set-up hint) and the waiting pill for parked sessions.
  Click the footer chip to open the dialog flow.
- Real Desktop end-to-end suite (`npm run e2e:desktop`): launches the actual
  OpenCode Desktop app against an isolated host with the built plugin loaded,
  and drives its native window through Rune's inspect JSON-RPC protocol. It
  verifies opening the modal, content-sized layout and bounded scrolling,
  nested screens and Back/Cancel, Escape dismissal, closing and reopening with
  working handlers, wheel scrolling, and returning from table screens to the
  menu.
- Desktop installation instructions covering plugin enablement
  (Settings → Plugins, `server-rpc`) and restart/update troubleshooting.

### Fixed

- Closing and reopening the Desktop dialog no longer leaves dead menu items.
  The modal now advances its flow version before every open or screen update,
  so Desktop's versioned `view.Memo` cache rebuilds fresh click handlers.
- Status, Doctor and other table screens render inside the same persistent
  flow modal as menus. **Back** returns to the previous screen and **Cancel**
  closes the whole flow; there is no separate Close button or close/reopen
  race.
- The flow modal uses a content-sized tall layout with bounded scroll
  containers for the option list and tables, so every menu item remains
  reachable without overflowing the window.
- Confirmation dialogs name the primary action by intent — **Continue** for
  first-run setup and **Remove** for removing a model — instead of a generic
  button.

### Changed

- The Desktop adapter is a thin Psychoscript window half over the same shared
  `/adaptive` flow controller as the TUI: typed RPC transport, structural host
  mirrors, and pure view models. The server remains the single source of
  truth.
- The browser-served OpenCode 2.6.6 web UI mounts the same **OpenCode
  Adaptive** settings page after the plugin-enable prompt, and
  `/web-adaptive` remains its in-composer control surface. The web E2E
  journeys now drive the OpenCode 2.6.6 Rune canvas through real pointer
  coordinates and keyboard input, handle the plugin-enable prompt, and match
  the host's current settings and empty-state copy.

### Tests

- Simulated GUI E2E stand-in mirrors the persistent signal-driven dialog and
  versioned `view.Memo` cache; a regression journey would fail if reopening
  reused stale menu handlers.
- Unit and GUI coverage updated for persistent modal screens, Back/Cancel
  actions, table scrolling, confirm labels, and prop validation.
- Real Desktop E2E and the existing GUI E2E remain under the coverage and
  traceability gates.
