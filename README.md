# Adaptive

**Your goals shouldn't stop when your models do.** Adaptive is a resilience layer for
coding agents: it routes every task to the first model that works, spends your
subscriptions before your paid credits, and parks anything that can't continue until a
model returns — so a long goal finishes without you babysitting it.

Put your Claude and OpenAI subscriptions at the top of your list and an OpenRouter model
at the bottom. Adaptive spends the subscriptions first, rides out their limits on the API,
and switches back the moment a limit resets — as many times as limits change mid-goal.
Work that runs out of models entirely waits and resumes itself, even across a restart.
Completed tool calls are never repeated.

## Why it's different

- **No classifier, no prompt sniffing.** Routing follows fixed rules over model sets you
  own — not an extra LLM call that may misread the prompt.
- **Model sets are the unit.** Each set has a name, description, ordered models and one
  visibility choice: `Agent can choose` or `Pin only`. Empty sets are valid while setting
  up but are not routable or pinnable.
- **Pins always win.** Pin off, one exact model (no failover), or one model set (failover
  and park/resume inside it) — globally or per session. A global pin overrides a session
  pin without deleting it, and session pins inherit to descendants.
- **Availability is not capability.** A 429, outage or exhausted set never silently moves
  work to another set, and there is no automatic capability ladder. If output is poor,
  you or the agent can explicitly choose another set for the next task.
- **Fail-open by design.** If Adaptive itself malfunctions, your agent keeps working as it
  would without it; an explicit broken set pin waits visibly instead of guessing. No
  daemon, no telemetry: receipts and health stay on your machine.
- **Observe before you trust.** New installs watch only: they record every decision they
  would have made, with the reason, and change nothing until you switch to `active`.

## Get it

### OpenCode — [`@coool/opencode-adaptive`](https://www.npmjs.com/package/@coool/opencode-adaptive)

[![npm version](https://img.shields.io/npm/v/@coool/opencode-adaptive)](https://www.npmjs.com/package/@coool/opencode-adaptive)
[![npm downloads](https://img.shields.io/npm/dt/@coool/opencode-adaptive)](https://www.npmjs.com/package/@coool/opencode-adaptive)

```sh
opencode plugin add @coool/opencode-adaptive
```

Needs OpenCode ≥ 2.2.1.

Restart OpenCode, then run `/adaptive` in the TUI to set up models and switch from `observe` to
`active` — no config files, no model IDs to type.

**OpenCode Desktop 2.6.4+:** after installing, restart the Desktop app, open
**Settings → Plugins** and choose **Enable** for **OpenCode Adaptive** (it requests the
`server-rpc` permission). The native **OpenCode Adaptive** settings page and the composer
waiting pill are then available; run `/adaptive` from the composer or command palette for the
full menu. On OpenCode 2.6.6 the browser web UI mounts the same settings page after enabling
the plugin, and `/web-adaptive` works in its composer too. See the
[OpenCode guide](packages/opencode/README.md) for details.

### Pi — [`@coool/pi-adaptive`](https://www.npmjs.com/package/@coool/pi-adaptive)

[![npm version](https://img.shields.io/npm/v/@coool/pi-adaptive)](https://www.npmjs.com/package/@coool/pi-adaptive)
[![npm downloads](https://img.shields.io/npm/dt/@coool/pi-adaptive)](https://www.npmjs.com/package/@coool/pi-adaptive)

```sh
pi install npm:@coool/pi-adaptive
```

Model-set routing, pins, and durable park-and-resume for
[Pi](https://github.com/earendil-works/pi). See the [Pi guide](packages/pi/README.md).
Needs Pi ≥ 1.5.0 < 2.

Both hosts share one decision core (`packages/core`): one scheduler, one health model, one
parking format — behavior you verify in one host is the behavior the other one runs.

## Development

Run commands from this directory:

```sh
npm install
npm test                         # deterministic unit suites, all workspaces
npm run check                    # affected workspaces; no paid models
npm run check -- --all            # all workspaces
npm run verify -- --pkg opencode  # complete release gate, including real-host E2E
npm run doctor                   # local environment diagnostics
npm run release:status           # changes per publishable package, including core
npm run release -- --dry-run      # safe version/changelog preview; no publication
```

Checks print a short verdict and retain full logs under `test-artifacts/run/`.
`npm run verify -- --all` includes the real OpenCode Desktop E2E gate (`e2e:desktop`);
on macOS a missing Desktop app/bundle fails the release gate rather than silently
skipping. `--skip <step>` permits a partial run, but its verdict explicitly records the
skip; it is not a release-ready result.

See [CONTRIBUTING.md](CONTRIBUTING.md), the [architecture](docs/ARCHITECTURE.md), the
[monorepo migration plan](docs/plans/monorepo.md), and the
[requirements](docs/REQUIREMENTS.md).
