import { open, realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, resolve } from "node:path"
import type { InspectedScript } from "./types.ts"

export const MAX_SCRIPT_FILES = 3

export interface ScriptLimits {
  maxChars: number
  maxFiles: number
}

export interface ScriptReference {
  path: string
  unresolved?: true
  written?: true
}

interface Token {
  text: string
  kind: "word" | "separator" | "input" | "output"
}

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"])
const INTERPRETERS = /^(?:python[\d.]*|node|bun|deno|ruby|perl|php|osascript|swift|Rscript)$/
const WRAPPERS = new Set(["env", "time", "nohup", "nice", "command", "exec", "sudo", "stdbuf", "caffeinate"])
// Where the system's own programs live: a wrapper named by such a path is still that wrapper.
const SYSTEM_PROGRAM = /^\/(?:bin|sbin|usr\/(?:bin|sbin)|opt\/homebrew\/(?:bin|Cellar))\//
// Flags after which the program is on the command line or is a module, so there is no file to read.
const SHELL_INLINE_FLAGS = /^(?:-[a-zA-Z]*c[a-zA-Z]*|-)$/
const INTERPRETER_INLINE_FLAGS = /^(?:-[a-zA-Z]*[ce]|-m|-|--eval|--print)$/
const VALUE_FLAGS = new Set(["--with", "--python", "-p", "--project", "--directory", "--env-file", "-W", "-X", "-r"])
const WRAPPER_VALUE_FLAGS = new Map<string, Set<string>>([
  ["env", new Set(["-u", "--unset", "-C", "--chdir", "-P", "-S", "--split-string"])],
  ["sudo", new Set(["-u", "--user", "-g", "--group", "-C", "--close-from", "-D", "--chdir", "-h", "--host", "-p", "--prompt", "-r", "-t", "-U"])],
  ["nice", new Set(["-n", "--adjustment"])],
  ["stdbuf", new Set(["-i", "--input", "-o", "--output", "-e", "--error"])],
  ["caffeinate", new Set(["-t", "-w"])],
  ["exec", new Set(["-a"])],
  ["timeout", new Set(["-k", "--kill-after", "-s", "--signal"])],
  ["gtimeout", new Set(["-k", "--kill-after", "-s", "--signal"])],
])
const CHDIR_FLAGS = new Map<string, Set<string>>([
  ["env", new Set(["-C", "--chdir"])],
  ["sudo", new Set(["-D", "--chdir"])],
])
const SCRIPT_EXTENSION = /\.(?:sh|bash|zsh|py|rb|pl|js|mjs|cjs|ts|command|scpt|swift|php|r)$/i
const SENSITIVE_PATH =
  /(?:^|\/)(?:\.ssh|\.aws|\.gnupg|Keychains)(?:\/|$)|\.env(?:\.[\w-]+)?$|api-info|credential|secret|token|\.netrc$|\.pem$|\.key$|(?:^|\/)id_[a-z0-9_]+$/i
const SECRET_ASSIGNMENT =
  /((?:api[_-]?key|token|secret|passw(?:or)?d|authorization)[\w-]*["']?\s*[:=]\s*)(["']?)(?:bearer\s+)?[^\s"'$()]{6,}\2/gi

/** Lists the local files a shell command would execute. One level only: imports are not followed. */
export function findScriptReferences(command: string, cwd: string, home = homedir()): ScriptReference[] {
  const found: ScriptReference[] = []
  const variables = new Map<string, string>([["HOME", home], ["PWD", cwd]])
  const written = new Set<string>()
  let directory = cwd
  // Set by `env -C` and `sudo -D`, which move only the command they run.
  let wrapperDirectory: string | undefined

  const expand = (value: string): string =>
    value
      .replace(/^~(?=\/|$)/, home)
      .replace(/\$\{?(\w+)\}?/g, (match, name: string) => variables.get(name) ?? match)

  const locate = (value: string, base = wrapperDirectory ?? directory) =>
    isAbsolute(value) ? resolve(value) : resolve(base, value)

  const noteWrites = (segment: Token[], program: string | undefined, args: string[]) => {
    // The outer shell opens redirections, so a wrapper's directory does not apply to them.
    for (const token of segment) if (token.kind === "output") written.add(locate(expand(token.text), directory))
    const targets: string[] = []
    const name = program ? program.slice(program.lastIndexOf("/") + 1) : undefined
    if (name) {
      // A shell's own `-o` names an option, but the same flag after its script belongs to the script.
      const own = SHELLS.has(name) ? skipFlags(args, true).slice(1) : args
      own.forEach((word, index) => {
        if (/^(?:-o|-O|--output)$/.test(word) && own[index + 1]) targets.push(own[index + 1]!)
      })
      if (["cp", "mv", "ln", "install"].includes(name) && args.length > 1) targets.push(args.at(-1)!)
      if (name === "tee") targets.push(...args.filter((word) => !word.startsWith("-")))
    }
    for (const target of targets) written.add(locate(expand(target)))
  }

  const add = (word: string) => {
    const value = expand(word)
    if (value.startsWith("/dev/")) return
    const unknown = /[$`*?]/
    const reference: ScriptReference = unknown.test(value) || (!isAbsolute(value) && unknown.test(wrapperDirectory ?? directory))
      ? { path: value, unresolved: true }
      : { path: locate(value) }
    // What is on disk now is not what will run if the command writes the file first.
    if (written.has(reference.path)) reference.written = true
    if (!found.some((item) => item.path === reference.path)) found.push(reference)
  }

  const visit = (text: string, depth: number) => {
    const substitutions: string[] = []
    const parsed = segments(tokenize(text, substitutions))
    if (depth < 2) substitutions.forEach((inner) => visit(inner, depth + 1))
    for (const segment of parsed) {
      const words = segment.filter((token) => token.kind === "word").map((token) => token.text)
      const input = segment.find((token) => token.kind === "input")?.text
      let index = 0
      wrapperDirectory = undefined
      for (; index < words.length; index++) {
        const assignment = /^([A-Za-z_]\w*)=(.*)$/s.exec(words[index]!)
        if (assignment) {
          variables.set(assignment[1]!, expand(assignment[2]!))
          continue
        }
        const word = words[index]!
        if (word === "export" || ["then", "do", "else", "{", "!"].includes(word)) continue
        const wrapper = SYSTEM_PROGRAM.test(word) ? word.slice(word.lastIndexOf("/") + 1) : word
        if (WRAPPERS.has(wrapper) || wrapper === "timeout" || wrapper === "gtimeout") {
          const valueFlags = WRAPPER_VALUE_FLAGS.get(wrapper)
          let lookupOnly = false
          while (words[index + 1]?.startsWith("-")) {
            const flag = words[++index]!
            if (flag === "--") break
            if (wrapper === "command" && /^-p*[vV]/.test(flag)) {
              lookupOnly = true
              break
            }
            const option = wrapperOption(flag, valueFlags)
            let value = option.value
            if (value === undefined && valueFlags?.has(option.name) && words[index + 1] !== undefined) value = words[++index]
            if (value !== undefined && CHDIR_FLAGS.get(wrapper)?.has(option.name)) {
              wrapperDirectory = locate(expand(value))
            }
          }
          if (lookupOnly) {
            index = words.length
            break
          }
          if ((wrapper === "timeout" || wrapper === "gtimeout") && /^\d/.test(words[index + 1] ?? "")) index++
          continue
        }
        break
      }
      let program = words[index]
      let args = program === undefined ? [] : words.slice(index + 1)
      noteWrites(segment, program, args)
      if (program === undefined) continue

      if (program === "cd") {
        if (args[0]) directory = resolve(directory, expand(args[0]))
        continue
      }
      if (program === "uv" && args[0] === "run") {
        args = skipFlags(args.slice(1))
        if (args[0] === undefined) continue
        if (SCRIPT_EXTENSION.test(args[0])) {
          add(args[0])
          continue
        }
        program = args[0]
        args = args.slice(1)
      }
      if (program === "source" || program === ".") {
        if (args[0]) add(args[0])
        continue
      }

      const name = program.slice(program.lastIndexOf("/") + 1)
      const isShell = SHELLS.has(name)
      if (isShell || INTERPRETERS.test(name)) {
        const inlinePattern = isShell ? SHELL_INLINE_FLAGS : INTERPRETER_INLINE_FLAGS
        const inline = args.findIndex((arg) => inlinePattern.test(arg))
        const file = skipFlags(args, isShell)[0]
        const fileIndex = file === undefined ? -1 : args.indexOf(file)
        if (inline !== -1 && (fileIndex === -1 || inline < fileIndex)) {
          if (isShell && depth < 2 && args[inline + 1]) {
            // A subshell: it starts where the wrapper put it, and its own `cd` ends with it.
            const outer = directory
            directory = wrapperDirectory ?? directory
            visit(args[inline + 1]!, depth + 1)
            directory = outer
          }
          continue
        }
        if (file !== undefined && !["run", "test", "x", "install"].includes(file)) add(file)
        else if ((file === "run" || file === "x") && args[fileIndex + 1] && SCRIPT_EXTENSION.test(args[fileIndex + 1]!)) {
          add(args[fileIndex + 1]!)
        } else if (file === undefined && input) add(input)
        continue
      }

      // A command named by path is run directly; system binaries are not worth reading.
      const path = expand(program)
      if (path.includes("/") && !SYSTEM_PROGRAM.test(path)) {
        add(program)
      }
    }
  }

  visit(command, 0)
  return found
}

/** Reads the scripts a tool call would run so the reviewer can judge what they do. */
export async function inspectScripts(
  toolInput: unknown,
  directory: string | undefined,
  limits: ScriptLimits,
): Promise<InspectedScript[]> {
  if (typeof toolInput !== "object" || toolInput === null) return []
  const command = Reflect.get(toolInput, "command")
  if (typeof command !== "string") return []
  const workdir = Reflect.get(toolInput, "workdir")
  const base = directory ?? process.cwd()
  const cwd = typeof workdir === "string" ? resolve(base, workdir) : base

  const scripts: InspectedScript[] = []
  let used = 0
  for (const reference of findScriptReferences(command, cwd)) {
    if (reference.unresolved) scripts.push({ path: reference.path, status: "unresolved" })
    else if (reference.written) scripts.push({ path: reference.path, status: "written_by_command" })
    else if (used >= limits.maxFiles) scripts.push({ path: reference.path, status: "skipped" })
    else {
      const script = await readScript(reference.path, limits.maxChars)
      if (script.content !== undefined) used++
      scripts.push(script)
    }
  }
  return scripts
}

async function readScript(path: string, maxBytes: number): Promise<InspectedScript> {
  try {
    // Judge the link target, so a harmless name cannot point the reviewer at a secret.
    const target = await realpath(path)
    if (SENSITIVE_PATH.test(path) || SENSITIVE_PATH.test(target)) return { path, status: "withheld" }
    // Never open pipes or devices: reading them can hang the review.
    if (!(await stat(target)).isFile()) return { path, status: "not_a_file" }
    const handle = await open(target, "r")
    try {
      const buffer = Buffer.alloc(maxBytes + 1)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
      const bytes = buffer.subarray(0, Math.min(bytesRead, maxBytes))
      if (bytes.includes(0)) return { path, status: "binary" }
      return {
        path,
        status: bytesRead > maxBytes ? "truncated" : "read",
        content: bytes.toString("utf8").replace(SECRET_ASSIGNMENT, "$1$2[redacted]$2"),
      }
    } finally {
      await handle.close()
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return { path, status: code === "ENOENT" ? "missing" : "unreadable" }
  }
}

/** Splits `--chdir=dir` and bundled short flags: in `-Eu root`, `-u` is the flag that takes a value. */
function wrapperOption(flag: string, valueFlags: Set<string> | undefined): { name: string; value?: string } {
  if (flag.startsWith("--")) {
    const equals = flag.indexOf("=")
    return equals === -1 ? { name: flag } : { name: flag.slice(0, equals), value: flag.slice(equals + 1) }
  }
  for (let index = 1; index < flag.length; index++) {
    const name = `-${flag[index]}`
    if (valueFlags?.has(name)) return { name, ...(index + 1 < flag.length ? { value: flag.slice(index + 1) } : {}) }
  }
  return { name: flag }
}

function skipFlags(args: string[], isShell = false): string[] {
  let index = 0
  while (index < args.length) {
    const arg = args[index]!
    if (arg === "--") return args.slice(index + 1)
    if (isShell && /^(?:[-+][a-zA-Z]*[oO]|--rcfile|--init-file)$/.test(arg)) {
      index += 2
      continue
    }
    if (!arg.startsWith("-")) break
    index += !isShell && VALUE_FLAGS.has(arg) ? 2 : 1
  }
  return args.slice(index)
}

function segments(tokens: Token[]): Token[][] {
  const result: Token[][] = [[]]
  for (const token of tokens) {
    if (token.kind === "separator") result.push([])
    else result.at(-1)!.push(token)
  }
  return result
}

/** A small shell tokenizer: quotes, escapes, operators, redirections and heredocs. */
function tokenize(command: string, substitutions: string[] = []): Token[] {
  const tokens: Token[] = []
  const heredocs: string[] = []
  let word = ""
  let started = false
  let redirect: "input" | "output" | "heredoc" | "herestring" | undefined

  const flush = () => {
    if (!started) return
    if (redirect === "heredoc") heredocs.push(word)
    else if (redirect === "herestring") {
      // Here-strings feed literal text to stdin, not a file path.
    } else if (redirect === "input") tokens.push({ text: word, kind: "input" })
    else tokens.push({ text: word, kind: redirect === "output" ? "output" : "word" })
    word = ""
    started = false
    redirect = undefined
  }

  for (let index = 0; index < command.length; index++) {
    const char = command[index]!
    if (char === "'" || char === '"') {
      const end = closingQuote(command, index, char === '"' ? substitutions : undefined)
      const inner = command.slice(index + 1, end)
      word += char === '"' ? inner.replace(/\\(["\\$`])/g, "$1") : inner
      started = true
      index = end
    } else if (char === "`") {
      const end = closingBacktick(command, index)
      substitutions.push(command.slice(index + 1, end).replace(/\\([\\`$])/g, "$1"))
      word += command.slice(index, end + 1)
      started = true
      index = end
    } else if ((char === "$" || char === "<" || char === ">") && command[index + 1] === "(") {
      // Keep a substitution inside its word, so it neither splits the command nor looks like a path.
      const end = closingParen(command, index + 1)
      substitutions.push(command.slice(index + 2, end))
      word += command.slice(index, end + 1)
      started = true
      index = end
    } else if (char === "\\") {
      const next = command[++index] ?? ""
      if (next !== "\n") {
        word += next
        started = true
      }
    } else if (char === "#" && !started) {
      while (index + 1 < command.length && command[index + 1] !== "\n") index++
    } else if (char === " " || char === "\t") {
      flush()
    } else if (char === ">" || char === "<") {
      if (/^\d$/.test(word)) {
        word = ""
        started = false
      }
      flush()
      if (command.startsWith("<<<", index)) {
        redirect = "herestring"
        index += 2
      } else if (command.startsWith("<<", index)) {
        redirect = "heredoc"
        index += command[index + 2] === "-" ? 2 : 1
      } else {
        redirect = char === "<" ? "input" : "output"
        if (command[index + 1] === ">" || command[index + 1] === "&") index++
      }
    } else if (";&|()\n".includes(char)) {
      flush()
      tokens.push({ text: char, kind: "separator" })
      if (char === "\n") {
        while (heredocs.length) {
          const delimiter = heredocs.shift()!
          while (index < command.length) {
            const newline = command.indexOf("\n", index + 1)
            const end = newline === -1 ? command.length : newline
            const line = command.slice(index + 1, end)
            index = end
            if (line.replace(/^\t+/, "") === delimiter) break
          }
        }
      }
    } else {
      word += char
      started = true
    }
  }
  flush()
  return tokens
}

function closingParen(command: string, open: number): number {
  let depth = 0
  for (let index = open; index < command.length; index++) {
    const char = command[index]
    if (char === "'" || char === '"') index = closingQuote(command, index)
    else if (char === "\\") index++
    else if (char === "(") depth++
    else if (char === ")" && --depth === 0) return index
  }
  return command.length
}

function closingBacktick(command: string, start: number): number {
  for (let index = start + 1; index < command.length; index++) {
    if (command[index] === "\\") index++
    else if (command[index] === "`") return index
  }
  return command.length
}

/** Finds the closing quote, noting any `$(...)` or backticks a double-quoted string would run. */
function closingQuote(command: string, start: number, substitutions?: string[]): number {
  const quote = command[start]
  for (let index = start + 1; index < command.length; index++) {
    if (quote === '"' && command[index] === "\\") index++
    else if (quote === '"' && command.startsWith("$(", index)) {
      const end = closingParen(command, index + 1)
      substitutions?.push(command.slice(index + 2, end))
      index = end
    } else if (quote === '"' && command[index] === "`") {
      const end = closingBacktick(command, index)
      substitutions?.push(command.slice(index + 1, end).replace(/\\(["\\`$])/g, "$1"))
      index = end
    } else if (command[index] === quote) return index
  }
  return command.length
}
