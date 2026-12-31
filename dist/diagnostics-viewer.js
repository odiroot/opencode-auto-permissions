#!/usr/bin/env bun
// @bun

// src/diagnostics-viewer.ts
import { readFileSync, watchFile } from "fs";

// src/diagnostics.ts
import { mkdir, open, readFile, writeFile } from "fs/promises";
import { homedir } from "os";
import { dirname, join } from "path";
var MAX_RECORDS = 100;
var queues = new Map;
function defaultDiagnosticsPath() {
  const stateRoot = process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state");
  return join(stateRoot, "opencode", "auto-permissions", "decisions.jsonl");
}
function writeDiagnostic(path, record) {
  if (!path)
    return;
  const previous = queues.get(path) ?? Promise.resolve();
  const next = previous.then(() => appendBounded(path, record)).catch(() => {
    return;
  });
  queues.set(path, next);
  next.finally(() => {
    if (queues.get(path) === next)
      queues.delete(path);
  });
}
function failureCategory(error) {
  const message = describeError(error).message;
  if (/timed out/i.test(message))
    return "timeout";
  if (error instanceof DOMException && error.name === "AbortError")
    return "cancelled";
  if (/invalid decision|no structured output|invalid response/i.test(message))
    return "invalid_response";
  return "error";
}
function describeError(error) {
  const records = nestedRecords(error);
  const name = firstString(records, ["name"]) ?? (error instanceof Error ? error.name : "Error");
  const message = firstString(records, ["message", "detail", "reason", "error_description"]) ?? (typeof error === "string" ? error : "Unknown non-Error failure");
  const tag = firstString(records, ["_tag", "type"]);
  const code = firstScalar(records, ["code"]);
  const status = firstScalar(records, ["status", "statusCode"]);
  return {
    name: bounded(name),
    message: bounded(message),
    ...tag ? { tag: bounded(tag) } : {},
    ...code !== undefined ? { code } : {},
    ...status !== undefined ? { status } : {}
  };
}
function nestedRecords(value) {
  const records = [];
  let current = value;
  for (let depth = 0;depth < 4 && typeof current === "object" && current !== null; depth++) {
    const record = current;
    records.push(record);
    current = record.error ?? record.data ?? record.cause;
  }
  return records;
}
function firstString(records, keys) {
  for (const record of records) {
    for (const key of keys) {
      if (typeof record[key] === "string" && record[key])
        return record[key];
    }
  }
}
function firstScalar(records, keys) {
  for (const record of records) {
    for (const key of keys) {
      const value = record[key];
      if (typeof value === "string" || typeof value === "number")
        return value;
    }
  }
}
function bounded(value) {
  return value.slice(0, 500);
}
async function appendBounded(path, record) {
  await mkdir(dirname(path), { recursive: true });
  const line = JSON.stringify(record) + `
`;
  const existing = await readFile(path, "utf8").catch((error) => {
    if (error.code === "ENOENT")
      return "";
    throw error;
  });
  if (existing.split(`
`).filter(Boolean).length >= MAX_RECORDS * 2) {
    const records = existing.split(`
`).filter(Boolean);
    records.push(JSON.stringify(record));
    await writeFile(path, records.slice(-MAX_RECORDS).join(`
`) + `
`, { mode: 384 });
    return;
  }
  const handle = await open(path, "a");
  try {
    await handle.appendFile(line, "utf8");
  } finally {
    await handle.close();
  }
}

// src/diagnostics-viewer.ts
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function parseLogLines(text) {
  return text.split(/\r?\n/).filter((line) => line.trim()).map((raw) => {
    try {
      const parsed = JSON.parse(raw);
      return isRecord(parsed) ? { raw, record: parsed } : { raw };
    } catch {
      return { raw };
    }
  });
}
function sessionOf(record) {
  return typeof record.sessionID === "string" && record.sessionID ? record.sessionID : undefined;
}
function isTerminalEvent(event) {
  return event === "decision" || event === "failure" || event === "left_to_human" || event === "request_cancelled";
}
function groupEntries(lines) {
  const internal = [];
  const openByRequest = new Map;
  const eventOrder = new WeakMap;
  let order = 0;
  const pushOpen = (key, card) => {
    const open = openByRequest.get(key) ?? [];
    open.push(card);
    openByRequest.set(key, open);
  };
  const close = (card) => {
    const open = openByRequest.get(card.requestID);
    if (!open)
      return;
    const index = open.lastIndexOf(card);
    if (index >= 0)
      open.splice(index, 1);
  };
  const addCard = (record) => {
    const card = { requestID: record.requestID, events: [record] };
    internal.push({ kind: "card", card });
    return card;
  };
  for (const line of lines) {
    if (!line.record) {
      internal.push({ kind: "error", raw: line.raw });
      continue;
    }
    const record = line.record;
    eventOrder.set(record, order++);
    if (typeof record.requestID === "string" && record.requestID) {
      if (record.event === "request_received") {
        const card = addCard(record);
        pushOpen(card.requestID, card);
        continue;
      }
      const requestOpen = openByRequest.get(record.requestID);
      const card = requestOpen?.[requestOpen.length - 1];
      if (card) {
        card.events.push(record);
        if (isTerminalEvent(record.event))
          close(card);
        continue;
      }
      const orphan = addCard(record);
      if (!isTerminalEvent(record.event))
        pushOpen(orphan.requestID, orphan);
      continue;
    }
    if (typeof record.event === "string" && record.event.startsWith("model_")) {
      internal.push({ kind: "pending", record });
      continue;
    }
    internal.push({ kind: "event", record });
  }
  const cards = internal.filter((entry) => entry.kind === "card").map((entry) => entry.card);
  const windows = new Map;
  for (const card of cards) {
    const received = card.events.find((event) => event.event === "request_received");
    const terminal = [...card.events].reverse().find((event) => isTerminalEvent(event.event));
    const end = recordTime(terminal) ?? Number.POSITIVE_INFINITY;
    let start = recordTime(received);
    if (start === undefined && typeof terminal?.elapsedMs === "number" && Number.isFinite(end)) {
      start = end - terminal.elapsedMs;
    }
    if (start === undefined) {
      const times = card.events.map(recordTime).filter((time) => time !== undefined);
      start = times.length ? Math.min(...times) : Number.NEGATIVE_INFINITY;
    }
    windows.set(card, { start, end });
  }
  const entries = [];
  for (const entry of internal) {
    if (entry.kind !== "pending") {
      entries.push(entry);
      continue;
    }
    const record = entry.record;
    const time = recordTime(record);
    let best;
    if (time !== undefined) {
      const containing = cards.filter((card) => {
        const window = windows.get(card);
        return window.start <= time && time <= window.end;
      });
      if (record.event === "model_decision" || record.event === "model_failure") {
        const finished = containing.filter((card) => Number.isFinite(windows.get(card).end));
        best = finished.sort((left, right) => Math.abs(windows.get(left).end - time) - Math.abs(windows.get(right).end - time))[0] ?? containing.sort((left, right) => windows.get(right).start - windows.get(left).start)[0];
      } else if (record.event === "model_attempt") {
        best = containing.sort((left, right) => windows.get(right).start - windows.get(left).start)[0];
      }
    }
    if (best) {
      best.events.push(record);
      continue;
    }
    entries.push({ kind: "event", record });
  }
  for (const card of cards) {
    card.events.sort((left, right) => (eventOrder.get(left) ?? 0) - (eventOrder.get(right) ?? 0));
  }
  return entries;
}
function createPalette(enabled) {
  const paint = (code) => (text) => enabled ? `\x1B[${code}m${text}\x1B[0m` : text;
  return {
    bold: paint("1"),
    dim: paint("2"),
    green: paint("32"),
    red: paint("31"),
    yellow: paint("33"),
    cyan: paint("36")
  };
}
function formatTime(timestamp) {
  if (typeof timestamp !== "string")
    return "--:--:--";
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime()))
    return timestamp;
  const pad = (value) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
function shortSession(sessionID) {
  if (typeof sessionID !== "string" || !sessionID)
    return "";
  return sessionID.length > 12 ? `${sessionID.slice(0, 12)}\u2026` : sessionID;
}
function formatDuration(ms) {
  if (ms < 1000)
    return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}
function text(value) {
  return typeof value === "string" && value ? value : undefined;
}
function recordTime(record) {
  if (typeof record?.timestamp !== "string")
    return;
  const parsed = Date.parse(record.timestamp);
  return Number.isNaN(parsed) ? undefined : parsed;
}
function wrap(textValue, width) {
  const max = Math.max(20, width);
  const lines = [];
  let current = "";
  for (const word of textValue.split(/\s+/)) {
    if (!word)
      continue;
    if (!current) {
      current = word;
    } else if (current.length + 1 + word.length <= max) {
      current += ` ${word}`;
    } else {
      lines.push(current);
      current = word;
    }
    while (current.length > max) {
      lines.push(current.slice(0, max));
      current = current.slice(max);
    }
  }
  if (current)
    lines.push(current);
  return lines.length ? lines : [""];
}
function statusFor(card) {
  const decision = lastEvent(card, "decision");
  if (decision) {
    const kind = text(decision.decision) ?? "decision";
    const label = kind === "allow_session" ? "ALLOW SESSION" : kind.toUpperCase();
    const color = kind === "allow" || kind === "allow_session" ? "green" : kind === "deny" ? "red" : "yellow";
    const reasonCode = text(decision.reasonCode);
    return reasonCode ? { label, color, reasonCode } : { label, color };
  }
  const failure = lastEvent(card, "failure");
  if (failure)
    return { label: "REVIEW FAILED", color: "red" };
  if (lastEvent(card, "left_to_human"))
    return { label: "NEEDS YOU", color: "yellow" };
  if (lastEvent(card, "request_cancelled"))
    return { label: "CANCELLED", color: "yellow" };
  return { label: "PENDING", color: "yellow" };
}
function lastEvent(card, event) {
  for (let index = card.events.length - 1;index >= 0; index--) {
    if (card.events[index]?.event === event)
      return card.events[index];
  }
  return;
}
function attemptViews(card) {
  const attempts = [];
  for (const event of card.events) {
    if (event.event === "model_attempt") {
      const view = {
        attempt: String(event.attempt ?? attempts.length + 1),
        model: `${text(event.providerID) ?? "unknown"}/${text(event.modelID) ?? "unknown"}`
      };
      const variant = text(event.variant);
      if (variant)
        view.variant = variant;
      const time = recordTime(event);
      if (time !== undefined)
        view.start = time;
      attempts.push(view);
      continue;
    }
    if (event.event !== "model_decision" && event.event !== "model_failure")
      continue;
    const attempt = String(event.attempt ?? attempts.length);
    let target = [...attempts].reverse().find((item) => item.attempt === attempt && item.result === undefined);
    if (!target) {
      target = {
        attempt,
        model: `${text(event.providerID) ?? "unknown"}/${text(event.modelID) ?? "unknown"}`
      };
      const variant = text(event.variant);
      if (variant)
        target.variant = variant;
      attempts.push(target);
    }
    if (event.event === "model_decision") {
      target.result = text(event.decision) ?? "decision";
    } else {
      target.result = "failed";
      const category = text(event.failureCategory);
      const message = text(event.errorMessage);
      target.failure = [category, message].filter(Boolean).join(": ");
    }
    const time = recordTime(event);
    if (time !== undefined && target.start !== undefined)
      target.elapsedMs = time - target.start;
  }
  return attempts;
}
function renderCard(card, options, palette) {
  const { width } = options;
  const received = card.events.find((event) => event.event === "request_received");
  const decision = lastEvent(card, "decision");
  const failure = lastEvent(card, "failure");
  const leftToHuman = lastEvent(card, "left_to_human");
  const cancelled = lastEvent(card, "request_cancelled");
  const first = received ?? card.events[0];
  const sessionID = received?.sessionID ?? card.events.find((event) => sessionOf(event))?.sessionID;
  const elapsedMs = typeof decision?.elapsedMs === "number" ? decision.elapsedMs : typeof failure?.elapsedMs === "number" ? failure.elapsedMs : undefined;
  const action = text(received?.action) ?? "(unknown action)";
  const attempts = attemptViews(card);
  const protocol = text(received?.protocol);
  const headerParts = [
    formatTime(first?.timestamp),
    action,
    shortSession(sessionID),
    elapsedMs !== undefined ? formatDuration(elapsedMs) : "",
    protocol && protocol !== "v2" ? protocol : ""
  ].filter(Boolean);
  const lines = [palette.bold(`\u2500\u2500 ${headerParts.join("  ")} \u2500\u2500`)];
  const status = statusFor(card);
  const statusStyle = palette[status.color];
  lines.push(`  ${statusStyle(palette.bold(status.label))}${status.reasonCode ? `  ${palette.cyan(status.reasonCode)}` : ""}`);
  if (decision) {
    const reason = text(decision.reason);
    if (reason) {
      for (const line of wrap(`"${reason}"`, width - 6))
        lines.push(`    ${line}`);
    }
    const meta = [];
    const source = text(decision.source);
    if (source && (source !== "model" || attempts.length === 0))
      meta.push(`source ${source}`);
    const reply = text(decision.replyResult);
    if (reply)
      meta.push(`reply ${reply}`);
    const scope = text(decision.approvalScope);
    if (scope)
      meta.push(`scope ${scope}`);
    if (decision.shadow === true)
      meta.push("shadow");
    if (typeof received?.resourceCount === "number")
      meta.push(`${received.resourceCount} resource${received.resourceCount === 1 ? "" : "s"}`);
    if (meta.length)
      lines.push(`    ${palette.dim(meta.join(" \xB7 "))}`);
  } else if (failure) {
    const details = [
      text(failure.failureCategory),
      text(failure.errorName),
      text(failure.errorMessage)
    ].filter(Boolean).join(" \xB7 ");
    if (details) {
      for (const line of wrap(details, width - 6))
        lines.push(`    ${palette.red(line)}`);
    }
    lines.push(`    ${palette.dim("The permission request was blocked after the review failed.")}`);
  } else if (leftToHuman) {
    for (const line of wrap("Left for you to answer in the permission prompt.", width - 6))
      lines.push(`    ${line}`);
  } else if (cancelled) {
    lines.push(`    ${palette.dim("The permission request was resolved before review finished.")}`);
  }
  for (const attempt of attempts) {
    const model = attempt.variant ? `${attempt.model} (${attempt.variant})` : attempt.model;
    const duration = attempt.elapsedMs !== undefined ? formatDuration(attempt.elapsedMs) : "";
    const label = attempts.length > 1 ? `attempt ${attempt.attempt}` : "model";
    const status = attempt.result === "failed" ? `  ${palette.red("failed")}` : attempt.result === undefined ? `  ${palette.yellow("\u2026")}` : "";
    lines.push(`  ${palette.dim(label)}  ${model}${duration ? `  ${palette.dim(duration)}` : ""}${status}`);
    if (attempt.failure) {
      for (const line of wrap(attempt.failure, width - 10))
        lines.push(`      ${palette.red(line)}`);
    }
  }
  return lines;
}
function renderEvent(record, palette) {
  const event = text(record.event) ?? "event";
  const details = Object.entries(record).filter(([key, value]) => key !== "timestamp" && key !== "event" && (typeof value === "string" || typeof value === "number" || typeof value === "boolean")).map(([key, value]) => `${key}=${String(value)}`);
  const suffix = details.length ? `  ${details.join(" ")}` : "";
  return [palette.dim(`\u2500\u2500 ${formatTime(record.timestamp)}  ${event}${suffix}`)];
}
function renderEntry(entry, options, palette) {
  if (entry.kind === "card")
    return renderCard(entry.card, options, palette);
  if (entry.kind === "event")
    return renderEvent(entry.record, palette);
  return [palette.red(`!! invalid JSON: ${entry.raw}`)];
}
function isHiddenEntry(entry) {
  return entry.kind === "event" && entry.record.event === "plugin_started";
}
function renderEntries(entries, options) {
  const palette = createPalette(options.color);
  const lines = [];
  for (const entry of entries) {
    if (isHiddenEntry(entry))
      continue;
    lines.push(...renderEntry(entry, options, palette));
    lines.push("");
  }
  return lines;
}
function cardKey(card) {
  const terminal = [...card.events].reverse().find((event) => isTerminalEvent(event.event));
  if (!terminal)
    return;
  const first = card.events[0];
  return `card:${card.requestID}:${first?.timestamp ?? ""}:${terminal.event}:${terminal.timestamp ?? ""}`;
}
function entryKey(entry) {
  if (entry.kind === "card")
    return cardKey(entry.card);
  if (entry.kind === "event")
    return `event:${JSON.stringify(entry.record)}`;
  return `error:${entry.raw}`;
}
function collectNewLines(entries, seen, options) {
  const palette = createPalette(options.color);
  const lines = [];
  const nextSeen = new Set;
  const occurrences = new Map;
  const uniqueKey = (base) => {
    const count = occurrences.get(base) ?? 0;
    occurrences.set(base, count + 1);
    return `${base}#${count}`;
  };
  for (const entry of entries) {
    if (isHiddenEntry(entry))
      continue;
    const base = entryKey(entry);
    if (!base)
      continue;
    const key = uniqueKey(base);
    nextSeen.add(key);
    if (seen.has(key))
      continue;
    lines.push(...renderEntry(entry, options, palette));
    lines.push("");
  }
  return { lines, nextSeen };
}
function usage() {
  return `Usage: auto-permissions-diagnostics [path] [options]

Follow an Auto Permissions decisions.jsonl file and print each request with its
model attempts and final decision.

Options:
  --once        Print current entries and exit instead of following
  --no-color    Disable ANSI colors
  -h, --help    Show this help
`;
}
async function main() {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help")) {
    process.stdout.write(usage());
    return;
  }
  const once = args.includes("--once");
  const path = args.find((arg) => !arg.startsWith("-")) ?? defaultDiagnosticsPath();
  const color = !args.includes("--no-color") && !process.env.NO_COLOR && Boolean(process.stdout.isTTY || process.env.FORCE_COLOR);
  if (once) {
    let content;
    try {
      content = readFileSync(path, "utf8");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`Could not read diagnostics file ${path}: ${message}
`);
      process.exitCode = 1;
      return;
    }
    const entries = groupEntries(parseLogLines(content));
    if (entries.length === 0) {
      process.stdout.write(`No diagnostic records in ${path}
`);
      return;
    }
    const lines = renderEntries(entries, { width: process.stdout.columns ?? 100, color });
    process.stdout.write(`${lines.join(`
`).trimEnd()}
`);
    return;
  }
  let seen = new Set;
  let lastContent;
  let waiting = false;
  const update = () => {
    let content;
    try {
      content = readFileSync(path, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") {
        if (!waiting) {
          waiting = true;
          process.stdout.write(`Waiting for ${path}\u2026
`);
        }
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`Could not read diagnostics file ${path}: ${message}
`);
      return;
    }
    if (waiting)
      waiting = false;
    const cutoff = content.lastIndexOf(`
`);
    if (cutoff < 0)
      return;
    const stable = content.slice(0, cutoff + 1);
    if (!stable.trim() || stable === lastContent)
      return;
    lastContent = stable;
    const entries = groupEntries(parseLogLines(stable));
    const result = collectNewLines(entries, seen, {
      width: process.stdout.columns ?? 100,
      color
    });
    for (const key of result.nextSeen)
      seen.add(key);
    if (result.lines.length)
      process.stdout.write(`${result.lines.join(`
`)}
`);
  };
  update();
  watchFile(path, { interval: 300 }, update);
  await new Promise(() => {});
}
if (import.meta.main) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}
`);
    process.exitCode = 1;
  });
}
export {
  collectNewLines,
  groupEntries,
  parseLogLines,
  renderEntries
};
