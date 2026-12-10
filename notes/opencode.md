# opencode-adaptive 1.6.7

Goals and their subagents now come back on their own after the host restarts,
after the host's own goal hook fails, and after a failure whose report never
reached Adaptive. The long stall this fixes was a full host disk: the host
could not publish execution events and Adaptive could not persist receipts or
parked work, so nothing existed to retry.

### Fixed

- A goal the host paused over a machine-written reason is resumed even when no
  execution report arrives: server restart (`The server restarted while the
goal was active`), a throwing goal hook (`The goal stopped after an error`),
  and a reviewer reply outside its verdict grammar (`The goal reviewer gave no
usable verdict`). A bounded watch checks quiet top-level sessions every five
  minutes and resumes those goals, so a lost event or a plugin reload no longer
  leaves the orchestrator and its subagents idle until someone checks.
- The watch never overrides human decisions: user pauses, user stops, round
  limits, oversized reviewer requests and "not making progress" pauses stay
  paused. Each goal spends at most three automatic resumes, refilling one per
  thirty quiet minutes.
- Parked work still owns the wake timer; the goal watch only runs when nothing
  is parked, defers to the instance that hears the host, and skips sessions
  with an active unit, a pending recovery, or recent activity.

### Tests

- Goal-watch coverage for machine pauses, deliberate pauses, quiet-window and
  mode filtering, budget exhaustion and refill, parked suppression, live
  instance deferral, disposal, and fail-open reads and resumes.
- Core tests for the extended pause policy and the resume budget.
