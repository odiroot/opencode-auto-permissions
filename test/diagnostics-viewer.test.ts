import { describe, expect, test } from "bun:test"
import {
  collectNewLines,
  groupEntries,
  parseLogLines,
  renderEntries,
  type Card,
} from "../src/diagnostics-viewer.ts"

const sample = [
  JSON.stringify({ timestamp: "2026-12-31T10:50:52.199Z", event: "plugin_started" }),
  JSON.stringify({
    timestamp: "2026-12-31T10:54:51.272Z",
    event: "request_received",
    requestID: "evaluate:ses_one:shell",
    sessionID: "ses_one",
    protocol: "v2",
    action: "shell",
    resourceCount: 1,
  }),
  JSON.stringify({
    sessionID: "ses_one",
    providerID: "opencode",
    modelID: "muse-ember-1.1-free",
    variant: "medium",
    attempt: 1,
    timestamp: "2026-12-31T10:54:51.276Z",
    event: "model_attempt",
  }),
  JSON.stringify({
    sessionID: "ses_one",
    providerID: "opencode",
    modelID: "muse-ember-1.1-free",
    variant: "medium",
    attempt: 1,
    timestamp: "2026-12-31T10:54:52.776Z",
    event: "model_decision",
    decision: "allow",
  }),
  JSON.stringify({
    timestamp: "2026-12-31T10:54:52.776Z",
    event: "decision",
    requestID: "evaluate:ses_one:shell",
    sessionID: "ses_one",
    protocol: "v2",
    action: "shell",
    resourceCount: 1,
    elapsedMs: 1504,
    source: "model",
    decision: "allow",
    reasonCode: "ordinary_inspection",
    reason: "Counting bytes is a harmless inspection.",
    shadow: false,
    replyResult: "hook",
    approvalScope: "once",
  }),
  JSON.stringify({
    timestamp: "2026-12-31T10:55:00.000Z",
    event: "request_received",
    requestID: "evaluate:ses_two:shell",
    sessionID: "ses_two",
    protocol: "v2",
    action: "shell",
    resourceCount: 1,
  }),
  JSON.stringify({
    timestamp: "2026-12-31T10:55:00.100Z",
    event: "failure",
    requestID: "evaluate:ses_two:shell",
    sessionID: "ses_two",
    protocol: "v2",
    action: "shell",
    elapsedMs: 100,
    failureCategory: "timeout",
    errorMessage: "Permission review timed out",
  }),
  "not json",
].join("\n")

const options = { width: 100, color: false }

describe("diagnostics viewer", () => {
  test("groups request events with their model attempts and keeps stray events", () => {
    const entries = groupEntries(parseLogLines(sample))
    expect(entries.map((entry) => entry.kind)).toEqual(["event", "card", "card", "error"])
    const first = entries[1]
    expect(first?.kind === "card" ? first.card.events.map((event) => event.event) : []).toEqual([
      "request_received",
      "model_attempt",
      "model_decision",
      "decision",
    ])
    const second = entries[2]
    expect(second?.kind === "card" ? second.card.events.map((event) => event.event) : []).toEqual([
      "request_received",
      "failure",
    ])
  })

  test("starts a fresh card when a request ID is reused", () => {
    const lines = parseLogLines([
      JSON.stringify({ timestamp: "2026-12-31T10:00:00.000Z", event: "request_received", requestID: "evaluate:ses:shell", sessionID: "ses", action: "shell" }),
      JSON.stringify({ timestamp: "2026-12-31T10:00:01.000Z", event: "decision", requestID: "evaluate:ses:shell", decision: "allow", reasonCode: "one" }),
      JSON.stringify({ timestamp: "2026-12-31T10:00:02.000Z", event: "request_received", requestID: "evaluate:ses:shell", sessionID: "ses", action: "shell" }),
      JSON.stringify({ timestamp: "2026-12-31T10:00:03.000Z", event: "decision", requestID: "evaluate:ses:shell", decision: "deny", reasonCode: "two" }),
    ].join("\n"))
    const entries = groupEntries(lines)
    expect(entries.map((entry) => entry.kind)).toEqual(["card", "card"])
    const cards = entries.filter((entry): entry is { kind: "card"; card: Card } => entry.kind === "card")
    expect(cards[0]?.card.events.map((event) => event.event)).toEqual(["request_received", "decision"])
    expect(cards[1]?.card.events.map((event) => event.event)).toEqual(["request_received", "decision"])
    expect(cards[0]?.card.events[1]?.decision).toBe("allow")
    expect(cards[1]?.card.events[1]?.decision).toBe("deny")
  })

  test("assigns interleaved model events by time even when the session differs", () => {
    const lines = parseLogLines([
      JSON.stringify({ timestamp: "2026-12-31T10:00:00.000Z", event: "request_received", requestID: "A", sessionID: "child_a", action: "shell", resourceCount: 2 }),
      JSON.stringify({ timestamp: "2026-12-31T10:00:00.870Z", event: "request_received", requestID: "B", sessionID: "child_b", action: "shell", resourceCount: 2 }),
      JSON.stringify({ timestamp: "2026-12-31T10:00:00.021Z", event: "model_attempt", sessionID: "root", providerID: "p", modelID: "m", attempt: 1 }),
      JSON.stringify({ timestamp: "2026-12-31T10:00:00.900Z", event: "model_attempt", sessionID: "root", providerID: "p", modelID: "m", attempt: 1 }),
      JSON.stringify({ timestamp: "2026-12-31T10:00:01.097Z", event: "model_decision", sessionID: "root", providerID: "p", modelID: "m", attempt: 1, decision: "allow" }),
      JSON.stringify({ timestamp: "2026-12-31T10:00:01.097Z", event: "decision", requestID: "A", sessionID: "child_a", action: "shell", elapsedMs: 1097, decision: "allow", reasonCode: "a" }),
      JSON.stringify({ timestamp: "2026-12-31T10:00:02.345Z", event: "model_decision", sessionID: "root", providerID: "p", modelID: "m", attempt: 1, decision: "deny" }),
      JSON.stringify({ timestamp: "2026-12-31T10:00:02.345Z", event: "decision", requestID: "B", sessionID: "child_b", action: "shell", elapsedMs: 1475, decision: "deny", reasonCode: "b" }),
    ].join("\n"))
    const cards = groupEntries(lines).filter((entry): entry is { kind: "card"; card: Card } => entry.kind === "card")
    expect(cards).toHaveLength(2)
    expect(cards[0]?.card.events.map((event) => `${event.event}:${event.decision ?? ""}`)).toEqual([
      "request_received:",
      "model_attempt:",
      "model_decision:allow",
      "decision:allow",
    ])
    expect(cards[1]?.card.events.map((event) => `${event.event}:${event.decision ?? ""}`)).toEqual([
      "request_received:",
      "model_attempt:",
      "model_decision:deny",
      "decision:deny",
    ])
  })

  test("renders request cards with decision, reason, model attempt and timing", () => {
    const rendered = renderEntries(groupEntries(parseLogLines(sample)), options).join("\n")
    expect(rendered).not.toContain("plugin_started")
    expect(rendered).toContain("shell")
    expect(rendered).toContain("ALLOW")
    expect(rendered).toContain("ordinary_inspection")
    expect(rendered).toContain("Counting bytes is a harmless inspection.")
    expect(rendered).toContain("reply hook · scope once · 1 resource")
    expect(rendered).not.toContain("source model")
    expect(rendered).toContain("model  opencode/muse-ember-1.1-free (medium)  1.5s")
    expect(rendered).not.toContain("→ allow")
    expect(rendered).toContain("REVIEW FAILED")
    expect(rendered).toContain("timeout · Permission review timed out")
    expect(rendered).toContain("invalid JSON: not json")
  })

  test("follow printing waits for a finished request and does not repeat it", () => {
    const records = sample.split("\n")
    const pending = groupEntries(parseLogLines([
      records[0]!,
      records[1]!,
      records[2]!,
      records[3]!,
    ].join("\n")))
    const first = collectNewLines(pending, new Set(), options)
    expect(first.lines).toEqual([])

    const finished = groupEntries(parseLogLines(records.slice(0, 5).join("\n")))
    const second = collectNewLines(finished, first.nextSeen, options)
    expect(second.lines.join("\n")).toContain("ALLOW")
    expect(second.lines.join("\n")).not.toContain("plugin_started")

    const repeat = collectNewLines(finished, second.nextSeen, options)
    expect(repeat.lines).toEqual([])

    const more = groupEntries(parseLogLines([
      ...records.slice(0, 5),
      records[5]!,
    ].join("\n")))
    const third = collectNewLines(more, second.nextSeen, options)
    expect(third.lines).toEqual([])
  })
})
