/**
 * Pure, host-independent helpers for the ab-mode plugin.
 *
 * Everything here is deterministic and side-effect free (apart from reading a plan file
 * from disk in `readPlanFile`) so it can be unit-tested with `node --test`
 * without the OpenCode host runtime.
 */
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export const HARD_MIN_ROUNDS = 1
export const HARD_MAX_ROUNDS = 20

export const DOCS_REL_DIR = ".opencode/docs"
export const DOCS_PLANS_REL_DIR = ".opencode/docs/plans"
export const DOCS_ISSUES_REL_DIR = ".opencode/docs/issues"

export type VerifyOutcome = "passed" | "failed" | "unknown"

// ---------------------------------------------------------------------------
// Shell command segmentation
// ---------------------------------------------------------------------------

/** Replace quoted strings with an empty placeholder so operators inside quotes are ignored. */
function stripQuotes(command: string): string {
  return command.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, '""')
}

/** Split an (unquoted) command line into simple-command segments on `;`, `&&`, `||`, `|`, `&`, newlines. */
function splitSegments(unquoted: string): string[] {
  return unquoted
    .split(/\|\||&&|[;|&\n]/)
    .map((s) => s.trim())
    .filter(Boolean)
}

const ENV_ASSIGN_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/
const COMMAND_WRAPPER_RE = /^(?:(?:sudo|command|builtin|exec|nohup|time|nice|env)(?:\s+-\S+)*\s+)+/

/** The executable word of a segment, with env assignments / wrappers stripped and any path prefix removed. */
function segmentCommand(segment: string): { bin: string; rest: string } {
  let s = segment.replace(ENV_ASSIGN_RE, "")
  for (let i = 0; i < 3; i++) {
    const next = s.replace(COMMAND_WRAPPER_RE, "").replace(ENV_ASSIGN_RE, "")
    if (next === s) break
    s = next
  }
  const m = s.match(/^(\S+)\s*([\s\S]*)$/)
  if (!m) return { bin: "", rest: "" }
  return { bin: path.posix.basename(m[1]!), rest: m[2]! }
}

// ---------------------------------------------------------------------------
// Shell write detection
// ---------------------------------------------------------------------------

const SAFE_REDIRECT_TARGETS = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty"])

/** Default scratch roots that are always safe to write into (temp dirs). */
export const TEMP_WRITE_ROOTS = ["/tmp/", "/private/tmp/", "/var/folders/", "/private/var/folders/"]

function expandTargetPath(target: string): string {
  let t = target.trim().replace(/^["']|["']$/g, "")
  if (t.startsWith("~/")) t = os.homedir() + t.slice(1)
  t = t.replace(/^\$\{?TMPDIR\}?\/?/, "/tmp/")
  // Normalize `..` so `/tmp/../Users/me/src/a.ts` is NOT treated as a temp path.
  if (t.startsWith("/")) t = path.posix.normalize(t)
  return t
}

function isAllowedWriteTarget(target: string, allowedRoots: string[]): boolean {
  if (!target) return false
  if (target.startsWith("&")) return true // fd duplication like >&2
  const expanded = expandTargetPath(target)
  if (SAFE_REDIRECT_TARGETS.has(expanded)) return true
  if (!expanded.startsWith("/") && expanded.split("/").includes("..")) return false
  return allowedRoots.some((root) => {
    if (!root) return false
    if (root.startsWith("/")) return expanded.startsWith(root)
    // Relative roots (e.g. ".opencode/plans/") match anywhere in the path.
    return expanded.startsWith(root) || expanded.includes(`/${root}`)
  })
}

/** Collect every output-redirection target (`> f`, `>> f`, `2> f`, `&> f`, `>| f`). */
export function redirectTargets(unquotedCommand: string): string[] {
  const out: string[] = []
  const re = /(^|[^<>=\-])(?:\d|&)?>>?\|?\s*([^\s;&|<>()]+|&\d)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(unquotedCommand)) !== null) {
    out.push(m[2]!)
  }
  return out
}

const INTERPRETER_INLINE_RE = /\b(?:python[0-9.]*|node|ruby|perl|deno|bun|php)\s+(?:-[A-Za-z]*[ceE]\b|-\s|-$)/
const INTERPRETER_WRITE_API_RE =
  /\bopen\s*\([^)]*['"](?:w|a|x|wb|ab|xb|w\+|a\+|r\+)['"]|(?<!std(?:out|err))\.write(?:_text|_bytes)?\s*\(|\bwrite(?:File|FileSync)\s*\(|\bappendFile(?:Sync)?\s*\(|\b(?:unlink|unlinkSync|rmSync|rmdirSync|rmtree|remove|renameSync|copyFileSync)\s*\(|\bFile\.write\b|\bshutil\.(?:move|copy\w*)\s*\(/
const INTERPRETER_HEREDOC_RE = /<<-?\s*['"]?\w+['"]?/

function unquoteValue(v: string): string {
  const s = v.trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1)
  }
  return s
}

/** Best-effort variable table from shell `VAR=...` and simple Python `VAR = Path("...")` assignments. */
function collectInlineVars(command: string): Map<string, string> {
  const vars = new Map<string, string>()
  for (const m of command.matchAll(/(?:^|\n)\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|[^\s;&|]+)/g)) {
    vars.set(m[1]!, unquoteValue(m[2]!))
  }
  for (const m of command.matchAll(
    /(?:^|\n)\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:Path|pathlib\.Path|str|File)?\s*\(?\s*("[^"]*"|'[^']*')/g,
  )) {
    vars.set(m[1]!, unquoteValue(m[2]!))
  }
  return vars
}

function splitTopLevel(expr: string, sep: string): string[] {
  const out: string[] = []
  let depth = 0
  let quote = ""
  let start = 0
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i]!
    if (quote) {
      if (ch === quote && expr[i - 1] !== "\\") quote = ""
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === "(" || ch === "[") depth++
    else if (ch === ")" || ch === "]") depth--
    else if (depth === 0 && expr.startsWith(sep, i)) {
      out.push(expr.slice(start, i))
      i += sep.length - 1
      start = i + 1
    }
  }
  out.push(expr.slice(start))
  return out
}

/** Resolve common path expressions inside inline scripts (string literals, vars, `A / "b"`, join/Path wrappers). */
function resolveInlinePathExpr(expr: string, vars: Map<string, string>, depth = 0): string | undefined {
  if (depth > 8) return undefined
  let s = expr.trim()
  if (!s) return undefined
  if (s.startsWith("(") && s.endsWith(")")) {
    const inner = resolveInlinePathExpr(s.slice(1, -1), vars, depth + 1)
    if (inner !== undefined) return inner
  }
  const wrapped = s.match(/^(?:Path|pathlib\.Path|str|File)\s*\(\s*([\s\S]*?)\s*\)$/)
  if (wrapped) return resolveInlinePathExpr(wrapped[1]!, vars, depth + 1)
  const joined = s.match(/^(?:os\.path\.join|path\.join)\s*\(\s*([\s\S]*?)\s*\)$/)
  if (joined) {
    const parts = splitTopLevel(joined[1]!, ",").map((p) => resolveInlinePathExpr(p, vars, depth + 1))
    if (parts.some((p) => p === undefined)) return undefined
    return parts.join("/")
  }
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    const raw = s.slice(1, -1)
    let unresolved = false
    const expanded = raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_m, a, b) => {
      const val = vars.get(a ?? b)
      if (val === undefined) unresolved = true
      return val ?? _m
    })
    return unresolved ? undefined : expanded
  }
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(s)) {
    const val = vars.get(s)
    if (val === undefined) return undefined
    return resolveInlinePathExpr(val, vars, depth + 1)
  }
  const plus = splitTopLevel(s, "+")
  if (plus.length > 1) {
    const parts = plus.map((p) => resolveInlinePathExpr(p, vars, depth + 1))
    if (parts.some((p) => p === undefined)) return undefined
    return parts.join("")
  }
  const div = splitTopLevel(s, " / ")
  if (div.length > 1) {
    const parts = div.map((p) => resolveInlinePathExpr(p, vars, depth + 1))
    if (parts.some((p) => p === undefined)) return undefined
    return parts.reduce((acc, part) => (acc!.endsWith("/") ? acc! + part!.replace(/^\/+/, "") : `${acc}/${part!.replace(/^\/+/, "")}`))
  }
  // Raw shell value substituted from a variable (e.g. `POC=/private/var/folders/...`).
  if (/^(?:\/|\.\/|~\/)/.test(s)) return s
  return undefined
}

/** Extract file-path expressions passed to write APIs in inline interpreter scripts. */
function extractInlineWriteTargets(command: string): string[] {
  const targets: string[] = []
  const push = (expr: string | undefined) => {
    const s = expr?.trim()
    if (s && !targets.includes(s)) targets.push(s)
  }
  for (const m of command.matchAll(
    /\bopen\s*\(\s*([\s\S]*?)\s*,\s*(?:mode\s*=\s*)?['"](?:w|a|x|r\+|w\+|a\+|wb|ab|xb)[^'"]*['"]/g,
  )) push(m[1])
  for (const m of command.matchAll(/\b(?:writeFileSync|writeFile|appendFileSync|appendFile)\s*\(\s*([^,]+?)\s*,/g)) push(m[1])
  for (const m of command.matchAll(
    /\b(?:unlink|unlinkSync|rmSync|rmdirSync|rmtree|remove|renameSync|copyFileSync)\s*\(\s*([^,)]+?)\s*[,)]/g,
  )) push(m[1])
  for (const m of command.matchAll(/([A-Za-z0-9_$.()"'/\s-]+?)\.write_(?:text|bytes)\s*\(/g)) push(m[1])
  return targets
}

/** True only when every detected inline-interpreter write target is provably inside an allowed root. */
function inlineInterpreterWritesOnlyAllowedRoots(command: string, allowedRoots: string[]): boolean {
  if (allowedRoots.length === 0) return false
  const targets = extractInlineWriteTargets(command)
  if (targets.length === 0) return false
  const vars = collectInlineVars(command)
  return targets.every((expr) => {
    const resolved = resolveInlinePathExpr(expr, vars)
    return resolved !== undefined && isAllowedWriteTarget(resolved, allowedRoots)
  })
}

/** Binaries whose path arguments are mutated. Allowed when EVERY path argument is inside an allowed root. */
const PATH_WRITE_BINS = new Set([
  "rm", "mv", "cp", "chmod", "chown", "chgrp", "touch", "mkdir", "rmdir", "ln", "truncate", "unlink", "shred", "rsync", "install", "tee",
])

function pathArgsAllAllowed(rest: string, allowedRoots: string[]): boolean {
  if (allowedRoots.length === 0) return false
  const args = rest
    .split(/\s+/)
    .filter((a) => a && !a.startsWith("-") && !/^\d+$/.test(a) && !/^[ugoa]*[+-=][rwxXst]+$/.test(a))
  if (args.length === 0) return false
  return args.every((a) => isAllowedWriteTarget(a, allowedRoots))
}

function isWriteSegment(segment: string, rawSegment: string, allowedRoots: string[]): boolean {
  const { bin, rest } = segmentCommand(segment)
  if (!bin) return false
  if (PATH_WRITE_BINS.has(bin)) return !pathArgsAllAllowed(rest, allowedRoots)
  if (bin === "dd") {
    const of = rest.match(/\bof=(\S+)/)
    return of ? !isAllowedWriteTarget(of[1]!, allowedRoots) : false
  }
  if (bin === "patch") return true
  if (bin === "xargs") {
    const inner = segmentCommand(rest.replace(/^(?:-\S+\s+)*/, ""))
    return PATH_WRITE_BINS.has(inner.bin) || inner.bin === "sed"
  }
  if (bin === "find") return /\s-(?:delete\b|exec(?:dir)?\s+(?:rm|mv|cp|sed|chmod|chown|truncate)\b)/.test(` ${rest}`)
  if (bin === "sed" || bin === "perl") return /(?:^|\s)(?:-[A-Za-z]*i|--in-place)\b/.test(rest)
  if (bin === "git") {
    const sub = rest.replace(/^(?:-C\s+\S+\s+|-c\s+\S+\s+|--\S+\s+)*/, "")
    const m = sub.match(/^(\S+)\s*([\s\S]*)$/)
    if (!m) return false
    const [, verb, args] = m as unknown as [string, string, string]
    if (verb === "stash") return !/^(?:list|show)\b/.test(args)
    if (verb === "tag") return !(args === "" || /^(?:-l|--list|-n\d*|--contains|--points-at|-v|--verify)\b/.test(args))
    if (verb === "worktree") return !/^list\b/.test(args)
    if (verb === "branch") return /(?:^|\s)(?:-[dDmMcC]|--delete|--move|--copy|--force|-f)\b/.test(args)
    if (verb === "remote") return /^(?:add|remove|rm|rename|set-url|prune)\b/.test(args)
    if (verb === "config") return !/(?:^|\s)(?:--get\S*|-l|--list)\b/.test(args) && /\S+\s+\S+/.test(args)
    return /^(?:add|commit|push|pull|fetch|reset|checkout|switch|restore|clean|rebase|merge|cherry-pick|revert|apply|am|rm|mv|init|clone|update-ref|submodule|gc|prune|notes|bisect)$/.test(verb)
  }
  if (["npm", "pnpm", "yarn", "bun"].includes(bin)) {
    return /^(?:i|install|add|remove|rm|uninstall|un|update|up|upgrade|ci|link|unlink|dedupe|prune)\b/.test(rest)
  }
  if (/^pip[0-9.]*$/.test(bin)) return /^(?:install|uninstall)\b/.test(rest)
  if (/^python[0-9.]*$/.test(bin)) return /^-m\s+pip\s+(?:install|uninstall)\b/.test(rest)
  if (bin === "cargo") return /^(?:add|remove|install|update)\b/.test(rest)
  if (bin === "go") return /^(?:get|mod\s+tidy)\b/.test(rest)
  if (bin === "brew") return /^(?:install|uninstall|upgrade|reinstall)\b/.test(rest)
  if (bin === "tar") return /^(?:-?\S*x)/.test(rest)
  if (bin === "unzip") return !/(?:^|\s)-[A-Za-z]*[lvtZ]\b/.test(rest)
  if (bin === "gunzip") return true
  if (bin === "awk" || bin === "gawk") return /\bprintf?\b[^;}'"]*>{1,2}\s*["$\w]/.test(rawSegment)
  return false
}

const SHELL_INTERPRETERS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"])

function isInsideQuotes(text: string, index: number): boolean {
  let quote = ""
  for (let i = 0; i < index && i < text.length; i++) {
    const ch = text[i]!
    if (quote === "'") {
      if (ch === "'") quote = ""
      continue
    }
    if (ch === "\\") {
      i++ // skip escaped char outside single quotes
      continue
    }
    if (quote === '"') {
      if (ch === '"') quote = ""
      continue
    }
    if (ch === "'" || ch === '"') quote = ch
  }
  return quote !== ""
}

/**
 * Remove shell heredoc body lines while keeping the opening header line intact
 * (`cat <<EOF > src/a.ts` keeps `> src/a.ts`). Bodies opened by a shell interpreter
 * (`sh|bash|zsh|dash|ksh|fish`) are kept intact so payloads like `bash <<'EOF'\nrm -rf src\nEOF`
 * remain visible to segment/write checks.
 */
export function stripHeredocBodies(command: string): string {
  if (!command || !command.includes("<<")) return command
  const lines = command.split("\n")
  const out: string[] = []
  const pending: string[] = []
  for (const line of lines) {
    if (pending.length > 0) {
      const candidate = line.replace(/\r$/, "").replace(/^[\t ]+/, "")
      if (candidate === pending[0]) {
        pending.shift()
        out.push(line) // keep the closing delimiter line
      }
      // Heredoc body lines are dropped.
      continue
    }

    const openers: { delim: string; index: number }[] = []
    const openRe = /<<(?!<)(-?)\s*(?:'([^']+)'|"([^"]+)"|\\([^\s;|&<>]+)|([A-Za-z_][A-Za-z0-9_.-]*))/g
    let m: RegExpExecArray | null
    while ((m = openRe.exec(line)) !== null) {
      if (isInsideQuotes(line, m.index)) continue
      const delim = m[2] ?? m[3] ?? m[4] ?? m[5]
      if (delim) openers.push({ delim, index: m.index })
    }
    if (openers.length === 0) {
      out.push(line)
      continue
    }

    const openedByShellInterpreter = openers.some((opener) => {
      // Find the full pipeline containing this heredoc opener (not just the stage left of `<<`),
      // so `cat <<'EOF' | bash` / `cat <<'EOF' | sh` are recognized as shell-interpreter heredocs.
      const isBoundary = (i: number): number => {
        if (isInsideQuotes(line, i)) return 0
        if (line.startsWith("&&", i) || line.startsWith("||", i)) return 2
        if (line[i] === ";" || line[i] === "&") return 1
        return 0
      }
      let start = 0
      for (let i = 0; i < opener.index; i++) {
        const len = isBoundary(i)
        if (len > 0) {
          i += len - 1
          start = i + 1
        }
      }
      let end = line.length
      for (let i = opener.index; i < line.length; i++) {
        if (isBoundary(i) > 0) {
          end = i
          break
        }
      }
      const pipeline = line.slice(start, end)
      return pipeline.split("|").some((stage) => SHELL_INTERPRETERS.has(segmentCommand(stage.trim()).bin))
    })
    out.push(line)
    if (openedByShellInterpreter) continue // keep heredoc bodies intact for shell interpreters
    for (const opener of openers) pending.push(opener.delim)
  }
  return out.join("\n")
}

export interface WriteShellOptions {
  /** Path prefixes that may be written (redirects / rm / mkdir / tee / ...) without counting as a write. */
  allowedWriteRoots?: string[]
}

/**
 * Best-effort detection of shell commands that mutate files, the git index/history, or installed packages.
 * Read-only reviewers are denied these; primary Model A agents are asked for confirmation.
 *
 * This is a guardrail, not a sandbox: obfuscated commands can still get through.
 */
export function isWriteShellCommand(command: string, opts: WriteShellOptions = {}): boolean {
  if (!command || !command.trim()) return false
  const allowedRoots = opts.allowedWriteRoots ?? []

  // Inline interpreter scripts: must look INSIDE quotes / heredocs. If every write target resolves
  // into an allowed scratch/plan root (e.g. a heredoc Python script logging to $TMPDIR), don't flag it.
  const inlineInterpreter =
    INTERPRETER_INLINE_RE.test(command) ||
    (INTERPRETER_HEREDOC_RE.test(command) && /\b(?:python[0-9.]*|node|ruby|perl)\b/.test(command))
  if (inlineInterpreter && INTERPRETER_WRITE_API_RE.test(command)) {
    if (!inlineInterpreterWritesOnlyAllowedRoots(command, allowedRoots)) return true
  }

  // Strip non-shell-interpreter heredoc bodies so data payloads (`if x > 0:`, `SELECT a > b`) never
  // look like redirects or write segments; header lines stay intact.
  const stripped = stripHeredocBodies(command)

  // Keep quoted redirect targets (`> "/tmp/x"`) intact, drop test-expression comparisons (`[[ a > b ]]`).
  const normalized = stripped
    .replace(/(>>?\|?\s*)(["'])([^"'\s]*)\2/g, "$1$3")
    .replace(/\[\[[\s\S]*?\]\]/g, "true")
    .replace(/\$\(\([\s\S]*?\)\)/g, "0")
  const unquoted = stripQuotes(normalized)
  const rawSegments = splitSegments(normalized)
  const segments = splitSegments(unquoted)
  for (let i = 0; i < segments.length; i++) {
    if (isWriteSegment(segments[i]!, rawSegments[i] ?? segments[i]!, allowedRoots)) return true
  }

  return redirectTargets(unquoted).some((t) => !isAllowedWriteTarget(t, allowedRoots))
}

// ---------------------------------------------------------------------------
// Session ID extraction
// ---------------------------------------------------------------------------

const SESSION_ID_FIELD_RE = /^ses[_-]?[A-Za-z0-9_-]{6,}$/
const SESSION_ID_TEXT_RE = /\bses_[A-Za-z0-9]{10,}\b/

export function isSessionIDLike(value: unknown): value is string {
  return typeof value === "string" && SESSION_ID_FIELD_RE.test(value)
}

/** Strict free-text match: only `ses_<id>` tokens, never English words like `sessionStorage`. */
export function extractSessionIDFromText(text: string): string | undefined {
  return text.match(SESSION_ID_TEXT_RE)?.[0]
}

// ---------------------------------------------------------------------------
// Round-budget directives typed by the user in chat
// ---------------------------------------------------------------------------

export type RoundDirective =
  | { kind: "reset" }
  | { kind: "add"; n: number }
  | { kind: "set"; n: number }
  | { kind: "expand" }

const ROUND_NEGATION_RE =
  /(?:不要|不用|别|无需|不需要|没必要|不必|停止|不再)\s*(?:再)?\s*(?:加|增加|添加|追加|扩容|多跑|提高|放开|调|改|设)|\bno\s+more\s+rounds?\b|\b(?:don'?t|do\s+not|no\s+need\s+to|stop)\s+(?:add(?:ing)?|increas\w*|expand\w*|rais\w*|run(?:ning)?\s+more)\b/i
const ROUND_RESET_RE = /(?:重置|清零)(?:本会话|当前)?(?:的)?轮(?:次|数)|\breset\s+(?:the\s+)?rounds?\b/i
const ROUND_ADD_RES: RegExp[] = [
  /(?:再加|再给|多给|增加|添加|追加|扩容|加)\s*(\d{1,2})\s*轮/,
  /\badd\s+(\d{1,2})\s+(?:more\s+)?rounds?\b/i,
  /\+\s*(\d{1,2})\s*(?:轮|rounds?\b)/i,
]
const ROUND_SET_RES: RegExp[] = [
  /(?:最大)?(?:轮数|轮次)(?:上限)?\s*(?:扩到|调到|设为|设置为|改为|改成|调整为|=|:|：|为)\s*(\d{1,2})/,
  /(?:扩到|调到|设为|设置为|改为|改成|调整为)\s*(\d{1,2})\s*轮/,
  /\b(?:max\s*)?rounds?\s*(?:=|:|to)\s*(\d{1,2})\b/i,
  /\bset\s+(?:max\s+)?rounds?\s+(?:to\s+)?(\d{1,2})\b/i,
]
const ROUND_EXPAND_RE =
  /(?:增加轮数|提高轮数|放开轮数|多跑几轮|加轮数|扩容轮数|轮数扩容|\badd\s+(?:more\s+)?rounds\b|\bmore\s+rounds\b)/i

/**
 * Parse an explicit round-budget instruction from user chat text.
 * Every pattern REQUIRES the word 轮/round(s), so ordinary requests such as
 * "把超时调到 30 秒" or "增加 3 次重试" are never misread as round changes,
 * and negated phrasing ("不要再加轮数了", "no more rounds") never expands the budget.
 */
export function parseRoundDirective(text: string): RoundDirective | null {
  if (!text) return null
  if (ROUND_RESET_RE.test(text) && !/(?:不要|不用|别|don'?t|do\s+not)\s*(?:重置|清零|reset)/i.test(text)) {
    return { kind: "reset" }
  }
  if (ROUND_NEGATION_RE.test(text)) return null
  for (const re of ROUND_ADD_RES) {
    const m = text.match(re)
    if (m) {
      const n = Number.parseInt(m[1]!, 10)
      if (Number.isInteger(n) && n > 0) return { kind: "add", n }
    }
  }
  for (const re of ROUND_SET_RES) {
    const m = text.match(re)
    if (m) {
      const n = Number.parseInt(m[1]!, 10)
      if (Number.isInteger(n) && n >= HARD_MIN_ROUNDS) return { kind: "set", n }
    }
  }
  if (ROUND_EXPAND_RE.test(text)) return { kind: "expand" }
  return null
}

// ---------------------------------------------------------------------------
// Verification command recognition
// ---------------------------------------------------------------------------

/**
 * Anchored at the START of a simple command (after env assignments / wrappers such as `npx`),
 * so `cat jest.config.js`, `grep -rn pytest .` or `ls node_modules/.bin/tsc` are NOT verification.
 */
const VERIFY_TOOL_AT_START_RE =
  /^(?:(?:npx|bunx|pnpx|uvx|uv\s+run|poetry\s+run|pipenv\s+run|bundle\s+exec|python[0-9.]*\s+-m|pnpm\s+exec|yarn\s+dlx)\s+(?:-\S+\s+)*)?(?:pytest|py\.test|unittest|nox|tox|jest|vitest|mocha|ava|playwright\s+test|cypress\s+run|karma|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|tests|build|lint|typecheck|type-check|check|verify|ci)\b|node\s+--test|deno\s+(?:test|check|lint)|bun\s+test|tsc|eslint|biome\s+(?:check|lint)|prettier\s+(?:--check|-c)|ruff|mypy|pyright|flake8|pylint|black\s+--check|lint-imports|cargo\s+(?:test|check|clippy|build|nextest)|go\s+(?:test|build|vet)|golangci-lint|swift\s+(?:test|build)|xcodebuild|(?:\.\/)?gradlew?\b[^;&|]*\b(?:test|check|build|assemble|lint)\w*|mvn\b[^;&|]*\b(?:test|verify|package|compile)|make\s+(?:test|check|lint|build|ci)\b|ctest|bazel\s+(?:test|build)|dotnet\s+(?:test|build)|flutter\s+(?:test|analyze)|dart\s+(?:test|analyze)|phpunit|rspec|rake\s+test|mix\s+test|curl\b[^;&|]*\bhealth)(?:\s|$)/i

/** `timeout 1500`, `gtimeout -k 5 60`, `stdbuf -oL`, `xvfb-run -a`, ... (wrappers that take their own args). */
const VERIFY_ARG_WRAPPER_RE =
  /^(?:(?:g?timeout(?:\s+-\S+)*(?:\s+-[sk]\s+\S+)*\s+\d+(?:\.\d+)?[smhd]?|stdbuf(?:\s+-\S+)+|xvfb-run(?:\s+-\S+)*|nice(?:\s+-n\s*-?\d+|\s+-\d+)?|caffeinate(?:\s+-\S+)*)\s+)+/

/**
 * Normalize one simple command for verify-tool matching: strip env assignments and wrappers
 * (`timeout 1500`, `sudo`, `time`, ...) and reduce a path-qualified executable to its basename
 * (`.venv/bin/python` -> `python`, `./node_modules/.bin/jest` -> `jest`, `/usr/bin/go` -> `go`).
 * `./gradlew` keeps its prefix (the regex accepts it explicitly).
 */
export function normalizeVerifySegment(segment: string): string {
  let s = segment.trim()
  for (let i = 0; i < 4; i++) {
    const next = s
      .replace(ENV_ASSIGN_RE, "")
      .replace(COMMAND_WRAPPER_RE, "")
      .replace(VERIFY_ARG_WRAPPER_RE, "")
    if (next === s) break
    s = next
  }
  const m = s.match(/^(\S+)([\s\S]*)$/)
  if (!m) return s
  const exe = m[1]!
  if (exe.includes("/") && !/^\.\/gradlew$/.test(exe)) {
    return `${path.posix.basename(exe)}${m[2]}`
  }
  return s
}

/** Exported for other consumers: true when any simple command in `cmd` starts with a verify tool. */
export function looksLikeVerifyTool(cmd: string): boolean {
  return splitSegments(stripQuotes(cmd)).some((seg) => VERIFY_TOOL_AT_START_RE.test(normalizeVerifySegment(seg)))
}

/**
 * True when a verify tool's exit status is hidden by a pipeline (`pytest | tail -3` reports `tail`'s
 * exit code) and the command does not enable `pipefail` / inspect `PIPESTATUS`.
 */
export function verifyExitMaskedByPipe(cmd: string): boolean {
  if (/\bpipefail\b|PIPESTATUS/.test(cmd)) return false
  const unquoted = stripQuotes(cmd)
  // Split on sequencing operators only, so each part is one pipeline.
  for (const pipeline of unquoted.split(/&&|\|\||[;\n]/)) {
    const stages = pipeline.split(/(?<!\|)\|(?!\|)/).map((s) => s.trim()).filter(Boolean)
    if (stages.length < 2) continue
    // Any verify stage that is not the LAST stage has its exit code masked.
    if (stages.slice(0, -1).some((st) => VERIFY_TOOL_AT_START_RE.test(normalizeVerifySegment(st)))) return true
  }
  return false
}

const VERIFY_FAIL_OUTPUT_RES: RegExp[] = [
  /\b[1-9]\d*\s+(?:failed|failing|failures?|errors?)\b/i, // pytest "2 failed", mocha "3 failing", "1 error"
  /^FAILED\s+\S/m, // pytest short summary
  /^FAIL\b/m, // jest / go
  /^--- FAIL:/m, // go test
  /\berror TS\d{3,5}\b/, // tsc
  /\bBUILD FAILED\b|\bFAILURE: Build failed\b/, // gradle
  /^npm ERR!/m,
  /\bTests?:\s+\d+\s+failed\b/i, // jest summary
  /^error(?:\[E\d+\])?:/m, // rustc / cargo
  /\bTraceback \(most recent call last\):/,
  /\b(?:AssertionError|ModuleNotFoundError|SyntaxError)\b/,
]
const VERIFY_PASS_OUTPUT_RES: RegExp[] = [
  /\b\d+\s+passed\b/i, // pytest / vitest
  /^ok\s+\S+/m, // go test
  /\bTests?:\s+\d+\s+passed\b/i, // jest
  /\btest result: ok\b/, // cargo
  /\bBUILD SUCCESSFUL\b/,
  /\bAll (?:\d+ )?tests? passed\b/i,
  /\b0 errors?\b/i,
]

/** Scan verify-command output for failure signatures (also catches `|| true` and masked pipes). */
export function verifyOutputShowsFailure(output: string): boolean {
  if (!output) return false
  const tail = output.slice(-6000)
  return VERIFY_FAIL_OUTPUT_RES.some((re) => re.test(tail))
}

export function verifyOutputShowsPass(output: string): boolean {
  if (!output) return false
  return VERIFY_PASS_OUTPUT_RES.some((re) => re.test(output.slice(-6000)))
}

/**
 * Classify a verification command run. Failure signatures in the output always win; an exit code that
 * is masked by a pipeline only counts as a pass when the output itself shows a pass signature.
 */
export function classifyVerifyRun(input: {
  command: string
  exitCode: number | undefined
  toolFailed: boolean
  output: string
}): VerifyOutcome {
  const base = classifyExitCode(input.exitCode, input.toolFailed)
  if (base === "failed") return "failed"
  if (verifyOutputShowsFailure(input.output)) return "failed"
  if (base === "passed" && verifyExitMaskedByPipe(input.command)) {
    return verifyOutputShowsPass(input.output) ? "passed" : "unknown"
  }
  return base
}

function normalizeCmd(cmd: string): string {
  return cmd.replace(/\s+/g, " ").trim()
}

function boundaryContainsNormalized(haystack: string, needle: string): boolean {
  if (!needle) return false
  if (haystack === needle) return true
  let idx = haystack.indexOf(needle)
  while (idx >= 0) {
    const before = idx === 0 ? "" : haystack[idx - 1]!
    const after = haystack[idx + needle.length] ?? ""
    const okBefore = idx === 0 || /[\s;&|(]/.test(before)
    const okAfter = after === "" || /[\s;&|)]/.test(after)
    if (okBefore && okAfter) return true
    idx = haystack.indexOf(needle, idx + 1)
  }
  return false
}

export interface MatchPlanVerifyOptions {
  workdir?: string
  repoRoot?: string
}

function findLastTopLevelPipe(raw: string): number {
  let quote = ""
  let last = -1
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    if (quote) {
      if (quote === '"' && ch === "\\") {
        i++
        continue
      }
      if (ch === quote) quote = ""
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === "|") {
      const prev = raw[i - 1]
      const next = raw[i + 1]
      if (prev !== "|" && next !== "|") last = i
    }
  }
  return last
}

function stripTrailingFilterPipes(raw: string): string {
  let s = raw.trim()
  const filterRe = /^\s*(?:tail|head|grep|egrep|fgrep|tee)\b/i
  for (let i = 0; i < 8; i++) {
    const idx = findLastTopLevelPipe(s)
    if (idx < 0) break
    if (!filterRe.test(s.slice(idx + 1))) break
    s = s.slice(0, idx).trim()
  }
  return s
}

function stripTopLevelRedirects(raw: string): string {
  let out = ""
  let quote = ""
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    if (quote) {
      out += ch
      if (quote === '"' && ch === "\\" && i + 1 < raw.length) {
        out += raw[++i]
        continue
      }
      if (ch === quote) quote = ""
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      out += ch
      continue
    }
    if (raw.startsWith("2>&1", i)) {
      i += 3
      out += " "
      continue
    }
    if (raw.startsWith("2>/dev/null", i)) {
      i += 10
      out += " "
      continue
    }
    out += ch
  }
  return out.replace(/[ \t]{2,}/g, " ").trim()
}

/** Strip leading `set -o pipefail;` / `set -euo pipefail;` wrappers and trailing filter pipes / `2>&1`. */
function stripVerifyWrappers(raw: string): string {
  let s = raw.trim()
  for (let i = 0; i < 4; i++) {
    const next = s.replace(/^set\s+[^;&|]*(?:&&|;)\s*/, "")
    if (next === s) break
    s = next
  }
  for (let i = 0; i < 8; i++) {
    const before = s
    s = stripTrailingFilterPipes(s)
    s = stripTopLevelRedirects(s)
    if (s === before) break
  }
  return s.trim()
}

function extractLeadingCd(raw: string): { dir?: string; rest: string } {
  const s = raw.trim()
  const m = s.match(
    /^cd\s+((?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s;&|]+))(?:\s*(?:&&|;)\s*([\s\S]*))?$/,
  )
  if (!m) return { rest: s }
  return { dir: unquoteValue(m[1]!), rest: (m[2] ?? "").trim() }
}

function canonicalDirForMatch(dir: string, repoRoot: string | undefined): string {
  const raw = dir.trim().replace(/\\/g, "/")
  if (typeof repoRoot === "string" && repoRoot.trim()) {
    return path
      .resolve(expandHomeDir(repoRoot.trim()), expandHomeDir(raw))
      .replace(/\\/g, "/")
      .replace(/\/+$/, "")
  }
  return path.posix
    .normalize(raw)
    .replace(/^\.\//, "")
    .replace(/\/+$/, "")
}

function dirsCompatible(
  execDir: string | undefined,
  planDir: string | undefined,
  repoRoot: string | undefined,
): boolean {
  if (!planDir) return true
  if (!execDir) return false
  const pe = canonicalDirForMatch(execDir, repoRoot)
  const pp = canonicalDirForMatch(planDir, repoRoot)
  if (!pp) return true
  if (pe === pp) return true
  return pe.endsWith(`/${pp}`)
}

function splitShellList(raw: string): string[] {
  const out: string[] = []
  let start = 0
  let quote = ""
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    if (quote) {
      if (quote === '"' && ch === "\\") {
        i++
        continue
      }
      if (ch === quote) quote = ""
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    const two = raw.slice(i, i + 2)
    if (two === "&&" || two === "||") {
      out.push(raw.slice(start, i))
      i += 1
      start = i + 1
      continue
    }
    if (ch === ";" || ch === "\n" || ch === "|" || ch === "&") {
      out.push(raw.slice(start, i))
      start = i + 1
    }
  }
  out.push(raw.slice(start))
  return out.map((s) => s.trim()).filter(Boolean)
}

function normalizeVerifyMatchSegment(segment: string): string {
  let s = stripTopLevelRedirects(segment)
  s = stripTrailingFilterPipes(s)
  s = normalizeVerifySegment(s).replace(/\s+/g, " ").trim()
  if (/^\.\/gradlew\b/.test(s)) s = s.slice(2)
  return s
}

function canonicalVerifySegment(seg: string): string {
  return seg.replace(/^python[0-9.]*\s+-m\s+/, "")
}

function verifySegmentsMatch(planSeg: string, execSeg: string): boolean {
  const p = canonicalVerifySegment(planSeg)
  const e = canonicalVerifySegment(execSeg)
  if (!p || !e) return false
  return boundaryContainsNormalized(e, p)
}

function isSignificantVerifySegment(seg: string): boolean {
  if (seg.length < 4) return false
  if (/^(?:cd|set)\b/.test(seg)) return false
  return true
}

/**
 * Returns every plan verification command executed by `cmd`. Handles leading `cd` / `workdir`
 * directories, wrapper stripping (`set -o pipefail;`, trailing `| tail/head/grep/tee`, `2>&1`),
 * `&&`/`;` chain segments, `./gradlew` vs `gradlew`, and `python -m pytest` vs `pytest` equivalence.
 * Only forward containment counts (`cd app && make verify` runs `make verify`); a fragment of a plan
 * command (`cd repo`, `npm run`) never counts as running it.
 */
export function matchPlanVerifyCommands(
  cmd: string,
  planCommands: string[],
  opts?: MatchPlanVerifyOptions,
): string[] {
  const matched: string[] = []
  const c = normalizeCmd(cmd)
  if (!c) return matched

  const execStripped = stripVerifyWrappers(cmd)
  const execCd = extractLeadingCd(execStripped)
  const execCore = stripVerifyWrappers(execCd.rest)
  const execDir = execCd.dir ?? (opts?.workdir && opts.workdir.trim() ? opts.workdir.trim() : undefined)
  const execSegments = splitShellList(execCore)
    .map(normalizeVerifyMatchSegment)
    .filter(Boolean)

  for (const raw of planCommands) {
    if (matched.includes(raw)) continue
    const p = normalizeCmd(raw)
    if (p.length < 4) continue
    // Fast path: direct boundary-aware containment on the normalized strings.
    if (boundaryContainsNormalized(c, p)) {
      matched.push(raw)
      continue
    }

    const planStripped = stripVerifyWrappers(raw)
    const planCd = extractLeadingCd(planStripped)
    const planCore = stripVerifyWrappers(planCd.rest)
    if (!planCore) continue
    if (!dirsCompatible(execDir, planCd.dir, opts?.repoRoot)) continue

    const planSegments = splitShellList(planCore)
      .map(normalizeVerifyMatchSegment)
      .filter(isSignificantVerifySegment)
    if (planSegments.length === 0) continue
    if (planSegments.every((ps) => execSegments.some((es) => verifySegmentsMatch(ps, es)))) {
      matched.push(raw)
    }
  }
  return matched
}

/**
 * Returns the first plan verification command executed by `cmd`, if any.
 */
export function matchPlanVerifyCommand(
  cmd: string,
  planCommands: string[],
  opts?: MatchPlanVerifyOptions,
): string | undefined {
  return matchPlanVerifyCommands(cmd, planCommands, opts)[0]
}

/** A shell command counts as verification only if it runs a known build/test/lint tool or a plan Section 7 command. */
export function isVerifyCommand(
  cmd: string,
  planCommands: string[] = [],
  opts?: MatchPlanVerifyOptions,
): boolean {
  if (!cmd.trim()) return false
  if (matchPlanVerifyCommand(cmd, planCommands, opts)) return true
  return looksLikeVerifyTool(cmd)
}

export type AggregateVerifyStatus = "none" | "passed" | "failed" | "incomplete" | "unknown"

export interface VerificationSummary {
  status: AggregateVerifyStatus
  missingPlanCommands: string[]
  failedPlanCommands: Array<{ cmd: string; status: VerifyOutcome }>
  failedExtraCommands: Array<{ cmd: string; status: VerifyOutcome }>
  allPlanPassed: boolean
}

/**
 * Aggregate post-edit verification state across ALL observed commands (plan Section 7 + extra).
 * A failed/unknown observation is sticky until re-run (or cleared by a successful edit); a later
 * passing lint command never masks an earlier failed test run.
 */
export function summarizeVerificationState(input: {
  lastEditSeq: number
  lastVerifySeq: number
  lastVerifyStatus: VerifyOutcome | "none"
  planVerifyCommands: string[]
  planVerifyObserved: ReadonlyMap<string, VerifyOutcome>
  extraVerifyByCmd: ReadonlyMap<string, VerifyOutcome>
}): VerificationSummary {
  const missingPlanCommands: string[] = []
  const failedPlanCommands: Array<{ cmd: string; status: VerifyOutcome }> = []
  for (const cmd of input.planVerifyCommands) {
    const outcome = input.planVerifyObserved.get(cmd)
    if (!outcome) missingPlanCommands.push(cmd)
    else if (outcome !== "passed") failedPlanCommands.push({ cmd, status: outcome })
  }
  const failedExtraCommands: Array<{ cmd: string; status: VerifyOutcome }> = []
  for (const [cmd, status] of input.extraVerifyByCmd.entries()) {
    if (status !== "passed") failedExtraCommands.push({ cmd, status })
  }
  const allPlanPassed =
    input.planVerifyCommands.length > 0 &&
    missingPlanCommands.length === 0 &&
    failedPlanCommands.length === 0

  if (input.lastVerifySeq === 0 || (input.lastEditSeq > 0 && input.lastVerifySeq < input.lastEditSeq)) {
    return {
      status: "none",
      missingPlanCommands,
      failedPlanCommands,
      failedExtraCommands,
      allPlanPassed,
    }
  }

  const anyFailed =
    failedPlanCommands.some((c) => c.status === "failed") ||
    failedExtraCommands.some((c) => c.status === "failed") ||
    [...input.planVerifyObserved.values()].some((v) => v === "failed") ||
    [...input.extraVerifyByCmd.values()].some((v) => v === "failed")
  const anyUnknown =
    failedPlanCommands.some((c) => c.status === "unknown") ||
    failedExtraCommands.some((c) => c.status === "unknown") ||
    [...input.planVerifyObserved.values()].some((v) => v === "unknown") ||
    [...input.extraVerifyByCmd.values()].some((v) => v === "unknown")

  let status: AggregateVerifyStatus
  if (anyFailed) status = "failed"
  else if (anyUnknown) status = "unknown"
  else if (input.planVerifyCommands.length > 0 && missingPlanCommands.length > 0) status = "incomplete"
  else if (input.lastVerifyStatus === "passed") status = "passed"
  else if (input.lastVerifyStatus === "failed") status = "failed"
  else if (input.lastVerifyStatus === "unknown") status = "unknown"
  else status = "none"

  return {
    status,
    missingPlanCommands,
    failedPlanCommands,
    failedExtraCommands,
    allPlanPassed,
  }
}

/**
 * True when a coder's post-edit verification is clean enough for the blind-review Speed Guard to
 * skip duplicate test/build runs. In parallel waves each sibling coder owns a subset of the Section 7
 * commands, so 1+ observed pass with zero failed/unknown observations counts as clean.
 * Extra (non-plan) verification commands are checked FIRST: any failed/unknown extra command blocks.
 */
export function isCoderVerifiedCleanForSpeedGuard(input: {
  lastEditSeq: number
  lastVerifySeq: number
  lastVerifyStatus: VerifyOutcome | "none"
  planVerifyCommands: string[]
  planVerifyObserved: ReadonlyMap<string, VerifyOutcome>
  extraVerifyByCmd?: ReadonlyMap<string, VerifyOutcome>
  isParallelWave?: boolean
}): boolean {
  const base =
    input.lastEditSeq > 0 &&
    input.lastVerifySeq >= input.lastEditSeq &&
    input.lastVerifyStatus === "passed"
  if (!base) return false
  if (input.extraVerifyByCmd) {
    for (const outcome of input.extraVerifyByCmd.values()) {
      if (outcome === "failed" || outcome === "unknown") return false
    }
  }
  if (input.planVerifyCommands.length === 0) return true
  if (input.planVerifyCommands.every((pc) => input.planVerifyObserved.get(pc) === "passed")) return true
  if (input.isParallelWave === true) {
    let anyPassed = false
    for (const outcome of input.planVerifyObserved.values()) {
      if (outcome === "passed") anyPassed = true
      else if (outcome === "failed" || outcome === "unknown") return false
    }
    return anyPassed
  }
  return false
}

// ---------------------------------------------------------------------------
// Blind coder-review dispatch vs completion/verdict evidence
// ---------------------------------------------------------------------------

export type ReviewVerdict = "PASS" | "CHANGES_REQUESTED" | "UNKNOWN"

export interface ReviewRunRecord {
  childSessionID: string
  agent: string
  targetEditSeq: number
  status: "running" | "completed" | "failed" | "cancelled"
  verdict?: ReviewVerdict
  startedAt: number
  completedAt?: number
}

const NEGATED_BLOCKING_RE =
  /(?<!no\s+|not\s+|without\s+|non-|nothing\s+)(?<!no\s+\w+\s+|not\s+\w+\s+)\bBLOCKING\b/i
const BLOCKING_HEADING_RE =
  /^(?:[-*+]\s*)?\*{0,2}blocking\s+(?:findings?|issues?|defects?|problems?|gaps?|notes?|changes?|concerns?|items?|blockers?)\b/i
const BLOCKING_NONE_RE =
  /^(?:[-*+]\s*)?\*{0,2}blocking\*{0,2}\s*[:：]\s*\*{0,2}\s*(?:none|no\b|n\/a)\b/i

function hasExplicitBlockingVerdict(text: string): boolean {
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    // Never treat "Blocking Findings: None" / "Blocking Issues: ..." section headings as a verdict.
    if (BLOCKING_HEADING_RE.test(line)) continue
    if (!NEGATED_BLOCKING_RE.test(line)) continue
    if (BLOCKING_NONE_RE.test(line)) continue
    return true
  }
  return false
}

/** Extract an explicit review verdict from the final assistant text of a `coder-review` run. */
export function extractReviewVerdict(text: string): ReviewVerdict {
  if (typeof text !== "string" || !text.trim()) return "UNKNOWN"
  // 1. Explicit `Verdict:` line/token wins (both the PASS and FIX_NEEDED/CLEAN output formats).
  const verdictLine = text.match(
    /^\s*(?:[-*+]\s*)?\*{0,2}verdict\*{0,2}\s*[:：]\s*(.+)$/im,
  )
  if (verdictLine) {
    const verdictValue = verdictLine[1]!
      .replace(/[`*]/g, "")
      .replace(/^_+|_+$/g, "")
      .trim()
    const changesOnLine =
      /^(?:CHANGES[\s_-]+REQUESTED|NEEDS_FIX|FIX_NEEDED|BLOCKING)\b/i.test(verdictValue) ||
      /(?<!no\s+|not\s+|without\s+)\bCHANGES[\s_-]+REQUESTED\b/i.test(verdictValue) ||
      /\b(?:NEEDS_FIX|FIX_NEEDED)\b/i.test(verdictValue)
    if (changesOnLine) return "CHANGES_REQUESTED"
    if (/\b(?:PASS(?:ED)?|APPROVED|NO_BLOCKING|CLEAN)\b/i.test(verdictValue)) return "PASS"
  }
  // 2. Explicit change tokens anywhere in the final answer.
  const explicitChanges =
    /(?<!no\s+|not\s+|without\s+)\bCHANGES[\s_-]+REQUESTED\b/i.test(text) ||
    /\bNEEDS_FIX\b/i.test(text) ||
    /\bFIX_NEEDED\b/i.test(text)
  if (explicitChanges) return "CHANGES_REQUESTED"
  // 3. Explicit pass tokens (PASS / PASSED / APPROVED / NO_BLOCKING / CLEAN).
  const explicitPass =
    /\bPASS(?:ED)?\b/i.test(text) ||
    /\bAPPROVED\b/i.test(text) ||
    /\bNO_BLOCKING\b/i.test(text) ||
    /\bCLEAN\b/i.test(text)
  if (explicitPass) return "PASS"
  // 4. Bare unnegated BLOCKING prose (never section headings like "Blocking Findings: None").
  return hasExplicitBlockingVerdict(text) ? "CHANGES_REQUESTED" : "UNKNOWN"
}

/**
 * Summarize fresh `coder-review` evidence tied to the latest edit. Dispatch/running never counts as
 * completed evidence; only a run completed on the current `lastEditSeq` reports YES.
 */
export function summarizeFreshCoderReviews(input: {
  enabled: boolean
  lastEditSeq: number
  runs: Iterable<ReviewRunRecord>
}): {
  hasValidCompletedForLatestEdit: boolean
  hasActiveOrCompletedForLatestEdit: boolean
  summaryLine: string
} {
  const runs = Array.from(input.runs)
  if (!input.enabled) {
    return {
      hasValidCompletedForLatestEdit: false,
      hasActiveOrCompletedForLatestEdit: false,
      summaryLine: "DISABLED",
    }
  }
  const hasLatest = input.lastEditSeq > 0
  const forLatest = hasLatest ? runs.filter((r) => r.targetEditSeq === input.lastEditSeq) : []
  const completedLatest = forLatest.filter((r) => r.status === "completed")
  const hasValidCompletedForLatestEdit = completedLatest.length > 0
  const hasActiveOrCompletedForLatestEdit = forLatest.some(
    (r) => r.status === "running" || r.status === "completed",
  )

  if (hasValidCompletedForLatestEdit) {
    let verdict: ReviewVerdict = "UNKNOWN"
    if (completedLatest.some((r) => r.verdict === "CHANGES_REQUESTED")) verdict = "CHANGES_REQUESTED"
    else if (completedLatest.some((r) => r.verdict === "PASS")) verdict = "PASS"
    return {
      hasValidCompletedForLatestEdit,
      hasActiveOrCompletedForLatestEdit,
      summaryLine: `YES (completed on latest edit, verdict: ${verdict}; ${completedLatest.length}x this edit, ${runs.length}x total)`,
    }
  }
  if (forLatest.some((r) => r.status === "running")) {
    return {
      hasValidCompletedForLatestEdit,
      hasActiveOrCompletedForLatestEdit,
      summaryLine: `IN_PROGRESS (dispatched on latest edit, awaiting completion — not yet verified)`,
    }
  }
  if (forLatest.length > 0) {
    return {
      hasValidCompletedForLatestEdit,
      hasActiveOrCompletedForLatestEdit,
      summaryLine: `INCOMPLETE (latest review failed/cancelled — rerun before reporting)`,
    }
  }
  if (hasLatest && runs.some((r) => r.targetEditSeq < input.lastEditSeq)) {
    return {
      hasValidCompletedForLatestEdit,
      hasActiveOrCompletedForLatestEdit,
      summaryLine: `STALE (code edited after review)`,
    }
  }
  return {
    hasValidCompletedForLatestEdit,
    hasActiveOrCompletedForLatestEdit,
    summaryLine: `NO (Coder skipped blind self-review)`,
  }
}

// ---------------------------------------------------------------------------
// Watchdog long-build detection & process pre-check
// ---------------------------------------------------------------------------

const ACTIVE_BUILD_PROCESS_SIGNATURES: Array<{ detect: RegExp; signature: RegExp }> = [
  { detect: /\bxcodebuild\b/i, signature: /\b(?:xcodebuild|swift-frontend|swiftc|clang|ld|ibtool|actool)\b/ },
  { detect: /\bgradlew?\b/i, signature: /\b(?:gradle|java|kotlin)\b/ },
  { detect: /\bcargo\b/i, signature: /\b(?:cargo|rustc)\b/ },
  {
    detect: /\bgo\s+(?:test|build)\b/i,
    signature: /\bgo\s+(?:test|build)\b|\/(?:compile|link)\b|\.test\b/,
  },
  {
    detect: /\bswift\s+(?:build|test)\b/i,
    signature: /swift-frontend|swiftc|\bswift\s+(?:build|test)\b|\bclang\b/,
  },
  { detect: /\bdocker\b/i, signature: /\b(?:docker|buildkit)\b/ },
  {
    detect: /\b(?:npm|pnpm|yarn|bun)\b/i,
    signature: /\b(?:vite|webpack|esbuild|tsc|next|rollup|turbo|npm|pnpm|yarn|bun)\b/,
  },
  { detect: /\bbazel\b/i, signature: /\b(?:bazel|java)\b/ },
  { detect: /\bmvn\b/i, signature: /\b(?:mvn|java)\b/ },
  { detect: /\bflutter\b/i, signature: /\b(?:flutter|dart)\b/ },
  { detect: /\bcmake\b/i, signature: /\b(?:cmake|ninja|make|clang|cc)\b/ },
  { detect: /\bpod\s+install\b/i, signature: /\b(?:pod|ruby)\b/ },
]

/** True when a shell command runs a slow full build / full test tool (long-build watchdog tier). */
export function isLongBuildCommand(cmd: string): boolean {
  if (!cmd || !cmd.trim()) return false
  for (const rawSegment of splitSegments(stripQuotes(cmd))) {
    const seg = normalizeVerifySegment(rawSegment)
    if (/^xcodebuild\b/i.test(seg)) return true
    if (/^(?:\.\/)?gradlew?\b/i.test(seg)) return true
    if (/^cargo\s+(?:build|test|clippy|nextest|check)\b/i.test(seg)) return true
    if (/^go\s+(?:test|build)\b/i.test(seg)) {
      if (/(?:^|\s)-race(?:\s|$)|(?:^|\s)\.\/\.\.\.(?:\s|$)/.test(seg)) return true
      continue
    }
    if (/^swift\s+(?:build|test)\b/i.test(seg)) return true
    if (/^docker\s+(?:build|compose\s+build)\b/i.test(seg)) return true
    if (/^bazel\s+(?:build|test)\b/i.test(seg)) return true
    if (/^mvn\b/i.test(seg)) return true
    if (/^cmake\s+--build\b/i.test(seg)) return true
    if (/^flutter\s+(?:build|test)\b/i.test(seg)) return true
    if (/^pod\s+install\b/i.test(seg)) return true
    if (/^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?build\b/i.test(seg)) return true
  }
  return false
}

/** Adaptive watchdog stall threshold: long builds get a higher base, explicit timeouts get grace. */
export function computeWatchdogStallThresholdMs(input: {
  isShell: boolean
  activeShellCmd?: string
  activeToolTimeoutMs?: number | null
  shellStallMs: number
  longBuildStallMs: number
  nonShellStallMs: number
  timeoutGraceMs: number
  maxStallMs: number
}): number {
  if (!input.isShell) return input.nonShellStallMs
  const base = input.activeShellCmd && isLongBuildCommand(input.activeShellCmd)
    ? input.longBuildStallMs
    : input.shellStallMs
  if (input.activeToolTimeoutMs && input.activeToolTimeoutMs > 0) {
    return Math.min(input.maxStallMs, Math.max(base, input.activeToolTimeoutMs + input.timeoutGraceMs))
  }
  return Math.min(input.maxStallMs, base)
}

/**
 * Normalize a `promisify(execFile)` result to stdout text. Node resolves to `{ stdout, stderr }`
 * (NOT a raw string), while raw/mocked callers may pass a string; anything else becomes "".
 */
export function extractExecFileStdout(result: unknown): string {
  if (typeof result === "string") return result
  if (result && typeof result === "object") {
    const stdout = (result as { stdout?: unknown }).stdout
    if (typeof stdout === "string") return stdout
  }
  return ""
}

/**
 * Parse `ps -eo pid,pcpu,state,args` (or `pid,pcpu,state,comm,args`) output and return true only
 * when a live, CPU-active (`pcpu > 0`) process matching the active shell command's build tool exists.
 * Ignores header lines, zombie (`Z*`) / stopped (`T*`) states, `ps` itself, idle daemons (`0.0%` CPU),
 * and bare `node`.
 */
export function hasActiveBuildProcess(psOutput: string, activeShellCmd: string): boolean {
  if (!psOutput || !activeShellCmd) return false
  const signatures = ACTIVE_BUILD_PROCESS_SIGNATURES.filter((entry) =>
    entry.detect.test(activeShellCmd),
  ).map((entry) => entry.signature)
  if (signatures.length === 0) return false

  for (const rawLine of psOutput.split(/\r?\n/)) {
    const m = rawLine.match(/^\s*(\d+)\s+([\d.]+)\s+(\S+)\s+(.*)$/)
    if (!m) continue
    const pcpu = Number.parseFloat(m[2]!)
    const state = m[3]!
    const command = m[4]!.trim()
    if (!Number.isFinite(pcpu) || pcpu <= 0) continue
    if (/^[ZT]/.test(state)) continue
    if (/^(?:\/\S*\/)?ps(?:\s|$)/.test(command)) continue
    if (signatures.some((sig) => sig.test(command))) return true
  }
  return false
}

export function classifyExitCode(exitCode: number | undefined, toolFailed: boolean): VerifyOutcome {
  if (toolFailed) return "failed"
  if (exitCode === undefined) return "unknown"
  return exitCode === 0 ? "passed" : "failed"
}

const KNOWN_COMMAND_BINS = new Set([
  "make", "npm", "pnpm", "yarn", "bun", "npx", "bunx", "pnpx", "node", "deno", "python", "python3", "pytest", "go", "cargo",
  "swift", "xcodebuild", "gradle", "gradlew", "mvn", "bash", "sh", "zsh", "uv", "uvx", "poetry", "pipenv", "dotnet",
  "flutter", "dart", "curl", "docker", "kubectl", "ruby", "bundle", "rake", "php", "composer", "mix", "ctest", "cmake",
  "bazel", "tox", "nox", "jest", "vitest", "tsc", "eslint", "ruff", "mypy", "pyright", "git", "just", "task", "env",
])

/** Whether backticked plan text is an executable command (vs. prose like `all tests pass` / `exit code 0`). */
export function looksLikeShellCommand(text: string): boolean {
  const t = text.trim().replace(/^\$\s+/, "")
  if (!t || t.length < 3) return false
  if (looksLikeVerifyTool(t)) return true
  const { bin } = segmentCommand(t)
  if (!bin) return false
  if (KNOWN_COMMAND_BINS.has(bin) || /^python[0-9.]*$/.test(bin)) return true
  const first = t.replace(ENV_ASSIGN_RE, "").split(/\s+/)[0]!
  // Explicit script paths: ./scripts/repro.sh, bin/check, tools/verify.py
  return /^(?:\.{1,2}\/|\/)?[\w.@-]+(?:\/[\w.@-]+)+$/.test(first) || /^\.\/[\w.@-]+$/.test(first)
}

// ---------------------------------------------------------------------------
// Plan parsing
// ---------------------------------------------------------------------------

/** Lower-case source/config file extensions accepted for plan paths that do not exist on disk yet. */
const KNOWN_FILE_EXTS = new Set(
  (
    "ts tsx js jsx mjs cjs mts cts json jsonc json5 yaml yml toml ini cfg conf env md mdx txt rst csv tsv " +
    "py pyi ipynb go rs java kt kts scala groovy gradle swift m mm h hh hpp hxx c cc cpp cxx cs fs vb " +
    "rb php pl pm lua r dart ex exs erl hrl clj cljs elm hs ml zig nim sol " +
    "sh bash zsh fish ps1 bat cmd sql prisma graphql gql proto thrift avsc " +
    "html htm css scss sass less styl vue svelte astro xml xsd plist xib storyboard strings stringsdict arb " +
    "lock sum mod properties pbxproj xcconfig entitlements tf tfvars hcl dockerfile svg png jpg jpeg gif webp ico"
  ).split(/\s+/),
)
const KNOWN_EXTENSIONLESS_FILES = /^(?:Makefile|Dockerfile|Containerfile|Gemfile|Rakefile|Procfile|Podfile|Brewfile|Justfile|Taskfile|LICENSE|CODEOWNERS|BUILD|WORKSPACE|go\.work)$/

export type PathKind = "file" | "dir" | undefined

function looksLikeFilePath(candidate: string): boolean {
  const s = candidate.trim()
  if (!s || s.length > 260) return false
  if (/\s/.test(s)) return false
  if (s.startsWith("http://") || s.startsWith("https://") || s.startsWith("--")) return false
  // Symbols / expressions, not paths: `!e.Disabled`, `foo()`, `a=b`, `x->y`, `ns::f`, `$VAR`, `<T>`
  if (/^[!$@#&=<>]|[(){}\[\]=,;'"|<>]|::|->/.test(s)) return false
  if (/^v?\d+(?:\.\d+)+$/.test(s)) return false
  if (
    s.startsWith("/") &&
    !/^\/(?:Users|home|tmp|private|var|etc|opt|usr|srv|mnt|Volumes|workspace|app)\//.test(s)
  ) {
    return false
  }
  if (/^(?:create|modify|delete|update|add|new|edit|read|run)$/i.test(s)) return false
  if (KNOWN_EXTENSIONLESS_FILES.test(s)) return true
  return s.includes("/") || s.includes("*") || /[a-zA-Z0-9_-]+\.[a-zA-Z][a-zA-Z0-9]{0,9}$/.test(s)
}

/**
 * A candidate is only kept when it is verifiably a path: it exists on disk, contains a glob, or its
 * basename has a known source extension / well-known extensionless name. This drops symbol names that
 * merely look like `a.b` (`TemplateBriefComposer.Compose`, `p.TS`, `anchors.ios`) and prose like `if/elif`.
 * Existing directories become `dir/**` so a Scope Guard never blocks the files inside them.
 */
function acceptPlanPath(raw: string, statPath?: (p: string) => PathKind): string | undefined {
  const norm = normalizeRelPath(raw)
  if (!norm) return undefined
  const kind = statPath?.(norm)
  if (kind === "dir") return norm.endsWith("/**") ? norm : `${norm}/**`
  if (kind === "file") return norm
  if (norm.includes("*")) return norm
  const base = path.posix.basename(norm)
  if (KNOWN_EXTENSIONLESS_FILES.test(base)) return norm
  if (base.startsWith(".") && base.length > 1) return norm // dotfiles: .env.example, .eslintrc
  const dot = base.lastIndexOf(".")
  if (dot > 0 && KNOWN_FILE_EXTS.has(base.slice(dot + 1))) return norm
  return undefined
}

function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "")
}

interface SectionMatcher {
  (lowerTitle: string): boolean
}

function* iterateSection(content: string, matches: SectionMatcher): Generator<{ line: string; inFence: boolean }> {
  const lines = content.split(/\r?\n/)
  let sectionLevel: number | null = null
  let inCodeFence = false
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inCodeFence = !inCodeFence
      if (sectionLevel !== null) yield { line: "", inFence: inCodeFence }
      continue
    }
    if (!inCodeFence) {
      const headingMatch = line.match(/^(#{1,6})\s+(.+)$/)
      if (headingMatch) {
        const level = headingMatch[1]!.length
        const title = headingMatch[2]!.toLowerCase()
        if (sectionLevel === null) {
          if (matches(title)) sectionLevel = level
          continue
        }
        if (level <= sectionLevel) return
      }
    }
    if (sectionLevel === null) continue
    yield { line, inFence: inCodeFence }
  }
}

const isAllowedFilesSectionTitle = (title: string): boolean =>
  title.includes("allowed files") ||
  title.includes("file-by-file") ||
  title.includes("change plan") ||
  title.includes("允许修改") ||
  title.includes("文件清单")

const isVerifySectionTitle = (title: string): boolean =>
  title.includes("verification command") ||
  title.includes("verify command") ||
  title.includes("reproduction & verification") ||
  title.includes("验证命令") ||
  title.includes("复现与验证")

function sectionHeadingExists(content: string, matches: SectionMatcher): boolean {
  let inCodeFence = false
  for (const line of content.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inCodeFence = !inCodeFence
      continue
    }
    if (inCodeFence) continue
    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/)
    if (headingMatch && matches(headingMatch[2]!.toLowerCase())) return true
  }
  return false
}

export function parseAllowedFilesFromPlanContent(
  content: string,
  statPath?: (p: string) => PathKind,
): string[] {
  const found = new Set<string>()
  const add = (raw: string) => {
    if (!looksLikeFilePath(raw)) return
    const accepted = acceptPlanPath(raw, statPath)
    if (accepted) found.add(accepted)
  }
  for (const { line, inFence } of iterateSection(content, isAllowedFilesSectionTitle)) {
    if (inFence) {
      // Fenced code blocks inside the Allowed Files section: accept the first backticked or
      // path-like token per line, ignoring blank/comment/fence-header lines.
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//") || /^```/.test(trimmed)) {
        continue
      }
      const backtick = trimmed.match(/`([^`]+)`/)
      if (backtick) {
        add(backtick[1]!.trim())
        continue
      }
      const withoutBullet = trimmed.replace(/^[-*+]\s+/, "").replace(/^\d+[.)]\s+/, "")
      const tokenMatch = withoutBullet.match(/^[^\s:：,;()]+/)
      if (tokenMatch) add(tokenMatch[0]!.replace(/[`"'.,;]+$/g, ""))
      continue
    }
    for (const match of line.matchAll(/`([^`]+)`/g)) add(match[1]!.trim())
    const bulletMatch = line.match(/^\s*[-*]\s+(?:\[.\]\s+)?([^\s`():：]+)(?:\s|$)/)
    if (bulletMatch) add(bulletMatch[1]!.trim())
  }
  return Array.from(found)
}

/** Extract the exact commands listed in the plan's "Verification Commands" section (Section 7). */
export function parseVerifyCommandsFromPlanContent(content: string): string[] {
  const found = new Set<string>()
  for (const { line, inFence } of iterateSection(content, isVerifySectionTitle)) {
    if (inFence) {
      const t = line.trim().replace(/^\$\s+/, "")
      if (t && !t.startsWith("#") && looksLikeShellCommand(t)) found.add(t)
      continue
    }
    for (const match of line.matchAll(/`([^`]+)`/g)) {
      const raw = match[1]!.trim().replace(/^\$\s+/, "")
      // Real commands only — never prose (`all tests pass`, `exit code 0`) or bare file paths.
      if (!looksLikeShellCommand(raw)) continue
      if (/\s/.test(raw) || looksLikeVerifyTool(raw) || /^\.\/|\.(?:sh|bash|zsh)$/.test(raw)) found.add(raw)
    }
    if (found.size >= 12) break
  }
  return Array.from(found).slice(0, 12)
}

export function readPlanFile(planPath: string): string {
  try {
    return fs.readFileSync(planPath, "utf8")
  } catch {
    return ""
  }
}

export type PlanParseStatus = "ok" | "missing_sections" | "read_error"

export interface PlanSnapshot {
  planPath: string
  /** 12-char sha256 hex of the raw plan content, or `"read_error"`. */
  version: string
  parseStatus: PlanParseStatus
  allowedFiles: string[]
  allowedSectionFound: boolean
  verifyCommands: string[]
  verifySectionFound: boolean
}

function hashPlanContent(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex").slice(0, 12)
}

function emptyReadErrorSnapshot(planPath: string): PlanSnapshot {
  return {
    planPath,
    version: "read_error",
    parseStatus: "read_error",
    allowedFiles: [],
    allowedSectionFound: false,
    verifyCommands: [],
    verifySectionFound: false,
  }
}

/** Parse raw plan content (or `null`/`undefined` for unreadable) into an atomic snapshot. */
export function parsePlanSnapshot(
  planPath: string,
  content: string | null | undefined,
  statPath?: (p: string) => PathKind,
): PlanSnapshot {
  if (content === null || content === undefined) return emptyReadErrorSnapshot(planPath)
  const allowedFiles = parseAllowedFilesFromPlanContent(content, statPath)
  const verifyCommands = parseVerifyCommandsFromPlanContent(content)
  const allowedSectionFound = sectionHeadingExists(content, isAllowedFilesSectionTitle)
  const verifySectionFound = sectionHeadingExists(content, isVerifySectionTitle)
  return {
    planPath,
    version: hashPlanContent(content),
    parseStatus: allowedSectionFound && verifySectionFound ? "ok" : "missing_sections",
    allowedFiles,
    allowedSectionFound,
    verifyCommands,
    verifySectionFound,
  }
}

/** Read a plan file from disk into a snapshot; any read error yields `parseStatus: "read_error"`. */
export function readPlanSnapshot(
  planPath: string,
  statPath?: (p: string) => PathKind,
): PlanSnapshot {
  try {
    const content = fs.readFileSync(planPath, "utf8")
    return parsePlanSnapshot(planPath, content, statPath)
  } catch {
    return emptyReadErrorSnapshot(planPath)
  }
}

function expandHomeDir(p: string): string {
  return p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p
}

/**
 * True when `rawPath` points to an A/B execution / fix plan markdown file:
 * - `<workdir>/.opencode/docs/plans/.../*.md` (default in-project location)
 * - `<workdir>/.opencode/docs/<file>.md` (flat under `.opencode/docs/`, excluding `issues/`)
 * - `<workdir>/.opencode/plans/.../*.md` (legacy in-project location)
 * - `<legacyPlanDir>/.../*.md` (legacy `~/.opencode/plan/`)
 */
export function isPlanDocPath(rawPath: string, workdir: string, legacyPlanDir: string): boolean {
  if (!rawPath || !rawPath.trim().toLowerCase().endsWith(".md")) return false
  const expanded = expandHomeDir(rawPath.trim())
  const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(workdir, expanded)
  const norm = resolved.replace(/\\/g, "/")
  const normLegacy = path.resolve(legacyPlanDir).replace(/\\/g, "/").replace(/\/+$/, "")
  if (normLegacy && norm.startsWith(`${normLegacy}/`)) return true

  const normWorkdir = path.resolve(workdir).replace(/\\/g, "/").replace(/\/+$/, "")
  const rel = norm.startsWith(`${normWorkdir}/`) ? norm.slice(normWorkdir.length + 1) : ""
  if (rel) {
    if (rel.startsWith(`${DOCS_ISSUES_REL_DIR}/`)) return false
    if (rel.startsWith(`${DOCS_PLANS_REL_DIR}/`)) return true
    if (rel.startsWith(`${DOCS_REL_DIR}/`)) return true
    if (rel.startsWith(".opencode/plans/")) return true
  }
  return norm.includes("/.opencode/plans/") || norm.includes("/.opencode/docs/plans/")
}

const PLAN_PATH_IN_TEXT_RE =
  /(?:~\/|(?:\/[^\s`"'()<>]+)?\/|\.?\/)?\.opencode\/(?:docs\/(?!issues\/)|plans?\/)[^\s`"'()<>]+?\.md\b/g

const PLAN_PATH_CUE_RE = /(?:\b(?:execute|follow|implement)\b|plan\s*:|按照|执行)/i

/**
 * Extract an existing plan file path referenced in a prompt. When multiple existing plans appear:
 * prefer the one immediately preceded by an execution cue (`execute` / `follow` / `implement` /
 * `plan:` / `按照` / `执行`), otherwise the last existing `.opencode/docs/plans/` path, otherwise
 * the last existing match. Never treats `.opencode/docs/issues/` as a plan.
 */
export function extractPlanPathFromText(
  promptText: string,
  workdir: string,
  exists: (absPath: string) => boolean = fs.existsSync,
): string | undefined {
  if (!promptText) return undefined
  const candidates: Array<{ raw: string; index: number }> = []
  let m: RegExpExecArray | null
  PLAN_PATH_IN_TEXT_RE.lastIndex = 0
  while ((m = PLAN_PATH_IN_TEXT_RE.exec(promptText)) !== null) {
    candidates.push({ raw: m[0], index: m.index })
  }
  const existing: Array<{ resolved: string; index: number }> = []
  for (const candidate of candidates) {
    const expanded = expandHomeDir(candidate.raw)
    const resolved = path.isAbsolute(expanded)
      ? path.resolve(expanded)
      : path.resolve(workdir, expanded)
    if (exists(resolved)) existing.push({ resolved, index: candidate.index })
  }
  if (existing.length === 0) return undefined
  if (existing.length === 1) return existing[0]!.resolved
  const cued = existing.filter(({ index }) =>
    PLAN_PATH_CUE_RE.test(promptText.slice(Math.max(0, index - 40), index)),
  )
  if (cued.length > 0) return cued[cued.length - 1]!.resolved
  const preferred = existing.filter(({ resolved }) =>
    resolved.replace(/\\/g, "/").includes(`/${DOCS_PLANS_REL_DIR}/`),
  )
  if (preferred.length > 0) return preferred[preferred.length - 1]!.resolved
  return existing[existing.length - 1]!.resolved
}

// ---------------------------------------------------------------------------
// Subagent live-state helpers
// ---------------------------------------------------------------------------

/**
 * Determine whether a host session record represents a finished session.
 *
 * Active running state is checked FIRST: multi-round resumed coder sessions can still carry a
 * stale prior-round `outcome` while `time.busy > time.idle`, so outcome alone must never mark them done.
 */
export function isSessionDoneFromInfo(info: unknown): { done: boolean; outcome?: string } {
  if (!info || typeof info !== "object") return { done: false }
  const obj = info as Record<string, any>
  const busy = obj?.time?.busy
  const idle = obj?.time?.idle
  const status = obj?.status

  if (status === "busy" || status === "running") return { done: false }
  if (typeof busy === "number" && (typeof idle !== "number" || busy > idle)) return { done: false }

  const rawOutcome = obj?.outcome ?? obj?.idleOutcome ?? obj?.idle_outcome
  const hasOutcome = Boolean(obj?.outcome || obj?.idleOutcome || obj?.idle_outcome)
  const idled = typeof idle === "number" && (typeof busy !== "number" || idle >= busy)
  if (hasOutcome || status === "idle" || idled) {
    return { done: true, outcome: rawOutcome ?? "idle" }
  }
  return { done: false }
}

/**
 * Reconcile locally cached live items for `rootSessionID` against authoritative server snapshot items.
 * Ghost `running` entries are dropped when confirmed by `checkedChildSessionIDs` (or when the server
 * omits `checkedChildSessionIDs`); entries whose host check hit a transient error are preserved for retry.
 */
export function reconcileRootLiveItems<T extends { rootSessionID: string; childSessionID: string; status: string }>(
  prev: Record<string, T>,
  rootSessionID: string,
  serverItems: T[],
  checkedChildSessionIDs?: string[],
): Record<string, T> {
  const checkedSet = checkedChildSessionIDs ? new Set(checkedChildSessionIDs) : undefined
  const serverByChild = new Map<string, T>()
  for (const item of serverItems) serverByChild.set(item.childSessionID, item)

  const next: Record<string, T> = {}
  for (const [key, item] of Object.entries(prev)) {
    if (item.rootSessionID !== rootSessionID) {
      next[key] = item
      continue
    }
    if (serverByChild.has(item.childSessionID)) continue // authoritative copy inserted below
    if (item.status === "running" && (!checkedSet || checkedSet.has(item.childSessionID))) continue // prune ghost
    next[key] = item
  }
  for (const item of serverItems) next[item.childSessionID] = item
  return next
}

const EXPLORE_MODEL_SPEC_RE =
  /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._@:/-]*(?:#[A-Za-z0-9][A-Za-z0-9._-]*)?$/

/**
 * Normalize the `exploreModel` setting: `""` = default Model B routing, `"inherit"` / `"modelA"`
 * = keep the primary Model A (no override), or a valid `provider/model[#variant]` spec.
 * Invalid values normalize to `""`.
 */
export function parseExploreModelSpec(val: unknown): string {
  if (typeof val !== "string") return ""
  const trimmed = val.trim()
  if (!trimmed) return ""
  const lower = trimmed.toLowerCase()
  if (lower === "inherit" || lower === "modela") return "inherit"
  if (!EXPLORE_MODEL_SPEC_RE.test(trimmed)) return ""
  return trimmed
}

// ---------------------------------------------------------------------------
// Effort levels (verification intensity + model reasoning variant presets)
// ---------------------------------------------------------------------------

export type ABEffort = "low" | "medium" | "high"

export interface ABEffortPreset {
  planReviewMode: "off" | "auto" | "always"
  freshCoderReview: boolean
  reviewMode: "stateful" | "hybrid" | "fresh"
  /** Default reasoning/thinking variant applied ONLY when the configured model has no explicit `#variant`. */
  modelAVariant: "low" | "medium" | "high"
  modelBVariant: "low" | "medium" | "high"
  reviewVariant: "low" | "medium" | "high"
  /** Variant applied to A/B-routed `explore` subagents running on Model B or a custom explore model. */
  exploreVariant: "low" | "medium"
  /** Max LLM turns for read-only blind reviewers before appending a hard converge-now budget nudge. */
  reviewStepBudget: number
  /** Asymmetric max LLM turns for cheap Model B blind reviewers (plan-review-impl / coder-review). */
  reviewStepBudgetB: number
  /** Wall-clock budget (ms) for read-only blind reviewers before the same converge-now nudge. */
  reviewTimeBudgetMs: number
}

export const EFFORT_PRESETS: Record<ABEffort, ABEffortPreset> = {
  low: {
    planReviewMode: "off",
    freshCoderReview: false,
    reviewMode: "stateful",
    modelAVariant: "low",
    modelBVariant: "low",
    reviewVariant: "low",
    exploreVariant: "low",
    reviewStepBudget: 5,
    reviewStepBudgetB: 6,
    reviewTimeBudgetMs: 3 * 60_000,
  },
  medium: {
    planReviewMode: "auto",
    freshCoderReview: false,
    reviewMode: "hybrid",
    modelAVariant: "medium",
    // Keep Coder at `medium` (NOT `low`) so implementation accuracy & plan fidelity never regress.
    modelBVariant: "medium",
    reviewVariant: "low",
    exploreVariant: "low",
    reviewStepBudget: 6,
    reviewStepBudgetB: 9,
    reviewTimeBudgetMs: 5 * 60_000,
  },
  high: {
    planReviewMode: "always",
    freshCoderReview: true,
    reviewMode: "hybrid",
    modelAVariant: "high",
    modelBVariant: "medium",
    reviewVariant: "medium",
    exploreVariant: "medium",
    reviewStepBudget: 9,
    reviewStepBudgetB: 12,
    reviewTimeBudgetMs: 8 * 60_000,
  },
}

export function parseEffort(val: unknown): ABEffort | undefined {
  if (typeof val !== "string") return undefined
  const lower = val.trim().toLowerCase()
  if (lower === "low" || lower === "fast" || lower === "quick") return "low"
  if (lower === "medium" || lower === "med" || lower === "normal" || lower === "balanced" || lower === "default") {
    return "medium"
  }
  if (lower === "high" || lower === "thorough" || lower === "deep" || lower === "strict" || lower === "full") {
    return "high"
  }
  return undefined
}

/**
 * Append `#variant` to a `provider/model` spec ONLY when the spec does not already carry an explicit `#variant`.
 * User-specified variants (e.g. `google/gemini-2.5-pro#xhigh`) are always preserved untouched.
 */
export function applyDefaultVariant(
  modelSpec: string,
  variant: string | undefined,
  /** When given, the variant is only appended if this returns true (the model actually declares it). */
  supportsVariant?: (modelSpec: string, variant: string) => boolean,
): string {
  const trimmed = modelSpec.trim()
  if (!trimmed || !variant) return trimmed
  const slashIdx = trimmed.indexOf("/")
  if (slashIdx <= 0 || slashIdx === trimmed.length - 1) return trimmed
  if (trimmed.includes("#")) return trimmed
  const v = variant.trim()
  if (supportsVariant && !supportsVariant(trimmed, v)) return trimmed
  return `${trimmed}#${v}`
}

/**
 * Collect `provider/model -> declared variant names` from opencode.json-shaped objects
 * (`providers` in V2, `provider` in V1). Models without a `variants` map are omitted.
 */
export function collectDeclaredVariants(configs: unknown[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>()
  for (const raw of configs) {
    if (!raw || typeof raw !== "object") continue
    const obj = raw as Record<string, any>
    for (const providers of [obj.providers, obj.provider]) {
      if (!providers || typeof providers !== "object") continue
      for (const [pid, pCfg] of Object.entries(providers)) {
        const models = (pCfg as any)?.models
        if (!models || typeof models !== "object") continue
        for (const [mid, mCfg] of Object.entries(models)) {
          const variants = (mCfg as any)?.variants
          if (!variants || typeof variants !== "object") continue
          const names = Object.keys(variants)
          if (names.length === 0) continue
          const key = `${pid}/${mid}`
          const set = out.get(key) ?? new Set<string>()
          for (const n of names) set.add(n)
          out.set(key, set)
        }
      }
    }
  }
  return out
}

/**
 * Host-provided code-mode namespaces (OpenCode API, automations, media generation). Not declared in
 * opencode.json, so they are listed here; harmless when a host build does not register them.
 */
export const HOST_CODEMODE_NAMESPACES = ["opencode", "automation", "generate_image", "generate_video"]

/** MCP server names from opencode.json-shaped objects: V2 `mcp.servers.<name>`, V1 `mcp.<name>`. */
export function collectMcpServerNames(configs: unknown[]): string[] {
  const out = new Set<string>()
  for (const raw of configs) {
    const mcp = (raw as any)?.mcp
    if (!mcp || typeof mcp !== "object") continue
    const servers = mcp.servers && typeof mcp.servers === "object" ? mcp.servers : mcp
    for (const name of Object.keys(servers)) if (name && name !== "servers") out.add(name)
  }
  return Array.from(out)
}

/**
 * Permission rules that hide every MCP / host code-mode tool from an agent. The host drops a tool from
 * both the direct tool list and the code-mode catalogue when its id is denied (glob match on the action),
 * and it registers MCP tools as `<server>_<tool>` (non-identifier chars sanitized to `_`).
 * NOTE: deny the tools, never `execute` itself: with code mode off the host exposes every MCP tool
 * as a separate direct tool, which costs far more context than the compact code-mode catalogue.
 */
export function mcpToolDenyRules(serverNames: string[]): { action: string; resource: string; effect: "deny" }[] {
  const prefixes = new Set<string>()
  for (const name of [...serverNames, ...HOST_CODEMODE_NAMESPACES]) {
    prefixes.add(name)
    prefixes.add(name.replace(/[^A-Za-z0-9_]/g, "_"))
  }
  return Array.from(prefixes).flatMap((ns) => [
    { action: ns, resource: "*", effect: "deny" as const },
    { action: `${ns}_*`, resource: "*", effect: "deny" as const },
    { action: `${ns}.*`, resource: "*", effect: "deny" as const },
  ])
}

export function formatDurationMs(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000))
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  return `${min}m${rem < 10 ? "0" : ""}${rem}s`
}

// ---------------------------------------------------------------------------
// Primary Model A cost-saving helpers (explore outsourcing, context watermark)
// ---------------------------------------------------------------------------

const READ_ONLY_EXPLORE_BINS = new Set([
  "rg", "grep", "egrep", "fgrep", "ag", "ack",
  "ls", "find", "fd", "tree", "stat", "file", "pwd", "du", "df", "diff",
  "cat", "head", "tail", "wc", "nl", "sed", "awk", "cut", "tr", "sort", "uniq",
  "less", "more", "jq", "yq", "strings", "xxd", "hexdump", "od",
  "which", "realpath", "dirname", "basename",
])

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  "log", "show", "blame", "grep", "ls-files", "rev-parse", "branch", "tag", "remote",
  "describe", "shortlog", "cat-file", "show-ref", "for-each-ref", "ls-tree",
])

/** True for read-only inspection shell commands (not writes, not `git diff`/`git status`, not verification). */
export function isReadOnlyExploreShell(cmd: string): boolean {
  if (!cmd || !cmd.trim()) return false
  if (isWriteShellCommand(cmd)) return false
  if (isVerifyCommand(cmd)) return false
  const segments = splitSegments(stripQuotes(cmd))
  if (segments.length === 0) return false
  let sawExplore = false
  for (const segment of segments) {
    const { bin, rest } = segmentCommand(segment)
    if (!bin) continue
    if (bin === "cd" || bin === "true") continue
    if (bin === "git") {
      const sub = rest.replace(/^(?:-C\s+\S+\s+|-c\s+\S+\s+|--[\w-]+\s+)*/, "")
      const verb = sub.split(/\s+/)[0] ?? ""
      if (verb === "diff" || verb === "status") return false
      if (!READ_ONLY_GIT_SUBCOMMANDS.has(verb)) return false
      sawExplore = true
      continue
    }
    if (!READ_ONLY_EXPLORE_BINS.has(bin)) return false
    sawExplore = true
  }
  return sawExplore
}

export function buildPrimaryExploreOutsourceNudge(language: "zh" | "en"): string {
  if (language === "en") {
    return "[ab-mode EXPLORE TIP] Several broad read-only exploration calls in a row in the main Model A context. Offload wide search/read sweeps to the Model B `explore` subagent, and batch 3-6 parallel tool calls, to keep main-context tokens down."
  }
  return "[ab-mode EXPLORE TIP] 主会话已连续进行多次大范围只读探索。建议把宽泛的搜索/通读交给 Model B `explore` 子代理，并一次并行发起 3-6 个工具调用，节省 Model A 主上下文 token。"
}

export function buildContextWatermarkNudge(
  language: "zh" | "en",
  tier: 1 | 2,
  totalTokens: number,
): string {
  const k = Math.max(0, Math.round(totalTokens / 1000))
  if (tier === 2) {
    if (language === "en") {
      return `[ab-mode CONTEXT WATERMARK] Main session context is now ~${k}k tokens (>=220k). At this level, >5 min idle risks a full TTL cache miss (~$0.70+/step). After the current checkpoint, recommend \`/compact\` or \`/ab --new <next task>\`.`
    }
    return `[ab-mode CONTEXT WATERMARK] 当前主会话上下文已达 ~${k}k tokens（≥220k）。此水位下空闲超过 5 分钟可能触发整段 TTL 缓存失效（约 $0.70+/步）。当前检查点完成后，建议改用 \`/compact\` 或 \`/ab --new <新任务>\`。`
  }
  if (language === "en") {
    return `[ab-mode CONTEXT WATERMARK] Main session context is now ~${k}k tokens (>=150k). Stay lean: delegate broad exploration to Model B \`explore\`, use \`grep\` + sliced \`read\` (offset/limit), and filter shell output with head/tail to stay under 200k.`
  }
  return `[ab-mode CONTEXT WATERMARK] 当前主会话上下文已达 ~${k}k tokens（≥150k）。请保持精简：大范围探索交给 Model B \`explore\`，用 \`grep\` + 分片 \`read\`（offset/limit）与 head/tail 过滤 shell 输出，把上下文控制在 200k 以下。`
}

// ---------------------------------------------------------------------------
// Self-reflection nudges (trailing tool-result hints, 0 KV-cache break)
// ---------------------------------------------------------------------------

export function buildPlanSelfCheckNudge(language: "zh" | "en"): string {
  if (language === "en") {
    return "[ab-mode PLAN SELF-CHECK] Plan written. Before presenting or delegating, pause and ask yourself: within the current goal (no scope creep or unrelated refactors), can this plan be done better (simpler/safer design, missed callers/edge cases/compat risks, or missing Allowed Files / verification commands)? If yes, refine the affected section with edit; otherwise proceed."
  }
  return "[ab-mode PLAN SELF-CHECK] 方案已写入。在展示给用户或派发 Coder 前，请停下来反问自己：在不扩大目标范围、不做无关重构的前提下，这个方案能否做得更好（更简洁稳妥的设计、遗漏的调用方/边界/兼容风险，或 Allowed Files / 验证命令漏项）？有明确改进请用 edit 精修对应小节；若已清晰无硬伤，直接继续。"
}

export function buildCoderSelfReflectionNudge(
  language: "zh" | "en",
  freshCoderReview: boolean,
  coderReviewAgentID = "coder-review",
): string {
  if (freshCoderReview) {
    if (language === "en") {
      return `[ab-mode STAGE A SELF-REFLECTION] Verification and \`git diff\` both passed. Check your code against the plan: are there bugs, missed edge cases, or ways to do better within plan scope (no out-of-scope refactors)? Fix and re-verify anything meaningful; once ready, immediately launch ONE fresh zero-context \`${coderReviewAgentID}\` subagent for independent review.`
    }
    return `[ab-mode STAGE A SELF-REFLECTION] 验证与 \`git diff\` 均已通过。请你现在结合当前全部代码和执行计划，认真查找是否存在 bug、边界遗漏，以及在计划范围内能否做得更好（不做范围外重构）？如有可修复/可优化点，请先改完并复测；确认已做到最好之后，立即单开一个全新无上下文的 \`${coderReviewAgentID}\` subagent 对代码进行独立 review！`
  }
  if (language === "en") {
    return "[ab-mode SELF-REFLECTION] Verification and `git diff` both passed. Before handing back, check against the plan and ask yourself: within plan scope, can this be done better (hidden bugs, missed edge/error paths, or a clearly cleaner/safer fix — no out-of-scope refactors)? Fix and re-verify anything meaningful; otherwise report back to Architect."
  }
  return "[ab-mode SELF-REFLECTION] 验证与 `git diff` 均已通过。交卷前请结合执行计划最后反问自己：在计划范围内能否做得更好？是否存在隐藏 bug、边界/错误路径遗漏或明显更干净稳妥的写法（不做范围外重构）？有值得改的请先修完并复测；确认已做到位再向 Architect 汇报。"
}

export function buildPostCoderReviewNudge(language: "zh" | "en"): string {
  if (language === "en") {
    return "[ab-mode POST-CODER CHECK] Coder finished this round. While reviewing the diff for correctness and plan fidelity, also ask yourself: within the current goal, can this change be done better (hidden bugs, missed edge cases/callers, or a clearly cleaner/safer approach)? Request another round only for real defects or clearly meaningful improvements — not style nitpicks."
  }
  return "[ab-mode POST-CODER CHECK] Coder 本轮已结束。验收 diff 时除了核对正确性与计划符合度，请顺带反问自己：在当前目标范围内，这份改动能否做得更好（有没有隐蔽 bug、漏掉的边界/调用方，或明显更简洁稳妥的写法）？仅对真实缺陷或明显有价值的改进发起下一轮，不为纯风格吹毛求疵。"
}

export function shouldTriggerCoderSelfReflection(input: {
  editedCount: number
  lastEditSeq: number
  lastVerifySeq: number
  lastVerifyStatus: VerifyOutcome | "none"
  lastDiffSeq: number
  stageBNudgedEditSeq: number
  freshCoderReview: boolean
  freshReviewsThisRound?: number
  selfReflectionNudgesThisRound: number
  aggregateVerifyStatus?: AggregateVerifyStatus
  hasActiveOrCompletedReviewForLatestEdit?: boolean
}): boolean {
  const verifyClean =
    input.aggregateVerifyStatus !== undefined
      ? input.aggregateVerifyStatus === "passed"
      : input.lastVerifySeq >= input.lastEditSeq && input.lastVerifyStatus === "passed"
  const reviewGate = input.freshCoderReview
    ? input.hasActiveOrCompletedReviewForLatestEdit !== undefined
      ? !input.hasActiveOrCompletedReviewForLatestEdit
      : (input.freshReviewsThisRound ?? 0) === 0
    : input.selfReflectionNudgesThisRound === 0
  return (
    input.editedCount > 0 &&
    verifyClean &&
    input.lastDiffSeq >= input.lastEditSeq &&
    input.stageBNudgedEditSeq !== input.lastEditSeq &&
    reviewGate
  )
}

// ---------------------------------------------------------------------------
// Noisy-output & cache-truncation guards
// ---------------------------------------------------------------------------

const NOISY_BINARY_OR_GENERATED_PATH_RE =
  /\.(?:png|jpe?g|gif|webp|bmp|ico|pdf|zip|tar|gz|wasm|map)$/i
const NOISY_GENERATED_BASENAMES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
])
const NOISY_MINIFIED_RE = /\.min\.(?:js|css)$/i

/** True for binary/image archives, minified bundles, source maps, and lockfiles (noisy full reads). */
export function isNoisyBinaryOrGeneratedReadPath(filePath: string): boolean {
  if (typeof filePath !== "string") return false
  const trimmed = filePath.trim()
  if (!trimmed) return false
  const clean = trimmed.split(/[?#]/, 1)[0]!.replace(/\\/g, "/")
  const base = path.posix.basename(clean).toLowerCase()
  if (!base) return false
  if (NOISY_GENERATED_BASENAMES.has(base)) return true
  if (NOISY_MINIFIED_RE.test(base)) return true
  return NOISY_BINARY_OR_GENERATED_PATH_RE.test(base)
}

/** True when the prompt cache was truncated: huge input but almost no cache read. */
export function detectCacheTruncation(inputTokens: number, cacheReadTokens: number): boolean {
  if (!Number.isFinite(inputTokens) || !Number.isFinite(cacheReadTokens)) return false
  return inputTokens >= 300_000 && cacheReadTokens < inputTokens * 0.1
}

export function buildNoisyReadNudge(language: "zh" | "en", filePath: string): string {
  const shown = filePath.length > 120 ? `${filePath.slice(0, 120)}…` : filePath
  if (language === "en") {
    return `[ab-mode NOISY READ] \`${shown}\` is a binary/image/generated file whose contents are huge and stay in your main context for the whole session. Do not read it whole again — use \`grep\`/metadata/scripted inspection, slice with \`offset\`/\`limit\`, or delegate to an \`explore\` subagent.`
  }
  return `[ab-mode NOISY READ] \`${shown}\` 是二进制/图片/生成类文件，完整读取会占用巨量主上下文并持续保留。请勿再次整读——改用 \`grep\`/元数据/脚本化检查、用 \`offset\`/\`limit\` 分片，或交给 \`explore\` 子代理处理。`
}

export function buildHugeExecuteNudge(language: "zh" | "en", chars: number): string {
  const k = Math.max(1, Math.round(chars / 1000))
  if (language === "en") {
    return `[ab-mode HUGE OUTPUT] That command returned ~${k}k chars, which stays in your main context for the whole session. Filter output with \`head\`/\`tail\`/\`grep\`/quiet flags, write large logs to /tmp and read slices, or delegate broad runs to an \`explore\` subagent.`
  }
  return `[ab-mode HUGE OUTPUT] 刚才的命令输出约 ${k}k 字符，会一直留在主上下文。请用 \`head\`/\`tail\`/\`grep\` 或静默参数过滤输出，把大日志写到 /tmp 后分片读取，或交给 \`explore\` 子代理执行。`
}

export function buildCacheTruncationNudge(
  language: "zh" | "en",
  inputTokens: number,
  cacheReadTokens: number,
): string {
  const inputK = Math.max(0, Math.round(inputTokens / 1000))
  const cacheK = Math.max(0, Math.round(cacheReadTokens / 1000))
  if (language === "en") {
    return `[ab-mode CACHE TRUNCATION] Input is ~${inputK}k tokens but cache-read is only ~${cacheK}k (<10%) — the prompt cache appears truncated, so every step pays full uncached price. Run \`/compact\` or start a fresh task with \`/ab --new <task>\` after the current checkpoint.`
  }
  return `[ab-mode CACHE TRUNCATION] 当前输入约 ${inputK}k tokens，但缓存命中仅约 ${cacheK}k（<10%）——提示词缓存疑似被截断，每一步都在按全量未缓存计费。请完成当前检查点后执行 \`/compact\` 或用 \`/ab --new <新任务>\` 开新会话。`
}

// ---------------------------------------------------------------------------
// Phase 2: Blind-review preload navigation pack
// ---------------------------------------------------------------------------

export const PRELOADED_REVIEW_MARKER = "[ab-mode Preloaded Review Context]"

export interface CodeReviewPreloadInput {
  gitStatusShort: string
  gitDiffStat: string
  planPath?: string
  editedFiles?: string[]
  verifySummaryLine?: string
  /** Default 40. */
  maxStatusLines?: number
  /** Default 60. */
  maxDiffLines?: number
}

function truncateReviewLines(
  raw: string,
  maxLines: number,
): { lines: string[]; omitted: number } {
  const normalized = raw.replace(/\r/g, "")
  if (!normalized.trim()) return { lines: [], omitted: 0 }
  const all = normalized.split("\n")
  while (all.length > 0 && all[all.length - 1] === "") all.pop()
  if (all.length <= maxLines) return { lines: all, omitted: 0 }
  return { lines: all.slice(0, maxLines), omitted: all.length - maxLines }
}

/**
 * Read-only navigation preload for cold-start code reviewers (`architect-review` / `coder-review`).
 * Returns `""` when every input field is empty. Never reduces read/diff permissions.
 */
export function buildCodeReviewPreloadBlock(input: CodeReviewPreloadInput): string {
  const status = truncateReviewLines(input.gitStatusShort ?? "", Math.max(1, input.maxStatusLines ?? 40))
  const diff = truncateReviewLines(input.gitDiffStat ?? "", Math.max(1, input.maxDiffLines ?? 60))
  const editedFiles = (input.editedFiles ?? []).filter(Boolean)
  const planPath = (input.planPath ?? "").trim()
  const verifySummaryLine = (input.verifySummaryLine ?? "").trim()
  if (
    status.lines.length === 0 &&
    diff.lines.length === 0 &&
    !planPath &&
    editedFiles.length === 0 &&
    !verifySummaryLine
  ) {
    return ""
  }
  const out: string[] = [
    PRELOADED_REVIEW_MARKER,
    "Read-only navigation index (full source-read and diff access is unchanged). In Turn 1, batch parallel reads of the target files below instead of spending serial turns re-running git status/diff.",
  ]
  if (planPath) out.push(`Plan: ${planPath}`)
  if (editedFiles.length > 0) {
    const shown = editedFiles.slice(0, 25)
    out.push(
      `Edited files (${editedFiles.length}): ${shown.join(", ")}${
        editedFiles.length > shown.length ? `, ... (+${editedFiles.length - shown.length} more files)` : ""
      }`,
    )
  }
  if (verifySummaryLine) out.push(`Verification: ${verifySummaryLine}`)
  if (status.lines.length > 0) {
    out.push("git status --short:")
    for (const line of status.lines) out.push(`  ${line}`)
    if (status.omitted > 0) out.push(`  ... (+${status.omitted} more lines)`)
  }
  if (diff.lines.length > 0) {
    out.push("git diff --stat:")
    for (const line of diff.lines) out.push(`  ${line}`)
    if (diff.omitted > 0) out.push(`  ... (+${diff.omitted} more lines)`)
  }
  return out.join("\n")
}

export interface PlanReviewPreloadInput {
  planPath: string
  snapshot: PlanSnapshot
  fileExistence: Array<{ path: string; exists: boolean }>
}

/**
 * Read-only navigation preload for cold-start plan reviewers (`plan-review-arch` / `plan-review-impl`).
 */
export function buildPlanReviewPreloadBlock(input: PlanReviewPreloadInput): string {
  const planPath = (input.planPath ?? "").trim()
  const snapshot = input.snapshot
  const globRe = /[*?\[]/
  const snapshotFiles = snapshot?.allowedFiles ?? []
  const concreteInput = input.fileExistence.filter((e) => !globRe.test(e.path))
  const inputGlobs = input.fileExistence.filter((e) => globRe.test(e.path)).map((e) => e.path)
  const globFiles = Array.from(
    new Set([...snapshotFiles.filter((p) => globRe.test(p)), ...inputGlobs]),
  ).slice(0, 10)
  const concreteFallback = snapshotFiles
    .filter((p) => !globRe.test(p))
    .map((p) => ({ path: p, exists: false }))
  const entries = (concreteInput.length > 0 ? concreteInput : concreteFallback).slice(0, 30)
  const allowedTotal = Math.max(snapshotFiles.length, concreteInput.length)
  const verifyCommands = (snapshot?.verifyCommands ?? []).slice(0, 12)
  const verifyTotal = snapshot?.verifyCommands?.length ?? 0
  const out: string[] = [
    PRELOADED_REVIEW_MARKER,
    "Read-only navigation index (full source-read and diff access is unchanged). In Turn 1, read the plan and batch parallel reads/greps of the referenced files below.",
    `Plan: ${planPath} (parse: ${snapshot?.parseStatus ?? "unknown"})`,
  ]
  if (allowedTotal > 0) {
    out.push(`Allowed Files (${allowedTotal}):`)
    for (const entry of entries) {
      out.push(`  - [${entry.exists ? "exists" : "new"}] ${entry.path}`)
    }
    for (const glob of globFiles) {
      out.push(`  - [glob] ${glob}`)
    }
    const shown = entries.length + globFiles.length
    if (allowedTotal > shown) {
      out.push(`  ... (+${allowedTotal - shown} more files)`)
    }
  }
  if (verifyCommands.length > 0) {
    out.push(`Verification Commands (${verifyTotal}):`)
    for (const cmd of verifyCommands) out.push(`  - ${cmd}`)
    if (verifyTotal > verifyCommands.length) {
      out.push(`  ... (+${verifyTotal - verifyCommands.length} more commands)`)
    }
  }
  return out.join("\n")
}

// ---------------------------------------------------------------------------
// Phase 2: Coder slow-tool wall-time attribution & heavy-context reuse note
// ---------------------------------------------------------------------------

export const SLOW_TOOL_THRESHOLD_MS = 60_000

export interface SlowToolRecord {
  tool: string
  label: string
  durationMs: number
}

/** Record a slow tool run (>= thresholdMs), keeping the top `limit` entries sorted descending. */
export function recordSlowToolRun(
  existing: readonly SlowToolRecord[],
  entry: SlowToolRecord,
  limit = 3,
  thresholdMs = SLOW_TOOL_THRESHOLD_MS,
): SlowToolRecord[] {
  if (!(entry.durationMs >= thresholdMs)) return [...existing]
  return [...existing, entry]
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, Math.max(0, limit))
}

/**
 * Format the `- Tool wall-time breakdown:` audit line. Returns `undefined` when tool wall time is
 * negligible (<30s) and no slow tools were recorded.
 */
export function formatSlowToolsAuditLine(input: {
  elapsedMs: number
  totalToolWallMs: number
  slowTools: readonly SlowToolRecord[]
}): string | undefined {
  if (input.totalToolWallMs < 30_000 && input.slowTools.length === 0) return undefined
  const elapsed = Math.max(0, input.elapsedMs)
  const toolWall = Math.min(Math.max(0, input.totalToolWallMs), elapsed)
  const modelWait = Math.max(0, elapsed - toolWall)
  let line = `- Tool wall-time breakdown: tools ${formatDurationMs(toolWall)} / model+wait ${formatDurationMs(modelWait)}`
  if (input.slowTools.length > 0) {
    line += `; slow (>=60s): ${input.slowTools
      .map((s) => `${s.label} (${formatDurationMs(s.durationMs)})`)
      .join(", ")}`
  }
  return line
}

/** Advisory note appended when a coder session already carrying heavy context is reused (never denies reuse). */
export function buildCoderReuseHeavyContextNote(input: {
  language: "zh" | "en"
  turns: number
  toolCalls: number
  totalTokens?: number
}): string {
  const ctxText =
    typeof input.totalTokens === "number" && input.totalTokens > 0
      ? input.language === "en"
        ? `, ~${Math.round(input.totalTokens / 1000)}k ctx tokens`
        : `，上下文约 ${Math.round(input.totalTokens / 1000)}k tokens`
      : ""
  if (input.language === "en") {
    return `[ab-mode REUSE NOTE] This coder session already carries heavy context (${input.turns} turns, ${input.toolCalls} tool calls${ctxText}). Reuse is still allowed, but for unrelated or large new work consider a fresh coder to avoid carrying stale context/cost.`
  }
  return `[ab-mode REUSE NOTE] 当前复用的 coder 会话上下文已较重（${input.turns} 轮，${input.toolCalls} 次工具调用${ctxText}）。仍允许继续复用；若是不相关或较大的新任务，建议新开 coder 避免携带陈旧上下文与额外成本。`
}

// ---------------------------------------------------------------------------
// Phase 2: Consecutive single read-only shell/execute parallelization tip
// ---------------------------------------------------------------------------

export function buildSerialBatchTip(language: "zh" | "en"): string {
  if (language === "en") {
    return "[ab-mode PARALLEL TIP] Consecutive single read-only shell/execute turns detected: independent read-only `shell` calls can be batched in parallel in one turn, and independent `execute` calls can be combined via `Promise.allSettled`; keep dependent serial steps unchanged."
  }
  return "[ab-mode PARALLEL TIP] 检测到连续单发只读 shell/execute 轮次：相互独立的只读 `shell` 调用可在同一轮并行批量发起，独立的 `execute` 调用可用 `Promise.allSettled` 合并；有依赖的串行步骤保持不变。"
}
