# opencode-adaptive 1.8.1

A session switched to **off** now keeps the subagents it spawns off as well.

### Fixed

- A subagent whose creation and first turn reached the supervisor at the same
  time could still be routed and switched while its parent session was off.
  The parent link is now resolved before the effective mode is decided, and a
  report that arrives while that link is still being read waits for the read
  instead of falling back to the global mode. An off session stays fully
  inert — no model switch and no receipt — for itself and for everything it
  spawns.

### Tests

- A unit regression reproduces the racing reports that previously switched the
  child, and a real-host E2E has an off parent spawn a subagent through the
  host's own tool and asserts that no turn leaves the host's default model.
