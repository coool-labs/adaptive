# Pi Adaptive

[![npm version](https://img.shields.io/npm/v/@coool/pi-adaptive)](https://www.npmjs.com/package/@coool/pi-adaptive)
[![npm downloads](https://img.shields.io/npm/dm/@coool/pi-adaptive)](https://www.npmjs.com/package/@coool/pi-adaptive)

**Keep working when your models stop working.** Pi Adaptive is a resilience layer for
[Pi](https://github.com/earendil-works/pi): it spends your subscriptions before your paid
credits, rides out rate limits, outages, and quota walls, and finishes parked goals on its
own — across restarts. You configure **model sets**; Adaptive handles everything that goes
wrong behind the ordered models in the selected set.

```sh
pi install npm:@coool/pi-adaptive
```

Requires Pi `>=1.5.0 <2`. Published as
[`@coool/pi-adaptive`](https://www.npmjs.com/package/@coool/pi-adaptive).

## Why it's different

Most routers guess. Adaptive doesn't.

- **Subscriptions first, credits last.** Order the models inside each set — Claude and
  OpenAI before OpenRouter, say. When a subscription limit lifts mid-goal, Adaptive switches
  back automatically instead of burning paid tokens.
- **No classifier, no keyword sniffing.** Model sets are explicit, pins always win, and
  recovery stays inside the selected set. There is no capability tier ladder or automatic
  capability escalation: if a model's output is not good enough, that surfaces to you or
  the agent, which may pick another set explicitly with `adaptive_select_set` on its next
  prompt.
- **Goals survive restarts.** A known reset waits with a countdown; anything longer parks
  durably and wakes itself later. Recovery continues from the real session state — tool
  effects are never repeated.
- **Bounded by design, and it tells you.** Automatic wakes stop at a bounded give-up budget
  and restarts are capped per task, then a clear note appears in the transcript.
  `/adaptive resume` retries on your word. Auth and config errors never enter retry loops.
- **Nothing leaves your machine.** No telemetry, no daemon, no classifier requests.
  Health, receipts, and parked-work metadata stay under Pi's agent directory.

Not sure yet? Run it in **Observe mode** (the default): it shows what it would route and
recover without touching your manually selected model.

## Quick start

1. Install the plugin and start Pi. The **first run shows the empty starter sets**
   (Quick, Standard, Advanced; default Standard) with one setup invitation, saving nothing
   until you confirm. It never guesses models from your catalog.
2. Add your models in `/adaptive → Model sets`, or edit a set's description, order, and
   whether the agent may choose it (`Agent can choose` vs `Pin only`). Then pick
   `adaptive/auto` in the model picker. It is the single Adaptive virtual model; physical
   models still work normally and hand control back immediately.
3. Optionally **pin** an exact model or a model set globally or for this session
   (`/adaptive → Pin`), or leave routing on the default set. The agent may choose any usable
   agent-selectable set for its next prompt with `adaptive_select_set` unless you pinned
   one.
4. Work. When something fails, watch the transcript: recovery, parking, and resumes show
   up as one-line notes using set names. `/adaptive status` and `/adaptive why` explain any
   decision.

Real-terminal frames at 80 columns: [screenshots](docs/screenshots/README.md).

## Your goals, unattended

When every model in a set is exhausted, Adaptive parks the goal — session state, partial
progress, and all — and resumes it when a model in that **same set** recovers:

- Reopening Pi re-arms the wait; already-due work asks before resuming.
- A wake that finds everything still down is free: it re-arms and tries again later.
- Recovery continues from where the work stopped, via one hidden continuation — the
  original prompt is never replayed.
- A new message or a manual model pick cancels parked work. You always have the final
  say; user aborts never trigger failover.
- A pinned set that is missing or empty is an explicit broken pin: work waits visibly and
  is never silently rerouted. A pinned model routes exactly that model with no failover or
  Adaptive parking.

Headless print/JSON runs stay dialog-free and end with a clear error instead of
background waits — there is no daemon.

## Setup

Configure credentials and models in Pi first; Adaptive routes only what Pi already knows.
Settings live at `~/.pi/agent/adaptive/settings.json` (schema version 3, shared with
OpenCode):

```json
{
  "version": 3,
  "mode": "observe",
  "sets": [
    {
      "id": "quick",
      "label": "Quick",
      "description": "Routine edits, mechanical steps, and quick lookups.",
      "models": [{ "providerID": "your-provider", "id": "your-quick-model" }],
      "agentSelectable": true
    },
    {
      "id": "standard",
      "label": "Standard",
      "description": "The everyday default for implementation, debugging, and reviews.",
      "models": [
        { "providerID": "your-provider", "id": "your-standard-model" },
        { "providerID": "your-provider", "id": "your-backup-model", "variant": "high" }
      ],
      "agentSelectable": true
    }
  ],
  "defaultSetId": "standard",
  "pin": { "kind": "off" },
  "inviteDismissed": true
}
```

List several models in each set in your preference order — that order is the failover path
within the set. A model entry may carry a Pi thinking level as `"variant": "high"`.
`Pin only` sets can be pinned by you but are hidden from the agent catalog and can never
be the default.

Older Pi settings migrate deterministically on read: old `tiers` become agent-selectable
`quick`/`standard`/`advanced` sets, old manual sets become Pin-only sets, and an old single
model pin becomes a model pin. Old session tier requests and parked routes become set
references.

Pi's catalogue doesn't declare tool support, and Adaptive never guesses from a name.
Declare it from `/adaptive tools` (also in the main menu): pick a model, answer whether it
calls tools, and confirm — the declaration is stored in `adaptive/capabilities.json`
beside the settings file. An undeclared model is treated as unknown and skipped on tool
turns.

## Commands and agent tools

| Command                     | Purpose                                                      |
| --------------------------- | ------------------------------------------------------------ |
| `/adaptive`                 | Main menu (also `Ctrl+Alt+A`).                               |
| `/adaptive status`          | Model sets, resource health, capacity evidence.              |
| `/adaptive why`             | Explain the latest routing decision.                         |
| `/adaptive sets`            | Edit model sets, descriptions, order, defaults, and pins.    |
| `/adaptive tools`           | Declare which models can call tools.                         |
| `/adaptive health`          | Inspect health; manually mark a resource healthy.            |
| `/adaptive resume`          | Retry parked work now (bypasses the give-up budget).         |
| `/adaptive cancel`          | Cancel parked work.                                          |
| `/adaptive observe on\|off` | Enable or disable observation of manual-model sessions.      |
| `/adaptive doctor`          | Check host, credentials, capabilities, storage, and parking. |

While Adaptive is actively routing (`adaptive/auto` selected and Active mode), the agent
gets two explicit tools:

- `adaptive_model_sets` — read-only catalog of usable `Agent can choose` sets with label,
  description, configured models, default marker, and lock/mode state.
- `adaptive_select_set` — choose one usable agent-selectable set for the **next prompt**
  once (`target` is `self`; Pi has no `nextChild`). It is a no-op in Off/Observe or while a
  user pin is active, is replaced by a later valid call, revalidated at the boundary, and
  is never sticky.

## For comparison

A source-level audit of alternative Pi routers (2026-11-08; no runtime benchmarks) found
keyword or LLM-judge selection in `pi-auto-model` and `pi-shift-router`, and no durable
park-and-auto-resume path in any of them. Adaptive's approach is explicit model sets,
deterministic recovery inside the set, and durable parking. Details in the
[audit notes](../../research_notes/Pi%20port%20feasibility/pi_auto_model_audit.md).

## Development

From the repository root:

```sh
npm run check -- --pkg pi
npm run verify -- --pkg pi
```

The [design plan](../../docs/plans/pi-plugin.md), [shared requirements](../../docs/REQUIREMENTS.md)
and [test strategy](docs/TEST_STRATEGY.md) cover the architecture and the release evidence.
