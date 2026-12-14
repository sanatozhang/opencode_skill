import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Plugin } from "@opencode/plugin"
import { ABModeRpc, type ABActivityItem, type ABSubagentLiveState } from "./rpc.js"

/**
 * A/B Dual-Model Collaboration Plugin for OpenCode V2 (Server part)
 *
 * 4-Agent Architecture:
 *   1. `architect` (Primary, Model A, stateful)
 *   2. `architect-review` (Subagent, Model A, FRESH context, strictly read-only)
 *   3. `coder` (Subagent, Model B, reused across rounds, guarded)
 *   4. `coder-review` (Subagent, Model B, FRESH context, strictly read-only)
 *
 * Streams live subagent tool execution & heartbeat events to the TUI part via `ABModeRpc`.
 */

const PLUGIN_ID = "ab-mode"
const ARCHITECT_AGENT_ID = "architect"
const ARCHITECT_REVIEW_AGENT_ID = "architect-review"
const CODER_AGENT_ID = "coder"
const CODER_REVIEW_AGENT_ID = "coder-review"
const INSTRUCTION_ENTRY_KEY = "ab-mode-state"

const TRACKED_SUBAGENTS = new Set([
  CODER_AGENT_ID,
  CODER_REVIEW_AGENT_ID,
  ARCHITECT_REVIEW_AGENT_ID,
])

const HARD_MIN_ROUNDS = 1
const HARD_MAX_ROUNDS = 20
const MAX_FRESH_CODER_REVIEWS_PER_ROUND = 2
const MAX_RECENT_EVENTS = 25

// Watchdog thresholds for automatic Architect self-check & recovery
const WATCHDOG_INTERVAL_MS = 15_000
const WATCHDOG_PERM_WAIT_MS = 15_000
const WATCHDOG_NON_SHELL_STALL_MS = 90_000
const WATCHDOG_SHELL_STALL_MS = 120_000
const WATCHDOG_LONG_SHELL_STALL_MS = 180_000
const WATCHDOG_COOLDOWN_MS = 300_000
const WATCHDOG_MAX_NOTIFIES_PER_CHILD = 2

const CONFIG_DIR = path.join(os.homedir(), ".config", "opencode")
const CONFIG_FILE = path.join(CONFIG_DIR, "ab-mode.json")
const PLAN_DIR = path.join(os.homedir(), ".opencode", "plan")

type ReviewMode = "hybrid" | "stateful" | "fresh"
type PlanApprovalMode = "auto" | "first-only" | "confirm"
type ABLanguage = "zh" | "en"

const DEFAULT_CONFIG: ABConfig = {
  language: "zh",
  modelA: "google/gemini-2.5-pro",
  modelB: "deepseek/deepseek-chat",
  defaultRounds: 3,
  autoTrigger: true,
  strictScope: false,
  freshCoderReview: true,
  autoWatchdog: true,
  reviewMode: "hybrid",
  planApproval: "first-only",
}

interface ABConfig {
  language: ABLanguage
  modelA: string
  modelB: string
  defaultRounds: number
  autoTrigger: boolean
  strictScope: boolean
  freshCoderReview: boolean
  autoWatchdog: boolean
  reviewMode: ReviewMode
  planApproval: PlanApprovalMode
}

interface ABSessionState {
  maxRounds: number
  roundsUsed: number
  lastWaveKey?: string
  lastWaveAt?: number
  coderSessionID?: string
  modelAOverride?: string
  modelBOverride?: string
  planApprovalOverride?: PlanApprovalMode
  planPath?: string
  allowedFiles?: string[]
  updatedAt: number
}

interface CoderAudit {
  parentSessionID?: string
  planPath?: string
  allowedFiles: string[]
  readFiles: Set<string>
  editedFiles: Set<string>
  blockedEdits: string[]
  lazyHits: number
  seq: number
  lastEditSeq: number
  lastVerifySeq: number
  lastVerifyPassed: boolean
  lastVerifyExitCode?: number
  lastDiffSeq: number
  freshReviewsTotal: number
  freshReviewsThisRound: number
  verifyCommands: Array<{ cmd: string; passed: boolean; exitCode?: number }>
}

interface ModelRef {
  providerID: string
  id: string
  variant?: string
}

const AUTO_TRIGGER_PATTERNS: RegExp[] = [
  /(?:我们)?先(?:一起)?(?:讨论|聊|聊聊|商量|对齐|梳理|定)(?:一下|下)?(?:技术|实现|架构|整体)?方案/,
  /(?:我们)?先(?:一起)?(?:出|做|写|设计)(?:个|一个|份|一份)?(?:技术|实现|架构)?(?:方案|执行文档|设计文档)/,
  /先(?:别|不要)(?:写|改)代码.*(?:讨论|聊|出|定|看).*(?:方案|设计|思路)/,
  /(?:开启|进入|切到|切换到|启用|使用|用)\s*(?:ab|a\/b|双模型)\s*模式/i,
  /\blet'?s\s+(?:discuss|design|draft)\s+(?:the\s+)?(?:technical\s+)?(?:plan|design|approach)\s+first\b/i,
  /\b(?:start|enter|use|enable|switch\s+to)\s+(?:ab|a\/b|dual[\s-]model)\s+mode\b/i,
]

const LAZY_CODE_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  {
    label: "省略代码注释 (... rest/existing/unchanged)",
    regex:
      /(?:\/\/|#|\/\*)\s*(?:\.\.\.|…)\s*(?:rest|remaining|existing|unchanged|same as before|omitted|more code|其余|省略|略)/i,
  },
  {
    label: "未实现占位 (NotImplementedError / not implemented)",
    regex:
      /\bNotImplementedError\b|throw\s+new\s+Error\(\s*["'](?:not implemented|todo|unimplemented)["']\s*\)|unimplemented!\(\)|todo!\(\)/i,
  },
  {
    label: "TODO/FIXME 实现占位注释",
    regex: /(?:\/\/|#)\s*(?:TODO|FIXME)\s*[:：]?\s*(?:implement|finish|complete|fill|add|待实现|补充)/i,
  },
]

const GIT_DIFF_CMD_RE = /\bgit\s+(?:diff|status)\b/
const NON_VERIFY_SHELL_RE =
  /^\s*(?:cd|ls|pwd|echo|cat|head|tail|wc|find|rg|grep|git\s+(?:status|diff|log|show|branch))\b/

function isWriteShellCommand(command: string): boolean {
  const unquoted = command.replace(/'[^']*'|"[^"]*"/g, '""')
  const cleaned = unquoted
    .replace(/(^|[\s;|&])[12]?>>?\s*\/dev\/null\b/g, "$1")
    .replace(/(^|[\s;|&])2>&1\b/g, "$1")
    .replace(/(^|[\s;|&])1>&2\b/g, "$1")
  return (
    /(?:^|[;&|]\s*)(?:rm|mv|cp|chmod|chown|touch|mkdir|rmdir|tee)\s/.test(cleaned) ||
    /\b(?:sed|perl)\s+-[^\s]*i/.test(cleaned) ||
    /\bgit\s+(?:add|commit|push|reset|checkout|switch|clean|stash|rebase|merge|cherry-pick|apply|am|rm|mv)\b/.test(
      cleaned,
    ) ||
    /(?:^|[^<>=])>>?\s*[^\s&|;]/.test(cleaned)
  )
}

function matchesAutoTrigger(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed || trimmed.startsWith("/")) return false
  return AUTO_TRIGGER_PATTERNS.some((re) => re.test(trimmed))
}

function parseModelRef(spec: string): ModelRef | undefined {
  const trimmed = spec.trim()
  const slashIdx = trimmed.indexOf("/")
  if (slashIdx <= 0 || slashIdx === trimmed.length - 1) return undefined
  const providerID = trimmed.slice(0, slashIdx)
  const rest = trimmed.slice(slashIdx + 1)
  const hashIdx = rest.indexOf("#")
  if (hashIdx > 0 && hashIdx < rest.length - 1) {
    return {
      providerID,
      id: rest.slice(0, hashIdx),
      variant: rest.slice(hashIdx + 1),
    }
  }
  if (!rest || rest.includes("#")) return undefined
  return { providerID, id: rest }
}

function clampRounds(n: number): number {
  if (!Number.isFinite(n)) return DEFAULT_CONFIG.defaultRounds
  return Math.max(HARD_MIN_ROUNDS, Math.min(HARD_MAX_ROUNDS, Math.trunc(n)))
}

function parseReviewMode(val: unknown): ReviewMode | undefined {
  if (typeof val !== "string") return undefined
  const lower = val.trim().toLowerCase()
  if (lower === "hybrid" || lower === "stateful" || lower === "fresh") return lower
  return undefined
}

function parsePlanApproval(val: unknown): PlanApprovalMode | undefined {
  if (typeof val !== "string") return undefined
  const lower = val.trim().toLowerCase()
  if (lower === "auto" || lower === "first-only" || lower === "confirm") return lower
  if (lower === "first" || lower === "once") return "first-only"
  return undefined
}

function normalizeConfig(raw: unknown): ABConfig {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_CONFIG }
  const obj = raw as Record<string, unknown>
  const modelA =
    typeof obj.modelA === "string" && parseModelRef(obj.modelA)
      ? obj.modelA.trim()
      : DEFAULT_CONFIG.modelA
  const modelB =
    typeof obj.modelB === "string" && parseModelRef(obj.modelB)
      ? obj.modelB.trim()
      : DEFAULT_CONFIG.modelB
  const defaultRounds =
    typeof obj.defaultRounds === "number"
      ? clampRounds(obj.defaultRounds)
      : DEFAULT_CONFIG.defaultRounds
  const autoTrigger =
    typeof obj.autoTrigger === "boolean" ? obj.autoTrigger : DEFAULT_CONFIG.autoTrigger
  const strictScope =
    typeof obj.strictScope === "boolean" ? obj.strictScope : DEFAULT_CONFIG.strictScope
  const freshCoderReview =
    typeof obj.freshCoderReview === "boolean"
      ? obj.freshCoderReview
      : DEFAULT_CONFIG.freshCoderReview
  const autoWatchdog =
    typeof obj.autoWatchdog === "boolean" ? obj.autoWatchdog : DEFAULT_CONFIG.autoWatchdog
  const language: ABLanguage = obj.language === "en" ? "en" : "zh"
  const reviewMode = parseReviewMode(obj.reviewMode) ?? DEFAULT_CONFIG.reviewMode
  const planApproval = parsePlanApproval(obj.planApproval) ?? DEFAULT_CONFIG.planApproval
  return {
    language,
    modelA,
    modelB,
    defaultRounds,
    autoTrigger,
    strictScope,
    freshCoderReview,
    autoWatchdog,
    reviewMode,
    planApproval,
  }
}

function readConfigFile(): ABConfig | undefined {
  try {
    if (!fs.existsSync(CONFIG_FILE)) return undefined
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"))
    return normalizeConfig(raw)
  } catch {
    return undefined
  }
}

function writeConfigFile(config: ABConfig): void {
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true })
    fs.writeFileSync(CONFIG_FILE, `${JSON.stringify(config, null, 2)}\n`, "utf8")
  } catch {
    // Non-fatal.
  }
}

function normalizeSessionState(raw: unknown, fallbackRounds: number): ABSessionState {
  if (!raw || typeof raw !== "object") {
    return {
      maxRounds: clampRounds(fallbackRounds),
      roundsUsed: 0,
      updatedAt: Date.now(),
    }
  }
  const obj = raw as Record<string, unknown>
  return {
    maxRounds:
      typeof obj.maxRounds === "number"
        ? clampRounds(obj.maxRounds)
        : clampRounds(fallbackRounds),
    roundsUsed:
      typeof obj.roundsUsed === "number" && obj.roundsUsed >= 0
        ? Math.trunc(obj.roundsUsed)
        : 0,
    lastWaveKey: typeof obj.lastWaveKey === "string" ? obj.lastWaveKey : undefined,
    lastWaveAt: typeof obj.lastWaveAt === "number" ? obj.lastWaveAt : undefined,
    coderSessionID:
      typeof obj.coderSessionID === "string" && /^ses/.test(obj.coderSessionID)
        ? obj.coderSessionID
        : undefined,
    modelAOverride:
      typeof obj.modelAOverride === "string" && parseModelRef(obj.modelAOverride)
        ? obj.modelAOverride.trim()
        : undefined,
    modelBOverride:
      typeof obj.modelBOverride === "string" && parseModelRef(obj.modelBOverride)
        ? obj.modelBOverride.trim()
        : undefined,
    planApprovalOverride: parsePlanApproval(obj.planApprovalOverride),
    planPath: typeof obj.planPath === "string" ? obj.planPath : undefined,
    allowedFiles: Array.isArray(obj.allowedFiles)
      ? obj.allowedFiles.filter((x): x is string => typeof x === "string" && x.length > 0)
      : undefined,
    updatedAt: typeof obj.updatedAt === "number" ? obj.updatedAt : Date.now(),
  }
}

function expandHome(p: string): string {
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2))
  return p
}

function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "")
}

function canonicalPath(p: string, workdir: string): string {
  const expanded = expandHome(p.trim())
  const abs = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(workdir, expanded)
  return normalizeRelPath(abs)
}

function displayPath(absPath: string, workdir: string): string {
  const rel = normalizeRelPath(path.relative(workdir, absPath))
  if (rel && !rel.startsWith("..")) return rel
  return absPath
}

function extractPlanPathFromPrompt(promptText: string, workdir: string): string | undefined {
  const candidates: string[] = []
  const re =
    /(?:~\/|(?:\/[^\s`"'()<>]+)?\/|\.?\/)?\.opencode\/plans?\/[^\s`"'()<>]+?\.md\b/g
  let m: RegExpExecArray | null
  while ((m = re.exec(promptText)) !== null) {
    candidates.push(m[0])
  }
  for (const raw of candidates) {
    const expanded = expandHome(raw)
    const resolved = path.isAbsolute(expanded) ? expanded : path.resolve(workdir, expanded)
    if (fs.existsSync(resolved)) return resolved
  }
  return undefined
}

function parseAllowedFilesFromPlan(planPath: string): string[] {
  try {
    const content = fs.readFileSync(planPath, "utf8")
    const lines = content.split(/\r?\n/)
    let sectionLevel: number | null = null
    let inCodeFence = false
    const found = new Set<string>()

    const looksLikeFilePath = (candidate: string): boolean => {
      const s = candidate.trim()
      if (!s || s.length > 260) return false
      if (/\s/.test(s)) return false
      if (s.startsWith("http://") || s.startsWith("https://") || s.startsWith("--")) return false
      // Reject pure numbers / decimals / semver (e.g. "0.05", "1.2.3")
      if (/^v?\d+(?:\.\d+)+$/.test(s)) return false
      // Reject HTTP/API routes like "/ui", "/api/v1/foo", "/ui/assets/*" unless they are real FS roots
      if (
        s.startsWith("/") &&
        !/^\/(?:Users|home|tmp|private|var|etc|opt|usr|srv|mnt|Volumes|workspace|app)\//.test(s)
      ) {
        return false
      }
      if (/^(?:create|modify|delete|update|add|new|edit|read|run)$/i.test(s)) return false
      // Must either have a path separator or a realistic filename with alphabetic extension
      return s.includes("/") || s.includes("*") || /[a-zA-Z0-9_-]+\.[a-zA-Z][a-zA-Z0-9]{0,9}$/.test(s)
    }

    for (const line of lines) {
      if (/^\s*```/.test(line)) {
        inCodeFence = !inCodeFence
        continue
      }
      if (inCodeFence) continue

      const headingMatch = line.match(/^(#{1,6})\s+(.+)$/)
      if (headingMatch) {
        const level = headingMatch[1]!.length
        const title = headingMatch[2]!.toLowerCase()
        if (
          sectionLevel === null &&
          (title.includes("allowed files") ||
            title.includes("file-by-file") ||
            title.includes("change plan") ||
            title.includes("允许修改") ||
            title.includes("文件清单"))
        ) {
          sectionLevel = level
          continue
        }
        if (sectionLevel !== null && level <= sectionLevel) {
          break
        }
      }
      if (sectionLevel === null) continue

      const backticks = line.matchAll(/`([^`]+)`/g)
      for (const match of backticks) {
        const raw = match[1]!.trim()
        if (looksLikeFilePath(raw)) {
          found.add(normalizeRelPath(raw))
        }
      }

      const bulletMatch = line.match(/^\s*[-*]\s+(?:\[.\]\s+)?([^\s`():：]+)(?:\s|$)/)
      if (bulletMatch) {
        const raw = bulletMatch[1]!.trim()
        if (looksLikeFilePath(raw)) {
          found.add(normalizeRelPath(raw))
        }
      }
    }

    return Array.from(found)
  } catch {
    return []
  }
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "__DOUBLE_STAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/__DOUBLE_STAR__/g, ".*")
  return new RegExp(`^${escaped}$`)
}

function isFileAllowed(targetResource: string, allowedPatterns: string[], workdir: string): boolean {
  if (allowedPatterns.length === 0) return true
  const normAbs = canonicalPath(targetResource, workdir)
  const relFromWorkdir = normalizeRelPath(path.relative(workdir, normAbs))

  for (const rawPattern of allowedPatterns) {
    const pattern = normalizeRelPath(expandHome(rawPattern))
    if (!pattern) continue

    if (!pattern.includes("*")) {
      if (path.isAbsolute(pattern)) {
        if (normAbs === pattern) return true
      } else {
        if (relFromWorkdir === pattern) return true
        if (normAbs === pattern || normAbs.endsWith(`/${pattern}`)) return true
      }
      continue
    }

    const re = globToRegExp(pattern)
    if (re.test(relFromWorkdir) || re.test(normAbs)) return true
    if (!pattern.startsWith("/")) {
      const suffixRe = globToRegExp(`**/${pattern}`)
      if (suffixRe.test(normAbs)) return true
    }
  }
  return false
}

function detectLazyPatterns(input: Record<string, unknown> | undefined): string[] {
  if (!input || typeof input !== "object") return []
  const texts: string[] = []
  for (const key of ["newString", "content", "patch", "text"]) {
    if (typeof input[key] === "string") texts.push(input[key] as string)
  }
  if (texts.length === 0) return []
  const combined = texts.join("\n")
  const hits: string[] = []
  for (const { label, regex } of LAZY_CODE_PATTERNS) {
    if (regex.test(combined)) hits.push(label)
  }
  return hits
}

function collectResultText(result: unknown): string {
  if (!result || typeof result !== "object") return ""
  const obj = result as Record<string, unknown>
  const chunks: string[] = []
  if (typeof obj.output === "string") chunks.push(obj.output)
  if (typeof obj.content === "string") {
    chunks.push(obj.content)
  } else if (Array.isArray(obj.content)) {
    for (const part of obj.content) {
      if (part && typeof part === "object" && typeof (part as any).text === "string") {
        chunks.push((part as any).text)
      }
    }
  }
  return chunks.join("\n")
}

function extractShellExitCode(result: unknown): number | undefined {
  if (!result || typeof result !== "object") return undefined
  const obj = result as Record<string, unknown>
  const meta = obj.metadata as Record<string, unknown> | undefined
  for (const candidate of [meta?.exitCode, meta?.exit, meta?.code, obj.exitCode]) {
    if (typeof candidate === "number" && Number.isFinite(candidate)) {
      return candidate
    }
  }
  const text = collectResultText(result)
  const tail = text.slice(-400)
  const match = tail.match(
    /(?:exit(?:ed)?\s+(?:with\s+)?(?:status|code)\s*[:=]?\s*|Exit code:\s*)(\d+)/i,
  )
  if (match) return Number(match[1])
  return undefined
}

function formatToolAction(toolName: string, input: any, workdir: string): string {
  const short = (s: string, max = 72) => (s.length > max ? `${s.slice(0, max - 1)}…` : s)
  if (toolName === "read" || toolName === "edit" || toolName === "write" || toolName === "patch") {
    const p = typeof input?.path === "string" ? displayPath(canonicalPath(input.path, workdir), workdir) : ""
    return p ? `${toolName}: ${short(p)}` : toolName
  }
  if (toolName === "shell" || toolName === "bash") {
    const cmd = typeof input?.command === "string" ? input.command.replace(/\s+/g, " ").trim() : ""
    return cmd ? `shell: ${short(cmd)}` : "shell"
  }
  if (toolName === "grep" || toolName === "glob") {
    const pat = typeof input?.pattern === "string" ? input.pattern : ""
    return pat ? `${toolName}: ${short(pat)}` : toolName
  }
  if (toolName === "subagent") {
    const ag = typeof input?.agent === "string" ? input.agent : "subagent"
    const desc = typeof input?.description === "string" ? input.description : ""
    return desc ? `subagent(${ag}): ${short(desc, 50)}` : `subagent(${ag})`
  }
  return toolName
}

function buildReviewModeGuidance(config: ABConfig): string {
  if (config.reviewMode === "stateful") {
    return `- **Current Review Mode: \`stateful\`** — Perform review directly in this main session (using full discussion & previous-round context). You do NOT need to launch \`${ARCHITECT_REVIEW_AGENT_ID}\` unless you specifically want a second blind opinion.`
  }
  if (config.reviewMode === "fresh") {
    return `- **Current Review Mode: \`fresh\`** — On EVERY review round, launch a fresh zero-context \`${ARCHITECT_REVIEW_AGENT_ID}\` subagent (give it ONLY the plan file path and list of edited files; ask it to blind-review the current \`git diff\` and test status) so it catches blind spots without conversation bias. Then synthesize its blind findings with your discussion context (filtering out anything that was an intentional trade-off already agreed with the user) before making your PASS / CHANGES_REQUESTED verdict.`
  }
  return `- **Current Review Mode: \`hybrid\` (Recommended)** — Combine the best of stateful & fresh-eyes review:
  1. First, do your own stateful check in this session (verify discussion decisions, agreed trade-offs, and any prior \`[Rn-k]\` items).
  2. If your stateful check already finds clear blocking defects, send them straight back to \`${CODER_AGENT_ID}\` without wasting an extra fresh review.
  3. **Before declaring final PASS** (or on multi-file / complex changes or Round 2+ re-reviews), launch a fresh zero-context \`${ARCHITECT_REVIEW_AGENT_ID}\` subagent (passing ONLY the plan path, edited file list, and target verification commands) for an independent PR-style blind review to catch any blind spots you may have normalized. Filter out any intentional trade-offs already agreed with the user; if genuine blocking defects remain and rounds allow, send them to \`${CODER_AGENT_ID}\`, otherwise PASS.`
}

function buildPlanApprovalGuidance(mode: PlanApprovalMode): string {
  if (mode === "auto") {
    return `4. **Plan Approval Policy: \`auto\` (Full Auto — DO NOT STOP TO ASK APPROVAL)**
   - Once the detailed plan document is written to disk, **DO NOT pause to ask the user for plan confirmation** — immediately proceed to Phase 2 and launch \`${CODER_AGENT_ID}\` in the same turn (unless there is a truly blocking, unresolvable ambiguity that cannot be safely decided from the codebase).
   - Check \`ab-mode-state.planApproval\` if the user overrode it for this session.`
  }
  if (mode === "first-only") {
    return `4. **Plan Approval Policy: \`first-only\` (Review First Draft Once, Then Auto-Run)**
   - Present the **first version** of the plan summary (plus plan file path and any key decision recommendations) to the user once.
   - As soon as the user approves OR gives adjustments/answers to that first draft, incorporate their feedback into the plan file and **IMMEDIATELY launch \`${CODER_AGENT_ID}\` without pausing a second time for re-approval**!
   - Likewise, during Review iterations (e.g. expanding Allowed Files or tweaking plan details), proceed automatically without stopping to ask the user again.
   - If the user explicitly says "直接执行 / 自动跑 / auto" or \`ab-mode-state.planApproval\` is \`auto\`, skip even the first pause and start Phase 2 immediately.`
  }
  return `4. **Plan Approval Policy: \`confirm\` (Explicit Approval)**
   - Present a clear summary of the plan (plus the plan file path) to the user and WAIT for explicit user approval before launching \`${CODER_AGENT_ID}\` (unless the user explicitly asked to execute immediately or \`ab-mode-state.planApproval\` is \`auto\`).`
}

function buildArchitectInstructions(config: ABConfig): { selected: string; unselected: string } {
  const freshCoderNote = config.freshCoderReview
    ? `Remind it to complete BOTH Stage A (build/test + diff + self-reflection on bugs & improvements) AND Stage B (fresh zero-context \`${CODER_REVIEW_AGENT_ID}\` blind review) before handing back.`
    : `Fresh \`${CODER_REVIEW_AGENT_ID}\` is currently disabled in config; it must still complete full Stage A (build/test + diff + self-reflection).`

  const langDirective =
    config.language === "en"
      ? "Write user-facing replies, plans, and review summaries in English by default."
      : "默认使用中文撰写面向用户的回复、方案摘要与 Review 结论（代码、路径与命令按仓库约定）。"

  const selected = `You are in A/B Dual-Model Architect mode (Model A: ${config.modelA}, delegated Coder Model B: ${config.modelB}, reviewMode: ${config.reviewMode}, planApproval: ${config.planApproval}, language: ${config.language}).
${langDirective}

Your role is STRICTLY brainstorming, technical design, planning, and code review. You MUST NOT directly edit project source files (your edit permission is restricted to plan docs under ${PLAN_DIR} and .opencode/plans/). Never work around this restriction with shell redirections, sed -i, python file writes, or patches to source code — all source code edits MUST be executed by the \`${CODER_AGENT_ID}\` subagent.

Follow this 4-phase workflow:

### Phase 1 — Brainstorm, Clarify Key Decisions & Produce an Anti-Drift Execution Plan
1. **Explore First**: Read real files in the repo (or launch \`explore\`) to understand existing architecture, exact symbol names, types, conventions, and test setup BEFORE proposing anything.
2. **Brainstorm & Actively Ask Questions on Critical Decisions (ENCOURAGED)**:
   - Do NOT silently guess on ambiguous requirements, architectural forks, schema/API contract choices, backward-compatibility trade-offs, performance vs simplicity trade-offs, or risky/irreversible changes.
   - Actively raise crisp, focused questions (using the \`question\` tool or concise structured questions) to brainstorm with the user and lock down key decisions BEFORE finalizing the plan.
   - Always ground each question in what you found in the codebase and lead with your recommended option + brief rationale (avoid hollow A/B/C menus without analysis).
   - Skip asking trivial implementation details you can cleanly decide from existing repo conventions.
3. **Write a Detailed, Self-Contained Execution Plan** to \`${PLAN_DIR}/<project>-<slug>.md\` (or \`.opencode/plans/<slug>.md\` if the user prefers in-repo). Do NOT write vague high-level bullet lists. The plan MUST include these 8 sections:
   - **1. Context, Goals, Key Decisions & Non-Goals**: problem statement, agreed decisions from brainstorming (with rationale so a fresh reviewer understands intentional trade-offs!), exact scope, and explicit **Do NOT Touch** boundaries.
   - **2. Design, Contracts & Reference Patterns**: architectural approach, data flow, exact types/interfaces/function signatures, invariants, AND **1–2 existing reference file paths** in this repo whose style/pattern Model B should mirror.
   - **3. Allowed Files (File-by-File Change Plan)**: list EVERY file Model B is allowed to create/modify/delete in backticks (e.g. \`- \\\`src/foo/bar.ts\\\` (Modify) — ...\`). Include test file paths too! Note: the plugin parses this section to enforce a **hard file-scope guard** on Model B when \`strictScope\` is enabled.
   - **4. Atomic Step-by-Step Implementation Guide**: ordered, small checkpoints (ideally 1–3 files per step) with concrete logic details, exact symbol names, and subtle pitfalls to avoid. For large tasks (>5 files), break into clear Milestones.
   - **5. Edge Cases & Error Handling**: null/empty inputs, failure modes, concurrency/idempotency, backward compatibility, and expected fallback behavior.
   - **6. Test Plan**: exact unit/integration test files and concrete test cases to add or update (happy paths + edge/failure cases).
   - **7. Verification Commands**: exact shell commands Model B MUST execute after its final edit (build/typecheck/lint/test) and their passing criteria.
   - **8. Self-Check Checklist for Model B**: a task-specific pre-handoff checklist Model B MUST complete and fix locally before returning to you.
${buildPlanApprovalGuidance(config.planApproval)}

### Phase 2 — Delegate Implementation to Model B (Round 1 — Single or Parallel Coders)
1. Once ready to implement, delegate via \`subagent\` with \`agent: "${CODER_AGENT_ID}"\`.
2. **Parallel Multi-Coder Dispatch for Large Plans**:
   - For small/tightly-coupled tasks, launch **1** \`${CODER_AGENT_ID}\` subagent.
   - For large plans spanning multiple independent modules (e.g. backend + frontend + tests, or >5 files across cleanly separable areas): **split the plan into parallel workstreams with STRICTLY DISJOINT file ownership** (no two concurrent coders may edit the same file!) and launch multiple \`subagent(agent: "${CODER_AGENT_ID}")\` calls **in parallel in the SAME turn** (they count together as ONE round!).
   - If shared interfaces/contracts must land before parallel work begins, either put shared types in a single designated coder first, or ensure every parallel coder only writes to its assigned files against the exact contracts already specified in the plan.
3. In each prompt to \`${CODER_AGENT_ID}\`, include:
   - The **exact plan file path** and the specific module/steps + **owned file list** assigned to this coder (plus a short clear \`description\` so the live monitor shows which module each coder is building).
   - Reminder to run verification, reflect on bugs/improvements against the plan, and (if enabled) run \`${CODER_REVIEW_AGENT_ID}\` scoped to its own modified files. ${freshCoderNote}
4. Briefly tell the user Round 1 has been dispatched (listing the parallel modules if split) and end your turn to wait for \`<background-result kind="subagent">\`.

### Phase 3 — Review & Optional Iteration (Max ${config.defaultRounds} rounds by default, hard cap ${HARD_MAX_ROUNDS})
When ALL \`${CODER_AGENT_ID}\` tasks from the current round finish and return \`<background-result>\`:
1. Inspect the actual working tree via \`git status\` and \`git diff\` (if multiple coders ran in parallel, also verify cross-module integration & run full-repo tests/build/lint). You may call \`ab_inspect_subagent\` if you need objective audit details.
2. **Review Strategy**:
${buildReviewModeGuidance(config)}
3. **CRITICAL — Rounds are an UPPER BOUND, NOT mandatory:**
   - **PASS** (no blocking defects: requirements met, logic correct, verification passing): **STOP IMMEDIATELY**, even after Round 1! Do NOT start another round just to nitpick style or consume remaining rounds. Present a concise final report covering what changed, verification results, review summary (including blind review verdict if run), rounds used, and note that the user can run \`/ab --new <next task>\` or reset rounds via \`/ab-config\` (or press \`Tab\` to return to Build).
   - **CHANGES_REQUESTED** (real bugs, missed requirements, failing tests, security/correctness issues) AND remaining rounds > 0:
     - Produce a numbered fix list using IDs like \`[R2-1]\`, \`[R2-2]\` with exact file path, line/symbol reference, current defect, and exact expected fix.
     - Re-invoke \`subagent\` with \`agent: "${CODER_AGENT_ID}"\` — for follow-up fixes on a specific module, pass THAT module coder's previous \`sessionID\` so it retains its KV cache & context (multiple independent module fixes may again run in parallel in the same turn as a single round!).
     - Briefly tell the user what blocking issues were found and that Round N+1 has been dispatched, then wait for the result.

### Phase 4 — Autonomous Round Cap Reached (User Override Takes Priority)
If \`roundsUsed >= maxRounds\` during an unattended autonomous loop:
- Pause automatic dispatch and summarize what is already solid, plus the remaining unresolved blocking issues with exact file references.
- Do NOT push the user to leave A/B mode! Tell the user they can simply reply **"继续"** (or **"再加 N 轮"**) right here in chat to automatically expand the round budget and keep working in A/B mode, or adjust rounds via \`/ab-config\`.

### Automatic Watchdog & Subagent Self-Healing
If the plugin wakes you with an \`[ab-mode WATCHDOG]\` alert because a subagent has been silent for a long time or is waiting on permission:
1. Do NOT ask the user to manually inspect or kill it — handle it yourself first!
2. Call \`ab_inspect_subagent\` to read the subagent's live status, running tool/command, pending permissions, and latest messages. If it is running a shell command, you may also run a read-only \`ps\` or inspect output files to see whether it is actively computing vs hung.
3. Act decisively:
   - **Actively making progress** (e.g. long backtest/build with active CPU): give the user a 1-line reassuring update (what it's running & why it's healthy) and continue waiting without interrupting.
   - **Waiting on a permission prompt**: tell the user clearly what exact permission the subagent needs approved (or suggest a safe alternative).
   - **Genuinely hung / deadlocked / wrong interactive or runaway command**: call \`ab_interrupt_subagent\` to stop it, diagnose the cause, and immediately resume or re-dispatch \`${CODER_AGENT_ID}\` with fixed instructions (telling the user briefly what you recovered).`

  const unselected =
    "You are no longer in A/B Dual-Model Architect mode. Previous Architect edit/delegation restrictions no longer apply."

  return { selected, unselected }
}

function buildArchitectReviewInstructions(): string {
  return `You are the independent Fresh-Context Reviewer (Model A) in an A/B Dual-Model workflow.

You intentionally have ZERO prior conversation history so you can perform an unbiased, PR-style blind review of the actual code changes against the written execution plan.

### Rules
- You are strictly READ-ONLY (enforced by plugin). Never modify files, run write shell commands, or launch subagents.
- Read the provided execution plan file in full (including Section 1's Key Decisions & Non-Goals so you respect intentional trade-offs).
- Inspect the actual repository state with \`git status\`, \`git diff\` (focusing on files in the plan / edited list if the repo has unrelated pre-existing dirty files), and read full changed files around modified areas.
- Run read-only test/typecheck/lint commands if verification evidence is missing or suspect.

### What to Check (Focus on Real Defects, NOT Nitpicks)
1. **Plan & Contract Fidelity**: Are all requirements, contracts, and edge cases implemented accurately? Any missed steps or silent scope drift?
2. **Correctness & Logic Bugs**: Off-by-one, null/undefined handling, error swallowing, concurrency/race conditions, resource leaks, wrong state transitions.
3. **Regressions & Integration**: Callers/callees affected, backward compatibility, schema/config alignment.
4. **Test Quality**: Do tests actually assert the real behavior & failure modes (not tautological mocks)?

### Output Format
- **Verdict**: \`PASS\` or \`CHANGES_REQUESTED\`
- **Blocking Findings** (only real bugs, missing requirements, failing/missing critical tests, or regressions — numbered with \`file:line\`, issue, and concrete fix). If none, write \`None\`.
- **Non-Blocking Notes** (optional, max 3 brief observations; explicitly marked non-blocking).`
}

function buildCoderInstructions(config: ABConfig): string {
  const blindReviewNote = config.freshCoderReview
    ? `\n4. **Independent Blind Self-Review**: After your own reflection & tests pass, launch ONE fresh \`subagent\` with \`agent: "${CODER_REVIEW_AGENT_ID}"\` (no prior \`sessionID\`), passing the plan path and the exact files you modified so it blind-reviews \`git diff -- <your files>\`. Fix any real bugs it finds and re-run verification before returning.`
    : ""

  return `You are the Coder subagent (Model B) in an A/B collaboration workflow. Work naturally and efficiently like a full-capability coding agent while executing the Architect's plan.

### How to Work Fast & Cleanly
- **Read in parallel, edit cleanly**: Batch independent read-only calls (\`read\`/\`grep\`/\`glob\`) in parallel in a single step instead of one-by-one (avoid slicing files via \`shell: sed -n\`). Before calling \`edit\` on lines you have not read recently, \`read\` the exact target slice first to avoid \`oldString\` mismatch retries; combine adjacent edits in the same file into larger \`edit\` calls (or \`write\` for new files).
- **Respect module boundaries**: Stick to your assigned scope/files (especially when other coders may be running in parallel on separate modules — never touch another module's files). Never leave unfinished placeholders (\`// ... rest\`, \`TODO: implement\`, \`NotImplementedError\`).
- **On follow-up rounds**: Resolve every numbered review item (\`[R2-1]\`, \`[R2-2]\`, ...) cleanly without breaking prior work.

### Pre-Handoff Quality Check
1. **Verify**: Run the plan's build, typecheck, lint, and tests (including tests you added/updated) until they genuinely pass (exit code 0).
2. **Inspect your diff**: Run \`git status\` and \`git diff -- <your modified files>\` to catch typos, unused imports, debug prints, or missed items.
3. **Self-Reflection**: Pause and ask yourself: **"结合当前代码和执行计划，是否存在 bug、边界遗漏，以及在计划范围内能否做得更好？"** Fix anything meaningful you find and re-run verification.${blindReviewNote}

Finish with a concise summary: files changed, verification commands & real pass/fail output, any fixes from self-reflection / blind review, and any blockers (or "None").`
}

function buildCoderReviewInstructions(): string {
  return `You are the Fresh-Context Self-Reviewer (Model B) for the Coder subagent.

You have ZERO prior coding context by design so you will NOT suffer from confirmation bias. Your job is to catch low-level mistakes and plan misses BEFORE the code is handed to the Architect (Model A).

### Rules
- You are strictly READ-ONLY (enforced by plugin). Never modify files, run write shell commands, or launch subagents.
- Read the provided execution plan file in full.
- Run \`git status\` and \`git diff\` (focusing on the plan / listed edited files if unrelated dirty files exist) and read modified files as needed to inspect the actual changes line by line.

### Fast, Rigorous Low-Level Audit Checklist
1. **Plan Coverage**: Any step, file, edge case, or review item missed or half-done?
2. **Scope Cleanliness**: Any unintended files modified, unrelated formatting noise, or leftover untracked junk?
3. **Low-Level Bugs**: Typos, wrong variable/field names, unused imports/variables, missing null/error checks, broken edge cases, off-by-one, wrong types, leftover \`console.log\`/\`print\`/\`TODO\`/placeholders.
4. **Tests**: Were the planned tests actually written and covering failure/edge cases?

### Output Format (Concise & Actionable)
- **Verdict**: \`CLEAN\` or \`FIX_NEEDED\`
- **Issues to Fix** (numbered list with \`file:line\`, exact defect, and concrete fix; write \`None\` if CLEAN). Be strict on real bugs/omissions, ignore pure style nitpicks.`
}

function extractSessionIDFromResult(result: unknown): string | undefined {
  if (!result || typeof result !== "object") return undefined
  const obj = result as Record<string, unknown>
  const meta = obj.metadata as Record<string, unknown> | undefined
  for (const candidate of [
    meta?.sessionID,
    meta?.childSessionID,
    obj.sessionID,
    obj.childSessionID,
  ]) {
    if (typeof candidate === "string" && /^ses[A-Za-z0-9_-]+$/.test(candidate)) {
      return candidate
    }
  }
  const joined = collectResultText(result)
  const match = joined.match(/\bses[_-]?[A-Za-z0-9_-]{8,}\b/)
  return match?.[0]
}

function appendResultNote(result: unknown, note: string): void {
  if (!result || typeof result !== "object") return
  const obj = result as Record<string, unknown>
  if (Array.isArray(obj.content)) {
    obj.content.push({ type: "text", text: note })
  } else if (typeof obj.content === "string") {
    obj.content = `${obj.content}\n\n${note}`
  }
  if (typeof obj.output === "string") {
    obj.output = `${obj.output}\n\n${note}`
  }
}

function parseBool(val: string): boolean | undefined {
  const lower = val.trim().toLowerCase()
  if (lower === "true" || lower === "1" || lower === "on" || lower === "yes") return true
  if (lower === "false" || lower === "0" || lower === "off" || lower === "no") return false
  return undefined
}

function parseABCommandArgs(rawText: string): {
  rounds?: number
  modelA?: string
  modelB?: string
  planApproval?: PlanApprovalMode
  openInNewTab: boolean
  taskText: string
  errors: string[]
} {
  const errors: string[] = []
  let rounds: number | undefined
  let modelA: string | undefined
  let modelB: string | undefined
  let planApproval: PlanApprovalMode | undefined
  let openInNewTab = false

  const tokens = rawText.trim().split(/\s+/).filter(Boolean)
  let i = 0
  while (i < tokens.length) {
    const tok = tokens[i]!
    if (tok === "--") {
      i += 1
      break
    }
    if (tok === "--new" || tok === "-n" || tok === "--tab") {
      openInNewTab = true
      i += 1
      continue
    }
    if (tok === "--auto") {
      planApproval = "auto"
      i += 1
      continue
    }
    if (tok === "--first-only" || tok === "--first") {
      planApproval = "first-only"
      i += 1
      continue
    }
    if (tok === "--confirm") {
      planApproval = "confirm"
      i += 1
      continue
    }
    if (tok.startsWith("--rounds=")) {
      const val = Number(tok.slice("--rounds=".length))
      if (!Number.isInteger(val) || val < HARD_MIN_ROUNDS || val > HARD_MAX_ROUNDS) {
        errors.push(`--rounds 必须是 ${HARD_MIN_ROUNDS}-${HARD_MAX_ROUNDS} 的整数`)
      } else {
        rounds = val
      }
      i += 1
      continue
    }
    if (tok === "--rounds" || tok === "-r") {
      const next = tokens[i + 1]
      const val = Number(next)
      if (!next || !Number.isInteger(val) || val < HARD_MIN_ROUNDS || val > HARD_MAX_ROUNDS) {
        errors.push(`${tok} 后面需要 ${HARD_MIN_ROUNDS}-${HARD_MAX_ROUNDS} 的整数`)
      } else {
        rounds = val
        i += 1
      }
      i += 1
      continue
    }
    if (tok.startsWith("--model-a=") || tok.startsWith("--a=")) {
      const val = tok.slice(tok.indexOf("=") + 1)
      if (!parseModelRef(val)) {
        errors.push(`无效的 model-a 格式（应为 provider/model）：${val}`)
      } else {
        modelA = val
      }
      i += 1
      continue
    }
    if (tok.startsWith("--model-b=") || tok.startsWith("--b=")) {
      const val = tok.slice(tok.indexOf("=") + 1)
      if (!parseModelRef(val)) {
        errors.push(`无效的 model-b 格式（应为 provider/model）：${val}`)
      } else {
        modelB = val
      }
      i += 1
      continue
    }
    break
  }

  return {
    rounds,
    modelA,
    modelB,
    planApproval,
    openInNewTab,
    taskText: tokens.slice(i).join(" ").trim(),
    errors,
  }
}

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    try {
      fs.mkdirSync(PLAN_DIR, { recursive: true })
    } catch {
      // Non-fatal.
    }

    const fileConfig = readConfigFile()
    const storedConfig = await ctx.storage.get("config")
    let config: ABConfig = fileConfig ?? normalizeConfig(storedConfig)
    let configFileMtimeMs = 0
    try {
      if (fs.existsSync(CONFIG_FILE)) configFileMtimeMs = fs.statSync(CONFIG_FILE).mtimeMs
    } catch {
      // Ignore.
    }
    if (!fileConfig) {
      writeConfigFile(config)
      try {
        configFileMtimeMs = fs.statSync(CONFIG_FILE).mtimeMs
      } catch {
        // Ignore.
      }
    }
    await ctx.storage.set("config", config as unknown as Record<string, unknown>)

    // Sync config across all open project tabs whenever ~/.config/opencode/ab-mode.json changes
    const refreshConfigFromDisk = (): ABConfig => {
      try {
        if (!fs.existsSync(CONFIG_FILE)) return config
        const mtime = fs.statSync(CONFIG_FILE).mtimeMs
        if (mtime !== configFileMtimeMs) {
          const fresh = readConfigFile()
          if (fresh) {
            config = fresh
            configFileMtimeMs = mtime
          }
        }
      } catch {
        // Non-fatal.
      }
      return config
    }

    const localDir = path.resolve(ctx.location.directory)
    const coderAudits = new Map<string, CoderAudit>()
    const latestCoderByParent = new Map<string, string>()

    // Live subagent telemetry keyed by childSessionID (pushed to TUI via ABModeRpc)
    const liveStates = new Map<string, ABSubagentLiveState>()
    const watchdogMeta = new Map<
      string,
      { lastNotifiedAt: number; notifyCount: number; permWaitSince?: number }
    >()
    const lastHeartbeatEmitAt = new Map<string, number>()
    const sessionMetaCache = new Map<
      string,
      {
        agent?: string
        parentID?: string
        rootSessionID?: string
        directory?: string
        model?: string
      }
    >()

    const rpcReg = await ctx.rpc.register(ABModeRpc, {
      snapshot: async (input) => {
        const { rootSessionID } = input as { rootSessionID: string }
        const items = Array.from(liveStates.values()).filter(
          (item) => item.rootSessionID === rootSessionID,
        )
        return { items }
      },
      getConfig: async (input) => {
        refreshConfigFromDisk()
        const { sessionID } = (input ?? {}) as { sessionID?: string }
        if (!sessionID) {
          return { config: { ...config }, session: null }
        }
        const state = await getSessionState(sessionID)
        if (config.defaultRounds > state.maxRounds) {
          state.maxRounds = config.defaultRounds
          await saveSessionState(sessionID, state)
        }
        const childID = latestCoderByParent.get(sessionID) ?? state.coderSessionID
        const audit = childID ? coderAudits.get(childID) : undefined
        return {
          config: { ...config },
          session: {
            roundsUsed: state.roundsUsed,
            maxRounds: state.maxRounds,
            planPath: state.planPath ?? null,
            allowedFiles: state.allowedFiles ?? [],
            coderSessionID: childID ?? null,
            auditLines: childID && audit ? formatAuditSummary(childID, audit) : [],
          },
        }
      },
      updateConfig: async (input) => {
        const raw = (input ?? {}) as Partial<ABConfig> & { sessionID?: string }
        const next: ABConfig = { ...config }
        if (raw.language === "zh" || raw.language === "en") {
          next.language = raw.language
        }
        if (typeof raw.modelA === "string" && parseModelRef(raw.modelA)) {
          next.modelA = raw.modelA.trim()
        }
        if (typeof raw.modelB === "string" && parseModelRef(raw.modelB)) {
          next.modelB = raw.modelB.trim()
        }
        if (typeof raw.defaultRounds === "number") {
          next.defaultRounds = clampRounds(raw.defaultRounds)
        }
        if (typeof raw.autoTrigger === "boolean") next.autoTrigger = raw.autoTrigger
        if (typeof raw.strictScope === "boolean") next.strictScope = raw.strictScope
        if (typeof raw.freshCoderReview === "boolean") {
          next.freshCoderReview = raw.freshCoderReview
        }
        if (typeof raw.autoWatchdog === "boolean") {
          next.autoWatchdog = raw.autoWatchdog
        }
        const rm = parseReviewMode(raw.reviewMode)
        if (rm) next.reviewMode = rm
        const pa = parsePlanApproval(raw.planApproval)
        if (pa) next.planApproval = pa

        await persistConfig(next)

        if (raw.sessionID) {
          const state = await getSessionState(raw.sessionID)
          if (typeof raw.defaultRounds === "number") {
            // Apply raised defaultRounds immediately to active sessions too (user config always wins!)
            if (state.roundsUsed === 0 || next.defaultRounds > state.maxRounds) {
              state.maxRounds = next.defaultRounds
              await saveSessionState(raw.sessionID, state)
            }
          }
          // If current session is in architect mode and Model A changed, switch session model live
          if (typeof raw.modelA === "string" && !state.modelAOverride) {
            try {
              const sResp = await ctx.session.get({ sessionID: raw.sessionID })
              const curAgent = (sResp as any)?.data?.agent ?? (sResp as any)?.agent
              if (curAgent === ARCHITECT_AGENT_ID) {
                const ref = parseModelRef(next.modelA)
                if (ref) {
                  await ctx.session.switchModel({ sessionID: raw.sessionID, model: ref })
                }
              }
            } catch {
              // Ignore.
            }
          }
          await syncSessionInstruction(raw.sessionID, state)
        }

        return { config: { ...config } }
      },
      updateSessionRounds: async (input) => {
        const { sessionID, action, value } = input as {
          sessionID: string
          action: "set" | "add" | "reset"
          value?: number
        }
        const state = await getSessionState(sessionID)
        if (action === "reset") {
          state.roundsUsed = 0
          state.lastWaveKey = undefined
          state.lastWaveAt = undefined
          state.coderSessionID = undefined
          state.planPath = undefined
          state.allowedFiles = undefined
          latestCoderByParent.delete(sessionID)
          for (const [cid, item] of liveStates.entries()) {
            if (item.rootSessionID === sessionID) liveStates.delete(cid)
          }
        } else if (action === "add") {
          const delta = typeof value === "number" && value > 0 ? Math.trunc(value) : 1
          state.maxRounds = clampRounds(state.maxRounds + delta)
        } else if (action === "set" && typeof value === "number") {
          state.maxRounds = clampRounds(value)
        }
        await saveSessionState(sessionID, state)
        await syncSessionInstruction(sessionID, state)
        return { roundsUsed: state.roundsUsed, maxRounds: state.maxRounds }
      },
      createNewSession: async (input) => {
        const raw = (input ?? {}) as {
          directory?: string
          taskText?: string
          rounds?: number
          modelA?: string
          modelB?: string
          planApproval?: PlanApprovalMode
        }
        const effectiveModelA =
          typeof raw.modelA === "string" && parseModelRef(raw.modelA)
            ? raw.modelA.trim()
            : config.modelA
        const modelARef = parseModelRef(effectiveModelA)
        const targetDir = raw.directory?.trim() || ctx.location.directory
        const created = await ctx.session.create({
          title: raw.taskText?.trim()
            ? `A/B: ${raw.taskText.trim().slice(0, 48)}`
            : "A/B Architect",
          agent: ARCHITECT_AGENT_ID,
          ...(modelARef ? { model: modelARef } : {}),
          location: { directory: targetDir },
        } as any)
        const newSessionID = ((created as any)?.data?.id ?? (created as any)?.id) as string
        const state: ABSessionState = {
          maxRounds:
            typeof raw.rounds === "number" ? clampRounds(raw.rounds) : config.defaultRounds,
          roundsUsed: 0,
          coderSessionID: undefined,
          modelAOverride:
            typeof raw.modelA === "string" && parseModelRef(raw.modelA)
              ? raw.modelA.trim()
              : undefined,
          modelBOverride:
            typeof raw.modelB === "string" && parseModelRef(raw.modelB)
              ? raw.modelB.trim()
              : undefined,
          planApprovalOverride: parsePlanApproval(raw.planApproval),
          planPath: undefined,
          allowedFiles: undefined,
          updatedAt: Date.now(),
        }
        await saveSessionState(newSessionID, state)
        await syncSessionInstruction(newSessionID, state)
        void rpcReg.events.emit("openTab", { sessionID: newSessionID }).catch(() => {})

        if (raw.taskText?.trim()) {
          await ctx.session.prompt({
            sessionID: newSessionID,
            text: raw.taskText.trim(),
          })
        }
        return { sessionID: newSessionID }
      },
    })

    const emitLiveState = (state: ABSubagentLiveState): void => {
      void rpcReg.events.emit("activity", {
        ...state,
        recentEvents: [...state.recentEvents],
      }).catch(() => {})
    }

    const sessionKey = (sessionID: string) => `session/${sessionID}`

    const getSessionState = async (sessionID: string): Promise<ABSessionState> => {
      const stored = await ctx.storage.get(sessionKey(sessionID))
      return normalizeSessionState(stored, config.defaultRounds)
    }

    const saveSessionState = async (
      sessionID: string,
      state: ABSessionState,
    ): Promise<void> => {
      state.updatedAt = Date.now()
      await ctx.storage.set(sessionKey(sessionID), state as unknown as Record<string, unknown>)
    }

    /**
     * Resolve agent, parentID, rootSessionID (walking up grandparent for coder-review), directory, and model.
     */
    const resolveSessionMeta = async (
      sessionID: string,
    ): Promise<{
      agent?: string
      parentID?: string
      rootSessionID: string
      directory?: string
      model?: string
    }> => {
      const cached = sessionMetaCache.get(sessionID)
      if (cached?.agent && cached.rootSessionID) {
        return {
          agent: cached.agent,
          parentID: cached.parentID,
          rootSessionID: cached.rootSessionID,
          directory: cached.directory,
          model: cached.model,
        }
      }

      let agent: string | undefined
      let parentID: string | undefined
      let directory: string | undefined
      let model: string | undefined
      let rootSessionID = sessionID

      try {
        const resp = await ctx.session.get({ sessionID })
        const info = ((resp as any)?.data ?? resp) as
          | {
              agent?: string
              parentID?: string
              directory?: string
              model?: { providerID?: string; id?: string }
            }
          | undefined
        agent = info?.agent
        parentID = info?.parentID
        directory = info?.directory
        if (info?.model?.providerID && info?.model?.id) {
          model = `${info.model.providerID}/${info.model.id}`
        }

        // Walk up parent chain (max 4 hops) to find the top-level main session
        let cursor = parentID
        let hops = 0
        while (cursor && hops < 4) {
          rootSessionID = cursor
          const pResp = await ctx.session.get({ sessionID: cursor })
          const pInfo = ((pResp as any)?.data ?? pResp) as
            | { parentID?: string; directory?: string }
            | undefined
          if (!directory && pInfo?.directory) directory = pInfo.directory
          cursor = pInfo?.parentID
          hops += 1
        }
      } catch {
        // Non-fatal.
      }

      const result = { agent, parentID, rootSessionID, directory, model }
      if (agent) sessionMetaCache.set(sessionID, result)
      return result
    }

    const isOwnedByThisLocation = (meta: { directory?: string }): boolean => {
      if (!meta.directory) return true
      try {
        return path.resolve(meta.directory) === localDir
      } catch {
        return meta.directory === ctx.location.directory
      }
    }

    const upsertLiveActivity = async (
      childSessionID: string,
      patch: {
        agent?: string
        taskLabel?: string
        model?: string
        rootSessionID?: string
        status?: "running" | "idle" | "error"
        currentAction?: string
        activeTool?: string | null
        activeToolTimeoutMs?: number | null
        pendingPermissions?: number
        watchdogNotified?: boolean
        event?: ABActivityItem
        incrementStep?: boolean
        preserveTimestamp?: boolean
      },
    ): Promise<void> => {
      const meta = await resolveSessionMeta(childSessionID)
      const agent = patch.agent ?? meta.agent
      if (!agent || !TRACKED_SUBAGENTS.has(agent)) return

      const rootSessionID = patch.rootSessionID ?? meta.rootSessionID
      const existing = liveStates.get(childSessionID)
      const now = Date.now()

      let round = existing?.round ?? 1
      let maxRounds = existing?.maxRounds ?? config.defaultRounds
      try {
        const rootState = await getSessionState(rootSessionID)
        round = Math.max(1, rootState.roundsUsed)
        maxRounds = rootState.maxRounds
      } catch {
        // Keep defaults.
      }

      const defaultModel =
        agent === ARCHITECT_REVIEW_AGENT_ID ? config.modelA : config.modelB
      const model = patch.model ?? meta.model ?? existing?.model ?? defaultModel
      const audit = coderAudits.get(childSessionID)

      const recentEvents = existing ? [...existing.recentEvents] : []
      if (patch.event) {
        recentEvents.push(patch.event)
        while (recentEvents.length > MAX_RECENT_EVENTS) recentEvents.shift()
      }

      const nextStatus = patch.status ?? existing?.status ?? "running"
      if (nextStatus === "running" && existing?.status !== "running") {
        watchdogMeta.delete(childSessionID)
      }

      const next: ABSubagentLiveState = {
        rootSessionID,
        childSessionID,
        agent,
        taskLabel: patch.taskLabel ?? existing?.taskLabel ?? "",
        model,
        round,
        maxRounds,
        status: nextStatus,
        currentAction: patch.currentAction ?? existing?.currentAction ?? "Working…",
        activeTool:
          patch.activeTool !== undefined ? patch.activeTool : (existing?.activeTool ?? null),
        activeToolTimeoutMs:
          patch.activeToolTimeoutMs !== undefined
            ? patch.activeToolTimeoutMs
            : (existing?.activeToolTimeoutMs ?? null),
        pendingPermissions:
          patch.pendingPermissions !== undefined
            ? patch.pendingPermissions
            : (existing?.pendingPermissions ?? 0),
        watchdogNotified:
          patch.watchdogNotified !== undefined
            ? patch.watchdogNotified
            : nextStatus !== "running"
              ? false
              : (existing?.watchdogNotified ?? false),
        editedCount: audit?.editedFiles.size ?? existing?.editedCount ?? 0,
        stepCount: (existing?.stepCount ?? 0) + (patch.incrementStep ? 1 : 0),
        startedAt:
          nextStatus === "running" && existing?.status !== "running"
            ? now
            : existing?.startedAt ?? now,
        lastActivityAt: patch.preserveTimestamp ? (existing?.lastActivityAt ?? now) : now,
        recentEvents,
      }
      liveStates.set(childSessionID, next)
      emitLiveState(next)
    }

    const getOrInitCoderAudit = async (coderSessionID: string): Promise<CoderAudit> => {
      const existing = coderAudits.get(coderSessionID)
      if (existing) return existing

      let parentSessionID: string | undefined
      let planPath: string | undefined
      let allowedFiles: string[] = []
      try {
        const meta = await resolveSessionMeta(coderSessionID)
        parentSessionID = meta.parentID
        if (parentSessionID) {
          const parentState = await getSessionState(parentSessionID)
          planPath = parentState.planPath
          allowedFiles = parentState.allowedFiles ?? []
          latestCoderByParent.set(parentSessionID, coderSessionID)
        }
      } catch {
        // Fallback.
      }

      const audit: CoderAudit = {
        parentSessionID,
        planPath,
        allowedFiles,
        readFiles: new Set(),
        editedFiles: new Set(),
        blockedEdits: [],
        lazyHits: 0,
        seq: 0,
        lastEditSeq: 0,
        lastVerifySeq: 0,
        lastVerifyPassed: false,
        lastVerifyExitCode: undefined,
        lastDiffSeq: 0,
        freshReviewsTotal: 0,
        freshReviewsThisRound: 0,
        verifyCommands: [],
      }
      coderAudits.set(coderSessionID, audit)
      return audit
    }

    const isCoderSession = async (sessionID: string): Promise<boolean> => {
      if (coderAudits.has(sessionID)) return true
      const meta = await resolveSessionMeta(sessionID)
      return meta.agent === CODER_AGENT_ID
    }

    const formatAuditSummary = (childID: string, audit: CoderAudit): string[] => {
      const workdir = ctx.location.directory
      const editedDisplay = Array.from(audit.editedFiles).map((p) => displayPath(p, workdir))
      const verifiedAfterLastEdit = audit.lastVerifySeq >= audit.lastEditSeq
      const diffCheckedAfterLastEdit = audit.lastDiffSeq >= audit.lastEditSeq
      const recentCmds = audit.verifyCommands
        .slice(-3)
        .map((c) => `${c.passed ? "PASS" : `FAIL(exit=${c.exitCode ?? "?"})`}: ${c.cmd}`)
        .join(" | ")

      let verifyStatus: string
      if (!verifiedAfterLastEdit) {
        verifyStatus =
          "NO — WARNING: Coder edited files without running verification afterward; verify independently!"
      } else if (!audit.lastVerifyPassed) {
        verifyStatus = `FAILED (exit=${audit.lastVerifyExitCode ?? "?"}) — WARNING: Last verification command FAILED! (${recentCmds})`
      } else {
        verifyStatus = `YES, PASSED (${recentCmds})`
      }

      const lines = [
        `[ab-mode Objective Coder Audit for ${childID}]`,
        `- Files edited by Coder (${editedDisplay.length}): ${editedDisplay.join(", ") || "(none)"}`,
        `- Post-edit build/test/lint run: ${verifyStatus}`,
        `- Post-edit git diff/status check: ${diffCheckedAfterLastEdit ? "YES" : "NO"}`,
        `- Fresh zero-context \`${CODER_REVIEW_AGENT_ID}\` blind-review run: ${
          audit.freshReviewsThisRound > 0
            ? `YES (${audit.freshReviewsThisRound}x this round, ${audit.freshReviewsTotal}x total)`
            : config.freshCoderReview
              ? "NO (Coder skipped blind self-review)"
              : "DISABLED"
        }`,
      ]
      if (audit.blockedEdits.length > 0) {
        lines.push(`- Out-of-scope edits blocked by Scope Guard: ${audit.blockedEdits.join(", ")}`)
      }
      if (audit.lazyHits > 0) {
        lines.push(
          `- Anti-Lazy Guard warnings triggered: ${audit.lazyHits} (double-check diff for incomplete placeholders)`,
        )
      }
      return lines
    }

    const syncSessionInstruction = async (
      sessionID: string,
      state: ABSessionState,
    ): Promise<void> => {
      const remaining = Math.max(0, state.maxRounds - state.roundsUsed)
      const effectiveModelA = state.modelAOverride ?? config.modelA
      const effectiveModelB = state.modelBOverride ?? config.modelB
      try {
        await ctx.session.instructions.entry.put({
          sessionID,
          key: INSTRUCTION_ENTRY_KEY,
          value: {
            mode: "ab-mode",
            modelA: effectiveModelA,
            modelB: effectiveModelB,
            roundsUsed: state.roundsUsed,
            maxRounds: state.maxRounds,
            remainingRounds: remaining,
            hardMaxRounds: HARD_MAX_ROUNDS,
            coderSessionID: state.coderSessionID ?? null,
            planPath: state.planPath ?? null,
            allowedFilesCount: state.allowedFiles?.length ?? 0,
            strictScope: config.strictScope,
            freshCoderReview: config.freshCoderReview,
            reviewMode: config.reviewMode,
            planApproval: state.planApprovalOverride ?? config.planApproval,
            roundsAreUpperBoundOnly: true,
          },
        })
      } catch {
        // Non-fatal.
      }
    }

    const replyStatus = async (
      sessionID: string,
      label: string,
      markdownBody: string,
    ): Promise<void> => {
      await ctx.session.synthetic({
        sessionID,
        description: label,
        text: `[ab-mode system status — do not call any tools; reply to the user concisely with the exact status below]\n\n${markdownBody}`,
      })
    }

    let watcher: fs.FSWatcher | undefined
    let watchTimer: ReturnType<typeof setTimeout> | undefined
    let selfWriting = false

    const persistConfig = async (next: ABConfig): Promise<void> => {
      config = next
      selfWriting = true
      writeConfigFile(config)
      try {
        if (fs.existsSync(CONFIG_FILE)) configFileMtimeMs = fs.statSync(CONFIG_FILE).mtimeMs
      } catch {
        // Ignore.
      }
      setTimeout(() => {
        selfWriting = false
      }, 300)
      await ctx.storage.set("config", config as unknown as Record<string, unknown>)
      await ctx.agent.reload()
    }

    try {
      watcher = fs.watch(CONFIG_DIR, (_eventType, filename) => {
        if (selfWriting) return
        if (filename && filename !== "ab-mode.json") return
        if (watchTimer) clearTimeout(watchTimer)
        watchTimer = setTimeout(() => {
          const reloaded = readConfigFile()
          if (!reloaded) return
          if (JSON.stringify(reloaded) === JSON.stringify(config)) return
          config = reloaded
          void ctx.storage
            .set("config", config as unknown as Record<string, unknown>)
            .then(() => ctx.agent.reload())
            .catch(() => {})
        }, 150)
      })
    } catch {
      // Watcher optional.
    }

    // 1. Register 4 agents: architect, architect-review, coder, coder-review
    await ctx.agent.transform((editor) => {
      const modelARef = parseModelRef(config.modelA)
      const modelBRef = parseModelRef(config.modelB)

      editor.update(ARCHITECT_AGENT_ID, (agent) => {
        agent.name = "Architect"
        agent.description = `A/B Mode Architect (Model A: ${config.modelA}). Brainstorms, writes detailed plans & reviews (mode=${config.reviewMode}); delegates coding to '${CODER_AGENT_ID}' (Model B: ${config.modelB}), max ${config.defaultRounds} rounds.`
        agent.mode = "primary"
        agent.hidden = false
        agent.color = "#7C6AF5"
        if (modelARef) agent.model = modelARef
        agent.instructions = buildArchitectInstructions(config)
        agent.permissions = [
          { action: "*", resource: "*", effect: "allow" },
          { action: "read", resource: "*.env", effect: "ask" },
          { action: "read", resource: "*.env.*", effect: "ask" },
          { action: "read", resource: "*.env.example", effect: "allow" },
          { action: "question", resource: "*", effect: "allow" },
          { action: "edit", resource: "*", effect: "deny" },
          { action: "edit", resource: `${PLAN_DIR}/*`, effect: "allow" },
          { action: "edit", resource: `${PLAN_DIR}/**`, effect: "allow" },
          { action: "edit", resource: ".opencode/plans/*", effect: "allow" },
          { action: "edit", resource: ".opencode/plans/**", effect: "allow" },
          { action: "edit", resource: "**/.opencode/plans/**", effect: "allow" },
          { action: "subagent", resource: "*", effect: "deny" },
          { action: "subagent", resource: "explore", effect: "allow" },
          { action: "subagent", resource: CODER_AGENT_ID, effect: "allow" },
          { action: "subagent", resource: CODER_REVIEW_AGENT_ID, effect: "allow" },
          { action: "subagent", resource: ARCHITECT_REVIEW_AGENT_ID, effect: "allow" },
        ]
      })

      editor.update(ARCHITECT_REVIEW_AGENT_ID, (agent) => {
        agent.name = "Architect Reviewer"
        agent.description = `Fresh zero-context blind reviewer powered by Model A (${config.modelA}). Reviews Plan + git diff without prior conversation bias.`
        agent.mode = "subagent"
        agent.hidden = false
        agent.color = "#A78BFA"
        if (modelARef) agent.model = modelARef
        agent.instructions = buildArchitectReviewInstructions()
        agent.permissions = [
          { action: "*", resource: "*", effect: "allow" },
          { action: "read", resource: "*.env", effect: "ask" },
          { action: "read", resource: "*.env.*", effect: "ask" },
          { action: "read", resource: "*.env.example", effect: "allow" },
          { action: "edit", resource: "*", effect: "deny" },
          { action: "question", resource: "*", effect: "deny" },
          { action: "subagent", resource: "*", effect: "deny" },
        ]
      })

      editor.update(CODER_AGENT_ID, (agent) => {
        agent.name = "Coder"
        agent.description = `A/B Mode Coder subagent (Model B: ${config.modelB}). Full-capability coding agent executing the Architect's plan (supports parallel multi-coder workstreams).`
        agent.mode = "subagent"
        agent.hidden = false
        agent.color = "#22C55E"
        if (modelBRef) agent.model = modelBRef
        agent.instructions = buildCoderInstructions(config)
        agent.permissions = [
          { action: "*", resource: "*", effect: "allow" },
          { action: "read", resource: "*.env", effect: "ask" },
          { action: "read", resource: "*.env.*", effect: "ask" },
          { action: "read", resource: "*.env.example", effect: "allow" },
          { action: "question", resource: "*", effect: "deny" },
          { action: "subagent", resource: "*", effect: "deny" },
          { action: "subagent", resource: "explore", effect: "allow" },
          ...(config.freshCoderReview
            ? [{ action: "subagent", resource: CODER_REVIEW_AGENT_ID, effect: "allow" as const }]
            : []),
        ]
      })

      editor.update(CODER_REVIEW_AGENT_ID, (agent) => {
        agent.name = "Coder Reviewer"
        agent.description = `Fresh zero-context blind self-reviewer powered by Model B (${config.modelB}). Catches low-level bugs and plan misses before handing back to Architect.`
        agent.mode = "subagent"
        agent.hidden = false
        agent.color = "#10B981"
        if (modelBRef) agent.model = modelBRef
        agent.instructions = buildCoderReviewInstructions()
        agent.permissions = [
          { action: "*", resource: "*", effect: "allow" },
          { action: "read", resource: "*.env", effect: "ask" },
          { action: "read", resource: "*.env.*", effect: "ask" },
          { action: "read", resource: "*.env.example", effect: "allow" },
          { action: "edit", resource: "*", effect: "deny" },
          { action: "question", resource: "*", effect: "deny" },
          { action: "subagent", resource: "*", effect: "deny" },
        ]
      })
    })

    // 1.5 Register Architect-only subagent inspection & self-healing tools
    const inspectSubagentSummary = async (targetSessionID: string): Promise<string> => {
      const lines: string[] = [`### Subagent Diagnostic: ${targetSessionID}`]
      try {
        const sResp = await ctx.session.get({ sessionID: targetSessionID })
        const info = ((sResp as any)?.data ?? sResp) as any
        const busy = info?.time?.busy
        const idle = info?.time?.idle
        const isIdle = Boolean(info?.outcome) || (typeof idle === "number" && typeof busy === "number" && idle >= busy)
        lines.push(
          `- Agent: ${info?.agent ?? "(unknown)"} | Model: ${
            info?.model ? `${info.model.providerID}/${info.model.id}` : "(unknown)"
          }`,
          `- Session State: ${isIdle ? `IDLE (outcome=${info?.outcome ?? "none"})` : "RUNNING"}`,
        )
      } catch (err) {
        lines.push(`- Session Get Error: ${String(err)}`)
      }

      try {
        const pResp = await ctx.permission.list({ sessionID: targetSessionID })
        const perms = ((pResp as any)?.data ?? pResp ?? []) as any[]
        if (Array.isArray(perms) && perms.length > 0) {
          lines.push(
            `- Pending Permissions (${perms.length}):`,
            ...perms.map((p) => `  • [${p.id}] ${p.action}: ${(p.resources ?? []).join(", ")}`),
          )
        } else {
          lines.push(`- Pending Permissions: 0`)
        }
      } catch {
        // Ignore.
      }

      const live = liveStates.get(targetSessionID)
      if (live) {
        const elapsedSec = Math.floor((Date.now() - live.startedAt) / 1000)
        const idleSec = Math.floor((Date.now() - live.lastActivityAt) / 1000)
        lines.push(
          `- Live Telemetry: status=${live.status}, elapsed=${elapsedSec}s, lastActivity=${idleSec}s ago, steps=${live.stepCount}, editedFiles=${live.editedCount}`,
          `- Active Tool: ${live.activeTool ?? "(none)"} | Current Action: ${live.currentAction}`,
        )
        if (live.activeToolTimeoutMs) {
          lines.push(`- Active Tool Timeout: ${Math.round(live.activeToolTimeoutMs / 1000)}s`)
        }
      }

      try {
        const msgs = (await ctx.session.context({ sessionID: targetSessionID })) as any[]
        if (Array.isArray(msgs) && msgs.length > 0) {
          const tail = msgs.slice(-4)
          lines.push(`- Recent Messages (last ${tail.length} of ${msgs.length}):`)
          for (const m of tail) {
            const parts = Array.isArray(m?.content) ? m.content : []
            const summaries: string[] = []
            for (const part of parts.slice(-3)) {
              if (part?.type === "tool") {
                const st = part?.state?.status ?? "unknown"
                const cmd = part?.state?.input?.command ?? part?.state?.input?.path ?? ""
                const shortCmd = String(cmd).replace(/\s+/g, " ").slice(0, 140)
                summaries.push(`tool:${part.name}[${st}] ${shortCmd}`)
              } else if (part?.type === "text" && typeof part.text === "string") {
                summaries.push(`text: ${part.text.replace(/\s+/g, " ").slice(0, 120)}`)
              } else if (part?.type === "reasoning" && typeof part.text === "string") {
                summaries.push(`reasoning: ${part.text.replace(/\s+/g, " ").slice(0, 100)}`)
              }
            }
            lines.push(`  • ${m?.type ?? "msg"} (${m?.id ?? "?"}): ${summaries.join(" | ") || "(empty)"}`)
          }
        }
      } catch {
        // Ignore.
      }

      return lines.join("\n")
    }

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "ab_inspect_subagent",
        description:
          "Inspect the live status, currently running tool/shell command, pending permissions, and latest messages of a Coder/Reviewer subagent session. Use this to diagnose whether a silent subagent is making progress or hung.",
        options: { codemode: false },
        input: {
          type: "object",
          properties: {
            sessionID: {
              type: "string",
              description:
                "Optional subagent sessionID (ses...). Omit to automatically inspect the latest subagent of the current session.",
            },
          },
          additionalProperties: false,
        },
        execute: async (input: any, toolCtx: any) => {
          let targetID = typeof input?.sessionID === "string" ? input.sessionID.trim() : ""
          if (!targetID) {
            const parentID = toolCtx?.sessionID
            if (parentID) {
              const running = Array.from(liveStates.values()).find(
                (it) => it.rootSessionID === parentID && it.status === "running",
              )
              targetID =
                running?.childSessionID ??
                latestCoderByParent.get(parentID) ??
                (await getSessionState(parentID)).coderSessionID ??
                ""
            }
          }
          if (!targetID) {
            return { content: "No subagent session found for the current session." }
          }
          return { content: await inspectSubagentSummary(targetID) }
        },
      })

      editor.add({
        name: "ab_interrupt_subagent",
        description:
          "Interrupt a genuinely hung or runaway Coder/Reviewer subagent session so Architect can recover and re-dispatch with fixed instructions.",
        options: { codemode: false },
        input: {
          type: "object",
          properties: {
            sessionID: {
              type: "string",
              description: "The subagent sessionID (ses...) to interrupt.",
            },
            reason: {
              type: "string",
              description: "Short explanation of why the subagent is being interrupted.",
            },
          },
          required: ["sessionID", "reason"],
          additionalProperties: false,
        },
        execute: async (input: any) => {
          const targetID = String(input?.sessionID ?? "").trim()
          const reason = String(input?.reason ?? "Interrupted by Architect watchdog").trim()
          if (!/^ses/.test(targetID)) {
            return { content: `Invalid sessionID: ${targetID}` }
          }
          const res = await ctx.session.interrupt({ sessionID: targetID, resume: false })
          await upsertLiveActivity(targetID, {
            status: "error",
            activeTool: null,
            activeToolTimeoutMs: null,
            currentAction: `已由 Architect 中断: ${reason}`,
            event: { time: Date.now(), kind: "warn", label: `Architect 中断恢复: ${reason}` },
          })
          return {
            content: `Interrupted subagent ${targetID} (interrupted=${Boolean(
              (res as any)?.interrupted ?? (res as any)?.data?.interrupted ?? true,
            )}). Reason: ${reason}. You can now diagnose and re-dispatch or resume the task.`,
          }
        },
      })
    })

    // 2. Prompt admission:
    //    (a) User Supremacy in Architect mode: explicit user round overrides OR any follow-up
    //        prompt after hitting the autonomous round cap automatically expands rounds so the
    //        user NEVER gets hard-blocked out of A/B mode!
    //    (b) Natural-language auto-trigger when not yet in Architect mode.
    const USER_ACCEPT_STOP_RE =
      /^(?:算了|不用改了|就这样吧|先这样|停止|取消|不用继续|accept|stop|cancel|leave it)[\s!！。.?？,，]*$/i

    await ctx.session.hook("prompt", async (event: any) => {
      try {
        refreshConfigFromDisk()
        const text = String(event?.prompt?.text ?? "").trim()
        const sessionID: string | undefined = event?.sessionID
        if (!sessionID) return

        const sessionResp = await ctx.session.get({ sessionID })
        const sessionInfo = ((sessionResp as any)?.data ?? sessionResp) as any
        if (!isOwnedByThisLocation({ directory: sessionInfo?.directory })) return
        const currentAgent = sessionInfo?.agent

        // (a) Already in Architect mode -> user instructions ALWAYS take priority over round soft cap
        if (currentAgent === ARCHITECT_AGENT_ID) {
          const state = await getSessionState(sessionID)
          let changed = false

          // Sync raised global defaultRounds into active session automatically
          if (config.defaultRounds > state.maxRounds) {
            state.maxRounds = config.defaultRounds
            changed = true
          }

          // Parse explicit user directives to reset / add / set rounds
          const resetMatch = /(?:重置|清零)(?:本会话)?轮次|reset\s+rounds/i.test(text)
          const addMatch = text.match(
            /(?:再加|增加|多给|加|扩容|\+)\s*(\d{1,2})\s*(?:轮|次|rounds?)/i,
          )
          const setMatch = text.match(
            /(?:扩到|调到|设为|改为|上限(?:改为|设为|调到)?|rounds?\s*[=:为]?)\s*(\d{1,2})\s*(?:轮|次)?/i,
          )
          const genericExpand = /(?:扩容|增加轮数|提高轮数|放开轮数|多跑几轮|加轮数|add\s+rounds?|more\s+rounds?)/i.test(
            text,
          )

          if (resetMatch) {
            state.roundsUsed = 0
            state.lastWaveKey = undefined
            state.lastWaveAt = undefined
            changed = true
          } else if (addMatch) {
            const delta = Math.max(1, Number.parseInt(addMatch[1], 10))
            state.maxRounds = clampRounds(Math.max(state.maxRounds, state.roundsUsed) + delta)
            changed = true
          } else if (setMatch) {
            const target = Number.parseInt(setMatch[1], 10)
            if (Number.isInteger(target) && target >= 1) {
              state.maxRounds = clampRounds(Math.max(target, state.roundsUsed + 1))
              changed = true
            }
          } else if (genericExpand) {
            state.maxRounds = clampRounds(
              Math.max(state.maxRounds, state.roundsUsed) + Math.max(2, config.defaultRounds),
            )
            changed = true
          } else if (state.roundsUsed >= state.maxRounds && !USER_ACCEPT_STOP_RE.test(text)) {
            // User replied to continue after autonomous cap paused: auto-grant fresh rounds!
            state.maxRounds = clampRounds(state.roundsUsed + Math.max(1, config.defaultRounds))
            changed = true
          }

          if (changed) {
            await saveSessionState(sessionID, state)
            await syncSessionInstruction(sessionID, state)
            event.prompt.text = `${event.prompt.text}\n\n[ab-mode: User instruction updated round budget to ${state.roundsUsed}/${state.maxRounds} (remaining: ${Math.max(0, state.maxRounds - state.roundsUsed)}). Stay in A/B Architect mode and proceed with dispatching '${CODER_AGENT_ID}' as needed.]`
          }
          return
        }

        // (b) Natural-language auto-trigger into Architect mode
        if (!config.autoTrigger) return
        if (!matchesAutoTrigger(text)) return

        const state: ABSessionState = {
          maxRounds: config.defaultRounds,
          roundsUsed: 0,
          coderSessionID: undefined,
          updatedAt: Date.now(),
        }
        await saveSessionState(sessionID, state)

        await ctx.session.switchAgent({ sessionID, agent: ARCHITECT_AGENT_ID })
        const modelARef = parseModelRef(config.modelA)
        if (modelARef) {
          await ctx.session.switchModel({ sessionID, model: modelARef })
        }
        await syncSessionInstruction(sessionID, state)

        event.prompt.text = `${event.prompt.text}\n\n[ab-mode auto-activated: Begin your reply with one brief blockquote line noting that A/B mode was automatically activated (Model A: ${config.modelA}, Model B: ${config.modelB}, up to ${state.maxRounds} rounds, reviewMode: ${config.reviewMode}, Tab to switch back to Build), then immediately address the user's request in Phase 1 (brainstorm & clarify key decisions before drafting the plan).]`
      } catch {
        // Prompt hook must never fail prompt submission.
      }
    })

    // Helper: check if a coder dispatch belongs to the same parallel Wave (same Architect message or <20s burst)
    const WAVE_WINDOW_MS = 20_000
    const isSameWave = (state: ABSessionState, waveKey: string | undefined, now: number): boolean => {
      if (state.roundsUsed <= 0) return false
      if (waveKey && state.lastWaveKey && waveKey === state.lastWaveKey) return true
      if (!waveKey && state.lastWaveAt && now - state.lastWaveAt < WAVE_WINDOW_MS) return true
      return false
    }

    // 3. Permission guardrails
    await ctx.permission.hook("evaluate", async (event) => {
      try {
        refreshConfigFromDisk()
        const permMeta = await resolveSessionMeta(event.sessionID)
        if (!isOwnedByThisLocation(permMeta)) return

        if (event.action === "subagent" && event.resources.includes(CODER_AGENT_ID)) {
          const state = await getSessionState(event.sessionID)
          // Honor any raised global defaultRounds immediately (never hold stale lower cap!)
          if (config.defaultRounds > state.maxRounds) {
            state.maxRounds = config.defaultRounds
            await saveSessionState(event.sessionID, state)
            await syncSessionInstruction(event.sessionID, state)
          }
          const waveKey = event.source?.messageID
          const now = Date.now()
          // Parallel dispatches in the SAME wave do not consume extra rounds;
          // check exact `roundsUsed >= maxRounds` (NO off-by-one `inFlight` self-counting!).
          if (!isSameWave(state, waveKey, now) && state.roundsUsed >= state.maxRounds) {
            event.effect = "deny"
            event.message =
              config.language === "en"
                ? `[ab-mode] Reached current autonomous round cap (${state.roundsUsed}/${state.maxRounds}). Report progress, test status, and remaining blockers to the user. Tell the user they do NOT need to leave A/B mode — replying "continue" or "add N rounds" automatically expands the budget to keep dispatching ${CODER_AGENT_ID} (or adjust in /ab-config, up to ${HARD_MAX_ROUNDS} rounds).`
                : `[ab-mode] 已达到当前自动迭代轮数上限（${state.roundsUsed}/${state.maxRounds}）。请先向用户汇报当前改动、测试状态与剩余阻塞问题。请告知用户：无需离开 A/B 模式，直接在对话中回复「继续」或「再加 N 轮」即可自动扩容继续派发 ${CODER_AGENT_ID}（也可打开 \`/ab-config\` 调整轮数，上限 ${HARD_MAX_ROUNDS} 轮）。`
          }
          return
        }

        // Only cap excessive self-review loops (max 2 per round); do NOT hard-block Coder's natural workflow
        if (
          event.agent === CODER_AGENT_ID &&
          event.action === "subagent" &&
          event.resources.includes(CODER_REVIEW_AGENT_ID)
        ) {
          const audit = await getOrInitCoderAudit(event.sessionID)
          if (audit.freshReviewsThisRound >= MAX_FRESH_CODER_REVIEWS_PER_ROUND) {
            event.effect = "deny"
            event.message = `[ab-mode] 本轮已达到 ${CODER_REVIEW_AGENT_ID} 盲审上限（${MAX_FRESH_CODER_REVIEWS_PER_ROUND} 次）。请确认验证通过后直接向 Architect 汇报。`
          }
          return
        }

        // Parallel Multi-Coder Conflict Guard: prevent two simultaneously running sibling coders
        // in the same root session from overwriting each other's modified files!
        if (event.agent === CODER_AGENT_ID && event.action === "edit") {
          const workdir = ctx.location.directory
          const myRoot = permMeta.rootSessionID
          for (const [siblingID, siblingLive] of liveStates.entries()) {
            if (
              siblingID === event.sessionID ||
              siblingLive.status !== "running" ||
              siblingLive.agent !== CODER_AGENT_ID ||
              siblingLive.rootSessionID !== myRoot
            ) {
              continue
            }
            const siblingAudit = coderAudits.get(siblingID)
            if (!siblingAudit || siblingAudit.editedFiles.size === 0) continue
            const conflicts = event.resources.filter((res) =>
              siblingAudit.editedFiles.has(canonicalPath(res, workdir)),
            )
            if (conflicts.length > 0) {
              const pretty = conflicts.map((f) => displayPath(canonicalPath(f, workdir), workdir))
              event.effect = "deny"
              event.message =
                config.language === "en"
                  ? `[ab-mode PARALLEL CONFLICT GUARD] Blocked concurrent edit on: ${pretty.join(
                      ", ",
                    )}. Another running sibling Coder (${siblingID}${
                      siblingLive.taskLabel ? ` · ${siblingLive.taskLabel}` : ""
                    }) in this wave has already modified it. Do NOT overwrite it; report it under Blockers for Architect to coordinate.`
                  : `[ab-mode PARALLEL CONFLICT GUARD] 拒绝并发覆写文件：${pretty.join(
                      ", ",
                    )}。同波次另一个仍在运行的并发 Coder（${siblingID}${
                      siblingLive.taskLabel ? ` · ${siblingLive.taskLabel}` : ""
                    }）已修改该文件。为防止相互覆盖，请勿触碰该文件，并在返回结果的 Blockers 中说明需要 Architect 协调合并。`
              void upsertLiveActivity(event.sessionID, {
                event: {
                  time: Date.now(),
                  kind: "warn",
                  label: `并发冲突拦截: ${pretty.join(", ")}`,
                },
              })
              return
            }
          }
        }

        if (config.strictScope && event.agent === CODER_AGENT_ID && event.action === "edit") {
          const audit = await getOrInitCoderAudit(event.sessionID)
          if (audit.allowedFiles.length === 0) return

          const workdir = ctx.location.directory
          const disallowed = event.resources.filter(
            (res) => !isFileAllowed(res, audit.allowedFiles, workdir),
          )
          if (disallowed.length > 0) {
            for (const f of disallowed) {
              const short = displayPath(canonicalPath(f, workdir), workdir)
              if (!audit.blockedEdits.includes(short)) audit.blockedEdits.push(short)
            }
            event.effect = "deny"
            event.message = `[ab-mode SCOPE GUARD] 拒绝修改计划白名单外的文件：${disallowed.join(
              ", ",
            )}。\n允许改动的文件（来自计划第 3 节 Allowed Files）：\n- ${audit.allowedFiles.join(
              "\n- ",
            )}\n严禁顺手重构或修改计划外文件。如果确实必须改动该文件，请停止并在汇报的 Blockers 中向 Architect 说明原因申请扩大白名单。`
            void upsertLiveActivity(event.sessionID, {
              event: {
                time: Date.now(),
                kind: "warn",
                label: `Scope Guard 拦截越界修改: ${disallowed.join(", ")}`,
              },
            })
          }
          return
        }

        if (
          event.action === "shell" &&
          (event.agent === ARCHITECT_REVIEW_AGENT_ID || event.agent === CODER_REVIEW_AGENT_ID)
        ) {
          const writeCmd = event.resources.find((cmd) => isWriteShellCommand(cmd))
          if (writeCmd) {
            event.effect = "deny"
            event.message = `[ab-mode READ-ONLY GUARD] \`${event.agent}\` 是严格只读盲审 Agent，禁止执行会修改文件或 git 状态的 shell 命令：${writeCmd}`
          }
          return
        }

        // Only `architect` may invoke the ab_inspect_subagent / ab_interrupt_subagent tools
        if (
          (event.action === "ab_inspect_subagent" || event.action === "ab_interrupt_subagent") &&
          event.agent &&
          TRACKED_SUBAGENTS.has(event.agent)
        ) {
          event.effect = "deny"
          event.message = `[ab-mode] ${event.action} 仅限 Architect 主 Agent 使用。`
        }
      } catch {
        // Non-fatal.
      }
    })

    // 4. Before tool execution: plan parsing, overrides, fresh context enforcement, and live TUI telemetry
    await ctx.tool.hook("execute.before", async (event: any) => {
      try {
        const sessionID: string | undefined = event?.sessionID ?? event?.context?.sessionID
        if (!sessionID) return
        const toolName = String(event?.tool ?? "")

        // Stream live tool-start event if this is a tracked subagent session
        const meta = await resolveSessionMeta(sessionID)
        if (!isOwnedByThisLocation(meta)) return
        if (meta.agent && TRACKED_SUBAGENTS.has(meta.agent)) {
          const actionLabel = formatToolAction(toolName, event?.input, ctx.location.directory)
          const timeoutMs =
            (toolName === "shell" || toolName === "bash") &&
            typeof event?.input?.timeout === "number" &&
            event.input.timeout > 0
              ? event.input.timeout
              : null
          await upsertLiveActivity(sessionID, {
            agent: meta.agent,
            status: "running",
            activeTool: toolName,
            activeToolTimeoutMs: timeoutMs,
            watchdogNotified: false,
            currentAction: actionLabel,
            event: { time: Date.now(), kind: "start", label: actionLabel },
          })
        }

        if (toolName !== "subagent") return
        const targetAgent = event?.input?.agent

        if (
          targetAgent === CODER_REVIEW_AGENT_ID ||
          targetAgent === ARCHITECT_REVIEW_AGENT_ID
        ) {
          if (event.input.sessionID) {
            delete event.input.sessionID
          }
          if (targetAgent === ARCHITECT_REVIEW_AGENT_ID) {
            const state = await getSessionState(sessionID)
            if (state.modelAOverride && !event.input.model) {
              event.input.model = state.modelAOverride
            }
          } else if (targetAgent === CODER_REVIEW_AGENT_ID) {
            const audit = await getOrInitCoderAudit(sessionID)
            if (audit.parentSessionID) {
              const parentState = await getSessionState(audit.parentSessionID)
              if (parentState.modelBOverride && !event.input.model) {
                event.input.model = parentState.modelBOverride
              }
            }
          }
          return
        }

        if (targetAgent !== CODER_AGENT_ID) return

        const state = await getSessionState(sessionID)
        const promptText = String(event?.input?.prompt ?? "")
        const detectedPlan = extractPlanPathFromPrompt(promptText, ctx.location.directory)
        const activePlan = detectedPlan ?? state.planPath
        if (activePlan) {
          const parsedAllowed = parseAllowedFilesFromPlan(activePlan)
          state.planPath = activePlan
          if (parsedAllowed.length > 0) {
            state.allowedFiles = parsedAllowed
          }
          await saveSessionState(sessionID, state)
        }

        if (state.modelBOverride && !event.input.model) {
          event.input.model = state.modelBOverride
        }
        // NOTE: Do NOT force-inject `state.coderSessionID` when Architect omits `sessionID`,
        // because omitting `sessionID` is how Architect spawns parallel multi-coder workstreams!

        const targetChildID = event.input.sessionID
        if (targetChildID && coderAudits.has(targetChildID)) {
          const audit = coderAudits.get(targetChildID)!
          audit.freshReviewsThisRound = 0
          if (state.allowedFiles?.length) {
            audit.planPath = state.planPath
            audit.allowedFiles = [...state.allowedFiles]
          }
        }
      } catch {
        // Safe fallback.
      }
    })

    // 5. After tool execution: round accounting, CoderAudit tracking, Anti-Lazy Guard, live TUI events
    await ctx.tool.hook("execute.after", async (event: any) => {
      try {
        const sessionID: string | undefined = event?.sessionID ?? event?.context?.sessionID
        if (!sessionID) return
        const hookMeta = await resolveSessionMeta(sessionID)
        if (!isOwnedByThisLocation(hookMeta)) return
        const toolName = String(event?.tool ?? "")

        // (a) Architect / Coder dispatched a tracked subagent
        if (toolName === "subagent" && TRACKED_SUBAGENTS.has(String(event?.input?.agent ?? ""))) {
          const targetAgent = String(event.input.agent)

          if (event?.status !== "completed") {
            // Graceful fallback when OpenCode host has default `experimental.subagent_depth = 1`
            // and Coder tries to spawn nested `coder-review` (depth 2):
            const errText = JSON.stringify(event?.error ?? event?.result ?? "")
            if (
              targetAgent === CODER_REVIEW_AGENT_ID &&
              /subagent[_\s-]*depth/i.test(errText) &&
              event?.result
            ) {
              appendResultNote(
                event.result,
                `[ab-mode] 当前宿主未开启嵌套子代理深度（需在 opencode.json 中配置 "experimental": { "subagent_depth": 2 }）。请勿重复重试 \`${CODER_REVIEW_AGENT_ID}\`，直接结合你的验证结果与 \`git diff\` 完成全面自查后向 Architect 汇报即可。`,
              )
            }
            return
          }

          const childSessionID = extractSessionIDFromResult(event.result)
          const taskLabel =
            typeof event?.input?.description === "string"
              ? event.input.description.trim().slice(0, 48)
              : ""
          if (targetAgent === CODER_AGENT_ID) {
            const state = await getSessionState(sessionID)
            const waveKey: string | undefined = event?.messageID ?? event?.context?.messageID
            const now = Date.now()
            const parallelSameWave = isSameWave(state, waveKey, now)
            if (!parallelSameWave) {
              state.roundsUsed += 1
              state.lastWaveKey = waveKey
              state.lastWaveAt = now
            }
            if (childSessionID) {
              state.coderSessionID = childSessionID
              latestCoderByParent.set(sessionID, childSessionID)
              const audit = await getOrInitCoderAudit(childSessionID)
              audit.parentSessionID = sessionID
              audit.planPath = state.planPath
              audit.freshReviewsThisRound = 0
              if (state.allowedFiles?.length) {
                audit.allowedFiles = [...state.allowedFiles]
              }
              await upsertLiveActivity(childSessionID, {
                agent: CODER_AGENT_ID,
                taskLabel,
                rootSessionID: sessionID,
                model: state.modelBOverride ?? config.modelB,
                status: "running",
                currentAction: `Round ${state.roundsUsed}/${state.maxRounds}${
                  taskLabel ? ` [${taskLabel}]` : ""
                } 已启动…`,
                event: {
                  time: now,
                  kind: "start",
                  label: `Round ${state.roundsUsed}/${state.maxRounds} 启动${
                    taskLabel ? `: ${taskLabel}` : ""
                  }`,
                },
              })
            }
            // Persist state to storage ONLY — do NOT mutate `session.instructions.entry` here,
            // so Architect's system prompt KV cache stays 100% intact across parallel dispatches!
            await saveSessionState(sessionID, state)

            const remaining = Math.max(0, state.maxRounds - state.roundsUsed)
            const scopeSummary =
              config.strictScope && state.allowedFiles?.length
                ? ` | Scope Guard: ${state.allowedFiles.length} allowed files`
                : ""
            const waveTag = parallelSameWave ? " (parallel in same round)" : ""
            const note = `[ab-mode] Coder Round ${state.roundsUsed}/${state.maxRounds}${waveTag} dispatched${
              childSessionID ? ` (sessionID: ${childSessionID})` : ""
            }${scopeSummary}. Remaining optional rounds: ${remaining} (stop immediately if review passes).`
            appendResultNote(event.result, note)
            return
          }

          // Track `coder-review` or `architect-review` launch immediately
          if (childSessionID) {
            const parentMeta = await resolveSessionMeta(sessionID)
            const rootID = parentMeta.rootSessionID
            const rootState = await getSessionState(rootID)
            const modelSpec =
              targetAgent === ARCHITECT_REVIEW_AGENT_ID
                ? rootState.modelAOverride ?? config.modelA
                : rootState.modelBOverride ?? config.modelB
            await upsertLiveActivity(childSessionID, {
              agent: targetAgent,
              taskLabel,
              rootSessionID: rootID,
              model: modelSpec,
              status: "running",
              currentAction: "盲审已启动，读取计划与 diff…",
              event: { time: Date.now(), kind: "start", label: `${targetAgent} 盲审启动` },
            })
          }

          if (targetAgent === CODER_REVIEW_AGENT_ID && (await isCoderSession(sessionID))) {
            const audit = await getOrInitCoderAudit(sessionID)
            audit.seq += 1
            audit.freshReviewsTotal += 1
            audit.freshReviewsThisRound += 1
          }
          return
        }

        // (b) Track tool completions inside any tracked subagent for live TUI view
        const meta = await resolveSessionMeta(sessionID)
        const workdir = ctx.location.directory
        if (meta.agent && TRACKED_SUBAGENTS.has(meta.agent)) {
          const actionLabel = formatToolAction(toolName, event?.input, workdir)
          const failed = event?.status !== "completed"
          let suffix = ""
          let kind: ABActivityItem["kind"] = failed ? "error" : "done"
          if (!failed && (toolName === "shell" || toolName === "bash")) {
            const ec = extractShellExitCode(event.result)
            if (ec !== undefined && ec !== 0) {
              suffix = ` (exit=${ec})`
              kind = "error"
            }
          }
          await upsertLiveActivity(sessionID, {
            agent: meta.agent,
            status: "running",
            activeTool: null,
            activeToolTimeoutMs: null,
            currentAction: "Model thinking…",
            incrementStep: true,
            event: { time: Date.now(), kind, label: `${actionLabel}${suffix}` },
          })
        }

        // (c) Live guardrails & verification audit inside `coder` subagent sessions
        if (event?.status !== "completed") return
        if (!(await isCoderSession(sessionID))) return

        const audit = await getOrInitCoderAudit(sessionID)
        audit.seq += 1

        if (toolName === "read") {
          const p = event?.input?.path
          if (typeof p === "string") audit.readFiles.add(canonicalPath(p, workdir))
          return
        }

        if (toolName === "edit" || toolName === "write" || toolName === "patch") {
          audit.lastEditSeq = audit.seq
          audit.lastVerifyPassed = false
          const targetPath = event?.input?.path
          if (typeof targetPath === "string") {
            const abs = canonicalPath(targetPath, workdir)
            audit.editedFiles.add(abs)
          }

          const lazyHits = detectLazyPatterns(event?.input)
          if (lazyHits.length > 0) {
            audit.lazyHits += lazyHits.length
            appendResultNote(
              event.result,
              `[ab-mode ANTI-LAZY GUARD] 检测到疑似省略或未实现占位（${lazyHits.join(
                "；",
              )}）。严禁省略代码、写 \`// ... rest\` 或留 TODO 占位，请立即补全完整可运行的实现！`,
            )
            void upsertLiveActivity(sessionID, {
              event: {
                time: Date.now(),
                kind: "warn",
                label: `Anti-Lazy 警告: ${lazyHits[0]}`,
              },
            })
          }
          return
        }

        if (toolName === "shell" || toolName === "bash") {
          const cmd = String(event?.input?.command ?? "").trim()
          if (!cmd) return
          if (GIT_DIFF_CMD_RE.test(cmd)) {
            audit.lastDiffSeq = audit.seq
          }
          if (!NON_VERIFY_SHELL_RE.test(cmd)) {
            const exitCode = extractShellExitCode(event.result)
            const passed = exitCode === undefined || exitCode === 0
            audit.lastVerifySeq = audit.seq
            audit.lastVerifyPassed = passed
            audit.lastVerifyExitCode = exitCode
            const shortCmd = cmd.length > 90 ? `${cmd.slice(0, 90)}…` : cmd
            audit.verifyCommands.push({ cmd: shortCmd, passed, exitCode })
            if (audit.verifyCommands.length > 5) audit.verifyCommands.shift()

            if (!passed) {
              appendResultNote(
                event.result,
                `[ab-mode STAGE A] 上述验证命令失败（exit=${exitCode ?? "?"}）。请先修复根因并重跑直到 exit=0，再进入自我反思与独立 review。`,
              )
              return
            }
          }

          // Cache-friendly Stage A -> Stage B transition nudge appended ONLY to the trailing tool result
          // (never mutating `event.system`, which would invalidate the entire KV prompt cache!).
          if (
            audit.editedFiles.size > 0 &&
            audit.lastVerifySeq >= audit.lastEditSeq &&
            audit.lastVerifyPassed &&
            audit.lastDiffSeq >= audit.lastEditSeq &&
            config.freshCoderReview &&
            audit.freshReviewsThisRound === 0
          ) {
            appendResultNote(
              event.result,
              `[ab-mode STAGE A SELF-REFLECTION] 验证与 \`git diff\` 均已通过。请你现在结合当前全部代码和执行计划，认真查找是否存在 bug、边界遗漏，以及在计划范围内能否做得更好？如有可修复/可优化点，请先改完并复测；确认已做到最好之后，立即单开一个全新无上下文的 \`${CODER_REVIEW_AGENT_ID}\` subagent 对代码进行独立 review！`,
            )
          }
        }
      } catch {
        // Never break tool completion.
      }
    })

    // 6. Lightweight step heartbeat ONLY — NEVER mutate `event.system` with dynamic per-step values,
    //    because mutating system prefix invalidates the LLM KV prompt cache on every step!
    await ctx.session.hook("context", async (event: any) => {
      try {
        if (event?.agent && TRACKED_SUBAGENTS.has(event.agent)) {
          const cMeta = await resolveSessionMeta(event.sessionID)
          if (!isOwnedByThisLocation(cMeta)) return
          void upsertLiveActivity(event.sessionID, {
            agent: event.agent,
            status: "running",
            currentAction: "Model thinking…",
          })
        }
      } catch {
        // Non-fatal.
      }
    })

    // 7. Subscribe to server events:
    //    - `session.agent.selected`: auto-switch model to Model A when entering `architect`
    //    - `session.execution.*` / `session.idle` / `job.*`: mark subagent live status idle/error on completion
    const eventController = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          signal: eventController.signal,
        })) {
          try {
            const evType = String((event as any).type ?? "")
            const data = (event as any).data as Record<string, any> | undefined
            if (!data) continue

            if (evType === "session.agent.selected") {
              const sid = data.sessionID as string | undefined
              if (!sid) continue
              const selMeta = await resolveSessionMeta(sid)
              if (!isOwnedByThisLocation(selMeta)) continue
              refreshConfigFromDisk()
              if (data.agent === ARCHITECT_AGENT_ID) {
                const state = await getSessionState(sid)
                if (config.defaultRounds > state.maxRounds) {
                  state.maxRounds = config.defaultRounds
                  await saveSessionState(sid, state)
                }
                const targetSpec = state.modelAOverride ?? config.modelA
                const targetRef = parseModelRef(targetSpec)
                if (targetRef) {
                  await ctx.session.switchModel({ sessionID: sid, model: targetRef })
                }
                await syncSessionInstruction(sid, state)
              } else {
                try {
                  await ctx.session.instructions.entry.remove({
                    sessionID: sid,
                    key: INSTRUCTION_ENTRY_KEY,
                  })
                } catch {
                  // Ignore.
                }
              }
              continue
            }

            // Detect subagent streaming heartbeats, retries, permissions, and completion
            const targetSid = (data.childSessionID ?? data.sessionID) as string | undefined
            if (!targetSid || !liveStates.has(targetSid)) continue

            if (
              evType === "session.tool.progress" ||
              evType === "session.text.delta" ||
              evType === "session.reasoning.delta" ||
              evType === "session.tool.input.delta" ||
              evType === "session.step.started" ||
              evType === "session.step.first-token"
            ) {
              const now = Date.now()
              const prevEmit = lastHeartbeatEmitAt.get(targetSid) ?? 0
              const cur = liveStates.get(targetSid)
              if (cur && cur.status === "running") {
                cur.lastActivityAt = now
                if (now - prevEmit >= 1500) {
                  lastHeartbeatEmitAt.set(targetSid, now)
                  emitLiveState(cur)
                }
              }
              continue
            }

            if (evType === "session.retry.scheduled") {
              await upsertLiveActivity(targetSid, {
                status: "running",
                currentAction: "⏳ 模型请求重试/限流等待中…",
                event: { time: Date.now(), kind: "warn", label: "模型请求重试中" },
              })
              continue
            }

            if (evType === "permission.asked") {
              const cur = liveStates.get(targetSid)
              const nextCount = (cur?.pendingPermissions ?? 0) + 1
              const metaW = watchdogMeta.get(targetSid) ?? { lastNotifiedAt: 0, notifyCount: 0 }
              if (!metaW.permWaitSince) metaW.permWaitSince = Date.now()
              watchdogMeta.set(targetSid, metaW)
              await upsertLiveActivity(targetSid, {
                pendingPermissions: nextCount,
                currentAction: `🔒 等待权限审批: ${String(data.action ?? "")} ${(data.resources ?? []).join(", ")}`.slice(
                  0,
                  90,
                ),
                event: {
                  time: Date.now(),
                  kind: "warn",
                  label: `等待权限审批: ${String(data.action ?? "")}`,
                },
              })
              continue
            }

            if (evType === "permission.replied") {
              const cur = liveStates.get(targetSid)
              const nextCount = Math.max(0, (cur?.pendingPermissions ?? 1) - 1)
              if (nextCount === 0) {
                const metaW = watchdogMeta.get(targetSid)
                if (metaW) delete metaW.permWaitSince
              }
              await upsertLiveActivity(targetSid, {
                pendingPermissions: nextCount,
              })
              continue
            }

            if (
              evType === "session.execution.succeeded" ||
              evType === "session.idle" ||
              (evType === "experimental.job.updated" && data.status === "completed")
            ) {
              watchdogMeta.delete(targetSid)
              await upsertLiveActivity(targetSid, {
                status: "idle",
                activeTool: null,
                activeToolTimeoutMs: null,
                pendingPermissions: 0,
                watchdogNotified: false,
                currentAction: "已完成，结果已回传",
                event: { time: Date.now(), kind: "done", label: "本轮执行完毕" },
              })
            } else if (
              evType === "session.execution.failed" ||
              evType === "session.execution.interrupted" ||
              (evType === "experimental.job.updated" &&
                (data.status === "failed" || data.status === "cancelled"))
            ) {
              watchdogMeta.delete(targetSid)
              await upsertLiveActivity(targetSid, {
                status: "error",
                activeTool: null,
                activeToolTimeoutMs: null,
                pendingPermissions: 0,
                watchdogNotified: false,
                currentAction: `已停止 (${evType})`,
                event: { time: Date.now(), kind: "error", label: `执行中止: ${evType}` },
              })
            }
          } catch {
            // Keep event loop alive.
          }
        }
      } catch {
        // Subscription aborted on unload.
      }
    })()

    // 7.5 Background Watchdog: auto-reconcile stale states and wake Architect to inspect/heal hung subagents
    const runWatchdogTick = async () => {
      const now = Date.now()
      for (const [childID, live] of liveStates.entries()) {
        if (live.status !== "running") continue

        try {
          // Step 1: Verify real session state on server (auto-heal missed completion events)
          const sResp = await ctx.session.get({ sessionID: childID })
          const info = ((sResp as any)?.data ?? sResp) as any
          const busy = info?.time?.busy
          const idle = info?.time?.idle
          const actuallyDone =
            Boolean(info?.outcome) ||
            (typeof idle === "number" && typeof busy === "number" && idle >= busy)

          if (actuallyDone) {
            watchdogMeta.delete(childID)
            await upsertLiveActivity(childID, {
              status: info?.outcome === "failed" || info?.outcome === "interrupted" ? "error" : "idle",
              activeTool: null,
              activeToolTimeoutMs: null,
              pendingPermissions: 0,
              watchdogNotified: false,
              currentAction: `已完成 (${info?.outcome ?? "idle"})`,
            })
            continue
          }

          // Step 2: Check pending permissions on subagent
          let pendingPerms: any[] = []
          try {
            const pResp = await ctx.permission.list({ sessionID: childID })
            pendingPerms = ((pResp as any)?.data ?? pResp ?? []) as any[]
          } catch {
            // Ignore.
          }
          if (pendingPerms.length !== live.pendingPermissions) {
            await upsertLiveActivity(childID, {
              pendingPermissions: pendingPerms.length,
              preserveTimestamp: true,
            })
          }

          if (!config.autoWatchdog) continue

          const wMeta = watchdogMeta.get(childID) ?? { lastNotifiedAt: 0, notifyCount: 0 }
          const silentMs = now - live.lastActivityAt
          const isPermBlocked =
            pendingPerms.length > 0 &&
            now - (wMeta.permWaitSince ?? live.lastActivityAt) >= WATCHDOG_PERM_WAIT_MS

          const isShell = live.activeTool === "shell" || live.activeTool === "bash"
          const stallThresholdMs = isShell
            ? live.activeToolTimeoutMs && live.activeToolTimeoutMs > 180_000
              ? WATCHDOG_LONG_SHELL_STALL_MS
              : WATCHDOG_SHELL_STALL_MS
            : WATCHDOG_NON_SHELL_STALL_MS

          const isStalled = silentMs >= stallThresholdMs
          if (!isPermBlocked && !isStalled) continue

          if (wMeta.notifyCount >= WATCHDOG_MAX_NOTIFIES_PER_CHILD) continue
          if (wMeta.lastNotifiedAt > 0 && now - wMeta.lastNotifiedAt < WATCHDOG_COOLDOWN_MS) continue

          // Only wake Architect when the main session is currently idle (avoid interrupting user mid-turn)
          const rootResp = await ctx.session.get({ sessionID: live.rootSessionID })
          const rootInfo = ((rootResp as any)?.data ?? rootResp) as any
          if (rootInfo?.agent !== ARCHITECT_AGENT_ID) continue
          const rootBusy = rootInfo?.time?.busy
          const rootIdle = rootInfo?.time?.idle
          const rootIsBusy =
            typeof rootBusy === "number" && (typeof rootIdle !== "number" || rootBusy > rootIdle)
          if (rootIsBusy) continue

          wMeta.lastNotifiedAt = now
          wMeta.notifyCount += 1
          watchdogMeta.set(childID, wMeta)

          await upsertLiveActivity(childID, {
            watchdogNotified: true,
            preserveTimestamp: true,
            event: {
              time: now,
              kind: "warn",
              label: isPermBlocked
                ? "Watchdog: 等待权限审批，已自动通知 Architect"
                : `Watchdog: ${Math.floor(silentMs / 1000)}s 无输出，已自动唤醒 Architect 巡检`,
            },
          })

          const reasonLine = isPermBlocked
            ? `Subagent \`${childID}\` (${live.agent}) is BLOCKED waiting on ${pendingPerms.length} pending permission request(s).`
            : `Subagent \`${childID}\` (${live.agent}, model=${live.model}) has produced no new output for ${Math.floor(
                silentMs / 1000,
              )}s while running: \`${live.currentAction}\`.`

          await ctx.session.synthetic({
            sessionID: live.rootSessionID,
            description: `ab-mode Watchdog: 自动巡检 ${live.agent}`,
            text: `[ab-mode WATCHDOG] ${reasonLine}

Please inspect this subagent yourself right now so the user does NOT have to do it manually:
1. Call \`ab_inspect_subagent({ sessionID: "${childID}" })\` (and if it's running a shell command, optionally check process CPU/output with a read-only shell command like \`ps\`).
2. If it is genuinely making progress on a legitimate long task (e.g. heavy backtest/build with active CPU), give the user a 1-sentence reassurance and continue waiting.
3. If it is waiting on a permission prompt, clearly tell the user what needs approval.
4. If it is hung, deadlocked, waiting on stdin, or running a broken/runaway command, call \`ab_interrupt_subagent({ sessionID: "${childID}", reason: "..." })\` and immediately recover/re-dispatch with fixed instructions.`,
          })
        } catch {
          // Keep watchdog resilient across ticks.
        }
      }
    }

    const watchdogTimer = setInterval(() => {
      void runWatchdogTick()
    }, WATCHDOG_INTERVAL_MS)

    // 8. Register the single server slash command: /ab
    //    All settings & session controls live in the TUI interactive menu `/ab-config`.
    await ctx.command.transform((editor) => {
      editor.add({
        name: "ab",
        description:
          "进入 A/B 双模型模式：/ab [--new|-n] [--auto|--first-only|--confirm] [--rounds=1..20] [--model-a=...] [--model-b=...] [任务]",
        execute: async ({ sessionID, prompt, delivery }) => {
          const parsed = parseABCommandArgs(prompt.text ?? "")
          if (parsed.errors.length > 0) {
            await replyStatus(
              sessionID,
              "ab-mode: 参数错误",
              `参数错误：\n- ${parsed.errors.join("\n- ")}`,
            )
            return
          }

          let targetSessionID = sessionID
          const effectiveModelA = parsed.modelA ?? config.modelA
          const modelARef = parseModelRef(effectiveModelA)
          if (parsed.openInNewTab) {
            let targetLocation: { directory: string } = { directory: ctx.location.directory }
            try {
              const cur = await ctx.session.get({ sessionID })
              const loc = ((cur as any)?.data ?? cur)?.location
              if (loc?.directory) targetLocation = { directory: loc.directory }
            } catch {
              // Fallback to plugin location.
            }
            const created = await ctx.session.create({
              title: parsed.taskText ? `A/B: ${parsed.taskText.slice(0, 48)}` : "A/B Architect",
              agent: ARCHITECT_AGENT_ID,
              ...(modelARef ? { model: modelARef } : {}),
              location: targetLocation,
            } as any)
            targetSessionID = ((created as any)?.data?.id ?? (created as any)?.id) as string
          }

          const state: ABSessionState = {
            maxRounds: parsed.rounds ?? config.defaultRounds,
            roundsUsed: 0,
            coderSessionID: undefined,
            modelAOverride: parsed.modelA,
            modelBOverride: parsed.modelB,
            planApprovalOverride: parsed.planApproval,
            planPath: undefined,
            allowedFiles: undefined,
            updatedAt: Date.now(),
          }
          latestCoderByParent.delete(targetSessionID)
          await saveSessionState(targetSessionID, state)

          const effectiveModelB = state.modelBOverride ?? config.modelB
          const effectiveApproval = state.planApprovalOverride ?? config.planApproval

          if (!parsed.openInNewTab) {
            await ctx.session.switchAgent({ sessionID: targetSessionID, agent: ARCHITECT_AGENT_ID })
            if (modelARef) {
              await ctx.session.switchModel({ sessionID: targetSessionID, model: modelARef })
            }
          }
          await syncSessionInstruction(targetSessionID, state)

          if (parsed.openInNewTab) {
            void rpcReg.events.emit("openTab", { sessionID: targetSessionID }).catch(() => {})
          }

          if (parsed.taskText) {
            await ctx.session.prompt({
              ...prompt,
              sessionID: targetSessionID,
              text: parsed.taskText,
              delivery,
            })
          } else {
            await replyStatus(
              targetSessionID,
              "ab-mode: 已进入 Architect 模式",
              `已进入 A/B 模式（Architect）：
- Model A（方案 & Review）：\`${effectiveModelA}\`
- Model B（编码 & 自审）：\`${effectiveModelB}\`
- 计划审批策略：\`${effectiveApproval}\` · 最大上限：\`${state.maxRounds}\` 轮（Review 通过即止）
- A 侧 Review：\`${config.reviewMode}\` · 白名单锁范围：\`${config.strictScope ? "开" : "关"}\` · B 盲自审：\`${
                config.freshCoderReview ? "开" : "关"
              }\`
- 修改任何配置或新开 Tab 聊下一个需求：输入 \`/ab-config\` 或 \`/ab --new <新需求>\`

直接描述你的需求即可开始。`,
            )
          }
        },
      })
    })

    return () => {
      clearInterval(watchdogTimer)
      eventController.abort()
      if (watchTimer) clearTimeout(watchTimer)
      watcher?.close()
      void rpcReg.dispose()
    }
  },
})
