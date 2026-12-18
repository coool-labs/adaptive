# opencode-adaptive 1.6.11

Subscription quota limits now fail over reliably, and duplicate plugin
instances no longer re-apply the same switch for one prompt. Both issues
showed up together in the same turn: when a subscription reported a recurring
window the classifier did not recognize, the resource stayed eligible and kept
being chosen; when the host loaded the plugin once per location, every
instance admitted the prompt and wrote its own switch.

### Fixed

- Subscription-limit errors with sized allowance windows — such as Claude's
  "You've hit your 5-hour limit", "7-day limit", or "monthly usage limit" —
  are classified as provider-wide quota exhaustion instead of unknown. A
  provider-declared ISO reset instant is still carried as the health window's
  deadline. Named windows (session, usage, hourly, daily, weekly, monthly) and
  arbitrary duration windows (<N>-hour/day/week/month) share one classifier
  rule, so other subscription windows do not need a hardcoded list.
- Duplicate plugin instances no longer admit and switch the same session once
  per loaded location. The host prompt hook now forwards the prompt's message
  id, the shared process ledger elects one instance to handle that prompt, and
  the winning admission is published so the other instances' event pumps skip
  re-routing the same unit. Units without a prompt hook (slash commands and
  shell runs) elect one routing instance at execution-started as well.
- A plugin instance that loses a duplicate prompt election drops any local
  continuation intent for that prompt, so the next fresh user prompt is not
  mistaken for a continuation.
- The shared process ledger shape version is bumped to `/7` so older plugin
  copies loaded beside this one do not share an incompatible ledger.

### Tests

- Classification coverage for the live 5-hour error, 7-day, 24-hour, monthly
  usage, and hourly subscription windows, plus the non-qualifying named-model
  forms that must stay model-scoped.
- Terminal recovery coverage: a 5-hour subscription limit quarantines the
  provider and continues the work on another provider without another user
  prompt.
- Duplicate-instance admission coverage across five plugin instances: one
  prompt hook switches and records once, the others skip event-pump routing
  (active and observe modes), and a unit with no prompt hook is routed once.
- Ledger coverage for prompt-message election, TTL expiry, unit routing
  election, and read-once prompt admission delivery.
