#!/usr/bin/env bun
import { readFileSync, watchFile } from "node:fs"
import { defaultDiagnosticsPath } from "./diagnostics.ts"

export interface LogRecord {
  timestamp?: string
  event?: string
  requestID?: string
  sessionID?: string
  [key: string]: unknown
}

export interface LogLine {
  raw: string
  record?: LogRecord
}

export interface Card {
  requestID: string
  events: LogRecord[]
}

export type Entry =
  | { kind: "card"; card: Card }
  | { kind: "event"; record: LogRecord }
  | { kind: "error"; raw: string }

export interface RenderOptions {
  width: number
  color: boolean
}

type Paint = (text: string) => string

interface Palette {
  bold: Paint
  dim: Paint
  green: Paint
  red: Paint
  yellow: Paint
  cyan: Paint
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function parseLogLines(text: string): LogLine[] {
  return text
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((raw) => {
      try {
        const parsed: unknown = JSON.parse(raw)
        return isRecord(parsed) ? { raw, record: parsed as LogRecord } : { raw }
      } catch {
        return { raw }
      }
    })
}

function sessionOf(record: LogRecord): string | undefined {
  return typeof record.sessionID === "string" && record.sessionID ? record.sessionID : undefined
}

function isTerminalEvent(event: string | undefined): boolean {
  return event === "decision" || event === "failure" || event === "left_to_human" || event === "request_cancelled"
}

type PendingModelEntry = { kind: "pending"; record: LogRecord }
type InternalEntry = Entry | PendingModelEntry

export function groupEntries(lines: LogLine[]): Entry[] {
  const internal: InternalEntry[] = []
  const openByRequest = new Map<string, Card[]>()
  const eventOrder = new WeakMap<LogRecord, number>()
  let order = 0
  const pushOpen = (key: string, card: Card) => {
    const open = openByRequest.get(key) ?? []
    open.push(card)
    openByRequest.set(key, open)
  }
  const close = (card: Card) => {
    const open = openByRequest.get(card.requestID)
    if (!open) return
    const index = open.lastIndexOf(card)
    if (index >= 0) open.splice(index, 1)
  }
  const addCard = (record: LogRecord): Card => {
    const card: Card = { requestID: record.requestID as string, events: [record] }
    internal.push({ kind: "card", card })
    return card
  }

  for (const line of lines) {
    if (!line.record) {
      internal.push({ kind: "error", raw: line.raw })
      continue
    }
    const record = line.record
    eventOrder.set(record, order++)
    if (typeof record.requestID === "string" && record.requestID) {
      if (record.event === "request_received") {
        // V2 evaluate request IDs repeat for the same session/action, so each
        // request_received starts a fresh card instead of merging old ones.
        const card = addCard(record)
        pushOpen(card.requestID, card)
        continue
      }
      const requestOpen = openByRequest.get(record.requestID)
      const card = requestOpen?.[requestOpen.length - 1]
      if (card) {
        card.events.push(record)
        if (isTerminalEvent(record.event)) close(card)
        continue
      }
      const orphan = addCard(record)
      if (!isTerminalEvent(record.event)) pushOpen(orphan.requestID, orphan)
      continue
    }
    if (typeof record.event === "string" && record.event.startsWith("model_")) {
      internal.push({ kind: "pending", record })
      continue
    }
    internal.push({ kind: "event", record })
  }

  // Model events carry the root session rather than the requesting session
  // and can interleave across concurrent reviews, so assign them by time
  // window instead of session or scan order.
  const cards = internal
    .filter((entry): entry is { kind: "card"; card: Card } => entry.kind === "card")
    .map((entry) => entry.card)
  const windows = new Map<Card, { start: number; end: number }>()
  for (const card of cards) {
    const received = card.events.find((event) => event.event === "request_received")
    const terminal = [...card.events].reverse().find((event) => isTerminalEvent(event.event))
    const end = recordTime(terminal) ?? Number.POSITIVE_INFINITY
    let start = recordTime(received)
    if (start === undefined && typeof terminal?.elapsedMs === "number" && Number.isFinite(end)) {
      start = end - terminal.elapsedMs
    }
    if (start === undefined) {
      const times = card.events.map(recordTime).filter((time): time is number => time !== undefined)
      start = times.length ? Math.min(...times) : Number.NEGATIVE_INFINITY
    }
    windows.set(card, { start, end })
  }

  const entries: Entry[] = []
  for (const entry of internal) {
    if (entry.kind !== "pending") {
      entries.push(entry)
      continue
    }
    const record = entry.record
    const time = recordTime(record)
    let best: Card | undefined
    if (time !== undefined) {
      const containing = cards.filter((card) => {
        const window = windows.get(card)!
        return window.start <= time && time <= window.end
      })
      if (record.event === "model_decision" || record.event === "model_failure") {
        const finished = containing.filter((card) => Number.isFinite(windows.get(card)!.end))
        best = finished.sort((left, right) =>
          Math.abs(windows.get(left)!.end - time) - Math.abs(windows.get(right)!.end - time),
        )[0] ?? containing.sort((left, right) =>
          windows.get(right)!.start - windows.get(left)!.start,
        )[0]
      } else if (record.event === "model_attempt") {
        best = containing.sort((left, right) =>
          windows.get(right)!.start - windows.get(left)!.start,
        )[0]
      }
    }
    if (best) {
      best.events.push(record)
      continue
    }
    entries.push({ kind: "event", record })
  }
  for (const card of cards) {
    card.events.sort((left, right) => (eventOrder.get(left) ?? 0) - (eventOrder.get(right) ?? 0))
  }
  return entries
}

function createPalette(enabled: boolean): Palette {
  const paint = (code: string): Paint => (text) => enabled ? `\x1b[${code}m${text}\x1b[0m` : text
  return {
    bold: paint("1"),
    dim: paint("2"),
    green: paint("32"),
    red: paint("31"),
    yellow: paint("33"),
    cyan: paint("36"),
  }
}

function formatTime(timestamp: unknown): string {
  if (typeof timestamp !== "string") return "--:--:--"
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return timestamp
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function shortSession(sessionID: unknown): string {
  if (typeof sessionID !== "string" || !sessionID) return ""
  return sessionID.length > 12 ? `${sessionID.slice(0, 12)}…` : sessionID
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined
}

function recordTime(record: LogRecord | undefined): number | undefined {
  if (typeof record?.timestamp !== "string") return undefined
  const parsed = Date.parse(record.timestamp)
  return Number.isNaN(parsed) ? undefined : parsed
}

function wrap(textValue: string, width: number): string[] {
  const max = Math.max(20, width)
  const lines: string[] = []
  let current = ""
  for (const word of textValue.split(/\s+/)) {
    if (!word) continue
    if (!current) {
      current = word
    } else if (current.length + 1 + word.length <= max) {
      current += ` ${word}`
    } else {
      lines.push(current)
      current = word
    }
    while (current.length > max) {
      lines.push(current.slice(0, max))
      current = current.slice(max)
    }
  }
  if (current) lines.push(current)
  return lines.length ? lines : [""]
}

function statusFor(card: Card): { label: string; color: keyof Palette; reasonCode?: string } {
  const decision = lastEvent(card, "decision")
  if (decision) {
    const kind = text(decision.decision) ?? "decision"
    const label = kind === "allow_session" ? "ALLOW SESSION" : kind.toUpperCase()
    const color = kind === "allow" || kind === "allow_session" ? "green" : kind === "deny" ? "red" : "yellow"
    const reasonCode = text(decision.reasonCode)
    return reasonCode ? { label, color, reasonCode } : { label, color }
  }
  const failure = lastEvent(card, "failure")
  if (failure) return { label: "REVIEW FAILED", color: "red" }
  if (lastEvent(card, "left_to_human")) return { label: "NEEDS YOU", color: "yellow" }
  if (lastEvent(card, "request_cancelled")) return { label: "CANCELLED", color: "yellow" }
  return { label: "PENDING", color: "yellow" }
}

function lastEvent(card: Card, event: string): LogRecord | undefined {
  for (let index = card.events.length - 1; index >= 0; index--) {
    if (card.events[index]?.event === event) return card.events[index]
  }
  return undefined
}

interface AttemptView {
  attempt: string
  model: string
  variant?: string
  start?: number
  result?: string
  elapsedMs?: number
  failure?: string
}

function attemptViews(card: Card): AttemptView[] {
  const attempts: AttemptView[] = []
  for (const event of card.events) {
    if (event.event === "model_attempt") {
      const view: AttemptView = {
        attempt: String(event.attempt ?? attempts.length + 1),
        model: `${text(event.providerID) ?? "unknown"}/${text(event.modelID) ?? "unknown"}`,
      }
      const variant = text(event.variant)
      if (variant) view.variant = variant
      const time = recordTime(event)
      if (time !== undefined) view.start = time
      attempts.push(view)
      continue
    }
    if (event.event !== "model_decision" && event.event !== "model_failure") continue
    const attempt = String(event.attempt ?? attempts.length)
    let target = [...attempts].reverse().find((item) => item.attempt === attempt && item.result === undefined)
    if (!target) {
      target = {
        attempt,
        model: `${text(event.providerID) ?? "unknown"}/${text(event.modelID) ?? "unknown"}`,
      }
      const variant = text(event.variant)
      if (variant) target.variant = variant
      attempts.push(target)
    }
    if (event.event === "model_decision") {
      target.result = text(event.decision) ?? "decision"
    } else {
      target.result = "failed"
      const category = text(event.failureCategory)
      const message = text(event.errorMessage)
      target.failure = [category, message].filter(Boolean).join(": ")
    }
    const time = recordTime(event)
    if (time !== undefined && target.start !== undefined) target.elapsedMs = time - target.start
  }
  return attempts
}

function renderCard(card: Card, options: RenderOptions, palette: Palette): string[] {
  const { width } = options
  const received = card.events.find((event) => event.event === "request_received")
  const decision = lastEvent(card, "decision")
  const failure = lastEvent(card, "failure")
  const leftToHuman = lastEvent(card, "left_to_human")
  const cancelled = lastEvent(card, "request_cancelled")
  const first = received ?? card.events[0]
  const sessionID = received?.sessionID ?? card.events.find((event) => sessionOf(event))?.sessionID
  const elapsedMs = typeof decision?.elapsedMs === "number"
    ? decision.elapsedMs
    : typeof failure?.elapsedMs === "number"
      ? failure.elapsedMs
      : undefined
  const action = text(received?.action) ?? "(unknown action)"
  const attempts = attemptViews(card)
  const protocol = text(received?.protocol)
  const headerParts = [
    formatTime(first?.timestamp),
    action,
    shortSession(sessionID),
    elapsedMs !== undefined ? formatDuration(elapsedMs) : "",
    protocol && protocol !== "v2" ? protocol : "",
  ].filter(Boolean)
  const lines: string[] = [palette.bold(`── ${headerParts.join("  ")} ──`)]

  const status = statusFor(card)
  const statusStyle = palette[status.color]
  lines.push(`  ${statusStyle(palette.bold(status.label))}${status.reasonCode ? `  ${palette.cyan(status.reasonCode)}` : ""}`)

  if (decision) {
    const reason = text(decision.reason)
    if (reason) {
      for (const line of wrap(`"${reason}"`, width - 6)) lines.push(`    ${line}`)
    }
    const meta: string[] = []
    const source = text(decision.source)
    if (source && (source !== "model" || attempts.length === 0)) meta.push(`source ${source}`)
    const reply = text(decision.replyResult)
    if (reply) meta.push(`reply ${reply}`)
    const scope = text(decision.approvalScope)
    if (scope) meta.push(`scope ${scope}`)
    if (decision.shadow === true) meta.push("shadow")
    if (typeof received?.resourceCount === "number") meta.push(`${received.resourceCount} resource${received.resourceCount === 1 ? "" : "s"}`)
    if (meta.length) lines.push(`    ${palette.dim(meta.join(" · "))}`)
  } else if (failure) {
    const details = [
      text(failure.failureCategory),
      text(failure.errorName),
      text(failure.errorMessage),
    ].filter(Boolean).join(" · ")
    if (details) {
      for (const line of wrap(details, width - 6)) lines.push(`    ${palette.red(line)}`)
    }
    lines.push(`    ${palette.dim("The permission request was blocked after the review failed.")}`)
  } else if (leftToHuman) {
    for (const line of wrap("Left for you to answer in the permission prompt.", width - 6)) lines.push(`    ${line}`)
  } else if (cancelled) {
    lines.push(`    ${palette.dim("The permission request was resolved before review finished.")}`)
  }

  for (const attempt of attempts) {
    const model = attempt.variant ? `${attempt.model} (${attempt.variant})` : attempt.model
    const duration = attempt.elapsedMs !== undefined ? formatDuration(attempt.elapsedMs) : ""
    const label = attempts.length > 1 ? `attempt ${attempt.attempt}` : "model"
    const status = attempt.result === "failed"
      ? `  ${palette.red("failed")}`
      : attempt.result === undefined
        ? `  ${palette.yellow("…")}`
        : ""
    lines.push(`  ${palette.dim(label)}  ${model}${duration ? `  ${palette.dim(duration)}` : ""}${status}`)
    if (attempt.failure) {
      for (const line of wrap(attempt.failure, width - 10)) lines.push(`      ${palette.red(line)}`)
    }
  }
  return lines
}

function renderEvent(record: LogRecord, palette: Palette): string[] {
  const event = text(record.event) ?? "event"
  const details = Object.entries(record)
    .filter(([key, value]) => key !== "timestamp" && key !== "event" && (typeof value === "string" || typeof value === "number" || typeof value === "boolean"))
    .map(([key, value]) => `${key}=${String(value)}`)
  const suffix = details.length ? `  ${details.join(" ")}` : ""
  return [palette.dim(`── ${formatTime(record.timestamp)}  ${event}${suffix}`)]
}

function renderEntry(entry: Entry, options: RenderOptions, palette: Palette): string[] {
  if (entry.kind === "card") return renderCard(entry.card, options, palette)
  if (entry.kind === "event") return renderEvent(entry.record, palette)
  return [palette.red(`!! invalid JSON: ${entry.raw}`)]
}

function isHiddenEntry(entry: Entry): boolean {
  return entry.kind === "event" && entry.record.event === "plugin_started"
}

export function renderEntries(entries: Entry[], options: RenderOptions): string[] {
  const palette = createPalette(options.color)
  const lines: string[] = []
  for (const entry of entries) {
    if (isHiddenEntry(entry)) continue
    lines.push(...renderEntry(entry, options, palette))
    lines.push("")
  }
  return lines
}

function cardKey(card: Card): string | undefined {
  const terminal = [...card.events].reverse().find((event) => isTerminalEvent(event.event))
  if (!terminal) return undefined
  const first = card.events[0]
  return `card:${card.requestID}:${first?.timestamp ?? ""}:${terminal.event}:${terminal.timestamp ?? ""}`
}

function entryKey(entry: Entry): string | undefined {
  if (entry.kind === "card") return cardKey(entry.card)
  if (entry.kind === "event") return `event:${JSON.stringify(entry.record)}`
  return `error:${entry.raw}`
}

export interface NewLines {
  lines: string[]
  nextSeen: Set<string>
}

export function collectNewLines(entries: Entry[], seen: ReadonlySet<string>, options: RenderOptions): NewLines {
  const palette = createPalette(options.color)
  const lines: string[] = []
  const nextSeen = new Set<string>()
  const occurrences = new Map<string, number>()
  const uniqueKey = (base: string): string => {
    const count = occurrences.get(base) ?? 0
    occurrences.set(base, count + 1)
    return `${base}#${count}`
  }
  for (const entry of entries) {
    if (isHiddenEntry(entry)) continue
    const base = entryKey(entry)
    if (!base) continue // Pending requests are printed once they finish.
    const key = uniqueKey(base)
    nextSeen.add(key)
    if (seen.has(key)) continue
    lines.push(...renderEntry(entry, options, palette))
    lines.push("")
  }
  return { lines, nextSeen }
}

function usage(): string {
  return `Usage: auto-permissions-diagnostics [path] [options]

Follow an Auto Permissions decisions.jsonl file and print each request with its
model attempts and final decision.

Options:
  --once        Print current entries and exit instead of following
  --no-color    Disable ANSI colors
  -h, --help    Show this help
`
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  if (args.includes("-h") || args.includes("--help")) {
    process.stdout.write(usage())
    return
  }
  const once = args.includes("--once")
  const path = args.find((arg) => !arg.startsWith("-")) ?? defaultDiagnosticsPath()
  const color = !args.includes("--no-color") && !process.env.NO_COLOR && Boolean(process.stdout.isTTY || process.env.FORCE_COLOR)

  if (once) {
    let content: string
    try {
      content = readFileSync(path, "utf8")
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      process.stderr.write(`Could not read diagnostics file ${path}: ${message}\n`)
      process.exitCode = 1
      return
    }
    const entries = groupEntries(parseLogLines(content))
    if (entries.length === 0) {
      process.stdout.write(`No diagnostic records in ${path}\n`)
      return
    }
    const lines = renderEntries(entries, { width: process.stdout.columns ?? 100, color })
    process.stdout.write(`${lines.join("\n").trimEnd()}\n`)
    return
  }

  let seen = new Set<string>()
  let lastContent: string | undefined
  let waiting = false
  const update = () => {
    let content: string
    try {
      content = readFileSync(path, "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        if (!waiting) {
          waiting = true
          process.stdout.write(`Waiting for ${path}…\n`)
        }
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      process.stderr.write(`Could not read diagnostics file ${path}: ${message}\n`)
      return
    }
    if (waiting) waiting = false
    // Ignore a partial trailing line until the writer finishes it.
    const cutoff = content.lastIndexOf("\n")
    if (cutoff < 0) return
    const stable = content.slice(0, cutoff + 1)
    if (!stable.trim() || stable === lastContent) return
    lastContent = stable
    const entries = groupEntries(parseLogLines(stable))
    const result = collectNewLines(entries, seen, {
      width: process.stdout.columns ?? 100,
      color,
    })
    for (const key of result.nextSeen) seen.add(key)
    if (result.lines.length) process.stdout.write(`${result.lines.join("\n")}\n`)
  }

  update()
  watchFile(path, { interval: 300 }, update)
  await new Promise(() => {})
}

if (import.meta.main) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}
