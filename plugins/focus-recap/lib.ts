/**
 * Pure, host-independent helpers for the focus-recap plugin (unit-testable with `node --test`).
 */
import fs from "node:fs"

export type RecapOutcome = "succeeded" | "failed" | "interrupted"

const OUTCOME_RANK: Record<RecapOutcome, number> = { succeeded: 0, interrupted: 1, failed: 2 }

/** When several terminal events arrive for one execution, the most severe one wins. */
export function strongerOutcome(a: RecapOutcome | undefined, b: RecapOutcome): RecapOutcome {
  if (!a) return b
  return OUTCOME_RANK[b] > OUTCOME_RANK[a] ? b : a
}

export function parseModelRef(spec: unknown): { providerID: string; id: string } | undefined {
  if (typeof spec !== "string") return undefined
  const trimmed = spec.trim()
  if (!trimmed) return undefined
  const idx = trimmed.indexOf("/")
  if (idx <= 0 || idx === trimmed.length - 1) return undefined
  return { providerID: trimmed.slice(0, idx), id: trimmed.slice(idx + 1) }
}

/** First `small_model` found in the given opencode.json files (project config first, then global). */
export function readSmallModelFromConfigs(
  configPaths: string[],
): { providerID: string; id: string } | undefined {
  for (const p of configPaths) {
    try {
      if (!fs.existsSync(p)) continue
      const raw = JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, unknown>
      const ref = parseModelRef(raw?.small_model)
      if (ref) return ref
    } catch {
      // Ignore malformed configs.
    }
  }
  return undefined
}

export interface AnchorLike {
  topic: string
  constraints: string[]
  outOfScope: string[]
  locked: boolean
  source: "auto" | "manual" | "plan"
}

export type AnchorDecision = { action: "keep" } | { action: "replace"; topic: string; constraints: unknown; outOfScope: unknown }

/**
 * Decide whether a helper-model response should replace the stored Focus Anchor.
 *
 * KV-cache rationale: the anchor is rendered into a session instruction entry, so every rewrite
 * invalidates the cached prompt from that entry onward. Re-extracting on every user message made the
 * LLM re-word constraints constantly; now the anchor is only replaced on a real change:
 *  - `{"keep": true}` from the helper keeps the previous anchor byte-identical;
 *  - a plan-sourced anchor (approved A/B plan) is sticky unless the user explicitly pivots;
 *  - for auto anchors without a pivot, only genuinely new/changed rules replace the anchor, and
 *    `prev.topic` is preserved so cosmetic topic rewording never churns the instruction entry;
 *  - an explicit `/focus refresh` (force) always replaces.
 */
function normalizeRuleSet(value: unknown): Set<string> {
  const out = new Set<string>()
  if (!Array.isArray(value)) return out
  for (const item of value) {
    if (typeof item !== "string") continue
    const normalized = item.trim().replace(/\s+/g, " ").toLowerCase()
    if (normalized) out.add(normalized)
  }
  return out
}

/** True when the two rule sets differ (additions, removals or edits), ignoring case, spacing and order. */
function hasSubstantiveRuleChange(prevRules: unknown, nextRules: unknown): boolean {
  const prevSet = normalizeRuleSet(prevRules)
  const nextSet = normalizeRuleSet(nextRules)
  if (prevSet.size !== nextSet.size) return true
  for (const rule of nextSet) {
    if (!prevSet.has(rule)) return true
  }
  return false
}

export function decideAnchorUpdate(
  prev: AnchorLike | null,
  parsed: Record<string, any> | null,
  force: boolean,
): AnchorDecision {
  if (!parsed) return { action: "keep" }
  const hasTopic = typeof parsed.topic === "string" && parsed.topic.trim().length > 0
  if (!force && prev) {
    if (parsed.keep === true) return { action: "keep" }
    if (prev.source === "plan" && parsed.pivot !== true) return { action: "keep" }
    if (prev.source === "auto" && parsed.pivot !== true) {
      // Fall back to previous rules when the helper omits a field instead of wiping existing
      // constraints; keep `prev.topic` so non-pivot rule changes don't churn anchor wording.
      const nextConstraints = Array.isArray(parsed.constraints)
        ? parsed.constraints
        : prev.constraints
      const nextOutOfScope = Array.isArray(parsed.outOfScope)
        ? parsed.outOfScope
        : prev.outOfScope
      if (
        !hasSubstantiveRuleChange(prev.constraints, nextConstraints) &&
        !hasSubstantiveRuleChange(prev.outOfScope, nextOutOfScope)
      ) {
        return { action: "keep" }
      }
      return {
        action: "replace",
        topic: prev.topic,
        constraints: nextConstraints,
        outOfScope: nextOutOfScope,
      }
    }
  }
  if (!hasTopic) return { action: "keep" }
  return {
    action: "replace",
    topic: parsed.topic,
    constraints: parsed.constraints,
    outOfScope: parsed.outOfScope,
  }
}

// ---------------------------------------------------------------------------
// Verification command recognition (kept in sync with ab-mode/lib.ts; duplicated on purpose so this
// plugin keeps working when installed without ab-mode).
// ---------------------------------------------------------------------------

const VERIFY_CMD_RE =
  /^(?:pytest|py\.test|unittest|tox|nox|jest|vitest|mocha|playwright\s+test|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|tests|build|lint|typecheck|type-check|check|verify|ci)\b|node\s+--test|deno\s+(?:test|check|lint)|tsc|eslint|biome\s+(?:check|lint)|ruff|mypy|pyright|flake8|pylint|lint-imports|cargo\s+(?:test|check|clippy|build|nextest)|go\s+(?:test|build|vet)|golangci-lint|swift\s+(?:test|build)|xcodebuild|(?:\.\/)?gradlew?\b[^;&|]*\b(?:test|check|build|assemble|lint)\w*|mvn\b[^;&|]*\b(?:test|verify|package|compile)|make\s+(?:test|check|lint|build|ci)\b|dotnet\s+(?:test|build)|flutter\s+(?:test|analyze)|dart\s+(?:test|analyze)|rspec|phpunit|curl\b[^;&|]*\bhealth)(?:\s|$)/i

function stripQuotes(cmd: string): string {
  return cmd.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, '""')
}

/** Strip env assignments / wrappers (`timeout 1500`, `npx`, `python -m`, ...) and path prefixes. */
export function normalizeVerifySegment(segment: string): string {
  let s = segment.trim()
  for (let i = 0; i < 5; i++) {
    const next = s
      .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, "")
      .replace(/^(?:sudo|time|env|nohup|command|exec)(?:\s+-\S+)*\s+/, "")
      .replace(/^g?timeout(?:\s+-\S+)*(?:\s+-[sk]\s+\S+)*\s+\d+(?:\.\d+)?[smhd]?\s+/, "")
      .replace(/^(?:stdbuf|xvfb-run|caffeinate)(?:\s+-\S+)*\s+/, "")
      .replace(/^(?:\S*\/)?(?:npx|bunx|pnpx|uvx)(?:\s+-\S+)*\s+/, "")
      .replace(/^(?:uv|poetry|pipenv)\s+run\s+/, "")
      .replace(/^(?:\S*\/)?python[0-9.]*\s+-m\s+/, "")
    if (next === s) break
    s = next
  }
  const m = s.match(/^(\S+)([\s\S]*)$/)
  if (m && m[1]!.includes("/") && !/^\.\/gradlew$/.test(m[1]!)) {
    return `${m[1]!.slice(m[1]!.lastIndexOf("/") + 1)}${m[2]}`
  }
  return s
}

export function isVerifyShellCommand(cmd: string): boolean {
  return stripQuotes(cmd)
    .split(/\|\||&&|[;|&\n]/)
    .some((seg) => {
      const s = normalizeVerifySegment(seg)
      return s.length > 0 && VERIFY_CMD_RE.test(s)
    })
}

function verifyExitMaskedByPipe(cmd: string): boolean {
  if (/\bpipefail\b|PIPESTATUS/.test(cmd)) return false
  for (const pipeline of stripQuotes(cmd).split(/&&|\|\||[;\n]/)) {
    const stages = pipeline.split(/(?<!\|)\|(?!\|)/).map((s) => s.trim()).filter(Boolean)
    if (stages.length < 2) continue
    if (stages.slice(0, -1).some((st) => VERIFY_CMD_RE.test(normalizeVerifySegment(st)))) return true
  }
  return false
}

const FAIL_RES = [
  /\b[1-9]\d*\s+(?:failed|failing|failures?|errors?)\b/i,
  /^FAILED\s+\S/m,
  /^FAIL\b/m,
  /^--- FAIL:/m,
  /\berror TS\d{3,5}\b/,
  /\bBUILD FAILED\b/,
  /^npm ERR!/m,
  /^error(?:\[E\d+\])?:/m,
  /\bTraceback \(most recent call last\):/,
]
const PASS_RES = [/\b\d+\s+passed\b/i, /^ok\s+\S+/m, /\btest result: ok\b/, /\bBUILD SUCCESSFUL\b/, /\bAll (?:\d+ )?tests? passed\b/i]

/** `true` = passed, `false` = failed, `undefined` = cannot tell (masked exit code, no signature). */
export function classifyVerifyRun(cmd: string, exitCode: number | undefined, completed: boolean, output: string): boolean | undefined {
  if (!completed || (exitCode !== undefined && exitCode !== 0)) return false
  const tail = (output ?? "").slice(-6000)
  if (FAIL_RES.some((re) => re.test(tail))) return false
  if (verifyExitMaskedByPipe(cmd)) return PASS_RES.some((re) => re.test(tail)) ? true : undefined
  return exitCode === 0 ? true : undefined
}

/** Strip markdown emphasis / leading list labels so plan bullets become clean one-line anchor rules. */
export function cleanAnchorText(text: string): string {
  return text
    .replace(/\*\*|__/g, "")
    .replace(/^(?:execution\s+plan|implementation\s+plan|fix\s+plan|plan|执行计划|实施计划|修复方案|方案)\s*[:：\-—]\s*/i, "")
    .replace(/\s+/g, " ")
    .trim()
}

// ---------------------------------------------------------------------------
// Git safety indicator helpers (pure, side-effect-free)
// ---------------------------------------------------------------------------

export type GitSafetyLevel = "clean" | "warn" | "alert"

export interface ParsedGitStatus {
  branch: string
  hasUpstream: boolean
  aheadCount: number
  dirtyCount: number
  isInitial: boolean
}

/**
 * Parse `git --no-optional-locks status --porcelain=v2 --branch` output.
 *
 * - `hasUpstream` is true only when BOTH `# branch.upstream` and `# branch.ab` are present: an
 *   upstream-gone branch prints `# branch.upstream` without `# branch.ab`, so it counts as no upstream.
 * - `dirtyCount` counts staged (`1 `), renamed/copied (`2 `), unmerged (`u `) and untracked (`? `) entries.
 */
export function parseGitStatusPorcelainV2(stdout: string): ParsedGitStatus {
  let branch = ""
  let oid = ""
  let sawUpstreamRef = false
  let sawBranchAb = false
  let aheadCount = 0
  let dirtyCount = 0
  for (const rawLine of (stdout ?? "").split(/\r?\n/)) {
    if (!rawLine) continue
    if (rawLine.startsWith("# branch.oid ")) {
      oid = rawLine.slice("# branch.oid ".length).trim()
      continue
    }
    if (rawLine.startsWith("# branch.head ")) {
      branch = rawLine.slice("# branch.head ".length).trim()
      continue
    }
    if (rawLine.startsWith("# branch.upstream ")) {
      sawUpstreamRef = rawLine.slice("# branch.upstream ".length).trim().length > 0
      continue
    }
    if (rawLine.startsWith("# branch.ab ")) {
      sawBranchAb = true
      const m = rawLine.match(/^# branch\.ab \+(\d+) -(\d+)/)
      if (m) aheadCount = Math.max(0, Number.parseInt(m[1], 10) || 0)
      continue
    }
    if (
      rawLine.startsWith("1 ") ||
      rawLine.startsWith("2 ") ||
      rawLine.startsWith("u ") ||
      rawLine.startsWith("? ")
    ) {
      dirtyCount += 1
    }
  }
  return {
    branch,
    hasUpstream: sawUpstreamRef && sawBranchAb,
    aheadCount,
    dirtyCount,
    isInitial: oid === "(initial)",
  }
}

/** Detached HEAD is never the default branch; an unknown default branch (`""`) treats any named branch as default. */
export function computeIsDefaultBranch(branch: string, defaultBranch: string): boolean {
  if (branch === "(detached)") return false
  if (defaultBranch === "") return true
  return branch === defaultBranch
}

export function classifyGitSafety(input: {
  branch: string
  isDefaultBranch: boolean
  dirtyCount: number
  aheadCount: number
  hasUpstream: boolean
  unmergedCount: number
}): GitSafetyLevel {
  if (input.dirtyCount > 0) return "alert"
  if (
    input.branch === "(detached)" ||
    input.aheadCount > 0 ||
    (!input.hasUpstream && !input.isDefaultBranch) ||
    (!input.isDefaultBranch && input.unmergedCount > 0)
  ) {
    return "warn"
  }
  return "clean"
}

export function formatGitSafetyBadge(
  git: {
    branch: string
    defaultBranch: string
    isDefaultBranch: boolean
    dirtyCount: number
    aheadCount: number
    hasUpstream: boolean
    unmergedCount: number
    level: GitSafetyLevel
  },
  lang: "zh" | "en",
  compact = false,
): string {
  const en = lang === "en"
  const glyph = git.level === "clean" ? "✓" : git.level === "alert" ? "✗" : "⚠"
  const branchLabel =
    git.branch === "(detached)"
      ? "(detached)"
      : git.isDefaultBranch
        ? `${git.branch}${en ? " (default)" : " (默认)"}`
        : git.defaultBranch
          ? `${git.branch} → ${git.defaultBranch}`
          : git.branch
  const parts: string[] = [`${glyph} Git: ${branchLabel}`]
  if (compact) {
    parts.push(en ? `dirty ${git.dirtyCount}` : `脏 ${git.dirtyCount}`)
    parts.push(en ? `ahead ${git.aheadCount}` : `未推 ${git.aheadCount}`)
  } else {
    parts.push(en ? `dirty ${git.dirtyCount}` : `未提交 ${git.dirtyCount}`)
    parts.push(en ? `unpushed ${git.aheadCount}` : `未推送 ${git.aheadCount}`)
  }
  if (git.branch !== "(detached)" && !git.hasUpstream && !git.isDefaultBranch) {
    parts.push(en ? "no upstream" : "无上游")
  }
  if (git.branch !== "(detached)" && !git.isDefaultBranch && git.defaultBranch) {
    parts.push(en ? `unmerged ${git.unmergedCount}` : `未合流 ${git.unmergedCount}`)
  }
  return parts.join(" · ")
}
