# opencode-adaptive 1.6.10

An agent can still declare the tier of the task it is starting, but the
declaration no longer pins the session. `adaptive_tier` used to persist a
sticky per-session request that outlived the turn: during a long autonomous run
it could hold a session on advanced until someone cleared it, and clearing a
model pin in the UI did not undo it. The declaration now applies to exactly the
next admission and is then spent.

### Fixed

- The agent's `adaptive_tier` request is one-shot and kept in memory only: it
  steers the session's next new-unit admission, then disappears. It is never
  written to the tier-request store, so a restart drops it and it cannot act as
  a pin.
- A pinned model, your own sticky tier request (`/adaptive` → **Tier**), and a
  manual model pick still win: an agent declaration never overrides them.
- Taking the session over, changing its mode, or the session ending clears any
  pending agent declaration.

### Tests

- One-shot coverage: the declaration routes exactly one admission, the next
  admission follows the routing ladder again, and a restart drops it.
- Precedence coverage: a user tier request and a manual model pick outrank the
  agent's declaration, and a live session keeps a pending declaration while a
  dead session's is swept.
