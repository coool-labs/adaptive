# opencode-adaptive 1.6.9

Waiting for quota no longer spins the CPU. When every model was out of quota
and the next resumed model could not be routed by the host, Adaptive
re-prompted the session about once per second — park, resume, fail, idle,
resume — until its 96-attempt budget ran out, with every plugin instance
rewriting receipts and health on each pass. Waiting now stays quiet: a resume
that fails backs off before the next attempt, and a model the host cannot
route stops being re-admitted.

### Fixed

- An idle sweep respects the backoff of a resume that just failed. The host
  reports idle for the failed turn immediately after the prompt rejects, and
  the idle sweep used to re-prompt the re-parked record at once. Idle now waits
  out the same exponential backoff the wake timer uses; the first resume after
  a park is still immediate.
- The host's `provider.no-route` failure is classified as an outage of the
  model that could not be routed, so that model degrades and counts toward
  its breaker instead of staying healthy and being selected again. It remains
  an availability fault: horizontal failover, never capability escalation, and
  the breaker admits the model again once the host's catalog recovers.

### Tests

- Idle-after-failed-resume coverage: the idle arriving after a rejected
  continuation prompts nothing until the backoff elapses, then resumes once.
- No-route coverage: the classification maps to a definitive outage, and a
  session whose models keep failing to route trips both breakers and parks
  instead of re-admitting a model the host cannot route.
