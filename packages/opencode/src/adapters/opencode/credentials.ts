/**
 * Hosts report a provider whose OAuth session lapsed as a status-less error
 * ("Failed to authenticate: OAuth session expired and could not be
 * refreshed"), so no structured tag or HTTP status carries it. The phrases
 * are deliberately narrow: this evidence is definitive and quarantines the
 * resource, which a stray "unauthorized" in free text must never do.
 */
const CREDENTIAL_EXPIRY =
  /\bfailed to authenticate\b|\boauth (?:session|token)\b.{0,40}\bexpired\b|\bcould not be refreshed\b/i

/** Bounded like the classifier's text layer, so a hostile message stays cheap. */
const MESSAGE_BOUND = 512

export function credentialsExpired(message: string): boolean {
  return CREDENTIAL_EXPIRY.test(message.slice(0, MESSAGE_BOUND))
}
