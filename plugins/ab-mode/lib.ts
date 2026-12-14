/**
 * Pure, host-independent helpers for the ab-mode plugin.
 *
 * Everything here is deterministic and side-effect free (apart from reading a plan file
 * from disk in `readPlanFile`) so it can be unit-tested with `node --test`
 * without the OpenCode host runtime.
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export const HARD_MIN_ROUNDS = 1
export const HARD_MAX_ROUNDS = 20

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

  // Inline interpreter scripts: must look INSIDE quotes / heredocs.
  if (INTERPRETER_INLINE_RE.test(command) && INTERPRETER_WRITE_API_RE.test(command)) return true
  if (
    /<<-?\s*['"]?\w+['"]?/.test(command) &&
    /\b(?:python[0-9.]*|node|ruby|perl)\b/.test(command) &&
    INTERPRETER_WRITE_API_RE.test(command)
  ) {
    return true
  }

  // Keep quoted redirect targets (`> "/tmp/x"`) intact, drop test-expression comparisons (`[[ a > b ]]`).
  const normalized = command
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

/** Exported for other consumers: true when any simple command in `cmd` starts with a verify tool. */
export function looksLikeVerifyTool(cmd: string): boolean {
  return splitSegments(stripQuotes(cmd)).some((seg) => {
    const s = seg.replace(ENV_ASSIGN_RE, "").replace(COMMAND_WRAPPER_RE, "")
    return VERIFY_TOOL_AT_START_RE.test(s)
  })
}

function normalizeCmd(cmd: string): string {
  return cmd.replace(/\s+/g, " ").trim()
}

/**
 * Returns the plan verification command executed by `cmd`, if any. Only forward containment counts
 * (`cd app && make verify` runs `make verify`); a fragment of a plan command (`cd repo`, `npm run`)
 * never counts as running it.
 */
export function matchPlanVerifyCommand(cmd: string, planCommands: string[]): string | undefined {
  const c = normalizeCmd(cmd)
  if (!c) return undefined
  for (const raw of planCommands) {
    const p = normalizeCmd(raw)
    if (p.length < 4) continue
    if (c === p) return raw
    const idx = c.indexOf(p)
    if (idx < 0) continue
    const before = idx === 0 ? "" : c[idx - 1]!
    const after = c[idx + p.length] ?? ""
    const okBefore = idx === 0 || /[\s;&|(]/.test(before)
    const okAfter = after === "" || /[\s;&|)]/.test(after)
    if (okBefore && okAfter) return raw
  }
  return undefined
}

/** A shell command counts as verification only if it runs a known build/test/lint tool or a plan Section 7 command. */
export function isVerifyCommand(cmd: string, planCommands: string[] = []): boolean {
  if (!cmd.trim()) return false
  if (matchPlanVerifyCommand(cmd, planCommands)) return true
  return looksLikeVerifyTool(cmd)
}

export type VerifyOutcome = "passed" | "failed" | "unknown"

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

function looksLikeFilePath(candidate: string): boolean {
  const s = candidate.trim()
  if (!s || s.length > 260) return false
  if (/\s/.test(s)) return false
  if (s.startsWith("http://") || s.startsWith("https://") || s.startsWith("--")) return false
  if (/^v?\d+(?:\.\d+)+$/.test(s)) return false
  if (
    s.startsWith("/") &&
    !/^\/(?:Users|home|tmp|private|var|etc|opt|usr|srv|mnt|Volumes|workspace|app)\//.test(s)
  ) {
    return false
  }
  if (/^(?:create|modify|delete|update|add|new|edit|read|run)$/i.test(s)) return false
  return s.includes("/") || s.includes("*") || /[a-zA-Z0-9_-]+\.[a-zA-Z][a-zA-Z0-9]{0,9}$/.test(s)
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

export function parseAllowedFilesFromPlanContent(content: string): string[] {
  const found = new Set<string>()
  const isAllowedSection = (title: string) =>
    title.includes("allowed files") ||
    title.includes("file-by-file") ||
    title.includes("change plan") ||
    title.includes("允许修改") ||
    title.includes("文件清单")
  for (const { line, inFence } of iterateSection(content, isAllowedSection)) {
    if (inFence) continue
    for (const match of line.matchAll(/`([^`]+)`/g)) {
      const raw = match[1]!.trim()
      if (looksLikeFilePath(raw)) found.add(normalizeRelPath(raw))
    }
    const bulletMatch = line.match(/^\s*[-*]\s+(?:\[.\]\s+)?([^\s`():：]+)(?:\s|$)/)
    if (bulletMatch) {
      const raw = bulletMatch[1]!.trim()
      if (looksLikeFilePath(raw)) found.add(normalizeRelPath(raw))
    }
  }
  return Array.from(found)
}

/** Extract the exact commands listed in the plan's "Verification Commands" section (Section 7). */
export function parseVerifyCommandsFromPlanContent(content: string): string[] {
  const found = new Set<string>()
  const isVerifySection = (title: string) =>
    title.includes("verification command") ||
    title.includes("verify command") ||
    title.includes("reproduction & verification") ||
    title.includes("验证命令") ||
    title.includes("复现与验证")
  for (const { line, inFence } of iterateSection(content, isVerifySection)) {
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
  /** Max LLM turns for read-only blind reviewers before appending a hard converge-now budget nudge. */
  reviewStepBudget: number
}

export const EFFORT_PRESETS: Record<ABEffort, ABEffortPreset> = {
  low: {
    planReviewMode: "off",
    freshCoderReview: false,
    reviewMode: "stateful",
    modelAVariant: "low",
    modelBVariant: "low",
    reviewVariant: "low",
    reviewStepBudget: 6,
  },
  medium: {
    planReviewMode: "auto",
    freshCoderReview: false,
    reviewMode: "hybrid",
    modelAVariant: "medium",
    // Keep Coder at `medium` (NOT `low`) so implementation accuracy & plan fidelity never regress.
    modelBVariant: "medium",
    reviewVariant: "low",
    reviewStepBudget: 7,
  },
  high: {
    planReviewMode: "always",
    freshCoderReview: true,
    reviewMode: "hybrid",
    modelAVariant: "high",
    modelBVariant: "medium",
    reviewVariant: "medium",
    reviewStepBudget: 11,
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
export function applyDefaultVariant(modelSpec: string, variant: string | undefined): string {
  const trimmed = modelSpec.trim()
  if (!trimmed || !variant) return trimmed
  const slashIdx = trimmed.indexOf("/")
  if (slashIdx <= 0 || slashIdx === trimmed.length - 1) return trimmed
  if (trimmed.includes("#")) return trimmed
  return `${trimmed}#${variant.trim()}`
}

export function formatDurationMs(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000))
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  return `${min}m${rem < 10 ? "0" : ""}${rem}s`
}
