# @coool/opencode-adaptive

[![npm version](https://img.shields.io/npm/v/@coool/opencode-adaptive)](https://www.npmjs.com/package/@coool/opencode-adaptive)
[![npm downloads](https://img.shields.io/npm/dt/@coool/opencode-adaptive)](https://www.npmjs.com/package/@coool/opencode-adaptive)

Automatic model fallback and routing for [OpenCode](https://opencode.ai).

You list your models in order of preference. Adaptive runs each task on the first one that works. When a model hits a quota, rate limit or outage, work moves to the next one. When the preferred model is back, it is used again.

It is set up entirely from the `/adaptive` menu in OpenCode. There are no config files to edit and no model IDs to type.

## What you can do with it

**Use subscriptions first, pay-as-you-go second.** Put your subscription models at the top of the list and an API provider such as OpenRouter at the bottom. You get the most out of what you already pay for. The API only takes over when the subscriptions are out of quota, and the subscriptions are used again as soon as they reset.

**Use cheap models for small work.** Keep separate lists for quick, standard and advanced work. Typo fixes don't need your strongest model.

**Leave long runs unattended.** If a model fails mid-task, work continues on the next ready model in the tier, and the preferred model is used again at the next task — finished tool calls are not repeated, even across an OpenCode restart. A `/goal` run is a series of tasks, so it carries on by itself.

## Features

- **Menu setup.** Models, order and mode are set in `/adaptive` with model search. No config files.
- **Tiers.** Quick, standard and advanced work each get their own list, and a failure stays inside the tier the work needs. The agent can ask for a tier for its next task with the `adaptive_tier` tool; only your own pick pins a tier or model. Routing follows fixed rules, not a prompt the model may or may not obey.
- **Model sets.** Make a named, ordered list of models (for example "Opus only") in **Models** and pick it for a session. A set is used only where you choose it: it never enters the automatic ladder, never escalates, and never borrows another set's models. If every model in it is out of quota, the work parks and resumes on that set when quota resets.
- **Quota awareness.** It reads usage from provider response headers. When a subscription is nearly used up (about 10% left), new tasks go to the next ready model in the tier, and it is used again after the reset time when the provider reports one.
- **Recovery that survives a restart.** If work is interrupted and cannot continue right away because no model in its tier is ready, it is saved and resumes by itself when the first one returns (for example when a quota resets), without a new prompt and without repeating finished tool calls — even after an OpenCode restart. Meanwhile the footer shows `Adaptive · waiting · resumes 18:42`.
- **Dry run.** In `observe` mode it records what it would have done, with the reason, before it changes anything. A session can have its own mode.
- **Manual controls.** Mark a model healthy after a cooldown you know has passed, and resume or cancel parked work from the session itself — no prompt resend, no repeated tool calls.
- **Doctor.** One report (`/adaptive` → **Doctor**) flags empty tiers, models that have gone missing or lost tool support, limited resources and parked work, with what to do next.
- **Escalation on evidence only.** An outage never sends work to a more expensive tier. Moving up needs a context overflow, a policy rejection, or an explicit request from the agent.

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
2. Open **Models**, pick a tier, and choose **Add model…**. Search for a model and select it. Repeat, best first. If the tier a task needs is empty, OpenCode's own model runs it. **New model set…** creates a named list you can give one session instead.
3. Open **Mode** and choose `active`.

New installs start in `observe` mode: Adaptive records what it would do but changes nothing. Look at **Receipts** to check its decisions, then switch to `active`.

| Mode      | What happens                                                           |
| --------- | ---------------------------------------------------------------------- |
| `off`     | Nothing.                                                               |
| `observe` | Decisions are recorded, not applied. This is the default.              |
| `active`  | Decisions are applied. A task changes model only when its model fails. |

Any session can override the global mode: open `/adaptive` inside the session and choose **This session…**.

To reorder or remove a model, select it in the tier list. **Status** shows each model's state, including subscription usage (`used 72%, resets 18:42`) when the provider reports it.

Everything lives in the `/adaptive` menu:

| Entry            | Purpose                                                                         |
| ---------------- | ------------------------------------------------------------------------------- |
| **Status**       | Tiers, resource health, capacity evidence.                                      |
| **Models**       | Edit ordered tier membership and your named model sets.                         |
| **Mode**         | `off`, `observe` or `active`, globally or for this session.                     |
| **This session** | This session's route: the automatic ladder, a tier, or one of your model sets.  |
| **Pin**          | Pin one model.                                                                  |
| **Receipts**     | Every routing decision, with the reason.                                        |
| **Health**       | Mark a model healthy again after a cooldown or quota reset.                     |
| **Parked work**  | Resume this session's parked work now (bypasses the give-up budget), or cancel. |
| **Doctor**       | Check tiers, model availability, tool support, health, and parked work.         |

## Tiers

A tier is an ordered list of models. The order is your policy, and Adaptive never changes it.

- **Quick** for small, mechanical work.
- **Standard** for everything else. This is the default.
- **Advanced** for hard work.

A model can be in more than one tier.

### Model sets

A model set is a named, ordered list of models that you pick for a session. Unlike tiers it never runs automatically: the only way onto a set is **/adaptive → This session →** that set. It is useful when a task must stay on one vendor or one model family.

- A set never escalates and never falls back into a tier. If its models cannot take the work, the session defers to OpenCode's own choice or parks.
- If every model in the set is out of quota, the work parks and resumes on that same set when the first quota resets.
- Deleting a set while work waits on it holds that work instead of rerouting it. Restore the set (or pick another route for the session) to let it continue.
- Model health, capacity and Doctor work the same for sets as for tiers.

The tier for a task is the first of these that applies:

1. A pinned model (`/adaptive` → **Pin**).
2. A route request for the session: you set it inside a session with `/adaptive` → **This session**, choosing a tier or one of your model sets. It stays until you clear it.
3. The agent declaring a tier for its next task with the `adaptive_tier` tool. That request applies to one admission and is then spent; it never pins the session.
4. A per-agent tier from the `agentTiers` setting (RPC only).
5. `standard`.

Background requests such as titles and summaries are observed but not routed separately in v1 — they keep OpenCode's own model.

No language model or keyword matching is involved. A model is skipped if it is unknown or can't fit the context, and the receipt says why. Adaptive only uses models you added.

## When a model fails

- **Rate limit, quota, timeout, outage:** if the error is clear-cut and another model in the same tier is ready, the task switches to it and carries on from the current session. Your prompt is not resent and finished tool calls are not repeated. If the error is unclear or no other model is ready, OpenCode's normal retry continues.
- **A model fails repeatedly:** it is paused for a cooldown, then tried once. If that works, it is back.
- **Every model in the tier is blocked as a task starts:** OpenCode's own model runs it, and the decision is recorded as a receipt with the reason. A task that fails to recover is saved and resumes when a model returns.
- **Every model in the tier runs out of quota mid-task:** the task waits, and continues on whichever model resets first. The footer chip (and the Desktop composer pill) says when. Sending your own prompt or picking a model yourself ends the wait.
- **You cancel:** nothing is retried or switched.
- **Auth error or unknown model:** the model is marked unavailable and skipped.

An outage never moves work to a stronger tier. Work only moves up on real evidence: a context overflow, a content-policy rejection, or the agent calling `adaptive_escalate` with a reason and evidence. This happens at most twice per task.

## Limits

- No borrowing between tiers. If a tier is exhausted, the task runs on OpenCode's own model rather than another tier's models. To let a model serve two tiers, add it to both.
- A task that moved up a tier stays there. The next task is routed again from scratch.
- Usage figures come from response headers and are best effort. Providers that use WebSockets don't expose them.
- OpenCode Desktop 2.6.4+ loads the native **OpenCode Adaptive** settings page, the composer waiting pill, the TUI-style footer chip in the composer toolbar and the `/adaptive` palette/slash flow from the plugin's `./gui-experimental` manifest. Desktop asks you to enable the plugin (it requests the `server-rpc` capability) the first time it discovers it; approve it in Settings → Plugins. On OpenCode 2.6.6 the browser web UI mounts the same settings page after you enable the plugin; in any web UI (including on mobile) you can also type `/web-adaptive` in the composer to get the mode picker, or `/web-adaptive on`, `off`, `observe`, `active` to switch the mode directly. It is a server command, which the web app lists in its composer's slash menu.
- On the official **OpenCode mobile app** (iOS/Android) `/web-adaptive` answers with a native form instead of a wall of text: the current mode is preselected and `off | observe | active` are tappable rows, with the resource summary underneath (e.g. _3 resources_). Picking one applies it immediately and confirms in the session. Nothing extra to install — the app renders server forms on its own; hosts without forms still get the text reply.
- **Paired phone notifications:** when a session parks while every model in its tier is out of quota or unavailable, the phone gets one notification saying why and when it resumes (e.g. _waiting · resumes 18:42_). It is cleared when the session resumes, when you take it over, or when you cancel the wait. No phone paired means no notification and no cost.

## Troubleshooting

- **Nothing changes.** You are in `observe` mode. Switch to `active` in `/adaptive` → **Mode**.
- **A model is never picked.** Its provider must be connected in OpenCode.
- **Receipts show `park` on a new task.** Every model in its tier was blocked when the task started, so it ran on OpenCode's own model. The receipt says why; check `/adaptive` → **Status** for cooldowns.
- **A model stays limited although its quota reset.** The provider did not report the reset yet. If you know better, `/adaptive` → **Health** marks it healthy.
- **Why did it pick that model?** `/adaptive` → **Receipts**.
- **"Plugin failed" toast.** The plugin didn't load. Update it with `opencode plugin update`, or remove and add it again.

## Privacy

Nothing leaves your machine. No telemetry, no network calls of its own, no secrets in settings, receipts or logs. Receipts keep the newest 200 entries and are never added to prompts.
