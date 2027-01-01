# @coool/opencode-adaptive

[![npm version](https://img.shields.io/npm/v/@coool/opencode-adaptive)](https://www.npmjs.com/package/@coool/opencode-adaptive)
[![npm downloads](https://img.shields.io/npm/dt/@coool/opencode-adaptive)](https://www.npmjs.com/package/@coool/opencode-adaptive)

Automatic model fallback and model-set routing for [OpenCode](https://opencode.ai).

You list your models in a chosen order. Adaptive runs each task on the first model in the applicable model set that works. When a model hits a quota, rate limit or outage, work moves to the next model in that set. When the preferred model is back, it is used again.

It is set up entirely from the `/adaptive` menu in OpenCode. There are no config files to edit and no model IDs to type.

## What you can do with it

**Use subscriptions first, pay-as-you-go second.** Put your subscription models at the top of a model set and an API provider such as OpenRouter at the bottom. You get the most out of what you already pay for. The API only takes over when the subscriptions are out of quota, and the subscriptions are used again as soon as they reset.

**Use different sets for different work.** Keep a Quick set, a Standard set and an Advanced set (or your own names) with the models you want for each. Give the agent a `Description` so it can pick the right set for a task, or make a set `Pin only` so only you can choose it.

**Leave long runs unattended.** If a model fails mid-task, work continues on the next ready model in the set, and the preferred model is used again at the next task — finished tool calls are not repeated, even across an OpenCode restart. A `/goal` run is a series of tasks, so it carries on by itself.

## Features

- **Menu setup.** Model sets, order, descriptions, pins and mode are set in `/adaptive` with model search. No config files.
- **Model sets.** One object: a stable id, editable label, description (what it is good at / when to choose), ordered models, and visibility: **Agent can choose** or **Pin only**. `Agent can choose` sets appear in the agent's dynamic catalog and may be the default; `Pin only` sets are hidden from the agent and used only when you pin them. Empty sets are valid and editable but cannot be routed, selected or pinned until a model is added. The order you set is policy: Adaptive never reorders models for cost and never borrows models from another set.
- **Default set.** One optional `Agent can choose` set is used when no pin or agent selection applies. It may be empty while you are still setting up. Changing it is atomic; demoting the default requires choosing a replacement or explicitly no default; deleting it promotes the first remaining usable `Agent can choose` set, else the first selectable set, else no default. Adding models later never auto-assigns a default.
- **Pins are tri-state.** Off, one exact model (and variant), or one model set — globally or per session. A model pin routes exactly that model and never fails over or parks. A set pin stays inside that set, including a `Pin only` set, with horizontal failover and park/resume. A global pin overrides a session pin while the session pin stays editable and dormant; clearing the global pin makes the session pin active again. Session pins inherit to descendants.
- **Broken pins wait visibly.** If a pinned set is missing or empty, Adaptive waits with no fallback, remap or cross-set borrowing. The picker and status offer Choose another or Clear pin. Deleting a set referenced by pins or parked work leaves those references visible and held; ids are never reused.
- **Agent selection, not a classifier.** The agent reads a dynamic catalog with `adaptive_model_sets` and may call `adaptive_select_set` for its next task (`self`, or `nextChild` on OpenCode to retry a child on another set). Selections are Active-only, one-shot, never sticky, and a user pin always wins. Observe/Off record nothing and change nothing. There is no LLM router, keyword classifier, or automatic capability escalation.
- **Quota awareness.** It reads usage from provider response headers. When a subscription is nearly used up (about 10% left), new tasks go to the next ready model in the set, and it is used again after the reset time when the provider reports one.
- **Recovery that survives a restart.** If work is interrupted and cannot continue right away because no model in its set is ready, it is saved and resumes by itself when the first one returns (for example when a quota resets), without a new prompt and without repeating finished tool calls — even after an OpenCode restart. Meanwhile the footer shows `Adaptive · waiting · resumes 18:42`.
- **Off, Observe and Active.** `off` does nothing; `observe` records what it would have done, with the reason, without changing execution; `active` applies at safe boundaries. A session can have its own mode; global Off keeps override-less sessions (including brand-new sessions) inert.
- **Manual controls.** Mark a model healthy after a cooldown you know has passed, and resume or cancel parked work from the session itself — no prompt resend, no repeated tool calls.
- **Doctor.** Diagnostics reports health, parked work, tool support, doctor and preferences. Doctor flags missing/empty sets, missing defaults, models that have gone missing or lost tool support, limited resources and parked work, with what to do next.
- **No automatic capability ladder.** An outage never sends work to another set. If output is poor, the problem surfaces to you or the orchestrator; you can pin another set or the agent can choose one for its next task.

## Install

Needs OpenCode 2.2.1 or newer. The native Desktop settings page, composer pill and footer chip need the OpenCode Desktop app 2.6.4 or newer; the TUI and web work on earlier 2.x hosts.

### OpenCode CLI and TUI

```sh
opencode plugin add @coool/opencode-adaptive
```

Restart OpenCode (or reload the running session) so the server loads the plugin, then follow [Set up](#set-up) with `/adaptive`. To upgrade later, run `opencode plugin update` and restart OpenCode.

### OpenCode Desktop

1. Install the plugin from a terminal:

   ```sh
   opencode plugin add @coool/opencode-adaptive
   ```

2. Restart the OpenCode Desktop app so it reloads the plugin's `./gui-experimental` manifest.
3. Open **Settings → Plugins**, find **OpenCode Adaptive**, and choose **Enable**. OpenCode asks you to trust third-party plugins; Adaptive requests the `server-rpc` capability so its settings page, `/adaptive` flow, waiting pill and footer chip can read and update server state. The browser web UI (verified on OpenCode 2.6.6) shows the same enable prompt and then mounts the **OpenCode Adaptive** settings page too.
4. Open **Settings → OpenCode Adaptive** for status, mode and recent receipts, or run `/adaptive` from the composer's command palette or slash menu. The composer toolbar shows the same status chip as the TUI footer (`Adaptive · observe`, `active`, `off`, waiting, or a set-up hint); click it to open `/adaptive`. A session parked until quota returns also shows a **Waiting · resumes …** pill above the composer.
5. Follow [Set up](#set-up) to add models and switch to `active`.

If a plugin update does not appear in Desktop, update it from a terminal with `opencode plugin update`, then restart the app. If it still shows the old behavior, remove and re-add it (`opencode plugin remove @coool/opencode-adaptive`, then the `add` command above) and restart Desktop.

## Set up

1. Start OpenCode and run `/adaptive`.
2. Open **Model sets**. Fresh installs include three empty starter sets — Quick, Standard and Advanced — with Standard as the default. Choose a set and **Models** → **Add model…**. Search for a model, pick it and optionally a variant. Repeat in failover order. Add a **Description** if you want the agent to know what the set is good for. Choose `Agent can choose` or `Pin only`; **New model set…** creates your own named set. Make a set the default if it should be used when nothing else applies, or pin a set/model.
3. Open **Mode** and choose `active`.

New installs start in `observe` mode: Adaptive records what it would do but changes nothing. Look at **Receipts** to check its decisions, then switch to `active`. If setup is incomplete, a **Setup needed** attention row explains what to add; skipping the first invitation never nags again but keeps that row until a usable set/default exists.

| Mode      | What happens                                                           |
| --------- | ---------------------------------------------------------------------- |
| `off`     | Nothing. Saved pins and defaults resume when turned back on.           |
| `observe` | Decisions are recorded, not applied. This is the default.              |
| `active`  | Decisions are applied. A task changes model only when its model fails. |

Any session can override the global mode: open `/adaptive` inside the session and choose **This session…**. Global Off keeps override-less sessions inert.

To reorder or remove a model, select it inside the set editor. **Status** shows each model's state grouped by set, including subscription usage (`used 72%, resets 18:42`) when the provider reports it.

Everything lives in the `/adaptive` menu (Home hides session-only rows instead of showing dead alerts):

| Entry                    | Purpose                                                                                                                                                                                                |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Attention rows**       | Fix a broken pin, review parked work, or finish setup — hidden while mode is Off.                                                                                                                      |
| **Pin** / **Global pin** | Tri-state pin: Off, one exact model, or one model set. Inside a session the Pin screen has Global pin and This session's pin.                                                                          |
| **Model sets**           | List sets with default, `Agent can choose`/`Pin only`, pinned scope, descriptions, model counts/health and empty sets; edit description, models, visibility, default, pin/unpin, rename label, delete. |
| **Mode**                 | `off`, `observe` or `active`, globally or for this session (including follow global).                                                                                                                  |
| **Status**               | Mode-aware status grouped by model set: health, capacity evidence, pin, waiting state and setup copy.                                                                                                  |
| **Receipts**             | Every routing decision with the reason and outcome; legacy records keep their original labels.                                                                                                         |
| **Diagnostics**          | Health reset, Parked work, Tool support, Doctor, Preferences.                                                                                                                                          |

## Model sets and pins

A model set is the single user-facing object. Its order is your policy, and Adaptive never changes it. A model can appear in more than one set; each set is independent and never borrows from another.

The model set for a task is the first of these that applies:

1. Global pin (off, exact model, or set).
2. Nearest session pin, following the live parent chain (a session pin inherits to descendants; an explicit child pin wins).
3. Pending one-shot agent selection from `adaptive_select_set` for this work unit.
4. Default set.
5. Defer: OpenCode keeps its own model.

**Pin behavior**

- **Model pin:** routes exactly that provider/model/variant. It never fails over or parks; if unavailable or incompatible the scheduler defers rather than choosing another model, and a runtime error stays visible to you and the host.
- **Set pin:** stays inside that set in configured order with horizontal failover and park/resume. A `Pin only` set can only be reached this way.
- **Broken set pin:** a missing or empty pinned set waits visibly — no fallback, remap or cross-set borrowing.
- **Delete a set:** only its definition is removed. Pins and parked work referencing it keep the dangling reference visible and held.

Background requests such as titles and summaries defer to OpenCode's own model; a failed auxiliary request is attributed to the model that actually ran it, never to the unit model.

No language model or keyword matching is involved. A model is skipped if it is unknown, incompatible or can't fit the context, and the receipt says why. Adaptive only uses models you added.

## When a model fails

- **Rate limit, quota, timeout, outage:** if the error is clear-cut and another model in the same set is ready, the task switches to it and carries on from the current session. Your prompt is not resent and finished tool calls are not repeated. If the error is unclear or no other model is ready, OpenCode's normal retry continues.
- **A model fails repeatedly:** it is paused for a cooldown, then probed once. If that works, it is back.
- **Every model in the set is blocked as a task starts:** OpenCode's own model runs it, and the decision is recorded as a receipt with the reason. A task that fails to recover is saved and resumes when a model returns.
- **Every model in the set runs out of quota mid-task:** the task waits, and continues on whichever model resets first. The footer chip (and the Desktop composer pill) says when. Sending your own prompt or picking a model yourself ends the wait.
- **You cancel:** nothing is retried or switched.
- **Auth error or unknown model:** the model is marked unavailable and skipped.

An outage never moves work to another set, and there is no automatic capability ladder. If a set cannot do the work well, try another set with a pin or let the agent choose one for its next task; in OpenCode the orchestrator can retry a child with `nextChild`.

## Limits

- No borrowing between sets. If a set is exhausted, work waits or defers rather than using another set's models. To let a model serve two sets, add it to both.
- A task that moved to another set stays there for its unit. The next unit is routed again from scratch.
- The host exposes no per-episode tools/context demand to Adaptive, so compatibility is checked against model availability and catalog metadata; unsupported models are skipped with a receipt reason.
- Usage figures come from response headers and are best effort. Providers that use WebSockets don't expose them.
- OpenCode Desktop 2.6.4+ loads the native **OpenCode Adaptive** settings page, the composer waiting pill, the TUI-style footer chip in the composer toolbar and the `/adaptive` palette/slash flow from the plugin's `./gui-experimental` manifest. Desktop asks you to enable the plugin (it requests the `server-rpc` capability) the first time it discovers it; approve it in Settings → Plugins. On OpenCode 2.6.6 the browser web UI mounts the same settings page after you enable the plugin.
- **Web command:** in any web UI (including on mobile) type `/web-adaptive` in the composer for `status` or `help`. Change controls with:
  - `/web-adaptive global mode <off|observe|active>`
  - `/web-adaptive session mode <follow|off|observe|active>`
  - `/web-adaptive global pin <off|set <id>|model <provider/model[@variant]>>`
  - `/web-adaptive session pin <off|set <id>|model <provider/model[@variant]>>`
    Shortcuts `on|off|observe|active` also switch the global mode. Replies are posted one line per message and invalid arguments explain the usage without writing. It is a server command, listed in the web composer's slash menu.
- On the official **OpenCode mobile app** (iOS/Android) `/web-adaptive` posts a native mode form: the current mode is preselected and `off | observe | active` are tappable rows with a status summary. Picking one applies the global mode immediately and confirms in the session; hosts without forms fall back to the text reply.
- **Paired phone notifications:** when a session parks while every model in its set is out of quota or unavailable, the phone gets one notification saying why and when it resumes (e.g. _waiting · resumes 18:42_). It is cleared when the session resumes, when you take it over, or when you cancel the wait. No phone paired means no notification and no cost.
- **Legacy settings:** older saved settings migrate on read. Old quick/standard/advanced lists become `quick`/`standard`/`advanced` `Agent can choose` sets, old manual sets become `Pin only`, old single-resource pins become model pins, and old session route requests/parked routes become set pins. Previous receipt labels are kept as historical records.

## Troubleshooting

- **Nothing changes.** You are in `observe` mode. Switch to `active` in `/adaptive` → **Mode**.
- **A model is never picked.** Its provider must be connected in OpenCode, and it must be in the set being used.
- **Pinned set missing or empty.** Adaptive is waiting instead of remapping. Choose another pin or clear the pin; add a model to the pinned set to use it again.
- **Receipts show `park` on a new task.** Every model in its set was blocked when the task started, so it ran on OpenCode's own model. The receipt says why; check **Status** for cooldowns.
- **A model stays limited although its quota reset.** The provider did not report the reset yet. If you know better, `/adaptive` → **Diagnostics → Health** marks it healthy.
- **Why did it pick that model?** `/adaptive` → **Receipts**.
- **"Plugin failed" toast.** The plugin didn't load. Update it with `opencode plugin update`, or remove and add it again.

## Privacy

Nothing leaves your machine. No telemetry, no network calls of its own, no secrets in settings, receipts or logs. Receipts keep the newest 200 entries and are never added to prompts.
