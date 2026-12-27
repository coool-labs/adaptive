# opencode-adaptive 1.9.0

Adaptive now works from the official OpenCode mobile apps: `/web-adaptive`
answers with a native mode picker instead of a wall of text, and a phone that is
paired to your computer tells you when a session parks and when it starts again.

### Added

- **Native mode picker.** `/web-adaptive` posts one `mode` form — `off`,
  `observe` and `active` as tappable rows, the current mode preselected, and the
  mode plus resource summary as the header. The mobile apps and the web UI
  render it as a request dock above the composer; picking a row and sending it
  applies the mode through the same settings patch as every other surface and
  confirms in the session. The form carries metadata, so a reply to an agent's
  own question can never be mistaken for a mode switch.
- **Park and resume notifications.** A parked session finishes no turn, so the
  host's own "session finished" push never fires and the phone just looks
  stalled. Adaptive now sends one notification per parked session — _waiting ·
  resumes 18:42_ — and clears it when the session resumes, when you take it
  over, or when you cancel the wait. The note is keyed by session, so a re-park
  replaces it rather than stacking, and a clear never overtakes the send it
  belongs to.

Both surfaces are feature-detected, because the plugin's supported floor
predates both host domains. A host without forms keeps the text status; a
computer with no paired phone loses only the notification. Neither is
load-bearing: a failed notification or a failed form post never blocks parking,
resuming, takeover, cancellation or the text command.

### Tests

- Unit coverage for the form shape and fallbacks (host without forms, failed
  post, unreadable status), mode application and confirmation, foreign and
  expired forms, and non-mode answers.
- Unit coverage for the push adapter (label, attention, unknown resume time,
  per-session ordering, clear after a failed send) and for every settlement
  path in the supervisor: park, resume, takeover, cancellation, budget
  exhaustion, and a failed resume that parks again.
- A real-host web E2E posts the picker in a browser, selects a row, sends the
  form and asserts the server's mode changed.
