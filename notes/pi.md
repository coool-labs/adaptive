# pi-adaptive 1.8.1

Pi now carries the same version number as the OpenCode plugin, so one release
train covers both. Routing is unchanged: this is the 1.0.5 work — which never
reached the registry — republished under the shared number.

### Changed

- Settings are now version 2 and share OpenCode's schema: they carry named model
  sets and route requests, and parked/receipt records use a `route` (tier or
  set) reference. Older payloads migrate on read. Pi still routes per tier only:
  it reads and validates model sets so a shared file is never rejected or
  corrupted, but it refuses to write them, and its session Tier control stays
  tier-only.

### Fixed

- An agent's `adaptive_tier` declaration now applies once, to the prompt that
  starts the next task, and is then spent; it is no longer read as a sticky
  session request. Only the user's session Tier (or a pinned virtual model) sets
  a standing tier, so the agent can ask for a tier but cannot pin one.
