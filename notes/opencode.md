# opencode-adaptive 1.6.8

A background compaction failure no longer quarantines the model the session was
routed to. After the host's compaction hit the OpenAI quota, Adaptive blamed the
models it had routed to next, marked DeepSeek and GLM exhausted in turn, and
parked an advanced tier whose models had never been called. The failure now
lands on the compaction model, so the session keeps a provider that still has
quota and recovers on its own.

### Fixed

- A failed auxiliary request is attributed to the model that actually ran it,
  not to the session's routed unit model. The host reports a background
  compaction failure as the session's execution failure without naming a
  model; Adaptive reads the model from the `model.request` hook's `compaction`
  request instead.
- HTTP-response and retry-hook evidence follows the same attribution, so a
  compaction rate limit quarantines only the compaction model. Primary-request
  failures still quarantine and fail over the routed unit as before.

### Tests

- Compaction-attribution coverage: a compaction failing on another model
  leaves the routed model healthy and the session on its provider, repeated
  rounds never park the tier, primary failures still switch, and a 429 on the
  compaction request marks only that model rate-limited.
