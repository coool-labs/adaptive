import type { ErrorEvidence, FailureCategory, FailureClassification, RetryAdvice } from "./types.js"

/**
 * Text fed to the textual last-resort layer is truncated to this bound before
 * matching, so adversarial or enormous error bodies cannot dominate
 * classification cost or smuggle patterns in late bytes (ADP-008).
 */
const TEXT_BOUND = 512

// A subscription window can be named ("session", "weekly") or sized
// ("5-hour", "7-day"): providers word their rolling or fixed allowance
// windows differently, so sized windows stay open-ended rather than listing
// one provider's current number.
const DURATION_WINDOW = String.raw`\b(?:[a-z]+|\d+)[ -](?:second|minute|hour|day|week|month)s?`
const QUOTA_WINDOW = String.raw`(?:session|usage|message|plan|hourly|daily|weekly|monthly|${DURATION_WINDOW})`
const QUOTA_LIMIT = String.raw`(?:free[ _-]+)?${QUOTA_WINDOW}(?:[ _-]+(?:usage|request|message))?[ _-]?limit`

// These messages describe the subscription's shared allowance or balance,
// unlike a generic quota error or a named model-family limit (ADP-007).
const SHARED_QUOTA_PATTERN = new RegExp(
  String.raw`\byou['’]ve hit your ${QUOTA_LIMIT}(?=\s*(?:$|[·.,;(:]|resets?\b))|\b(?:out of credits|insufficient credits|credit balance|no credits (?:remaining|left))\b`,
  "i",
)

// A 429 whose message says the quota itself is spent ("You exceeded your
// current quota, please check your plan and billing details") is quota
// exhaustion: a burst-sized window would re-admit it every half minute. The
// status stays the definitive evidence; text only picks the window. Messages
// that also speak of rate limits keep the short window — Gemini words its
// per-minute 429s as "exceeded your current quota" and links its rate-limit
// docs.
const RATE_LIMIT_TEXT = /rate[ _-]?limit|per min/i

/**
 * Retry/failover policy per category (ADP-010, ADP-011).
 *
 * - Infrastructure failures (rate limiting, quota, outage, overload, timeout)
 *   are failover-eligible: horizontal recovery within the tier is exactly
 *   their remedy.
 * - Permanent configuration failures (auth, invalid model, content policy)
 *   and context overflow never retry and never failover: retrying the same
 *   request cannot help and switching resources would reproduce the failure.
 * - User cancellation is final: no retry, no failover (ADP-010).
 * - Unknown failures defer to OpenCode's native handling.
 */
const CATEGORY_POLICY: Readonly<
  Record<FailureCategory, { retryable: boolean; failoverEligible: boolean }>
> = {
  rate_limited: { retryable: true, failoverEligible: true },
  quota_exhausted: { retryable: false, failoverEligible: true },
  outage: { retryable: true, failoverEligible: true },
  overload: { retryable: true, failoverEligible: true },
  timeout: { retryable: true, failoverEligible: true },
  auth_failure: { retryable: false, failoverEligible: false },
  invalid_model: { retryable: false, failoverEligible: false },
  context_overflow: { retryable: false, failoverEligible: false },
  content_policy: { retryable: false, failoverEligible: false },
  user_cancelled: { retryable: false, failoverEligible: false },
  unknown: { retryable: false, failoverEligible: false },
}

/**
 * Error tags from the documented @opencode/protocol vocabulary that map
 * directly to a failure category, plus the host-local tags Adaptive must
 * attribute. Tags absent here (`ProviderRequestError`, `UnknownError`,
 * anything unrecognized) are structured but not category-specific: they never
 * guess, and classification falls through to the refining layers.
 */
const STRUCTURED_TYPES = new Map<string, FailureCategory>([
  ["UnauthorizedError", "auth_failure"],
  ["ForbiddenError", "auth_failure"],
  ["ModelNotFoundError", "invalid_model"],
  ["UnsupportedModelError", "invalid_model"],
  ["ServiceUnavailableError", "outage"],
  // The host failed to resolve a route to the model before any provider call
  // (its catalog could not reach the provider). That is an availability fault
  // of this model in this host, not proof the model no longer exists: degrade
  // it and let the breaker bound retries. `invalid_model` would quarantine it
  // with no expiry even after the host's catalog recovers, and capability
  // escalation is never the remedy for an infrastructure failure.
  ["provider.no-route", "outage"],
])

/**
 * Bounded textual patterns, last resort only (ADP-008). Ordered most
 * specific first; the first match wins. These encode provider error-message
 * conventions documented by the research phase, not a general-purpose
 * keyword classifier.
 */
const TEXTUAL_PATTERNS: readonly {
  readonly category: FailureCategory
  readonly pattern: RegExp
}[] = [
  {
    category: "context_overflow",
    pattern:
      /context (length|window)|maximum context|input length exceeds|prompt is too long|too many (input )?tokens|exceeds the maximum/i,
  },
  {
    // Subscription limits ("You've hit your session/usage limit") are quota
    // exhaustion with a provider-side reset window. The window comes from
    // whichever evidence states it: an absolute instant in the text (parsed
    // without a clock, see `declaredResetInstant`), a retry delay, or the
    // health layer's bounded default.
    // Sibling fallback plugins' issue trackers document the real-world
    // phrasings that missed curated whitelists (oh-my-openagent #2393/#5815,
    // lichter's 429 lesson): snake-cased limits, "usage exceeded" without
    // "limit", credit exhaustion without "balance" (OpenAI's "You have no
    // credits remaining"). Qualifiers stay required
    // so "token limit reached" (context overflow) never matches quota.
    category: "quota_exhausted",
    pattern: new RegExp(
      String.raw`\bquota\b|credit balance|${QUOTA_LIMIT}|usage exceeded|out of credits|insufficient credits|no credits (?:remaining|left)`,
      "i",
    ),
  },
  { category: "rate_limited", pattern: /rate ?limit/i },
  { category: "timeout", pattern: /\btimeout\b|timed? ?out|deadline exceeded|etimedout/i },
  {
    category: "auth_failure",
    pattern:
      /unauthorized|invalid (api|access) key|api key (expired|invalid)|authenticat(e|ion)|permission denied/i,
  },
  {
    category: "invalid_model",
    pattern: /model.{0,30}(does not exist|not found)|invalid model|unknown model|no such model/i,
  },
  {
    // OpenAI-compatible finish reasons arrive snake-cased ("Provider
    // finish_reason: content_filter" in pi-ai).
    category: "content_policy",
    pattern:
      /content[ _](management[ _])?(policy|filter)|safety system|violates?.{0,32}policy|flagged as/i,
  },
  { category: "overload", pattern: /overloaded|over capacity|high demand/i },
  { category: "user_cancelled", pattern: /cancel+(l)?ed|aborted by (the )?user|user abort/i },
]

/**
 * A provider-declared absolute reset instant, e.g. "Resets at
 * 2026-11-23T16:00:00.000Z". Matching and parsing ISO-8601 needs no clock, so
 * this stays a pure textual read; the health layer clamps the instant against
 * its injected clock (a past deadline must not clear the block on the spot).
 * Localized prose forms ("resets 5pm (Europe/Budapest)") are deliberately not
 * interpreted — they need a timezone database and a clock.
 */
const RESET_AT_PATTERN =
  /\bresets?\s+(?:at\s+)?(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))/i

function declaredResetInstant(text: string | undefined): number | undefined {
  if (text === undefined) {
    return undefined
  }
  const match = RESET_AT_PATTERN.exec(text.slice(0, TEXT_BOUND))
  const instant = match?.[1]
  if (instant === undefined) {
    return undefined
  }
  const parsed = Date.parse(instant)
  return Number.isNaN(parsed) ? undefined : parsed
}

function isHttpStatus(status: number | undefined): status is number {
  return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599
}

/**
 * Upper bound on a provider-claimed retry delay. `Retry-After` and structured
 * retry metadata are untrusted provider data: a hostile or misconfigured
 * value ("999999999" seconds) must not convert one response into a
 * near-permanent resource blacklist. The host's own retry scheduling waits
 * out the raw header verbatim — this bound only concerns the health window
 * the supervisor derives from the classification (ADP-011 boundedness).
 */
const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000

function boundedRetryAfterMs(retryAfterMs: number | undefined): number | undefined {
  if (retryAfterMs === undefined) {
    return undefined
  }
  return Math.min(retryAfterMs, MAX_RETRY_AFTER_MS)
}

function isNonNegativeInteger(value: number | undefined): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
}

function lowercasedHeaders(
  headers: Readonly<Record<string, string>> | undefined,
): ReadonlyMap<string, string> {
  const lowered = new Map<string, string>()
  if (headers === undefined) {
    return lowered
  }
  for (const [name, value] of Object.entries(headers)) {
    lowered.set(name.toLowerCase(), value)
  }
  return lowered
}

/**
 * Parses a `Retry-After` header into milliseconds. Only the integer-seconds
 * form is accepted: the HTTP-date form requires a clock, which the classifier
 * deliberately does not have (reset-time handling belongs to the capacity
 * boundary, T-05/T-15).
 */
function retryAfterHeaderMs(headers: ReadonlyMap<string, string>): number | undefined {
  const raw = headers.get("retry-after")
  if (raw === undefined || !/^\d+$/.test(raw)) {
    return undefined
  }
  return Number(raw) * 1000
}

/**
 * Standard rate-limit headers (case-insensitive `x-ratelimit-remaining*`).
 * All-zero remaining capacity indicates a fixed-window quota exhaustion
 * rather than a short burst limit.
 */
function fixedWindowExhausted(headers: ReadonlyMap<string, string>): boolean {
  let sawRemaining = false
  for (const [name, value] of headers) {
    if (name.startsWith("x-ratelimit-remaining")) {
      sawRemaining = true
      if (value !== "0") {
        return false
      }
    }
  }
  return sawRemaining
}

function retryAdvice(
  category: FailureCategory,
  retryAfterMs: number | undefined,
  retryAt: number | undefined,
): RetryAdvice {
  const policy = CATEGORY_POLICY[category]
  const bounded = boundedRetryAfterMs(retryAfterMs)
  return {
    retryable: policy.retryable,
    ...(bounded !== undefined ? { retryAfterMs: bounded } : {}),
    ...(retryAt !== undefined ? { retryAt } : {}),
  }
}

function classification(
  category: FailureCategory,
  layer: FailureClassification["layer"],
  definitive: boolean,
  retryAfterMs: number | undefined,
  quotaScope?: "provider",
  resetAt?: number,
): FailureClassification {
  const policy = CATEGORY_POLICY[category]
  // Only availability categories describe a resource reset; an instant in a
  // timeout or outage message must not extend a health window nothing set.
  const retryAt =
    resetAt !== undefined && (category === "quota_exhausted" || category === "rate_limited")
      ? resetAt
      : undefined
  return {
    category,
    layer,
    definitive,
    retry: retryAdvice(category, retryAfterMs, retryAt),
    failoverEligible: policy.failoverEligible,
    ...(quotaScope !== undefined ? { quotaScope } : {}),
  }
}

/**
 * Classifies an HTTP status. 429 consults the standard rate-limit headers in
 * the same step: status plus documented standard headers are one HTTP
 * semantics layer, and the quota refinement is more specific evidence than a
 * bare 429, so it cannot weaken the ADP-008 precedence.
 */
function classifyStatus(
  status: number,
  headers: ReadonlyMap<string, string>,
): FailureCategory | undefined {
  if (status === 429) {
    return fixedWindowExhausted(headers) ? "quota_exhausted" : "rate_limited"
  }
  if (status === 401 || status === 403) {
    return "auth_failure"
  }
  if (status === 402) {
    return "quota_exhausted"
  }
  if (status === 408) {
    return "timeout"
  }
  if (status === 413) {
    return "context_overflow"
  }
  if (status === 502 || status === 503 || status === 504) {
    return "outage"
  }
  return undefined
}

function classifyText(text: string): FailureCategory | undefined {
  const bounded = text.length > TEXT_BOUND ? text.slice(0, TEXT_BOUND) : text
  for (const { category, pattern } of TEXTUAL_PATTERNS) {
    if (pattern.test(bounded)) {
      return category
    }
  }
  return undefined
}

/**
 * Total classification of layered failure evidence. Never throws and always
 * returns a category: any evidence shape outside the documented vocabularies
 * classifies as `unknown` via the `none` layer, deferring to OpenCode's
 * native failure handling (ADP-009, ADP-012).
 */
export function classifyFailure(evidence: ErrorEvidence): FailureClassification {
  // A provider-declared reset instant is evidence-level, not category-level:
  // parse it once here and attach it wherever the winning category is an
  // availability failure (the factory filters the rest out).
  const resetAt = declaredResetInstant(evidence.text)
  const finish = (
    category: FailureCategory,
    layer: FailureClassification["layer"],
    definitive: boolean,
    retryAfterMs: number | undefined,
    quotaScope?: "provider",
  ): FailureClassification =>
    classification(category, layer, definitive, retryAfterMs, quotaScope, resetAt)

  // Layer 0: interruption evidence. Interruptions are host decisions, not
  // provider failures; a user cancellation is final (ADP-010).
  if (evidence.interrupted === "user") {
    return finish("user_cancelled", "interruption", true, undefined)
  }
  if (evidence.interrupted !== undefined) {
    return finish("unknown", "interruption", true, undefined)
  }

  // Layer 1: structured OpenCode metadata.
  const structured = evidence.structured
  const structuredRetryAfterMs = isNonNegativeInteger(structured?.retryAfterMs)
    ? structured.retryAfterMs
    : undefined
  if (structured !== undefined) {
    const mapped = STRUCTURED_TYPES.get(structured.type)
    if (mapped !== undefined) {
      return finish(mapped, "structured", true, structuredRetryAfterMs)
    }
    // Unmapped tag: fall through so HTTP semantics can refine the category.
  }

  // Layer 2: HTTP status (+ standard headers for the 429 refinement).
  const headers = lowercasedHeaders(evidence.headers)
  if (isHttpStatus(evidence.status)) {
    const category = classifyStatus(evidence.status, headers)
    if (category !== undefined) {
      const retryAfterMs = structuredRetryAfterMs ?? retryAfterHeaderMs(headers)
      // Payment Required is the account's balance, not one model's limit:
      // every model behind the provider ID (a gateway such as OpenRouter or
      // Ofox) bills the same account, so a sibling model cannot help.
      if (evidence.status === 402) {
        return finish(category, "status", true, retryAfterMs, "provider")
      }
      if (category === "rate_limited" && evidence.text !== undefined) {
        const bounded = evidence.text.slice(0, TEXT_BOUND)
        if (classifyText(bounded) === "quota_exhausted" && !RATE_LIMIT_TEXT.test(bounded)) {
          const quotaScope = SHARED_QUOTA_PATTERN.test(bounded) ? "provider" : undefined
          return finish("quota_exhausted", "status", true, retryAfterMs, quotaScope)
        }
      }
      return finish(category, "status", true, retryAfterMs)
    }
  }

  // Layer 3: standard headers alone (Retry-After without a decisive status).
  const headerRetryAfterMs = retryAfterHeaderMs(headers)
  if (headerRetryAfterMs !== undefined) {
    return finish("rate_limited", "headers", false, headerRetryAfterMs)
  }

  // Layer 4: documented provider-specific metadata, normalized by our own
  // adapters after validation (T-15).
  if (evidence.providerMetadata?.quotaExhausted === true) {
    return finish("quota_exhausted", "provider-metadata", true, undefined)
  }
  if (evidence.providerMetadata?.overloaded === true) {
    return finish("overload", "provider-metadata", true, structuredRetryAfterMs)
  }
  if (evidence.providerMetadata?.credentialsExpired === true) {
    return finish("auth_failure", "provider-metadata", true, undefined)
  }

  // Layer 5: bounded textual classification, always non-definitive.
  const text = evidence.text
  if (text !== undefined) {
    const category = classifyText(text)
    if (category !== undefined) {
      const quotaScope =
        category === "quota_exhausted" && SHARED_QUOTA_PATTERN.test(text.slice(0, TEXT_BOUND))
          ? "provider"
          : undefined
      return finish(category, "textual", false, structuredRetryAfterMs, quotaScope)
    }
  }

  return finish("unknown", "none", false, undefined)
}
