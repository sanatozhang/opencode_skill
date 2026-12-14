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
 *  - an explicit `/focus refresh` (force) always replaces.
 */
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
