import { describe, expect, it } from "vitest"
import { credentialsExpired } from "../../../src/adapters/opencode/credentials.js"

describe("credentialsExpired", () => {
  it.each([
    "Failed to authenticate: OAuth session expired and could not be refreshed",
    "Error: Failed to authenticate: OAuth session expired and could not be refreshed",
    "FAILED TO AUTHENTICATE",
    "The OAuth token has expired",
    "OAuth session for claude-agent expired",
    "Credential refresh failed: the token could not be refreshed",
  ])("recognizes the provider's expired-credential wording %j", (message) => {
    expect(credentialsExpired(message)).toBe(true)
  })

  it.each([
    "",
    "Unauthorized",
    "Invalid API key provided",
    "You've hit your session limit",
    "Request timed out",
    "Rate limit exceeded. Please try again later.",
    "The OAuth redirect URL is invalid",
  ])("leaves unrelated or ambiguous text %j to the classifier", (message) => {
    expect(credentialsExpired(message)).toBe(false)
  })

  it("only reads the bounded head of a message", () => {
    expect(credentialsExpired(`${"x".repeat(512)} Failed to authenticate`)).toBe(false)
    expect(credentialsExpired(`${"x".repeat(400)} Failed to authenticate`)).toBe(true)
  })
})
