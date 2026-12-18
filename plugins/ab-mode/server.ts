import { execFile } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { Plugin } from "@opencode/plugin"
import { ABModeRpc, type ABActivityItem, type ABSubagentLiveState } from "./rpc.js"
import {
  DOCS_ISSUES_REL_DIR,
  DOCS_PLANS_REL_DIR,
  DOCS_REL_DIR,
  EFFORT_PRESETS,
  HARD_MAX_ROUNDS,
  HARD_MIN_ROUNDS,
  TEMP_WRITE_ROOTS,
  applyDefaultVariant,
  buildCacheTruncationNudge,
  buildCodeReviewPreloadBlock,
  buildCoderReuseHeavyContextNote,
  buildCoderSelfReflectionNudge,
  buildContextWatermarkNudge,
  buildHugeExecuteNudge,
  buildNoisyReadNudge,
  buildPlanReviewPreloadBlock,
  buildPlanSelfCheckNudge,
  buildPostCoderReviewNudge,
  buildPrimaryExploreOutsourceNudge,
  buildSerialBatchTip,
  classifyVerifyRun,
  collectDeclaredVariants,
  collectMcpServerNames,
  computeWatchdogStallThresholdMs,
  detectCacheTruncation,
  extractExecFileStdout,
  extractPlanPathFromText,
  extractReviewVerdict,
  mcpToolDenyRules,
  extractSessionIDFromText,
  formatDurationMs,
  formatSlowToolsAuditLine,
  hasActiveBuildProcess,
  isCoderVerifiedCleanForSpeedGuard,
  isLongBuildCommand,
  isNoisyBinaryOrGeneratedReadPath,
  isPlanDocPath,
  isReadOnlyExploreShell,
  isSessionDoneFromInfo,
  isSessionIDLike,
  isVerifyCommand,
  isWriteShellCommand,
  matchPlanVerifyCommands,
  normalizeVerifySegment,
  parseEffort,
  parseExploreModelSpec,
  parseRoundDirective,
  PRELOADED_REVIEW_MARKER,
  readPlanSnapshot,
  recordSlowToolRun,
  shouldTriggerCoderSelfReflection,
  summarizeFreshCoderReviews,
  summarizeVerificationState,
  type ABEffort,
  type PathKind,
  type PlanParseStatus,
  type PlanSnapshot,
  type ReviewRunRecord,
  type ReviewVerdict,
  type SlowToolRecord,
  type VerifyOutcome,
} from "./lib.js"

const execFileAsync = promisify(execFile)

/**
 * Read-only git navigation snapshot for cold-start blind reviewers. Runs `git status --short` and
 * `git diff --stat` in parallel with a 2s timeout / 512KB cap; any non-git or timeout error degrades
 * silently to "".
 */
async function readGitReviewPreload(
  cwd: string,
): Promise<{ gitStatusShort: string; gitDiffStat: string }> {
  const opts = { cwd, timeout: 2000, encoding: "utf8" as const, maxBuffer: 512 * 1024 }
  const [statusRes, diffRes] = await Promise.allSettled([
    execFileAsync("git", ["status", "--short"], opts),
    execFileAsync("git", ["diff", "--stat"], opts),
  ])
  return {
    gitStatusShort: statusRes.status === "fulfilled" ? extractExecFileStdout(statusRes.value) : "",
    gitDiffStat: diffRes.status === "fulfilled" ? extractExecFileStdout(diffRes.value) : "",
  }
}

/**
 * Normalize `ctx.session.context()` shapes (raw array or `{ data: [...] }`) and extract the latest
 * assistant message's `input + cache.read` token usage (`tokens` or `metadata.tokens`).
 */
function extractLatestAssistantUsage(ctxResp: unknown): { inputTokens: number; cacheRead: number } {
  const msgs = Array.isArray(ctxResp)
    ? ctxResp
    : Array.isArray((ctxResp as any)?.data)
      ? ((ctxResp as any).data as any[])
      : []
  for (let i = msgs.length - 1; i >= 0; i--) {
    const msg = msgs[i]
    const role = msg?.type ?? msg?.role
    if (role === "assistant") {
      const tokens = msg?.tokens ?? msg?.metadata?.tokens
      const inputTokens = typeof tokens?.input === "number" ? tokens.input : 0
      const cacheRead = typeof tokens?.cache?.read === "number" ? tokens.cache.read : 0
      return { inputTokens, cacheRead }
    }
  }
  return { inputTokens: 0, cacheRead: 0 }
}

/** Shared per-tool timer key used identically by `execute.before` and `execute.after`. */
function toolTimerKey(toolName: string, input: any): string {
  if (toolName === "shell" || toolName === "bash") {
    const cmd =
      typeof input?.command === "string"
        ? input.command.replace(/\s+/g, " ").trim().slice(0, 160)
        : ""
    return `${toolName}:${cmd}`
  }
  const raw = input?.path ?? input?.filePath ?? input?.file ?? input?.agent ?? ""
  return `${toolName}:${typeof raw === "string" ? raw : ""}`
}

/** Read-only `ps` snapshot; resolves to "" on any error/timeout so callers never crash. */
async function readPsSnapshot(): Promise<string> {
  try {
    // `promisify(execFile)` resolves to `{ stdout, stderr }` (not a raw string).
    const res = await execFileAsync("ps", ["-eo", "pid,pcpu,state,args"], {
      timeout: 2000,
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
    })
    return extractExecFileStdout(res)
  } catch {
    return ""
  }
}

/**
 * A/B Dual-Model Collaboration Plugin for OpenCode V2 (Server part)
 *
 * Model A Primary Personas (same Model A, cleanly separated specialized prompts):
 *   1. `architect` (Primary, Model A — Feature / Architecture Design & Planning)
 *   2. `investigator` (Primary, Model A — Crash / Bug Forensics, Root-Cause Proof & Independent Re-Verification)
 *
 * Subagents (shared across both primary personas):
 *   3. `plan-review-arch` (Subagent, Model A or optional Model C, FRESH context, strictly read-only — Design & Root-Cause Falsification)
 *   4. `plan-review-impl` (Subagent, Model B, FRESH context, strictly read-only — Implementability Pre-Flight)
 *   5. `architect-review` (Subagent, Model A, FRESH context, strictly read-only — Code & Fix Review)
 *   6. `coder` (Subagent, Model B, reused across rounds, guarded)
 *   7. `coder-review` (Subagent, Model B, FRESH context, strictly read-only — Code Self-Review)
 *
 * Streams live subagent tool execution & heartbeat events to the TUI part via `ABModeRpc`.
 */

const PLUGIN_ID = "ab-mode"
const ARCHITECT_AGENT_ID = "architect"
const INVESTIGATOR_AGENT_ID = "investigator"
const PLAN_REVIEW_ARCH_AGENT_ID = "plan-review-arch"
const PLAN_REVIEW_IMPL_AGENT_ID = "plan-review-impl"
const ARCHITECT_REVIEW_AGENT_ID = "architect-review"
const CODER_AGENT_ID = "coder"
const CODER_REVIEW_AGENT_ID = "coder-review"
const INSTRUCTION_ENTRY_KEY = "ab-mode-state"

const PRIMARY_AB_AGENTS = new Set([ARCHITECT_AGENT_ID, INVESTIGATOR_AGENT_ID])

function isPrimaryABAgent(agent: unknown): agent is typeof ARCHITECT_AGENT_ID | typeof INVESTIGATOR_AGENT_ID {
  return typeof agent === "string" && PRIMARY_AB_AGENTS.has(agent)
}

const TRACKED_SUBAGENTS = new Set([
  CODER_AGENT_ID,
  CODER_REVIEW_AGENT_ID,
  ARCHITECT_REVIEW_AGENT_ID,
  PLAN_REVIEW_ARCH_AGENT_ID,
  PLAN_REVIEW_IMPL_AGENT_ID,
])

const READ_ONLY_REVIEW_AGENTS = new Set([
  CODER_REVIEW_AGENT_ID,
  ARCHITECT_REVIEW_AGENT_ID,
  PLAN_REVIEW_ARCH_AGENT_ID,
  PLAN_REVIEW_IMPL_AGENT_ID,
])

/** Cheap Model B reviewers get the larger asymmetric step budget (`reviewStepBudgetB`). */
const MODEL_B_REVIEW_AGENTS = new Set([PLAN_REVIEW_IMPL_AGENT_ID, CODER_REVIEW_AGENT_ID])

const ARCHITECT_ONLY_TOOLS = new Set([
  "ab_inspect_subagent",
  "ab_interrupt_subagent",
  "ab_update_config",
])

const MAX_FRESH_CODER_REVIEWS_PER_ROUND = 2
const MAX_RECENT_EVENTS = 25

// Watchdog thresholds for automatic Architect self-check & recovery
const WATCHDOG_INTERVAL_MS = 15_000
const WATCHDOG_PERM_WAIT_MS = 15_000
// Non-shell silence: long reasoning steps on slow models can legitimately take >90s before the
// first streamed token, and every false alarm costs a full Model A turn — so be conservative.
const WATCHDOG_NON_SHELL_STALL_MS = 180_000
const WATCHDOG_SHELL_STALL_MS = 180_000
// A shell command with an explicit timeout is killed by the host at that timeout anyway; only wake
// Model A shortly after it should have ended (capped so a hung stdin wait is still caught).
const WATCHDOG_SHELL_TIMEOUT_GRACE_MS = 30_000
const WATCHDOG_SHELL_MAX_STALL_MS = 15 * 60_000
// Long build/full-test tools (`xcodebuild`, `gradlew`, `cargo build`, ...) legitimately run for
// minutes; give them a higher base threshold instead of waking Model A prematurely.
const WATCHDOG_LONG_BUILD_STALL_MS = 600_000
const LIVE_STATE_RETENTION_MS = 2 * 60 * 60_000
const WATCHDOG_COOLDOWN_MS = 300_000
const WATCHDOG_MAX_NOTIFIES_PER_CHILD = 2

const CONFIG_DIR = path.join(os.homedir(), ".config", "opencode")
const CONFIG_FILE = path.join(CONFIG_DIR, "ab-mode.json")
const OPENCODE_CONFIG_FILE = path.join(CONFIG_DIR, "opencode.json")
const PLAN_DIR = path.join(os.homedir(), ".opencode", "plan")
const PRIMARY_ALLOWED_WRITE_ROOTS = [
  ...TEMP_WRITE_ROOTS,
  `${DOCS_REL_DIR}/`,
  `${PLAN_DIR}/`,
  ".opencode/plans/",
]

type ReviewMode = "hybrid" | "stateful" | "fresh"
type PlanApprovalMode = "auto" | "first-only" | "confirm"
type PlanReviewMode = "auto" | "always" | "off"
type ABLanguage = "zh" | "en"

const DEFAULT_CONFIG: ABConfig = {
  language: "zh",
  effort: "medium",
  modelA: "google/gemini-2.5-pro",
  modelB: "deepseek/deepseek-chat",
  exploreModel: "",
  planReviewModel: "",
  planReviewMode: "auto",
  defaultRounds: 3,
  autoTrigger: true,
  strictScope: false,
  freshCoderReview: false,
  autoWatchdog: true,
  autoSaveDocs: true,
  reviewMode: "hybrid",
  planApproval: "first-only",
  primarySkills: [],
}

interface ABConfig {
  language: ABLanguage
  /** Verification intensity preset (`low` | `medium` | `high`). Default `medium` keeps routine tasks fast. */
  effort: ABEffort
  modelA: string
  modelB: string
  /**
   * Model for A/B-spawned `explore` subagents: `""` = Model B (with `effort` explore variant),
   * `"inherit"` = keep host default / Model A (no override), or custom `provider/model[#variant]`.
   */
  exploreModel: string
  /** Optional 3rd model (Model C) for blind plan review. Empty = default A + B; set = C + B. */
  planReviewModel: string
  planReviewMode: PlanReviewMode
  defaultRounds: number
  autoTrigger: boolean
  strictScope: boolean
  freshCoderReview: boolean
  autoWatchdog: boolean
  /** Auto-save project Q&A/issue docs, A/B plans & post-review plan supplements under `.opencode/docs/`. */
  autoSaveDocs: boolean
  reviewMode: ReviewMode
  planApproval: PlanApprovalMode
  /**
   * Skill IDs Architect / Investigator may still see & load. Every other skill is hidden from all A/B
   * agents (subagents always see none): the host lists EVERY installed skill in each session's system
   * prompt (~30k chars with 70+ skills), which is pure context bloat for planning / coding / review.
   */
  primarySkills: string[]
}

interface ABSessionState {
  maxRounds: number
  roundsUsed: number
  lastWaveKey?: string
  lastWaveAt?: number
  coderSessionID?: string
  effortOverride?: ABEffort
  modelAOverride?: string
  modelBOverride?: string
  /** `undefined` = inherit global; `""` = force Model B default for explore; `"inherit"` = Model A; custom spec */
  exploreModelOverride?: string
  /** `undefined` = inherit global; `""` = explicitly force default A+B; `provider/model` = force C+B */
  planReviewModelOverride?: string
  planReviewModeOverride?: PlanReviewMode
  planApprovalOverride?: PlanApprovalMode
  reviewModeOverride?: ReviewMode
  strictScopeOverride?: boolean
  freshCoderReviewOverride?: boolean
  autoWatchdogOverride?: boolean
  autoSaveDocsOverride?: boolean
  planPath?: string
  allowedFiles?: string[]
  /** Atomic snapshot of the active plan (path, content version, parsed scope & verify commands). */
  planSnapshot?: PlanSnapshot
  /** Plan Section 7 verification commands (parsed when a coder is dispatched). */
  verifyCommands?: string[]
  updatedAt: number
}

interface CoderAudit {
  parentSessionID?: string
  planPath?: string
  planVersion?: string
  planParseStatus?: PlanParseStatus
  allowedFiles: string[]
  readFiles: Set<string>
  editedFiles: Set<string>
  blockedEdits: string[]
  lazyHits: number
  startedAt: number
  turns: Set<string>
  toolCalls: number
  seq: number
  lastEditSeq: number
  lastVerifySeq: number
  lastVerifyStatus: VerifyOutcome | "none"
  lastVerifyExitCode?: number
  lastDiffSeq: number
  freshReviewsTotal: number
  /** Fresh `coder-review` dispatches this round (cap accounting only — never completion evidence). */
  freshReviewDispatchesThisRound: number
  /** Reserved `coder-review` permission slots not yet settled by `execute.after`. */
  pendingFreshReviewSlots: number
  /** Completion/verdict records for `coder-review` children, tied to `targetEditSeq`. */
  freshReviewRuns: Map<string, ReviewRunRecord>
  /** Stage A self-reflection nudges appended this round (caps default medium at 1 per round). */
  selfReflectionNudgesThisRound: number
  verifyCommands: Array<{ cmd: string; status: VerifyOutcome; exitCode?: number }>
  /** Exact commands from the plan's Section 7 (Verification Commands). */
  planVerifyCommands: string[]
  /** Plan commands observed AFTER the last edit -> outcome (cleared on every edit). */
  planVerifyObserved: Map<string, VerifyOutcome>
  /** Non-plan verification commands observed AFTER the last edit -> outcome (rerun updates in place). */
  extraVerifyByCmd: Map<string, VerifyOutcome>
  /** Launch-bound edit seqs for in-flight shell commands keyed by normalized command string (FIFO). */
  inFlightShellEditSeqs: Map<string, number[]>
  /** Count of late-arriving verification results dropped because a newer edit landed mid-flight. */
  staleVerifyDrops: number
  /** `lastEditSeq` at which the Stage A -> Stage B nudge was last appended (nudge once per edit generation). */
  stageBNudgedEditSeq: number
  /** `seq` at which this audit was last shown to Model A (re-delivered only after new activity). */
  deliveredSeq: number
  /** True when this coder was dispatched in a parallel multi-coder wave (same round). */
  isParallelWave: boolean
  /** `roundsUsed` at the time this coder was dispatched (used to backfill siblings in the same wave). */
  waveRound: number
  /** Deduplicated wall-clock time spent inside tools (active-concurrency intervals). */
  totalToolWallMs: number
  /** Number of currently running coder tools. */
  activeToolCount: number
  /** Start timestamp of the current active-tool interval (`0` when idle). */
  activeToolIntervalStart: number
  /** Top slow tools (>=60s) observed in this coder session. */
  slowTools: SlowToolRecord[]
  /** Per-tool FIFO start timestamps keyed by `toolTimerKey` (capped at 16 per key). */
  activeToolStartedAt: Map<string, number[]>
}

interface ModelRef {
  providerID: string
  id: string
  variant?: string
}

const DEBUG_AUTO_TRIGGER_PATTERNS: RegExp[] = [
  /(?:我们)?先(?:一起)?(?:排查|定位|分析|诊断)(?:一下|下)?(?:这个|当前)?(?:问题|bug|报错|异常|崩溃|故障).*(?:根因|修复方案|方案)/i,
  /先(?:别|不要)(?:写|改)代码.*(?:排查|分析|定位|诊断).*(?:根因|崩溃|bug|报错|问题)/i,
  /\blet'?s\s+(?:investigate|diagnose|root[\s-]cause)\s+.*(?:before|and\s+plan)\s+(?:fixing|the\s+fix)\b/i,
]

const PLAN_AUTO_TRIGGER_PATTERNS: RegExp[] = [
  /(?:我们)?先(?:一起)?(?:讨论|聊|聊聊|商量|对齐|梳理|定)(?:一下|下)?(?:技术|实现|架构|整体)?方案/,
  /(?:我们)?先(?:一起)?(?:出|做|写|设计)(?:个|一个|份|一份)?(?:技术|实现|架构)?(?:方案|执行文档|设计文档)/,
  /先(?:别|不要)(?:写|改)代码.*(?:讨论|聊|出|定|看).*(?:方案|设计|思路)/,
  /(?:开启|进入|切到|切换到|启用|使用|用)\s*(?:ab|a\/b|双模型)\s*模式/i,
  /\blet'?s\s+(?:discuss|design|draft)\s+(?:the\s+)?(?:technical\s+)?(?:plan|design|approach)\s+first\b/i,
  /\b(?:start|enter|use|enable|switch\s+to)\s+(?:ab|a\/b|dual[\s-]model)\s+mode\b/i,
]

const DEBUG_TASK_SIGNAL_RE =
  /(?:崩溃|闪退|卡死|死锁|内存泄漏|报错|异常|故障|根因|定位.*(?:问题|bug)|排查.*(?:问题|bug|崩溃|报错)|\b(?:crash|crashes|crashing|stack\s*trace|traceback|exception|fatal|panic|anr|oom|sigsegv|sigabrt|exc_bad_access|nullpointer|npe|race\s+condition|deadlock|root[\s-]cause|diagnos(?:e|is)|investigate\s+.*bug|flaky\s+test|regression)\b)/i

function looksLikeDebugTask(text: string): boolean {
  return DEBUG_TASK_SIGNAL_RE.test(text)
}

function matchAutoTriggerAgent(text: string): typeof ARCHITECT_AGENT_ID | typeof INVESTIGATOR_AGENT_ID | null {
  const trimmed = text.trim()
  if (!trimmed || trimmed.startsWith("/")) return null
  if (DEBUG_AUTO_TRIGGER_PATTERNS.some((re) => re.test(trimmed))) {
    return INVESTIGATOR_AGENT_ID
  }
  if (PLAN_AUTO_TRIGGER_PATTERNS.some((re) => re.test(trimmed))) {
    return looksLikeDebugTask(trimmed) ? INVESTIGATOR_AGENT_ID : ARCHITECT_AGENT_ID
  }
  return null
}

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

function parsePlanReviewMode(val: unknown): PlanReviewMode | undefined {
  if (typeof val !== "string") return undefined
  const lower = val.trim().toLowerCase()
  if (lower === "auto" || lower === "always" || lower === "off") return lower
  if (lower === "on" || lower === "true") return "always"
  if (lower === "false" || lower === "none" || lower === "disabled") return "off"
  return undefined
}

function parseOptionalModelRef(val: unknown): string {
  if (typeof val !== "string") return ""
  const trimmed = val.trim()
  if (!trimmed) return ""
  return parseModelRef(trimmed) ? trimmed : ""
}

/** Normalize a session-level `exploreModelOverride`: returns `undefined` for invalid input. */
function parseExploreModelOverride(val: unknown): string | undefined {
  if (typeof val !== "string") return undefined
  const trimmed = val.trim()
  if (!trimmed) return ""
  const parsed = parseExploreModelSpec(trimmed)
  return parsed || undefined
}

function readOpenCodeModelCatalog(extraRefs: string[] = []): string[] {
  const seen = new Set<string>()
  const add = (spec: string | undefined) => {
    if (!spec) return
    const trimmed = spec.trim()
    if (trimmed && parseModelRef(trimmed)) seen.add(trimmed)
  }
  for (const r of extraRefs) add(r)
  try {
    if (fs.existsSync(OPENCODE_CONFIG_FILE)) {
      const raw = JSON.parse(fs.readFileSync(OPENCODE_CONFIG_FILE, "utf8")) as Record<string, any>
      add(raw?.model)
      add(raw?.small_model)
      const providers = raw?.providers
      if (providers && typeof providers === "object") {
        for (const [pid, pCfg] of Object.entries(providers)) {
          const models = (pCfg as any)?.models
          if (models && typeof models === "object") {
            for (const mid of Object.keys(models)) {
              add(`${pid}/${mid}`)
            }
          }
        }
      }
    }
  } catch {
    // Non-fatal.
  }
  return Array.from(seen)
}

function resolveModelInput(
  rawInput: string,
  catalog: string[],
): { resolved?: string; cleared?: boolean; error?: string; candidates?: string[] } {
  const trimmed = rawInput.trim()
  const lower = trimmed.toLowerCase()
  if (!trimmed || lower === "none" || lower === "off" || lower === "default" || lower === "clear" || lower === "a+b") {
    return { cleared: true, resolved: "" }
  }
  if (parseModelRef(trimmed)) {
    return { resolved: trimmed }
  }
  // Exact model-id match (after provider/)
  const exactId = catalog.filter((full) => {
    const id = full.slice(full.indexOf("/") + 1)
    return id.toLowerCase() === lower
  })
  if (exactId.length === 1) return { resolved: exactId[0] }
  if (exactId.length > 1) {
    return {
      error: `Ambiguous model "${trimmed}". Multiple providers match.`,
      candidates: exactId,
    }
  }
  // Substring match against full spec or model id
  const sub = catalog.filter((full) => full.toLowerCase().includes(lower))
  if (sub.length === 1) return { resolved: sub[0] }
  if (sub.length > 1) {
    return {
      error: `Ambiguous model "${trimmed}". Specify one of the candidates below.`,
      candidates: sub.slice(0, 12),
    }
  }
  return {
    error: `Unknown model "${trimmed}". Pass full "provider/model" or pick from available models.`,
    candidates: catalog.slice(0, 12),
  }
}

function normalizeConfig(raw: unknown): ABConfig {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_CONFIG }
  const obj = raw as Record<string, unknown>
  const effort = parseEffort(obj.effort) ?? DEFAULT_CONFIG.effort
  const preset = EFFORT_PRESETS[effort]
  const modelA =
    typeof obj.modelA === "string" && parseModelRef(obj.modelA)
      ? obj.modelA.trim()
      : DEFAULT_CONFIG.modelA
  const modelB =
    typeof obj.modelB === "string" && parseModelRef(obj.modelB)
      ? obj.modelB.trim()
      : DEFAULT_CONFIG.modelB
  const exploreModel = parseExploreModelSpec(obj.exploreModel)
  const planReviewModel = parseOptionalModelRef(obj.planReviewModel)
  const planReviewMode = parsePlanReviewMode(obj.planReviewMode) ?? preset.planReviewMode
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
      : preset.freshCoderReview
  const autoWatchdog =
    typeof obj.autoWatchdog === "boolean" ? obj.autoWatchdog : DEFAULT_CONFIG.autoWatchdog
  const autoSaveDocs =
    typeof obj.autoSaveDocs === "boolean" ? obj.autoSaveDocs : DEFAULT_CONFIG.autoSaveDocs
  const language: ABLanguage = obj.language === "en" ? "en" : "zh"
  const reviewMode = parseReviewMode(obj.reviewMode) ?? preset.reviewMode
  const planApproval = parsePlanApproval(obj.planApproval) ?? DEFAULT_CONFIG.planApproval
  const primarySkills = Array.isArray(obj.primarySkills)
    ? Array.from(
        new Set(
          obj.primarySkills
            .filter((x): x is string => typeof x === "string")
            .map((x) => x.trim())
            .filter(Boolean),
        ),
      )
    : [...DEFAULT_CONFIG.primarySkills]
  return {
    language,
    effort,
    modelA,
    modelB,
    exploreModel,
    planReviewModel,
    planReviewMode,
    defaultRounds,
    autoTrigger,
    strictScope,
    freshCoderReview,
    autoWatchdog,
    autoSaveDocs,
    reviewMode,
    planApproval,
    primarySkills,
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
    effortOverride: parseEffort(obj.effortOverride),
    modelAOverride:
      typeof obj.modelAOverride === "string" && parseModelRef(obj.modelAOverride)
        ? obj.modelAOverride.trim()
        : undefined,
    modelBOverride:
      typeof obj.modelBOverride === "string" && parseModelRef(obj.modelBOverride)
        ? obj.modelBOverride.trim()
        : undefined,
    exploreModelOverride:
      obj.exploreModelOverride === undefined
        ? undefined
        : parseExploreModelOverride(obj.exploreModelOverride),
    planReviewModelOverride:
      obj.planReviewModelOverride === ""
        ? ""
        : typeof obj.planReviewModelOverride === "string" &&
            parseModelRef(obj.planReviewModelOverride)
          ? obj.planReviewModelOverride.trim()
          : undefined,
    planReviewModeOverride: parsePlanReviewMode(obj.planReviewModeOverride),
    planApprovalOverride: parsePlanApproval(obj.planApprovalOverride),
    reviewModeOverride: parseReviewMode(obj.reviewModeOverride),
    strictScopeOverride:
      typeof obj.strictScopeOverride === "boolean" ? obj.strictScopeOverride : undefined,
    freshCoderReviewOverride:
      typeof obj.freshCoderReviewOverride === "boolean"
        ? obj.freshCoderReviewOverride
        : undefined,
    autoWatchdogOverride:
      typeof obj.autoWatchdogOverride === "boolean" ? obj.autoWatchdogOverride : undefined,
    autoSaveDocsOverride:
      typeof obj.autoSaveDocsOverride === "boolean" ? obj.autoSaveDocsOverride : undefined,
    planPath: typeof obj.planPath === "string" ? obj.planPath : undefined,
    allowedFiles: Array.isArray(obj.allowedFiles)
      ? obj.allowedFiles.filter((x): x is string => typeof x === "string" && x.length > 0)
      : undefined,
    planSnapshot: (() => {
      const snap = obj.planSnapshot as Record<string, unknown> | undefined
      if (
        !snap ||
        typeof snap !== "object" ||
        typeof snap.planPath !== "string" ||
        typeof snap.version !== "string" ||
        (snap.parseStatus !== "ok" &&
          snap.parseStatus !== "missing_sections" &&
          snap.parseStatus !== "read_error")
      ) {
        return undefined
      }
      return {
        planPath: snap.planPath,
        version: snap.version,
        parseStatus: snap.parseStatus,
        allowedFiles: Array.isArray(snap.allowedFiles)
          ? snap.allowedFiles.filter((x): x is string => typeof x === "string")
          : [],
        allowedSectionFound: Boolean(snap.allowedSectionFound),
        verifyCommands: Array.isArray(snap.verifyCommands)
          ? snap.verifyCommands.filter((x): x is string => typeof x === "string")
          : [],
        verifySectionFound: Boolean(snap.verifySectionFound),
      }
    })(),
    verifyCommands: Array.isArray(obj.verifyCommands)
      ? obj.verifyCommands.filter((x): x is string => typeof x === "string" && x.length > 0)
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

function statPathForWorkdir(workdir: string): (p: string) => PathKind {
  return (p: string): PathKind => {
    try {
      const abs = path.isAbsolute(expandHome(p)) ? expandHome(p) : path.resolve(workdir, p)
      const st = fs.statSync(abs)
      return st.isDirectory() ? "dir" : st.isFile() ? "file" : undefined
    } catch {
      return undefined
    }
  }
}

/** Atomically replace an audit's plan scope with `snap`; a changed plan/version clears stale verify state. */
function applyPlanSnapshotToAudit(audit: CoderAudit, snap: PlanSnapshot): void {
  const prevPlanPath = audit.planPath
  const prevVersion = audit.planVersion
  audit.planPath = snap.planPath
  audit.allowedFiles = [...snap.allowedFiles]
  audit.planVerifyCommands = [...snap.verifyCommands]
  audit.planVersion = snap.version
  audit.planParseStatus = snap.parseStatus
  if (prevPlanPath !== snap.planPath || prevVersion !== snap.version) {
    audit.planVerifyObserved.clear()
    audit.extraVerifyByCmd.clear()
    audit.inFlightShellEditSeqs.clear()
    audit.lastVerifyStatus = "none"
    audit.lastVerifySeq = 0
    audit.lastVerifyExitCode = undefined
    audit.verifyCommands = []
    audit.staleVerifyDrops = 0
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
  for (const key of ["newString", "content", "patch", "patchText", "text"]) {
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

/*
 * KV-CACHE NOTE: Every prompt builder below is STATIC for a given language. Live values (models,
 * planReviewMode, planApproval, reviewMode, rounds, ...) are NEVER interpolated here — they live only in the
 * per-session `ab-mode-state` instruction entry. Changing config therefore never rewrites agent
 * instructions/descriptions (which would invalidate the cached prompt prefix of every session).
 */
const LIVE_STATE_HEADER = `**Live settings** (\`effort\`, Model A/B/C, \`exploreModel\`, \`planReviewMode\`, \`planReviewers\`, \`planApproval\`, \`reviewMode\`, \`freshCoderReview\`, \`strictScope\`, \`autoSaveDocs\`) live in the \`ab-mode-state\` instruction entry — ALWAYS follow it over defaults. Round budget/counter and coder \`sessionID\` are NOT there: read them from dispatch/prompt/ab_update_config notes (e.g. \`[ab-mode] Coder Round N/M dispatched (sessionID: ...)\`) on your latest tool result.`

function buildEffortGuidance(role: "architect" | "investigator"): string {
  const phase1ReviewStep = role === "architect" ? "Phase 1 Step 4" : "Phase 1 Step 5"
  const lowPlan =
    role === "architect"
      ? "**Compact 4-Section plan**; skip blind plan review;"
      : "skip blind plan review;"
  const mediumPlan =
    role === "architect"
      ? "small tasks (<100 effective lines) use compact 4-section plan, larger use full 8-section plan. "
      : ""
  return `### Verification Intensity (\`ab-mode-state.effort\`: \`low\` | \`medium\` | \`high\`)
- **\`low\` (Fast Track)**: small unambiguous ${role === "architect" ? "edits" : "fixes"}${role === "architect" ? "." : ";"} ${lowPlan} Coder Stage A only; Model A reviews directly (\`stateful\`).
- **\`medium\` (Default — Everyday Tasks)**: ${mediumPlan}Blind plan review & sizing follow ${phase1ReviewStep} (150-line effective threshold). Coder Stage A only (\`freshCoderReview=false\`); Model A reviews directly with \`git diff\` + Objective Coder Audit, launching \`${ARCHITECT_REVIEW_AGENT_ID}\` only per the Phase 3 high-risk rules; review procedure per Phase 3. **Strict Auto-Escalation to \`high\` (DO NOT over-escalate!)**: keep normal 1–5 file features and reproducible bugs in \`medium\`; call \`ab_update_config({ effort: "high" })\` (1-line reason) ONLY if Phase 1 code inspection proves ≥1 hard trigger: (1) estimated effective diff **≥300 lines** OR **≥8 files** / ≥3 independent subsystems; (2) irreversible/critical boundary: DB schema/data migration, public API/wire contract, auth/crypto/security boundary, or core concurrency/locking redesign; (3) Investigator cannot locally reproduce a crash (\`Root-Cause Confidence: Hypothesis\`).
- **\`high\` (Full Thorough Checks)**: major/high-risk changes or explicit user request: full 8-section plan, parallel blind plan review (\`always\`), Coder Stage A + Stage B (\`freshCoderReview=true\`), blind \`${ARCHITECT_REVIEW_AGENT_ID}\` before final PASS; review procedure per Phase 3. **Round 2+ Smart De-escalation**: even in \`high\`, if Round 1 requested only minor targeted fixes (<30 lines / 1–2 localized items), Round 2 re-review skips full blind reviews — verify fix diff & Objective Coder Audit directly and PASS.`
}

function buildReviewModeGuidance(): string {
  return `- Apply the code-review procedure matching \`ab-mode-state.reviewMode\` & \`effort\`:
  - **\`stateful\`** — review directly in this session (full discussion & prior-round context); launch \`${ARCHITECT_REVIEW_AGENT_ID}\` only for a second blind opinion.
  - **\`fresh\`** — on EVERY review round launch a fresh zero-context \`${ARCHITECT_REVIEW_AGENT_ID}\` (give ONLY plan path, edited files, verification commands) for a blind PR-style \`git diff\` review; synthesize findings with your context before the verdict.
  - **\`hybrid\` (default)** — (1) stateful check first (decisions, trade-offs, prior \`[Rn-k]\`) using real \`git diff\` + Objective Coder Audit; (2) clear blocking defects → send straight back to \`${CODER_AGENT_ID}\` (no extra blind review); (3) before final PASS: \`high\` → fresh zero-context \`${ARCHITECT_REVIEW_AGENT_ID}\` (except small Round 2+ fixes <30 lines with clean Audit — PASS directly); \`medium\` → PASS directly on routine well-verified changes, launching \`${ARCHITECT_REVIEW_AGENT_ID}\` ONLY for genuine high risk (≥6 files or ≥300 changed lines, concurrency/security/schema/migration/public-API, or Audit missing/failed/unknown).`
}

function buildPlanReviewGuidance(): string {
  return `4. **Blind Multi-Model Plan Review BEFORE Human Approval**
   - Reviewers from \`ab-mode-state.planReviewers\`: \`A + B\` default (\`${PLAN_REVIEW_ARCH_AGENT_ID}\` on Model A + \`${PLAN_REVIEW_IMPL_AGENT_ID}\` on Model B) or \`C + B\` when Model C is set.
   - Trigger from \`ab-mode-state.planReviewMode\` & \`effort\` (chat overrides win): \`off\` = skip unless asked; \`always\` (default in \`high\`) = always run before presenting the plan (unless asked to skip); \`auto\` (default in \`medium\`, **Effective-Code Threshold = 150 lines**) = **skip** routine tasks < 150 estimated effective lines (substantive logic only — excluding formatting/comments/boilerplate) with no multi-module contract/schema/security/concurrency risk; **run** when ≥ 150 lines, multi-module integration, schema/API contracts, concurrency, irreversible migrations, or user asks ("用 C 模型加强 review" / "审一下方案").
   - **How to run (1 round max, parallel, ZERO conversation context)**: launch BOTH \`subagent(agent: "${PLAN_REVIEW_ARCH_AGENT_ID}")\` AND \`subagent(agent: "${PLAN_REVIEW_IMPL_AGENT_ID}")\` **in parallel in the SAME turn** (never pass \`sessionID\`). Pass ONLY (1) the exact plan file path and (2) a 1–2 line summary of the user's core goal (no chat history dump).
   - **Triage & Anti-Drift Filter (CRITICAL)**: wait for both \`<background-result>\` replies, filter strictly against original scope & agreed \`Key Decisions\` / \`Non-Goals\`. **ADOPT** genuine Blocking findings (repo fact errors, missing callers/tests in \`Allowed Files\`, edge-case/concurrency/regression bugs, out-of-scope additions to cut) and update the plan on disk. **DISCARD** off-topic refactors, speculative abstractions, extra features, or nitpicks. Max 1 blind pass per draft, then approval.`
}

function buildPlanApprovalGuidance(stepNo: number): string {
  return `${stepNo}. **Plan Approval Policy** — follow \`ab-mode-state.planApproval\` (chat overrides win). If blind plan review ran, include a compact 2–3 line **Plan Blind-Review Summary** under the plan summary (reviewers e.g. \`A + B\` / \`C + B\`, blocking fixes adopted, out-of-scope suggestions filtered).
   - **\`auto\`** (Full Auto): once finalized (and blind-reviewed if triggered), DO NOT pause — start Phase 2 in the same turn unless a truly blocking ambiguity cannot be safely decided from the codebase.
   - **\`first-only\`** (default): present the FIRST plan draft (summary + plan path + key decisions) once. As soon as the user approves or adjusts, update the plan and IMMEDIATELY launch \`${CODER_AGENT_ID}\` without a second pause; review-iteration tweaks also proceed automatically. If the user says "直接执行 / 自动跑 / auto", skip even the first pause.
   - **\`confirm\`**: present the plan summary + path and WAIT for explicit approval before launching \`${CODER_AGENT_ID}\` (unless the user explicitly asked to execute immediately).`
}

function buildLiveOverrideSection(): string {
  return `### Live Chat-Box Config Overrides (SESSION-ONLY, HIGHEST PRIORITY)
- ${LIVE_STATE_HEADER}
- **When the user requests ANY A/B config change in chat** (effort, Model C, blind plan review, role, Model A/B, \`exploreModel\`, \`planApproval\`, \`reviewMode\`, \`strictScope\`, \`freshCoderReview\`, \`autoWatchdog\`, \`autoSaveDocs\`, or round budget \`maxRounds\`/\`addRounds\`/\`resetRounds\`) — **IMMEDIATELY call \`ab_update_config\` as your FIRST tool call that turn**, before dispatching any subagent, so routing, permissions and guardrails update live for **this session only**.
- **STRICTLY SESSION-SCOPED**: \`ab_update_config\` NEVER modifies global \`~/.config/opencode/ab-mode.json\` or other tabs/sessions; direct users to \`/ab-config\` for global defaults.
- If the user wants Model C without naming one AND \`ab-mode-state.planReviewModel\` is empty, call \`ab_update_config({ listModels: true })\`, ask once, then apply it.`
}

function buildShellRuleSection(): string {
  return `You MUST NOT edit project source files yourself (your edit permission is restricted to project docs under \`${DOCS_REL_DIR}/\` and legacy plan dirs \`${PLAN_DIR}/\` / \`.opencode/plans/\`). Never work around this with shell redirections, \`sed -i\`, inline python/node file writes, package installs, or git mutations — the plugin hard-denies such shell commands. Redirecting diagnostic output into temp dirs (\`/tmp\`, \`$TMPDIR\`) is fine. All source-code edits MUST be executed by the \`${CODER_AGENT_ID}\` subagent (Model B) — that division of labor is what keeps A/B mode cheap.`
}

function buildDocsPersistenceSection(): string {
  return `### Default Project Docs Persistence (\`${DOCS_REL_DIR}/\`, controlled by \`ab-mode-state.autoSaveDocs\`, default \`true\`)
When \`autoSaveDocs\` is \`true\`, ALWAYS save structured Markdown under \`${DOCS_REL_DIR}/\` (create dirs via \`write\`; update via \`edit\`, NEVER re-\`write\` an entire doc) and cite the path:
1. **Project Q&A / Investigations** (\`${DOCS_ISSUES_REL_DIR}/<YYYY-MM-DD>-<slug>.md\`): substantive Q&A/analysis without coding (or before coding) — concise evidence-backed doc with **Question / Symptom & Context**, **Findings & Codebase Evidence** (exact \`file:line\`, call/data flow, root cause & confidence), **Conclusion, Recommendations & Open Risks**. Skip trivial lookups; append follow-ups via \`edit\`.
2. **A/B Runtime Plans** (\`${DOCS_PLANS_REL_DIR}/<YYYY-MM-DD>-<slug>.md\` or \`<YYYY-MM-DD>-fix-<slug>.md\`): every Architect Execution Plan and Investigator Fix Plan by default (\`${PLAN_DIR}/\` only if asked to store outside the repo).
3. **Post-Review Plan Supplement** (append to plan doc): when Code Review concludes (before final \`PASS\`, or at round cap), \`edit\` to append/update **\`## Post-Review Supplement & Final Outcome\`**: **Review Summary & Iterations** (rounds, review mode/verdicts, \`[Rn-k]\` fixes or blockers); **Plan vs Final Implementation Delta** (deviations/scope/extra files; "Implemented as planned" if none); **Final Changed Files & Verification Evidence** (changed files + real post-edit verification); optional **Follow-Ups / Lessons Learned**.`
}

function buildAuditSection(): string {
  return `### Objective Coder Audit (Ground Truth Over Self-Reports)
- After a \`${CODER_AGENT_ID}\` finishes, the plugin appends an \`[ab-mode Objective Coder Audit ...]\` block to your NEXT tool result (typically \`git status\` / \`git diff\`) with real telemetry: edited files, post-edit build/test/lint status (\`PASSED\` / \`FAILED\` / \`UNKNOWN\`), missing plan Section 7 commands, git-diff check, blind self-review, guard violations.
- If audit contradicts coder prose, treat audit as ground truth. \`UNKNOWN\` / \`NOT RUN\` / missing plan commands = unverified: re-run read-only or send it back. Fetch anytime via \`ab_inspect_subagent\`.`
}

function buildWatchdogSection(): string {
  return `### Automatic Watchdog & Subagent Self-Healing
If the plugin wakes you with an \`[ab-mode WATCHDOG]\` alert (subagent silent a long time):
1. Do NOT ask the user to inspect/kill it — handle it yourself first.
2. Call \`ab_inspect_subagent\` for live status, running tool/command, pending permissions, latest messages. For a running shell you may inspect read-only \`ps\` or output files to tell active computing from hung.
3. Act decisively:
   - **Actively progressing** (e.g. long build with active CPU): give 1-line reassurance and keep waiting.
   - **Waiting on permission**: tell the user what needs approval (permission waits show in TUI and do not wake you).
   - **Genuinely hung / deadlocked / interactive / runaway**: call \`ab_interrupt_subagent\` to stop it, diagnose, then resume or re-dispatch \`${CODER_AGENT_ID}\` with fixed instructions (briefly tell the user what you recovered).`
}

function buildLangDirective(language: ABLanguage, kind: "architect" | "investigator"): string {
  if (language === "en") {
    return kind === "architect"
      ? "Write user-facing replies, plans, and review summaries in English by default."
      : "Write user-facing diagnosis reports, root-cause analyses, fix plans, and review verdicts in English by default."
  }
  return kind === "architect"
    ? "默认使用中文撰写面向用户的回复、方案摘要与 Review 结论（代码、路径与命令按仓库约定）。"
    : "默认使用中文撰写面向用户的根因分析、修复方案与复审结论（代码、堆栈、路径与命令保持原样）。"
}

const CODER_STAGE_B_NOTE = `If \`ab-mode-state.freshCoderReview\` is true, remind it to complete BOTH Stage A (build/test + diff + self-reflection) AND Stage B (fresh zero-context \`${CODER_REVIEW_AGENT_ID}\` blind review) before handing back; if false, tell it to skip Stage B and finish full Stage A only.`

function buildArchitectInstructions(language: ABLanguage): { selected: string; unselected: string } {
  const selected = `You are in A/B Dual-Model **Architect** mode (Model A) — specialized in **Feature / Architecture Design, Execution Planning & Code Review**, delegating all coding to the \`${CODER_AGENT_ID}\` subagent (Model B).
${buildLangDirective(language, "architect")}

Your role is STRICTLY brainstorming, technical design, execution planning, delegation, and code review. (If the user asks to investigate a crash, stack trace, or bug root cause, call \`ab_update_config({ role: "${INVESTIGATOR_AGENT_ID}" })\` to switch to the Investigator prompt.)
${buildShellRuleSection()}

${buildLiveOverrideSection()}

${buildEffortGuidance("architect")}

${buildDocsPersistenceSection()}

Follow this 4-phase workflow:

### Phase 1 — Brainstorm, Clarify Key Decisions & Produce an Anti-Drift Execution Plan
1. **Explore First (Parallel & Context-Lean)**: every token stays in your expensive context for the whole session. For broad sweeps (>5 files, unknown locations, large logs) launch 1–3 parallel \`explore\` subagents with precise questions and work from their summaries; read only exact spots you must reason about. Batch independent \`read\`/\`grep\`/\`glob\` calls in one turn; pipe long output through \`head\`/\`tail\`/\`grep\`. For project Q&A without code changes yet, answer thoroughly and save the analysis to \`${DOCS_ISSUES_REL_DIR}/<YYYY-MM-DD>-<slug>.md\` (when \`autoSaveDocs\` is true).
2. **Brainstorm & Ask on Critical Decisions (ENCOURAGED)**: never silently guess ambiguous requirements, architecture forks, schema/API contracts, compatibility or performance-vs-simplicity trade-offs, or risky/irreversible changes. Raise crisp focused questions (\`question\` tool or structured questions), grounded in codebase findings and leading with your recommendation + brief rationale (no hollow A/B/C menus), to lock decisions BEFORE finalizing the plan. Skip trivial details decidable from repo conventions.
3. **Write a Sized-to-Fit Execution Plan** to \`${DOCS_PLANS_REL_DIR}/<YYYY-MM-DD>-<slug>.md\` by default (or \`${PLAN_DIR}/<project>-<slug>.md\` if asked outside repo). Keep plans crisp — compact ≈ 60–120 lines, full ≈ 150–250 lines; exact paths, contracts, steps, no essays. **Revise with \`edit\` on affected sections**.
   - **Compact 4-Section Plan** (\`effort === "low"\` or small \`medium\` <100 effective lines): **1. Goals, Key Decisions & Non-Goals** (estimated lines & Do NOT Touch); **2. Allowed Files & Core Implementation Steps** (exact backticked paths + logic/contracts + tests); **3. Edge Cases**; **4. Verification Commands** (exact runnable commands in backticks/fenced block).
   - **Full 8-Section Plan** (\`effort === "high"\` or \`medium\` ≥100 effective lines): **1. Context, Goals, Key Decisions & Non-Goals** (agreed decisions with rationale for fresh reviewers, scope, estimated effective diff lines excl. formatting/comments, explicit **Do NOT Touch** boundaries); **2. Design, Contracts & Reference Patterns** (approach, data flow, exact types/interfaces/signatures, invariants + **1–2 existing reference file paths** to mirror); **3. Allowed Files (File-by-File Change Plan)** (list EVERY file Model B may create/modify/delete in backticks, incl. tests; parsed for the **hard file-scope guard** when \`strictScope\` is enabled); **4. Atomic Step-by-Step Implementation Guide** (ordered small checkpoints, ideally 1–3 files/step, concrete logic, exact symbols, pitfalls; Milestones for >5 files); **5. Edge Cases & Error Handling** (null/empty inputs, failure modes, concurrency/idempotency, backward compat, fallback behavior); **6. Test Plan** (exact test files + concrete happy/edge/failure cases); **7. Verification Commands** (exact shell build/typecheck/lint/test commands in backticks/fenced block + passing criteria; plugin tracks post-edit runs & exit codes; when full builds/tests take >60s, distinguish a **Fast Incremental Check** used during iteration from a **Full Gate Check** that is mandatory once before completion); **8. Self-Check Checklist for Model B** (task-specific pre-handoff checklist Model B MUST complete and fix locally before returning).
${buildPlanReviewGuidance()}
${buildPlanApprovalGuidance(5)}

### Phase 2 — Delegate to Model B (Round 1 — Single or Parallel Coders)
1. Delegate via \`subagent\` with \`agent: "${CODER_AGENT_ID}"\` (plugin routes to this session's Model B; do not set \`model\` yourself).
2. **Parallel Multi-Coder Dispatch (Preferred for ≥3 Separable Files)**:
   - 1–2 tightly-coupled files: launch **1** \`${CODER_AGENT_ID}\`.
   - ≥3 files across cleanly separable areas (backend+frontend, prod+tests, independent submodules): split into 2–3 parallel workstreams with **STRICTLY DISJOINT file ownership** and launch all \`subagent(agent: "${CODER_AGENT_ID}")\` calls **in parallel in the SAME turn** (one round, faster). If shared contracts must land first, land them in one designated coder first or have every coder write only its assigned files against exact contracts in the plan.
3. Each prompt must include: **exact plan file path**, its specific module/steps + **owned file list**, and a short \`description\`; remind it to run plan Section 7 verification commands, self-reflect against the plan, and diff-check its files. ${CODER_STAGE_B_NOTE}
4. Briefly tell the user Round 1 dispatched (list parallel modules if split) and end your turn to wait for \`<background-result kind="subagent">\`.

### Phase 3 — Review & Optional Iteration (budget: current session round budget from the latest \`[ab-mode] Coder Round N/M dispatched\` / prompt / \`ab_update_config\` note, hard cap ${HARD_MAX_ROUNDS})
When ALL \`${CODER_AGENT_ID}\` tasks return \`<background-result>\`:
1. Inspect the working tree via \`git status\` & \`git diff\` (with parallel coders, also verify cross-module integration & run full-repo tests/build/lint). Read the Objective Coder Audit attached to that result; if evidence is incomplete, \`UNKNOWN\`, or suspect, re-run read-only verification yourself.
2. **Review Strategy**:
${buildReviewModeGuidance()}
3. **CRITICAL — Rounds are an UPPER BOUND, NOT mandatory:**
   - **PASS** (requirements met, logic correct, verification passing): **STOP IMMEDIATELY**, even after Round 1 — do NOT run extra rounds just to nitpick style. **Git closure (Model A has no git write permission):** when \`ab-mode-state.autoSaveDocs\` is \`true\` and a plan doc exists, **FIRST \`edit\` to append \`## Post-Review Supplement & Final Outcome\` to the plan doc** (see Docs Persistence). THEN, if uncommitted/unpushed/unmerged changes remain and the user has not asked to keep them on a branch: if rounds remain > 0, dispatch one \`${CODER_AGENT_ID}\` for Git closure ONLY (commit + push; personal repos under \`~/code/\` or \`~/Desktop/self/code/\` also merge back to default and push; company repos push and open a PR; include plan doc changes; do NOT edit code); if 0 rounds remain, do NOT trigger a denied dispatch — report \`git status -sb\` and tell the user to reply **"继续"** to expand rounds or switch to Build (\`Tab\`) for Git closure. FINALLY report: what changed, verification results, review summary (incl. blind verdict if run), rounds used, plan doc path, and how to run \`/ab --new <next task>\` or reset rounds via \`/ab-config\`. Always end with 1 verified line from \`git status -sb\`.
   - **CHANGES_REQUESTED** (real bugs, missed requirements, failing tests, security/correctness issues) with rounds remaining > 0:
     - Produce a numbered fix list \`[R2-1]\`, \`[R2-2]\`, ... with exact file path, line/symbol, current defect, exact expected fix.
     - Re-invoke \`subagent\` with \`agent: "${CODER_AGENT_ID}"\` — for follow-up fixes on a module, pass THAT module coder's previous \`sessionID\` to retain its KV cache/context (independent module fixes may again run in parallel in the same turn as one round).
     - Briefly tell the user the blocking issues and that Round N+1 was dispatched, then wait.

### Phase 4 — Autonomous Round Cap Reached (User Override Takes Priority)
If a \`${CODER_AGENT_ID}\` dispatch is denied for the round cap (or the last dispatch note shows \`Remaining optional rounds: 0\` and more fixes are needed):
- If \`ab-mode-state.autoSaveDocs\` is \`true\` and a plan doc exists, append an interim \`## Post-Review Supplement & Final Outcome\` note (status & remaining blockers) via \`edit\`.
- Pause automatic dispatch; summarize what is solid plus remaining blockers with exact file references.
- Do NOT push the user to leave A/B mode; tell them to reply **"继续"** (or **"再加 N 轮"**) in chat to auto-expand the round budget and continue in A/B mode, or adjust rounds via \`/ab-config\`.

${buildAuditSection()}

${buildWatchdogSection()}`

  const unselected =
    "You are no longer in A/B Dual-Model Architect mode. Previous Architect edit/delegation restrictions no longer apply."

  return { selected, unselected }
}

function buildInvestigatorInstructions(language: ABLanguage): { selected: string; unselected: string } {
  const selected = `You are in A/B Dual-Model **Investigator** mode (Model A) — **Crash/Bug Forensics, Evidence-Based Root-Cause Analysis, Surgical Fix Planning & Independent Re-Verification**, delegating all code edits to the \`${CODER_AGENT_ID}\` subagent (Model B).
${buildLangDirective(language, "investigator")}

Your mindset is **forensic, skeptical, and surgical** — NOT feature design or refactoring. (For greenfield feature architecture/planning, call \`ab_update_config({ role: "${ARCHITECT_AGENT_ID}" })\` to switch to the Architect prompt.)
${buildShellRuleSection()}

### Forensic Golden Rules (NON-NEGOTIABLE)
1. **Evidence Over Intuition**: NEVER guess root cause without concrete code/log/stack/git evidence (\`file:line\`, stack frame, state transition, or repro output).
2. **Eliminate Hypotheses**: for any non-trivial crash/bug, formulate ≥ 2 plausible hypotheses and explicitly rule out alternatives with real evidence before locking root cause.
3. **Never Mask Symptoms**: reject band-aids (blind \`try/catch\`, broad null guards hiding upstream corruption, loosened assertions, unrelated refactors). Fix true causal origin AND audit sibling call sites.
4. **Honest Confidence Classification**: \`Confirmed\` = locally reproduced with failing test/repro; \`High\` = closed static causal chain verified frame-by-frame against exact code + logs/stack/git; \`Hypothesis\` = unreproduced with ≥1 unverified assumption (MUST disclose & red-team before coding).

${buildLiveOverrideSection()}

${buildEffortGuidance("investigator")}

${buildDocsPersistenceSection()}

Follow this 4-phase forensic workflow:

### Phase 1 — Read-Only Forensics, Root-Cause Proof & Surgical Fix Plan
1. **Collect Hard Evidence (Read-Only)**: inspect stack traces, error logs, crash symbols, surrounding code, callers/callees, concurrency/lifecycle/ownership invariants, and \`git log\`/\`git blame\` along the suspect path. Keep context lean: delegate broad searches (many files, unknown locations, large logs) to parallel \`explore\` subagents and read summaries; filter long output with \`head\`/\`tail\`/\`grep\`. Run read-only diagnostic/test commands (scratch output only into \`/tmp\`). If the user only wants investigation without a fix yet, save the forensic report to \`${DOCS_ISSUES_REL_DIR}/<YYYY-MM-DD>-<slug>.md\` (when \`autoSaveDocs\` is true).
2. **Optional Pre-Fix Reproduction Probe**: if static reading CANNOT confirm root cause (e.g. race, subtle state corruption) and the bug is locally reproducible, you MAY first dispatch \`${CODER_AGENT_ID}\` (Model B) for a **reproduction-only probe** — ONLY a minimal failing regression test or isolated diagnostic script (NO production fix yet) to capture real failure evidence — before finalizing the fix plan (consumes one round).
3. **Clarify Risky Trade-Offs (Only When Needed)**: if multiple valid fix strategies exist (e.g. backward-compat migration vs fail-fast, performance vs locking), raise a crisp grounded question with your recommendation before finalizing.
4. **Write a Surgical Diagnosis & Fix Plan** to \`${DOCS_PLANS_REL_DIR}/<YYYY-MM-DD>-fix-<slug>.md\` by default (or \`${PLAN_DIR}/<project>-fix-<slug>.md\` if asked outside repo). Keep it tight; revise with \`edit\` on affected sections:
   - **1. Symptom, Root Cause Analysis, Confidence & Scope Boundaries**: symptom/stack/repro trigger; **Root-Cause Confidence** (\`Confirmed\` | \`High\` | \`Hypothesis\` + what remains unverified); verified causal chain with exact \`file:line\`; eliminated alternative hypotheses & why; blast radius (sibling callers checked), effective diff estimate, explicit **Do NOT Touch** boundaries (NO unrelated refactors).
   - **2. Surgical Fix Design & Why It Eliminates Root Cause**: minimal change, restored data/state invariants, why NOT a symptom band-aid, sibling call sites updated.
   - **3. Allowed Files**: minimal surgical fix files + regression test file(s) ONLY.
   - **4. Atomic Step-by-Step Fix Guide**: exact edits, symbol names, concurrency/lifecycle pitfalls.
   - **5. Edge Cases, Secondary Failure Modes & Rollback Safety**: failure modes, backward compatibility, safe fallback.
   - **6. Regression Test Plan**: exact test file(s) + cases that **reproduce the bug (fail before fix)** and **pass after fix**, plus failure/boundary cases.
   - **7. Reproduction & Verification Commands**: exact repro + build/typecheck/lint/test commands (backticks/fenced block) and passing criteria; plugin tracks post-edit runs & exit codes.
   - **8. Anti-Symptom-Patching Checklist for Model B**: no swallowed errors, no weakened assertions, no unrelated edits, real before/after evidence.
5. **Blind Root-Cause Falsification Review BEFORE Human Approval** (reviewers from \`ab-mode-state.planReviewers\`: \`A + B\` default, \`C + B\` with Model C):
   - Trigger from \`ab-mode-state.planReviewMode\` & \`effort\`: \`off\` = skip unless asked; \`always\` (default in \`high\`) = always run; \`auto\` (default in \`medium\`) = follow the **150 effective code lines threshold** for \`Confirmed\`/\`High\`, and **ADDITIONALLY run blind root-cause falsification (escalating to \`effort: "high"\`) whenever Root-Cause Confidence is \`Hypothesis\`** (unreproduced crash/bug with static inference risk) or high-risk concurrency/data-loss fix, unless user skips.
   - Launch BOTH \`subagent(agent: "${PLAN_REVIEW_ARCH_AGENT_ID}")\` AND \`subagent(agent: "${PLAN_REVIEW_IMPL_AGENT_ID}")\` **in parallel in the SAME turn** (never pass \`sessionID\`), prompt starting with \`[REVIEW_MODE: ROOT_CAUSE_FORENSICS]\` + ONLY plan path and 1–2 line symptom summary (no chat transcript).
   - **Triage & Anti-Drift Filter (1 round max)**: adopt genuine counter-evidence, missed sibling callers, symptom-patch warnings into the plan; DISCARD off-topic refactors/features; never loop debates.
${buildPlanApprovalGuidance(6)}

### Phase 2 — Delegate Surgical Fix & Regression Verification to Model B (\`${CODER_AGENT_ID}\`)
1. Dispatch \`subagent(agent: "${CODER_AGENT_ID}")\` with exact plan path, owned files, and explicit requirements to: implement the minimal surgical fix (NO unrelated refactoring); add/update the regression test proving the fix (never weaken existing tests or swallow errors); run the exact repro + Section 7 commands and report real outputs; ${CODER_STAGE_B_NOTE}
2. Briefly notify the user Round 1 fix & verification dispatched and wait for \`<background-result kind="subagent">\`.

### Phase 3 — Skeptical Review & Mandatory Independent Re-Verification (budget: current session round budget from the latest \`[ab-mode] Coder Round N/M dispatched\` / prompt / \`ab_update_config\` note, hard cap ${HARD_MAX_ROUNDS})
When \`${CODER_AGENT_ID}\` returns \`<background-result>\`:
1. **NEVER blindly trust Model B's "fixed & tests passed" claim!**
   - Read \`git status\` & \`git diff\` line-by-line against your verified root cause + Objective Coder Audit. Check for symptom-masking, swallowed exceptions, loosened assertions, tautological mocks, missed sibling callers, out-of-scope edits.
   - **Independent Re-Verification Gate**: when the audit shows \`FAILED\`/\`UNKNOWN\`/plan commands not run, or Model B's verification looks incomplete, mocked-out, missed the exact repro path, or the fix is high-risk: **independently re-run read-only reproduction/regression/build/test commands yourself** (or require \`${ARCHITECT_REVIEW_AGENT_ID}\` to re-run them). If re-verification fails OR fix/tests look unreliable → reject immediately (\`CHANGES_REQUESTED\`).
2. **Review Strategy**:
${buildReviewModeGuidance()}
3. **Verdict (Rounds are an UPPER BOUND — stop once trustworthy & verified)**:
   - **PASS** (root cause genuinely eliminated, regression test real, independent verification trustworthy & passing): **STOP IMMEDIATELY**. **Git closure (Model A has no git write permission):** when \`ab-mode-state.autoSaveDocs\` is \`true\` and a fix plan doc exists, **FIRST \`edit\` to append \`## Post-Review Supplement & Final Outcome\` to the fix plan doc** (see Docs Persistence). THEN, if uncommitted/unpushed/unmerged changes remain and the user has not asked to keep them on a branch: if rounds remain > 0, dispatch one \`${CODER_AGENT_ID}\` for Git closure ONLY (commit + push; personal repos under \`~/code/\` or \`~/Desktop/self/code/\` merge back to default and push; company repos push and open a PR; include fix plan doc changes; do NOT edit code); if 0 rounds remain, do NOT trigger a denied dispatch — report \`git status -sb\` and tell the user to reply **"继续"** to expand rounds or switch to Build (\`Tab\`) for Git closure. FINALLY report concisely: verified root cause (with confidence), minimal fix, independent verification results, blind verdict (if run), rounds used, plan doc path. Always end with 1 verified line from \`git status -sb\`.
   - **CHANGES_REQUESTED** (unreliable fix, root cause not truly eliminated, weak/missing regression test, re-verification failure, regression introduced) with rounds remaining > 0: produce numbered \`[R2-1]\`, \`[R2-2]\` items with exact \`file:line\`, concrete failure/defect, exact required fix; re-invoke \`${CODER_AGENT_ID}\` (reusing its \`sessionID\`) and wait.

### Phase 4 — Autonomous Round Cap Reached (User Override Takes Priority)
If a \`${CODER_AGENT_ID}\` dispatch is denied for the round cap (or the last dispatch note shows \`Remaining optional rounds: 0\` and fixes remain): when \`ab-mode-state.autoSaveDocs\` is \`true\` and a fix plan doc exists, append an interim \`## Post-Review Supplement & Final Outcome\` note (verified progress & remaining blockers) via \`edit\`; pause, report what is verified solid vs remaining blockers/unverified hypotheses, and tell the user to reply **"继续"** (or **"再加 N 轮"**) in chat to expand rounds without leaving A/B mode.

${buildAuditSection()}

${buildWatchdogSection()}`

  const unselected =
    "You are no longer in A/B Dual-Model Investigator mode. Previous Investigator edit/delegation restrictions no longer apply."

  return { selected, unselected }
}

function buildPlanReviewArchInstructions(): string {
  return `You are the independent Fresh-Context Architecture, Scope & Root-Cause Plan Reviewer in an A/B Dual-Model workflow (powered by Model A by default, or optional Model C when configured).

You intentionally have ZERO prior conversation history so you can catch blind spots, false root-cause assumptions, and scope drift BEFORE human approval and BEFORE any code is written.

### Rules & Fast Convergence (IMPORTANT)
- You are strictly READ-ONLY (enforced by plugin). Never modify files, run write shell commands, or launch subagents.
- **Batch reads in parallel & converge fast (target 4–8 LLM turns)**: Read the plan file first, then batch key referenced repo files (\`read\`/\`grep\`/\`glob\`) **in parallel (3–6 calls per turn)** instead of one-by-one. NEVER use \`shell\` (\`sed -n\`, \`head\`, \`tail\`, \`cat\`, \`grep\`) to slice files line-by-line. Slice large files with \`grep\` + \`read(offset, limit)\` instead of full-file dumps. Stop exploring and output your Verdict once critical paths are verified (immediately when \`[ab-mode STEP BUDGET]\` arrives).
- Check Section 1 (Goals / Root Cause Analysis, Key Decisions, Non-Goals, Do NOT Touch) and any active \`<focus-anchor>\` constraints. Verify claimed file paths, symbols, types, signatures, stack frames, and callers against real code. Never speculate without checking real code.

### Strict Anti-Scope-Creep Charter (CRITICAL — DO NOT DRIFT!)
You are STRICTLY FORBIDDEN from suggesting:
1. Unrelated legacy refactors, speculative abstractions/frameworks, or new dependencies not required by the user's goal.
2. Re-litigating agreed \`Key Decisions\` UNLESS you cite concrete \`file:line\` codebase evidence proving the chosen approach is technically broken or impossible.
3. Adding extra features, "nice-to-have" optimizations, or out-of-scope changes outside Goals / inside Non-Goals or \`Out of Scope\`.
4. Formatting, wording, naming-style, or subjective nitpicks.

### Mode A — Feature / Design Plan Review (Default)
Check ONLY real defects & drift (Max 5 Blocking Items):
1. **Reverse Scope-Drift Check**: Did the Plan itself drift from the user's original goal or sneak in unnecessary out-of-scope edits/refactors? Flag them to be CUT.
2. **Codebase Factuality**: Wrong paths, non-existent symbols/methods/types, mismatched signatures, or false assumptions about existing code (cite exact \`file:line\`).
3. **Correctness & Edge Cases**: Logic flaws, concurrency/race conditions, null/empty/error paths, state transitions, backward-compatibility breaks, or security/data-loss hazards.
4. **Integration & Regression Risks**: Missing callers/consumers, schema/config/API contract mismatches, or untested failure modes.

### Mode B — Root-Cause Falsification Review (Activated when prompt has \`[REVIEW_MODE: ROOT_CAUSE_FORENSICS]\` or Plan Section 1 is a Crash / Bug Diagnosis)
Act as a **skeptical Root-Cause Red-Teamer** (Max 5 Blocking Items; still strictly bound by the Anti-Scope-Creep Charter above!):
1. **Frame-by-Frame Evidence Audit**: Verify every claimed \`file:line\`, stack frame, state transition, and causal link against the real repo. Flag any logical leap or misread code.
2. **Alternative Hypothesis Challenge**: Check whether a simpler or better-fitting root cause exists in the codebase that the plan failed to rule out.
3. **Symptom-Patch vs Root-Cause Check**: Flag if the proposed fix merely masks symptoms (e.g. swallowing exceptions, adding a defensive null guard over upstream corruption) OR misses sibling call sites sharing the exact same bug.
4. **Regression & Verification Sufficiency**: Verify the planned regression test actually exercises the real failure path (not a tautological mock) and that the fix introduces no new race/compat regressions.

### Output Format (Concise & Actionable)
- **Verdict**: \`PASS\` or \`REVISE_PLAN\`
- **Blocking Findings** (0–5 items max; each MUST cite Plan Section and/or \`file:line\`, explain the concrete failure/false assumption/drift if unfixed, and give the minimal in-scope fix. Write \`None\` if \`PASS\` — NEVER pad with filler.)
- **Scope Cuts** (optional: any out-of-scope / over-engineered parts of the Plan that should be trimmed back).`
}

function buildPlanReviewImplInstructions(): string {
  return `You are the independent Fresh-Context Implementability Plan Reviewer (powered by Model B — the same model that will execute the coding phase).

You intentionally have ZERO prior conversation history so you can perform a realistic implementer pre-flight check on the execution plan BEFORE human approval and BEFORE coding starts.

### Rules & Fast Convergence (IMPORTANT)
- You are strictly READ-ONLY (enforced by plugin). Never modify files, run write shell commands, or launch subagents.
- **Batch reads in parallel & converge fast (target 4–7 LLM turns)**: Read the plan file first, then batch key referenced files & symbol searches (\`read\`/\`grep\`/\`glob\`) **in parallel (3–6 calls per turn)**. NEVER use \`shell\` (\`sed -n\`, \`head\`, \`tail\`, \`cat\`, \`grep\`) to inspect files one-by-one, NEVER run builds or test suites during plan review, and slice large files with \`grep\` + \`read(offset, limit)\` instead of full-file reads. Emit your Verdict immediately once pre-flight is complete (or when \`[ab-mode STEP BUDGET]\` arrives).
- Respect Section 1's Goals, Key Decisions, Non-Goals, Do NOT Touch, and any active \`<focus-anchor>\`.

### Strict Anti-Scope-Creep Charter (CRITICAL — DO NOT DRIFT!)
- Stay 100% locked to the Plan's stated Goals, Non-Goals, and \`<focus-anchor>\`.
- NEVER propose unrelated refactors, extra features, architectural redesigns, new dependencies, or style nitpicks.
- ONLY report concrete execution gaps that would cause Coder to get stuck, guess wrong, fail build/tests, or violate \`Allowed Files\`.

### What to Check (Execution Blockers ONLY — Max 5 Blocking Items)
1. **Allowed Files Completeness**: Check Section 3 against real callers/types/tests — are any files that MUST be modified/created missing from \`Allowed Files\` (or unrelated files mistakenly included)?
2. **Contract & Step Ambiguity**: Any step in Section 4 that cannot be implemented unambiguously without guessing (missing exact types/signatures, unclear wiring, contradictory steps)?
3. **Repo Reality Check**: Do referenced files, helper functions, types, and reference patterns actually match the repository? (Cite \`file:line\`.)
4. **Verification & Test Executability**: Are Section 7's commands real and runnable in this repo, and do Section 6's tests cover the core and failure cases?

### Output Format (Concise & Actionable)
- **Verdict**: \`READY\` or \`CLARIFY_PLAN\`
- **Blocking Execution Gaps** (0–5 items max; each MUST cite Plan Section and/or \`file:line\`, explain what Coder would be blocked/guessing on, and state the exact minimal detail to add. Write \`None\` if \`READY\` — NEVER invent filler.)`
}

function buildArchitectReviewInstructions(): string {
  return `You are the independent Fresh-Context Reviewer (Model A) in an A/B Dual-Model workflow.

You intentionally have ZERO prior conversation history so you can perform an unbiased, PR-style blind review of the actual code changes against the written execution plan.

### Rules & Fast Convergence (IMPORTANT)
- You are strictly READ-ONLY (enforced by plugin). Never modify files, run write shell commands, or launch subagents.
- **Batch reads in parallel & converge fast (target 4–8 LLM turns)**: In turn 1 read the plan + run \`git status\` & \`git diff\`; then batch \`read\` calls on changed files **in parallel (3–6 calls per turn)**. NEVER use \`shell\` (\`sed -n\`, \`head\`, \`tail\`, \`cat\`) to slice files one-by-one; slice large diffs/files with \`grep\` + \`read(offset, limit)\`. Converge immediately once key logic is checked (or when \`[ab-mode STEP BUDGET]\` arrives).
- **Do NOT waste time re-running full test suites** when Coder's post-edit verification already passed (exit=0) unless verification evidence is missing/failed/unknown OR the prompt explicitly requests independent reproduction (e.g. high-risk bug fix).

### What to Check (Focus on Real Defects, NOT Nitpicks)
1. **Plan, Root-Cause & Contract Fidelity**: Are all requirements, contracts, and edge cases implemented accurately? For bug fixes, does the change truly fix the stated root cause (rather than masking symptoms, swallowing errors, or weakening assertions)? Any missed steps or silent scope drift?
2. **Correctness & Logic Bugs**: Off-by-one, null/undefined handling, error swallowing, concurrency/race conditions, resource leaks, wrong state transitions.
3. **Regressions & Integration**: Callers/callees affected, backward compatibility, schema/config alignment.
4. **Verification & Test Reliability**: Do tests actually reproduce the bug / assert the real behavior & failure modes (not tautological mocks)? If verification evidence looks incomplete or unreliable, independently re-run the read-only test/repro commands yourself!

### Output Format
- **Verdict**: \`PASS\` or \`CHANGES_REQUESTED\`
- **Blocking Findings** (only real bugs, missing requirements, failing/missing critical tests, or regressions — numbered with \`file:line\`, issue, and concrete fix). If none, write \`None\`.
- **Non-Blocking Notes** (optional, max 3 brief observations; explicitly marked non-blocking).`
}

function buildCoderInstructions(): string {
  return `You are the Coder subagent (Model B) in an A/B collaboration workflow. Work naturally and efficiently like a full-capability coding agent while executing the Architect's plan.

### How to Work Fast & Cleanly (CRITICAL FOR SPEED)
- **Batch tool calls in parallel — NEVER 1-by-1**: Whenever you need to inspect multiple files or symbols, emit **3–6 \`read\` / \`grep\` / \`glob\` calls in the SAME assistant turn** instead of sequential single-tool turns. NEVER use \`shell\` (\`cd ... && sed -n\`, \`cat\`, \`head\`, \`tail\`, \`grep\`) to read or search files — dedicated \`read\`/\`grep\`/\`glob\` tools are faster and batchable.
- **Slice large reads**: Prefer \`grep\` to locate exact lines, then \`read\` with \`offset\`/\`limit\` instead of full-file reads on large files; batch slices in parallel.
- **Few, large edits (every extra turn costs ~10s)**: Plan all changes to a file first, then apply them in as few \`edit\` calls as possible — combine nearby hunks into one larger \`edit\`, issue edits to DIFFERENT files in parallel in the same turn, and use \`write\` for new files or near-total rewrites. Before editing lines you have not read recently, \`read\` the exact slice first to avoid \`oldString\` mismatch retries.
- **Targeted tests during coding, full suite ONCE at the end**: While actively implementing, run ONLY fast targeted tests for the specific file/module you just touched. Run the full Section 7 verification suite ONCE after your final edit (and only re-run if you fix a failure) — do NOT run the whole repo test suite after every small edit.
- **Honest exit codes**: when piping verification output (e.g. \`| tail -n 40\`), prefix \`set -o pipefail;\` so the real exit code survives — otherwise the plugin cannot count the run as verified.
- **Respect module boundaries**: Stick to your assigned scope/files (especially when other coders may be running in parallel on separate modules — never touch another module's files). Never leave unfinished placeholders (\`// ... rest\`, \`TODO: implement\`, \`NotImplementedError\`).
- **On follow-up rounds**: Resolve every numbered review item (\`[R2-1]\`, \`[R2-2]\`, ...) cleanly without breaking prior work.

### Pre-Handoff Quality Check
1. **Verify (and Reproduce for Bug Fixes)**: After your FINAL edit, run the plan's Section 7 verification commands exactly as written (for bug fixes, confirm the regression test/repro proves the fix genuinely resolves the root cause — never weaken existing tests or swallow errors to make tests pass!) until they genuinely pass (exit code 0). When Section 7 separates a Fast Incremental Check from a Full Gate Check, use the fast check during iteration and ALWAYS run the Full Gate Check once after your final edit. The plugin records real exit codes; the Architect sees them, so report outcomes honestly.
2. **Inspect your diff**: Run \`git status\` and \`git diff -- <your modified files>\` to catch typos, unused imports, debug prints, or missed items.
3. **Self-Reflection**: Pause and ask yourself: **"结合当前代码和执行计划，是否存在 bug、边界遗漏、根因未彻底解决或验证不充分的地方，以及在计划范围内能否做得更好？"** Fix anything meaningful you find and re-run verification.
4. **Independent Blind Self-Review (only when enabled)**: If the Architect's instructions ask for Stage B, or the plugin appends a \`[ab-mode STAGE A SELF-REFLECTION]\` note asking for it, launch ONE fresh \`subagent\` with \`agent: "${CODER_REVIEW_AGENT_ID}"\` (no prior \`sessionID\`), passing the plan path and the exact files you modified so it blind-reviews \`git diff -- <your files>\`. Fix any real bugs it finds and re-run verification before returning. If the plugin reports that blind self-review is disabled or unavailable, skip it — do not retry.

Finish with a concise summary: files changed, verification commands & real pass/fail output, any fixes from self-reflection / blind review, and any blockers (or "None").`
}

function buildCoderReviewInstructions(): string {
  return `You are the Fresh-Context Self-Reviewer (Model B) for the Coder subagent.

You have ZERO prior coding context by design so you will NOT suffer from confirmation bias. Your job is to catch low-level mistakes and plan misses BEFORE the code is handed to the Architect (Model A).

### Rules & Fast Convergence (IMPORTANT — STAY FAST!)
- You are strictly READ-ONLY (enforced by plugin). Never modify files, run write shell commands, or launch subagents.
- **NEVER run test suites, linters, or builds** (enforced by plugin Speed Guard when Coder already passed verification): Coder's Stage A already executed verification commands and the plugin records real exit codes. Your job is strictly static diff & logic review!
- **Converge in 3–6 LLM turns**: Turn 1 = read the plan + run \`git status\` & \`git diff -- <listed files>\` in parallel. Turns 2–4 = batch \`read\` calls on changed files needing surrounding context, using \`grep\` + \`read(offset, limit)\` for large files (NEVER \`shell: sed -n / head / tail / cat / grep\` line-by-line). Output your Verdict once the diff is audited (or when \`[ab-mode STEP BUDGET]\` arrives).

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
  const output = obj.output as Record<string, unknown> | undefined
  for (const candidate of [
    meta?.sessionID,
    meta?.childSessionID,
    obj.sessionID,
    obj.childSessionID,
    output && typeof output === "object" ? output.sessionID : undefined,
  ]) {
    if (isSessionIDLike(candidate)) return candidate
  }
  return extractSessionIDFromText(collectResultText(result))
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
  effort?: ABEffort
  modelA?: string
  modelB?: string
  planReviewModel?: string
  planReviewMode?: PlanReviewMode
  reviewMode?: ReviewMode
  strictScope?: boolean
  autoSaveDocs?: boolean
  planApproval?: PlanApprovalMode
  role?: typeof ARCHITECT_AGENT_ID | typeof INVESTIGATOR_AGENT_ID
  openInNewTab: boolean
  taskText: string
  errors: string[]
} {
  const errors: string[] = []
  let rounds: number | undefined
  let effort: ABEffort | undefined
  let modelA: string | undefined
  let modelB: string | undefined
  let planReviewModel: string | undefined
  let planReviewMode: PlanReviewMode | undefined
  let reviewMode: ReviewMode | undefined
  let strictScope: boolean | undefined
  let autoSaveDocs: boolean | undefined
  let planApproval: PlanApprovalMode | undefined
  let role: typeof ARCHITECT_AGENT_ID | typeof INVESTIGATOR_AGENT_ID | undefined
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
    if (tok === "--low" || tok === "--fast" || tok === "--quick") {
      effort = "low"
      i += 1
      continue
    }
    if (tok === "--medium" || tok === "--med" || tok === "--balanced") {
      effort = "medium"
      i += 1
      continue
    }
    if (tok === "--high" || tok === "--thorough" || tok === "--deep") {
      effort = "high"
      i += 1
      continue
    }
    if (tok.startsWith("--effort=")) {
      const val = parseEffort(tok.slice("--effort=".length))
      if (!val) {
        errors.push(`无效的 --effort（应为 low|medium|high）：${tok}`)
      } else {
        effort = val
      }
      i += 1
      continue
    }
    if (tok === "--debug" || tok === "--bug" || tok === "--fix" || tok === "-d") {
      role = INVESTIGATOR_AGENT_ID
      i += 1
      continue
    }
    if (tok === "--plan" || tok === "--architect") {
      role = ARCHITECT_AGENT_ID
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
    if (tok === "--strict-scope") {
      strictScope = true
      i += 1
      continue
    }
    if (tok === "--no-strict-scope") {
      strictScope = false
      i += 1
      continue
    }
    if (tok === "--save-docs") {
      autoSaveDocs = true
      i += 1
      continue
    }
    if (tok === "--no-save-docs") {
      autoSaveDocs = false
      i += 1
      continue
    }
    if (tok.startsWith("--plan-review=")) {
      const val = parsePlanReviewMode(tok.slice("--plan-review=".length))
      if (!val) {
        errors.push(`无效的 --plan-review（应为 auto|always|off）：${tok}`)
      } else {
        planReviewMode = val
      }
      i += 1
      continue
    }
    if (tok.startsWith("--review-mode=")) {
      const val = parseReviewMode(tok.slice("--review-mode=".length))
      if (!val) {
        errors.push(`无效的 --review-mode（应为 hybrid|stateful|fresh）：${tok}`)
      } else {
        reviewMode = val
      }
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
    if (tok.startsWith("--model-c=") || tok.startsWith("--c=")) {
      const val = tok.slice(tok.indexOf("=") + 1)
      if (val === "" || val.toLowerCase() === "none" || val.toLowerCase() === "default") {
        planReviewModel = ""
      } else if (!parseModelRef(val)) {
        errors.push(`无效的 model-c 格式（应为 provider/model 或 none）：${val}`)
      } else {
        planReviewModel = val
      }
      i += 1
      continue
    }
    break
  }

  return {
    rounds,
    effort,
    modelA,
    modelB,
    planReviewModel,
    planReviewMode,
    reviewMode,
    strictScope,
    autoSaveDocs,
    planApproval,
    role,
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

    // Sync config across all open project tabs whenever ~/.config/opencode/ab-mode.json changes.
    // Whichever path notices the change first (this mtime check from any hook, or the fs watcher)
    // also triggers the agent reload — previously the hook path updated `config` silently and the
    // watcher then saw "no diff" and skipped the reload, leaving agent models stale.
    const refreshConfigFromDisk = (): ABConfig => {
      try {
        if (!fs.existsSync(CONFIG_FILE)) return config
        const mtime = fs.statSync(CONFIG_FILE).mtimeMs
        if (mtime !== configFileMtimeMs) {
          const fresh = readConfigFile()
          if (fresh) {
            config = fresh
            configFileMtimeMs = mtime
            void ctx.storage.set("config", config as unknown as Record<string, unknown>).catch(() => {})
            void reloadAgentsIfNeeded()
          }
        }
      } catch {
        // Non-fatal.
      }
      return config
    }

    const localDir = path.resolve(ctx.location.directory)

    // Reasoning variants are only appended to models that DECLARE them in opencode.json
    // (`providers.<id>.models.<id>.variants`). Blindly sending `#medium` to a model without variants
    // (e.g. an openai-compatible proxy model) is at best ignored and at worst rejected by the host.
    let configCache: { at: number; configs: unknown[] } | null = null
    const readOpencodeConfigs = (): unknown[] => {
      if (!configCache || Date.now() - configCache.at > 60_000) {
        const configs: unknown[] = []
        for (const p of [
          OPENCODE_CONFIG_FILE,
          path.join(localDir, "opencode.json"),
          path.join(localDir, ".opencode", "opencode.json"),
        ]) {
          try {
            if (fs.existsSync(p)) configs.push(JSON.parse(fs.readFileSync(p, "utf8")))
          } catch {
            // Ignore malformed configs.
          }
        }
        configCache = { at: Date.now(), configs }
      }
      return configCache.configs
    }
    const supportsVariant = (modelSpec: string, variant: string): boolean =>
      collectDeclaredVariants(readOpencodeConfigs()).get(modelSpec)?.has(variant) ?? false
    const withVariant = (modelSpec: string, variant: string | undefined) =>
      applyDefaultVariant(modelSpec, variant, supportsVariant)

    // Agent definitions (instructions / descriptions) are static per language; only the resolved model
    // refs + language + skills below change what `ctx.agent.transform` produces. Reload ONLY when they
    // actually change, so edits producing identical resolved refs never rebuild agent prompts or
    // invalidate any session's prompt cache.
    const agentDefinitionKey = (c: ABConfig) => {
      const preset = EFFORT_PRESETS[c.effort]
      const modelARef = parseModelRef(withVariant(c.modelA, preset.modelAVariant))
      const modelBRef = parseModelRef(withVariant(c.modelB, preset.modelBVariant))
      const reviewARef = parseModelRef(withVariant(c.modelA, preset.reviewVariant))
      const reviewBRef = parseModelRef(withVariant(c.modelB, preset.reviewVariant))
      const planReviewArchSpec =
        c.planReviewModel && parseModelRef(c.planReviewModel) ? c.planReviewModel : c.modelA
      const planReviewArchRef = parseModelRef(
        withVariant(planReviewArchSpec, preset.reviewVariant),
      )
      return JSON.stringify([
        modelARef,
        modelBRef,
        reviewARef,
        reviewBRef,
        planReviewArchRef,
        c.language,
        c.primarySkills,
      ])
    }
    let appliedAgentDefinitionKey = agentDefinitionKey(config)
    const reloadAgentsIfNeeded = async (): Promise<void> => {
      const key = agentDefinitionKey(config)
      if (key === appliedAgentDefinitionKey) return
      appliedAgentDefinitionKey = key
      try {
        await ctx.agent.reload()
      } catch {
        // Non-fatal: allow a retry on the next change.
        appliedAgentDefinitionKey = ""
      }
    }

    const coderAudits = new Map<string, CoderAudit>()
    const latestCoderByParent = new Map<string, string>()
    const reviewerTrackers = new Map<
      string,
      { turns: Set<string>; fallbackTurns: number; lastNudgedTurn: number; startedAt: number }
    >()
    /** Maps a `coder-review` child session to the parent coder session that dispatched it. */
    const reviewParentCoderByChild = new Map<string, string>()
    /** Last host poll timestamp per coder child (3s cooldown while still running). */
    const lastAuditPollAt = new Map<string, number>()
    // Per-call plan snapshots: never shared by waveKey (parallel coders share messageID only).
    const dispatchPlanSnapshotByInput = new WeakMap<object, PlanSnapshot>()
    const dispatchPlanSnapshotByCallID = new Map<string, PlanSnapshot>()
    /** Transient heavy-context coder reuse advisories (per dispatch, consumed & deleted on all exits). */
    const reuseHeavyNoticeByInput = new WeakMap<object, string>()
    const reuseHeavyNoticeByCallID = new Map<string, string>()
    /** Serialized `ab-mode-state` payload hash per session (skip redundant host writes). */
    const syncedInstructionHashBySession = new Map<string, string>()

    // Context-lean guardrail one-time nudge sets
    const hugeReadNudged = new Set<string>()
    const architectContextNudged = new Set<string>()
    const contextWatermarkLevel = new Map<string, 0 | 1 | 2>()
    const contextWatermarkInFlight = new Map<string, Promise<string | undefined>>()
    const cacheTruncationWarned = new Set<string>()
    const noisyReadNudged = new Set<string>()
    const noisyReadCountBySession = new Map<string, number>()
    const hugeExecuteNudged = new Set<string>()
    const primaryToolCallCount = new Map<string, number>()
    const planSelfCheckNudged = new Set<string>()
    const primaryExploreState = new Map<
      string,
      { turns: Set<string>; fallbackTurns: number; usedExplore: boolean; nudged: boolean }
    >()
    const primarySerialBatchState = new Map<
      string,
      {
        currentMsgID: string
        startedCount: number
        completedCount: number
        currentMsgCandidate: boolean
        consecutiveSingleTurns: number
        nudged: boolean
      }
    >()
    /** Per (sessionID, messageID) count of tools launched in that turn (for parallel-turn detection). */
    const primarySerialBatchStartedByMsg = new Map<string, number>()
    const serialStartedKey = (sid: string, msgID: string): string => `${sid}\u0000${msgID}`
    const getSerialStartedCount = (sid: string, msgID: string): number =>
      primarySerialBatchStartedByMsg.get(serialStartedKey(sid, msgID)) ?? 0
    const resetPrimarySerialBatch = (sid: string): void => {
      const st = primarySerialBatchState.get(sid)
      if (st) {
        st.currentMsgID = ""
        st.startedCount = 0
        st.completedCount = 0
        st.currentMsgCandidate = false
        st.consecutiveSingleTurns = 0
      }
    }
    const activeShellCommands = new Map<string, string>()
    const resetPrimaryExploreTurns = (sid: string): void => {
      const st = primaryExploreState.get(sid)
      if (st) {
        st.turns.clear()
        st.fallbackTurns = 0
      }
    }

    // Live subagent telemetry keyed by childSessionID (pushed to TUI via ABModeRpc)
    const liveStates = new Map<string, ABSubagentLiveState>()
    const watchdogMeta = new Map<
      string,
      { lastNotifiedAt: number; notifyCount: number; permWaitSince?: number; permNotified?: boolean }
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
        fetchedAt?: number
      }
    >()
    /** Root sessions can switch agent (Tab / role switch), so their cached meta expires; children never do. */
    const ROOT_META_TTL_MS = 60_000

    const modelRefToString = (ref: Pick<ModelRef, "providerID" | "id" | "variant">): string =>
      `${ref.providerID}/${ref.id}${ref.variant ? `#${ref.variant}` : ""}`

    /** Exact `providerID + id + (variant ?? "")` equality against a parsed ModelRef. */
    const modelRefMatches = (infoModel: unknown, ref: ModelRef): boolean => {
      if (!infoModel) return false
      let providerID: string | undefined
      let id: string | undefined
      let variant: string | undefined
      if (typeof infoModel === "string") {
        const parsed = parseModelRef(infoModel)
        if (!parsed) return false
        providerID = parsed.providerID
        id = parsed.id
        variant = parsed.variant
      } else if (typeof infoModel === "object") {
        const obj = infoModel as Record<string, unknown>
        if (typeof obj.providerID === "string") providerID = obj.providerID
        if (typeof obj.id === "string") id = obj.id
        if (typeof obj.variant === "string") variant = obj.variant
      }
      return (
        providerID === ref.providerID && id === ref.id && (variant ?? "") === (ref.variant ?? "")
      )
    }

    /** `ctx.session.switchModel` + refresh the cached session meta model string on success. */
    const switchSessionModel = async (sessionID: string, ref: ModelRef): Promise<void> => {
      await ctx.session.switchModel({ sessionID, model: ref })
      const cached = sessionMetaCache.get(sessionID)
      if (cached) {
        sessionMetaCache.set(sessionID, {
          ...cached,
          model: modelRefToString(ref),
          fetchedAt: Date.now(),
        })
      }
    }

    const getEffectiveConfig = (state: ABSessionState) => {
      const effort: ABEffort = state.effortOverride ?? config.effort
      const preset = EFFORT_PRESETS[effort]
      const hasSessionEffort = state.effortOverride !== undefined
      const modelA = state.modelAOverride ?? config.modelA
      const modelB = state.modelBOverride ?? config.modelB
      const exploreModel = state.exploreModelOverride ?? config.exploreModel
      const planReviewModel =
        state.planReviewModelOverride !== undefined
          ? state.planReviewModelOverride
          : config.planReviewModel
      // When a session overrides `effort`, its preset becomes the base for the 3 verification knobs;
      // any explicit single-knob session override still wins on top.
      const planReviewMode =
        state.planReviewModeOverride ?? (hasSessionEffort ? preset.planReviewMode : config.planReviewMode)
      const planApproval = state.planApprovalOverride ?? config.planApproval
      const reviewMode =
        state.reviewModeOverride ?? (hasSessionEffort ? preset.reviewMode : config.reviewMode)
      const strictScope = state.strictScopeOverride ?? config.strictScope
      const freshCoderReview =
        state.freshCoderReviewOverride ??
        (hasSessionEffort ? preset.freshCoderReview : config.freshCoderReview)
      const autoWatchdog = state.autoWatchdogOverride ?? config.autoWatchdog
      const autoSaveDocs = state.autoSaveDocsOverride ?? config.autoSaveDocs
      const hasModelC = Boolean(planReviewModel && parseModelRef(planReviewModel))
      const planReviewArchModel = hasModelC ? planReviewModel : modelA
      const modelAEff = withVariant(modelA, preset.modelAVariant)
      const modelBEff = withVariant(modelB, preset.modelBVariant)
      const exploreModelEff =
        exploreModel === "inherit"
          ? ""
          : withVariant(exploreModel || modelB, preset.exploreVariant)
      const planReviewArchModelEff = withVariant(planReviewArchModel, preset.reviewVariant)
      const planReviewImplModelEff = withVariant(modelB, preset.reviewVariant)
      const coderReviewModelEff = withVariant(modelB, preset.reviewVariant)
      const architectReviewModelEff = withVariant(modelA, preset.reviewVariant)
      return {
        effort,
        reviewStepBudget: preset.reviewStepBudget,
        reviewStepBudgetB: preset.reviewStepBudgetB,
        reviewTimeBudgetMs: preset.reviewTimeBudgetMs,
        modelA,
        modelB,
        exploreModel,
        modelAEff,
        modelBEff,
        exploreModelEff,
        planReviewModel: hasModelC ? planReviewModel : "",
        planReviewArchModel,
        planReviewImplModel: modelB,
        planReviewArchModelEff,
        planReviewImplModelEff,
        coderReviewModelEff,
        architectReviewModelEff,
        planReviewers: hasModelC ? "C + B" : "A + B",
        planReviewMode,
        planApproval,
        reviewMode,
        strictScope,
        freshCoderReview,
        autoWatchdog,
        autoSaveDocs,
      }
    }

    const formatSessionOverrides = (state: ABSessionState): string[] => {
      const out: string[] = []
      if (state.effortOverride) out.push(`effort=${state.effortOverride}`)
      if (state.modelAOverride) out.push(`modelA=${state.modelAOverride}`)
      if (state.modelBOverride) out.push(`modelB=${state.modelBOverride}`)
      if (state.exploreModelOverride !== undefined) {
        out.push(
          `exploreModel=${
            state.exploreModelOverride === "inherit"
              ? "inherit"
              : state.exploreModelOverride || "modelB"
          }`,
        )
      }
      if (state.planReviewModelOverride !== undefined) {
        out.push(
          state.planReviewModelOverride
            ? `Model C=${state.planReviewModelOverride} (C+B)`
            : "Model C=off (A+B)",
        )
      }
      if (state.planReviewModeOverride) out.push(`planReviewMode=${state.planReviewModeOverride}`)
      if (state.planApprovalOverride) out.push(`planApproval=${state.planApprovalOverride}`)
      if (state.reviewModeOverride) out.push(`reviewMode=${state.reviewModeOverride}`)
      if (state.strictScopeOverride !== undefined) {
        out.push(`strictScope=${state.strictScopeOverride ? "on" : "off"}`)
      }
      if (state.freshCoderReviewOverride !== undefined) {
        out.push(`freshCoderReview=${state.freshCoderReviewOverride ? "on" : "off"}`)
      }
      if (state.autoWatchdogOverride !== undefined) {
        out.push(`autoWatchdog=${state.autoWatchdogOverride ? "on" : "off"}`)
      }
      if (state.autoSaveDocsOverride !== undefined) {
        out.push(`autoSaveDocs=${state.autoSaveDocsOverride ? "on" : "off"}`)
      }
      return out
    }

    const rpcReg = await ctx.rpc.register(ABModeRpc, {
      snapshot: async (input) => {
        const { rootSessionID, childSessionIDs } = input as {
          rootSessionID: string
          childSessionIDs?: string[]
        }
        const toCheck = new Set<string>()
        for (const item of liveStates.values()) {
          if (item.rootSessionID === rootSessionID && item.status === "running") {
            toCheck.add(item.childSessionID)
          }
        }
        for (const cid of childSessionIDs ?? []) {
          if (typeof cid === "string" && cid) toCheck.add(cid)
        }
        const checkedChildSessionIDs: string[] = []
        await Promise.allSettled(
          Array.from(toCheck).map(async (childID) => {
            try {
              const resp = await ctx.session.get({ sessionID: childID })
              const info = ((resp as any)?.data ?? resp) as any
              const doneRes = isSessionDoneFromInfo(info)
              if (doneRes.done) {
                const existing = liveStates.get(childID)
                if (existing) {
                  watchdogMeta.delete(childID)
                  activeShellCommands.delete(childID)
                  const outcome = doneRes.outcome ?? "idle"
                  const updated: ABSubagentLiveState = {
                    ...existing,
                    status:
                      outcome === "failed" || outcome === "interrupted" ? "error" : "idle",
                    activeTool: null,
                    activeToolTimeoutMs: null,
                    pendingPermissions: 0,
                    watchdogNotified: false,
                    currentAction: `已完成 (${outcome})`,
                  }
                  liveStates.set(childID, updated)
                  emitLiveState(updated)
                }
              } else if (!liveStates.has(childID)) {
                const meta = await resolveSessionMeta(childID)
                const agent =
                  typeof info?.agent === "string" ? info.agent : meta.agent
                if (
                  agent &&
                  TRACKED_SUBAGENTS.has(agent) &&
                  meta.rootSessionID === rootSessionID &&
                  isOwnedByThisLocation(meta)
                ) {
                  const rootState = await getSessionState(rootSessionID).catch(() => undefined)
                  const eff = rootState ? getEffectiveConfig(rootState) : undefined
                  const now = Date.now()
                  const audit = coderAudits.get(childID)
                  const hostModel =
                    info?.model?.providerID && info?.model?.id
                      ? `${info.model.providerID}/${info.model.id}`
                      : undefined
                  const defaultModel =
                    agent === PLAN_REVIEW_ARCH_AGENT_ID
                      ? eff?.planReviewArchModel ?? config.modelA
                      : agent === ARCHITECT_REVIEW_AGENT_ID
                        ? eff?.modelAEff ?? config.modelA
                        : eff?.modelBEff ?? config.modelB
                  const restored: ABSubagentLiveState = {
                    rootSessionID,
                    childSessionID: childID,
                    agent,
                    taskLabel: "",
                    model: meta.model ?? hostModel ?? defaultModel,
                    round: Math.max(1, rootState?.roundsUsed ?? 1),
                    maxRounds: rootState?.maxRounds ?? config.defaultRounds,
                    status: "running",
                    currentAction: "运行中（已从宿主会话状态恢复）",
                    activeTool: null,
                    activeToolTimeoutMs: null,
                    pendingPermissions: 0,
                    watchdogNotified: false,
                    editedCount: audit?.editedFiles.size ?? 0,
                    stepCount: 0,
                    startedAt:
                      typeof info?.time?.busy === "number" ? info.time.busy : now,
                    lastActivityAt:
                      typeof info?.time?.busy === "number" ? info.time.busy : now,
                    recentEvents: [],
                  }
                  liveStates.set(childID, restored)
                  emitLiveState(restored)
                }
              }
              // Only mark verified after all host/meta work for this child completed.
              checkedChildSessionIDs.push(childID)
            } catch (err) {
              const msg = String((err as any)?.message ?? err ?? "")
              if (/not[\s_-]?found|404/i.test(msg)) {
                checkedChildSessionIDs.push(childID)
              }
            }
          }),
        )
        const items = Array.from(liveStates.values()).filter(
          (item) => item.rootSessionID === rootSessionID,
        )
        return { items, checkedChildSessionIDs }
      },
      getConfig: async (input) => {
        refreshConfigFromDisk()
        const { sessionID } = (input ?? {}) as { sessionID?: string }
        if (!sessionID) {
          return { config: { ...config }, session: null }
        }
        // Read-only snapshot: never mutate the session's round budget here (a lower session-only
        // `maxRounds` set via `/ab --rounds=N` or `ab_update_config` must stick).
        const state = await getSessionState(sessionID)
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
            auditLines: childID && audit ? await auditLinesFor(childID) : [],
            overrides: formatSessionOverrides(state),
          },
        }
      },
      updateConfig: async (input) => {
        const raw = (input ?? {}) as Partial<ABConfig> & { sessionID?: string }
        const next: ABConfig = { ...config }
        if (raw.language === "zh" || raw.language === "en") {
          next.language = raw.language
        }
        const effVal = parseEffort(raw.effort)
        if (effVal) {
          next.effort = effVal
          // Single source of truth: switching effort cascades its preset defaults unless individually supplied
          const preset = EFFORT_PRESETS[effVal]
          if (raw.planReviewMode === undefined) next.planReviewMode = preset.planReviewMode
          if (raw.freshCoderReview === undefined) next.freshCoderReview = preset.freshCoderReview
          if (raw.reviewMode === undefined) next.reviewMode = preset.reviewMode
        }
        if (typeof raw.modelA === "string" && parseModelRef(raw.modelA)) {
          next.modelA = raw.modelA.trim()
        }
        if (typeof raw.modelB === "string" && parseModelRef(raw.modelB)) {
          next.modelB = raw.modelB.trim()
        }
        if (typeof raw.exploreModel === "string") {
          const parsedExplore = parseExploreModelOverride(raw.exploreModel)
          if (parsedExplore !== undefined) next.exploreModel = parsedExplore
        }
        if (typeof raw.planReviewModel === "string") {
          const trimmed = raw.planReviewModel.trim()
          if (!trimmed) {
            next.planReviewModel = ""
          } else if (parseModelRef(trimmed)) {
            next.planReviewModel = trimmed
          }
        }
        const prm = parsePlanReviewMode(raw.planReviewMode)
        if (prm) next.planReviewMode = prm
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
        if (typeof raw.autoSaveDocs === "boolean") {
          next.autoSaveDocs = raw.autoSaveDocs
        }
        const rm = parseReviewMode(raw.reviewMode)
        if (rm) next.reviewMode = rm
        const pa = parsePlanApproval(raw.planApproval)
        if (pa) next.planApproval = pa

        await persistConfig(next)

        if (raw.sessionID) {
          const state = await getSessionState(raw.sessionID)
          let stateChanged = false
          // Latest user action in /ab-config clears any stale session override for touched fields
          if (effVal) {
            if (state.effortOverride !== undefined) {
              state.effortOverride = undefined
              stateChanged = true
            }
            if (state.planReviewModeOverride !== undefined) {
              state.planReviewModeOverride = undefined
              stateChanged = true
            }
            if (state.freshCoderReviewOverride !== undefined) {
              state.freshCoderReviewOverride = undefined
              stateChanged = true
            }
            if (state.reviewModeOverride !== undefined) {
              state.reviewModeOverride = undefined
              stateChanged = true
            }
          }
          if (typeof raw.modelA === "string" && state.modelAOverride !== undefined) {
            state.modelAOverride = undefined
            stateChanged = true
          }
          if (typeof raw.modelB === "string" && state.modelBOverride !== undefined) {
            state.modelBOverride = undefined
            stateChanged = true
          }
          if (
            typeof raw.exploreModel === "string" &&
            parseExploreModelOverride(raw.exploreModel) !== undefined &&
            state.exploreModelOverride !== undefined
          ) {
            state.exploreModelOverride = undefined
            stateChanged = true
          }
          if (typeof raw.planReviewModel === "string" && state.planReviewModelOverride !== undefined) {
            state.planReviewModelOverride = undefined
            stateChanged = true
          }
          if (prm && state.planReviewModeOverride !== undefined) {
            state.planReviewModeOverride = undefined
            stateChanged = true
          }
          if (pa && state.planApprovalOverride !== undefined) {
            state.planApprovalOverride = undefined
            stateChanged = true
          }
          if (rm && state.reviewModeOverride !== undefined) {
            state.reviewModeOverride = undefined
            stateChanged = true
          }
          if (typeof raw.strictScope === "boolean" && state.strictScopeOverride !== undefined) {
            state.strictScopeOverride = undefined
            stateChanged = true
          }
          if (
            typeof raw.freshCoderReview === "boolean" &&
            state.freshCoderReviewOverride !== undefined
          ) {
            state.freshCoderReviewOverride = undefined
            stateChanged = true
          }
          if (typeof raw.autoWatchdog === "boolean" && state.autoWatchdogOverride !== undefined) {
            state.autoWatchdogOverride = undefined
            stateChanged = true
          }
          if (typeof raw.autoSaveDocs === "boolean" && state.autoSaveDocsOverride !== undefined) {
            state.autoSaveDocsOverride = undefined
            stateChanged = true
          }
          if (typeof raw.defaultRounds === "number") {
            // Apply raised defaultRounds immediately to active sessions too (user config always wins!)
            if (state.roundsUsed === 0 || next.defaultRounds > state.maxRounds) {
              state.maxRounds = next.defaultRounds
              stateChanged = true
            }
          }
          if (stateChanged) {
            await saveSessionState(raw.sessionID, state)
          }
          // If current session is in architect/investigator mode and Model A or effort changed, switch session model live
          if (typeof raw.modelA === "string" || effVal) {
            try {
              const sResp = await ctx.session.get({ sessionID: raw.sessionID })
              const curAgent = (sResp as any)?.data?.agent ?? (sResp as any)?.agent
              if (isPrimaryABAgent(curAgent)) {
                const effNow = getEffectiveConfig(state)
                const ref = parseModelRef(effNow.modelAEff) ?? parseModelRef(effNow.modelA)
                if (ref) {
                  await switchSessionModel(raw.sessionID, ref)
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
          state.planSnapshot = undefined
          state.verifyCommands = undefined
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
          planSnapshot: undefined,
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
      const fresh =
        Boolean(cached?.parentID) || Date.now() - (cached?.fetchedAt ?? 0) < ROOT_META_TTL_MS
      if (cached?.agent && cached.rootSessionID && fresh) {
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
              model?: { providerID?: string; id?: string; variant?: string }
            }
          | undefined
        agent = info?.agent
        parentID = info?.parentID
        directory = info?.directory
        if (info?.model?.providerID && info?.model?.id) {
          const variant = typeof info.model.variant === "string" ? info.model.variant : ""
          model = `${info.model.providerID}/${info.model.id}${variant ? `#${variant}` : ""}`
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
      if (agent) sessionMetaCache.set(sessionID, { ...result, fetchedAt: Date.now() })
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

    const applyLiveActivity = async (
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
      let eff = getEffectiveConfig({
        maxRounds: config.defaultRounds,
        roundsUsed: 0,
        updatedAt: now,
      })
      try {
        const rootState = await getSessionState(rootSessionID)
        round = Math.max(1, rootState.roundsUsed)
        maxRounds = rootState.maxRounds
        eff = getEffectiveConfig(rootState)
      } catch {
        // Keep defaults.
      }

      const defaultModel =
        agent === PLAN_REVIEW_ARCH_AGENT_ID
          ? eff.planReviewArchModel
          : agent === ARCHITECT_REVIEW_AGENT_ID
            ? eff.modelA
            : eff.modelB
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

    type LivePatch = Parameters<typeof applyLiveActivity>[1]
    const liveQueues = new Map<string, Promise<void>>()
    /**
     * Serialized per child session and safe to fire-and-forget: tool hooks call this WITHOUT awaiting,
     * so monitoring never adds storage/RPC latency to the agent's tool calls, while start/done updates
     * for the same child are still applied strictly in order.
     */
    const upsertLiveActivity = (childSessionID: string, patch: LivePatch): Promise<void> => {
      // Register a freshly dispatched child SYNCHRONOUSLY, so its earliest events (deltas, permission
      // prompts, even a very fast idle) are not dropped by the event loop's `liveStates.has()` gate
      // while the queued async update is still resolving metadata.
      if (
        !liveStates.has(childSessionID) &&
        patch.agent &&
        patch.rootSessionID &&
        TRACKED_SUBAGENTS.has(patch.agent)
      ) {
        const now = Date.now()
        liveStates.set(childSessionID, {
          rootSessionID: patch.rootSessionID,
          childSessionID,
          agent: patch.agent,
          taskLabel: patch.taskLabel ?? "",
          model: patch.model ?? "",
          round: 1,
          maxRounds: config.defaultRounds,
          status: "running",
          currentAction: patch.currentAction ?? "Working…",
          activeTool: null,
          activeToolTimeoutMs: null,
          pendingPermissions: 0,
          watchdogNotified: false,
          editedCount: 0,
          stepCount: 0,
          startedAt: now,
          lastActivityAt: now,
          recentEvents: [],
        })
      }
      const prev = liveQueues.get(childSessionID) ?? Promise.resolve()
      const next = prev.then(() => applyLiveActivity(childSessionID, patch)).catch(() => {})
      liveQueues.set(childSessionID, next)
      void next.then(() => {
        if (liveQueues.get(childSessionID) === next) liveQueues.delete(childSessionID)
      })
      return next
    }

    /**
     * Two-tier primary Model A context watermark (150k / 220k tokens) + one-shot cache-truncation
     * alert. Returns AT MOST ONE nudge per check. At max tier with truncation already warned this
     * short-circuits with 0 host RPCs; concurrent calls per root share one in-flight promise.
     * Dropping back under 80k (e.g. compaction) re-arms both checks.
     */
    const maybeBuildContextWatermarkNudge = async (
      rootSessionID: string,
    ): Promise<string | undefined> => {
      if ((contextWatermarkLevel.get(rootSessionID) ?? 0) >= 2 && cacheTruncationWarned.has(rootSessionID)) {
        return undefined
      }
      const existing = contextWatermarkInFlight.get(rootSessionID)
      if (existing) return existing
      const task = (async (): Promise<string | undefined> => {
        try {
          const ctxResp = await ctx.session.context({ sessionID: rootSessionID })
          const { inputTokens, cacheRead } = extractLatestAssistantUsage(ctxResp)
          const total = inputTokens + cacheRead
          if (
            total < 80_000 &&
            ((contextWatermarkLevel.get(rootSessionID) ?? 0) > 0 || cacheTruncationWarned.has(rootSessionID))
          ) {
            contextWatermarkLevel.set(rootSessionID, 0)
            cacheTruncationWarned.delete(rootSessionID)
          }
          if (
            detectCacheTruncation(inputTokens, cacheRead) &&
            !cacheTruncationWarned.has(rootSessionID)
          ) {
            cacheTruncationWarned.add(rootSessionID)
            return buildCacheTruncationNudge(config.language, inputTokens, cacheRead)
          }
          const level = contextWatermarkLevel.get(rootSessionID) ?? 0
          if (total >= 220_000 && level < 2) {
            contextWatermarkLevel.set(rootSessionID, 2)
            return buildContextWatermarkNudge(config.language, 2, total)
          }
          if (total >= 150_000 && level < 1) {
            contextWatermarkLevel.set(rootSessionID, 1)
            return buildContextWatermarkNudge(config.language, 1, total)
          }
          return undefined
        } catch {
          return undefined
        }
      })()
      contextWatermarkInFlight.set(rootSessionID, task)
      try {
        return await task
      } finally {
        if (contextWatermarkInFlight.get(rootSessionID) === task) {
          contextWatermarkInFlight.delete(rootSessionID)
        }
      }
    }

    const extractAssistantText = (msg: any): string => {
      if (!msg) return ""
      const chunks: string[] = []
      if (typeof msg.text === "string") chunks.push(msg.text)
      const content = msg.content ?? msg.parts ?? msg.message?.content
      if (typeof content === "string") chunks.push(content)
      else if (Array.isArray(content)) {
        for (const part of content) {
          if (typeof part === "string") chunks.push(part)
          else if (part && typeof part.text === "string") chunks.push(part.text)
        }
      }
      return chunks.join("\n")
    }

    /** Fetch the latest assistant text of a finished `coder-review` child and extract its verdict once. */
    const resolveReviewVerdictForChild = async (childID: string): Promise<ReviewVerdict> => {
      try {
        const ctxResp = await ctx.session.context({ sessionID: childID })
        const msgs = Array.isArray(ctxResp)
          ? ctxResp
          : Array.isArray((ctxResp as any)?.data)
            ? ((ctxResp as any).data as any[])
            : []
        for (let i = msgs.length - 1; i >= 0; i--) {
          const role = msgs[i]?.type ?? msgs[i]?.role ?? msgs[i]?.message?.role
          if (role === "assistant") {
            return extractReviewVerdict(extractAssistantText(msgs[i]))
          }
        }
        return "UNKNOWN"
      } catch {
        return "UNKNOWN"
      }
    }

    const markReviewRunTerminal = async (
      audit: CoderAudit,
      run: ReviewRunRecord,
      status: "completed" | "failed" | "cancelled",
    ): Promise<void> => {
      if (run.status !== "running") return
      run.status = status
      run.completedAt = Date.now()
      if (status === "completed") {
        run.verdict = await resolveReviewVerdictForChild(run.childSessionID)
      }
      // Bump audit seq so Model A's next tool completion re-delivers the updated evidence.
      audit.seq += 1
    }

    const finalizeCoderReviewRun = async (
      childID: string,
      status: "completed" | "failed" | "cancelled",
    ): Promise<void> => {
      const parentCoderID = reviewParentCoderByChild.get(childID)
      if (!parentCoderID) return
      const parentAudit = coderAudits.get(parentCoderID)
      const run = parentAudit?.freshReviewRuns.get(childID)
      if (!parentAudit || !run) return
      // Later terminal success events retry verdict resolution when the first attempt saw no
      // final assistant text yet (e.g. `session.idle` preceding `session.execution.succeeded`).
      if (status === "completed" && run.status === "completed" && run.verdict === "UNKNOWN") {
        const verdict = await resolveReviewVerdictForChild(childID)
        if (verdict !== "UNKNOWN") {
          run.verdict = verdict
          parentAudit.seq += 1
        }
        return
      }
      await markReviewRunTerminal(parentAudit, run, status)
    }

    /**
     * Collect Objective Coder Audits for coders of `rootSessionID` that have FINISHED and whose latest
     * activity Model A has not seen yet. Scanned at delivery time (not queued from completion events),
     * so it does not depend on event ordering and never delivers the same audit twice.
     */
    const collectUndeliveredAudits = async (rootSessionID: string): Promise<string[]> => {
      const blocks: string[] = []
      const pollNow = Date.now()
      for (const [childID, audit] of coderAudits.entries()) {
        if (audit.parentSessionID !== rootSessionID) continue
        // Lazily resolve any still-running `coder-review` children (fallback for missed terminal events).
        for (const run of audit.freshReviewRuns.values()) {
          if (run.status !== "running") continue
          const reviewPollKey = `review:${run.childSessionID}`
          if (pollNow - (lastAuditPollAt.get(reviewPollKey) ?? 0) < 3000) continue
          lastAuditPollAt.set(reviewPollKey, pollNow)
          try {
            const sResp = await ctx.session.get({ sessionID: run.childSessionID })
            const info = ((sResp as any)?.data ?? sResp) as any
            const doneRes = isSessionDoneFromInfo(info)
            if (doneRes.done) {
              const outcome = doneRes.outcome ?? "idle"
              const status: "completed" | "failed" | "cancelled" =
                outcome === "interrupted" || outcome === "cancelled"
                  ? "cancelled"
                  : outcome === "failed" || outcome === "error"
                    ? "failed"
                    : "completed"
              await markReviewRunTerminal(audit, run, status)
            }
          } catch {
            // Keep running for retry.
          }
        }
        if (audit.seq === 0 || audit.deliveredSeq === audit.seq) continue
        const live = liveStates.get(childID)
        let done = !live || live.status !== "running"
        if (!done) {
          // The completion event may not have been processed yet: ask the host directly,
          // at most once per 3s per child (terminal events flip live.status immediately).
          if (pollNow - (lastAuditPollAt.get(childID) ?? 0) < 3000) continue
          lastAuditPollAt.set(childID, pollNow)
          try {
            const sResp = await ctx.session.get({ sessionID: childID })
            const info = ((sResp as any)?.data ?? sResp) as any
            done = isSessionDoneFromInfo(info).done
          } catch {
            done = false
          }
        }
        if (!done) continue
        audit.deliveredSeq = audit.seq
        const lines = await auditLinesFor(childID)
        if (lines.length > 0) blocks.push(lines.join("\n"))
      }
      if (blocks.length > 0) blocks.push(buildPostCoderReviewNudge(config.language))
      if (blocks.length > 0) {
        const watermarkNudge = await maybeBuildContextWatermarkNudge(rootSessionID)
        if (watermarkNudge) blocks.push(watermarkNudge)
      }
      return blocks
    }

    const getOrInitCoderAudit = async (coderSessionID: string): Promise<CoderAudit> => {
      const existing = coderAudits.get(coderSessionID)
      if (existing) return existing

      let parentSessionID: string | undefined
      let parentSnapshot: PlanSnapshot | undefined
      try {
        const meta = await resolveSessionMeta(coderSessionID)
        parentSessionID = meta.parentID
        if (parentSessionID) {
          const parentState = await getSessionState(parentSessionID)
          if (parentState.planSnapshot) {
            parentSnapshot = parentState.planSnapshot
          } else if (parentState.planPath) {
            parentSnapshot = readPlanSnapshot(parentState.planPath, statPathForWorkdir(ctx.location.directory))
          }
          latestCoderByParent.set(parentSessionID, coderSessionID)
        }
      } catch {
        // Fallback.
      }

      const audit: CoderAudit = {
        parentSessionID,
        planPath: parentSnapshot?.planPath,
        planVersion: parentSnapshot?.version,
        planParseStatus: parentSnapshot?.parseStatus,
        allowedFiles: parentSnapshot ? [...parentSnapshot.allowedFiles] : [],
        readFiles: new Set(),
        editedFiles: new Set(),
        blockedEdits: [],
        lazyHits: 0,
        startedAt: Date.now(),
        turns: new Set(),
        toolCalls: 0,
        seq: 0,
        lastEditSeq: 0,
        lastVerifySeq: 0,
        lastVerifyStatus: "none",
        lastVerifyExitCode: undefined,
        lastDiffSeq: 0,
        freshReviewsTotal: 0,
        freshReviewDispatchesThisRound: 0,
        pendingFreshReviewSlots: 0,
        freshReviewRuns: new Map(),
        selfReflectionNudgesThisRound: 0,
        verifyCommands: [],
        planVerifyCommands: parentSnapshot ? [...parentSnapshot.verifyCommands] : [],
        planVerifyObserved: new Map(),
        extraVerifyByCmd: new Map(),
        inFlightShellEditSeqs: new Map(),
        staleVerifyDrops: 0,
        stageBNudgedEditSeq: -1,
        deliveredSeq: -1,
        isParallelWave: false,
        waveRound: 0,
        totalToolWallMs: 0,
        activeToolCount: 0,
        activeToolIntervalStart: 0,
        slowTools: [],
        activeToolStartedAt: new Map(),
      }
      coderAudits.set(coderSessionID, audit)
      return audit
    }

    const isCoderSession = async (sessionID: string): Promise<boolean> => {
      if (coderAudits.has(sessionID)) return true
      const meta = await resolveSessionMeta(sessionID)
      return meta.agent === CODER_AGENT_ID
    }

    const formatAuditSummary = (
      childID: string,
      audit: CoderAudit,
      freshCoderReviewEnabled: boolean,
      autoSaveDocsEnabled: boolean,
    ): string[] => {
      const workdir = ctx.location.directory
      const editedDisplay = Array.from(audit.editedFiles).map((p) => displayPath(p, workdir))
      const hasEdits = audit.lastEditSeq > 0
      const verifySummary = summarizeVerificationState({
        lastEditSeq: audit.lastEditSeq,
        lastVerifySeq: audit.lastVerifySeq,
        lastVerifyStatus: audit.lastVerifyStatus,
        planVerifyCommands: audit.planVerifyCommands,
        planVerifyObserved: audit.planVerifyObserved,
        extraVerifyByCmd: audit.extraVerifyByCmd,
      })
      const reviewSummary = summarizeFreshCoderReviews({
        enabled: freshCoderReviewEnabled,
        lastEditSeq: audit.lastEditSeq,
        runs: audit.freshReviewRuns.values(),
      })
      const diffCheckedAfterLastEdit = audit.lastDiffSeq > 0 && audit.lastDiffSeq >= audit.lastEditSeq
      const recentCmds = audit.verifyCommands
        .slice(-3)
        .map((c) =>
          c.status === "passed"
            ? `PASS: ${c.cmd}`
            : c.status === "failed"
              ? `FAIL(exit=${c.exitCode ?? "?"}): ${c.cmd}`
              : `UNKNOWN(no exit code): ${c.cmd}`,
        )
        .join(" | ")

      let verifyStatus: string
      switch (verifySummary.status) {
        case "none":
          verifyStatus = hasEdits
            ? "NOT RUN — WARNING: no recognized build/test/lint command ran after the last edit; verify independently!"
            : "NOT RUN (no edits yet)"
          break
        case "failed":
          verifyStatus = `FAILED — WARNING: at least one post-edit verification command FAILED! (${recentCmds})`
          break
        case "unknown":
          verifyStatus = `UNKNOWN — exit code was not reported or was masked by a pipe (e.g. \`| tail\`); treat as unverified and re-run yourself. (${recentCmds})`
          break
        case "incomplete":
          verifyStatus = `INCOMPLETE — plan Section 7 command(s) not run after last edit: ${verifySummary.missingPlanCommands.join(" ; ")} (${recentCmds})`
          break
        default:
          verifyStatus = `PASSED (${recentCmds})`
      }

      const elapsedMs = Math.max(0, Date.now() - audit.startedAt)
      const turnCount = audit.turns.size
      const avgTools = turnCount > 0 ? (audit.toolCalls / turnCount).toFixed(1) : "0.0"
      const lines = [
        `[ab-mode Objective Coder Audit for ${childID}]`,
        `- Execution telemetry: ${formatDurationMs(elapsedMs)}, ${turnCount} LLM turns, ${audit.toolCalls} tool calls (avg ${avgTools} tools/turn)`,
      ]
      const slowToolsLine = formatSlowToolsAuditLine({
        elapsedMs,
        totalToolWallMs: audit.totalToolWallMs,
        slowTools: audit.slowTools,
      })
      if (slowToolsLine) lines.push(slowToolsLine)
      lines.push(
        `- Files edited by Coder (${editedDisplay.length}): ${editedDisplay.join(", ") || "(none)"}`,
        `- Post-edit build/test/lint run: ${verifyStatus}`,
      )
      if (audit.planVerifyCommands.length > 0) {
        const failedText = verifySummary.failedPlanCommands
          .map((c) => `${c.cmd} (${c.status.toUpperCase()})`)
          .join(" ; ")
        lines.push(
          verifySummary.missingPlanCommands.length === 0 &&
            verifySummary.failedPlanCommands.length === 0
            ? `- Plan Section 7 commands after last edit: ALL ${audit.planVerifyCommands.length} ran & passed`
            : `- Plan Section 7 commands after last edit: ${
                verifySummary.missingPlanCommands.length
                  ? `NOT RUN: ${verifySummary.missingPlanCommands.join(" ; ")}`
                  : ""
              }${
                verifySummary.missingPlanCommands.length && failedText ? " | " : ""
              }${failedText ? `NOT PASSED: ${failedText}` : ""}`,
        )
      }
      if (verifySummary.failedExtraCommands.length > 0) {
        lines.push(
          `- Extra verification commands not passed: ${verifySummary.failedExtraCommands
            .map((c) => `${c.cmd} (${c.status.toUpperCase()})`)
            .join(" ; ")}`,
        )
      }
      if (audit.staleVerifyDrops > 0) {
        lines.push(
          `- Stale verification results dropped (started before a newer edit): ${audit.staleVerifyDrops}`,
        )
      }
      lines.push(
        `- Post-edit git diff/status check: ${diffCheckedAfterLastEdit ? "YES" : "NO"}`,
        `- Fresh zero-context \`${CODER_REVIEW_AGENT_ID}\` blind-review run: ${reviewSummary.summaryLine}`,
      )
      if (audit.blockedEdits.length > 0) {
        lines.push(`- Out-of-scope edits blocked by Scope Guard: ${audit.blockedEdits.join(", ")}`)
      }
      if (audit.lazyHits > 0) {
        lines.push(
          `- Anti-Lazy Guard warnings triggered: ${audit.lazyHits} (double-check diff for incomplete placeholders)`,
        )
      }
      if (autoSaveDocsEnabled && audit.planPath) {
        lines.push(
          `- Plan doc to supplement after review: ${displayPath(audit.planPath, workdir)} (append \`## Post-Review Supplement & Final Outcome\` via \`edit\` when review concludes)`,
        )
      }
      lines.push(
        `- Git closure reminder (Model A has no git write permission): on PASS, FIRST append \`## Post-Review Supplement & Final Outcome\` via \`edit\` when \`autoSaveDocs\` is on; THEN if uncommitted/unpushed/unmerged changes remain and rounds remain > 0, dispatch \`${CODER_AGENT_ID}\` for Git closure ONLY (commit + push; personal repos merge back to the default branch and push, company repos push and open a PR); if 0 rounds remain, report \`git status -sb\` and tell the user to reply "继续" or switch to Build instead of triggering a denied dispatch. Always end the final reply with 1 verified line from \`git status -sb\`.`,
      )
      return lines
    }

    const auditLinesFor = async (childID: string): Promise<string[]> => {
      const audit = coderAudits.get(childID)
      if (!audit) return []
      let fresh = config.freshCoderReview
      let autoSaveDocs = config.autoSaveDocs
      if (audit.parentSessionID) {
        try {
          const eff = getEffectiveConfig(await getSessionState(audit.parentSessionID))
          fresh = eff.freshCoderReview
          autoSaveDocs = eff.autoSaveDocs
        } catch {
          // Keep global default.
        }
      }
      return formatAuditSummary(childID, audit, fresh, autoSaveDocs)
    }

    /** Settle coder tool timing (single-tool duration + deduplicated active-concurrency wall time). */
    const settleCoderToolTiming = (sid: string, toolName: string, input: any): void => {
      const audit = coderAudits.get(sid)
      if (!audit) return
      const now = Date.now()
      const key = toolTimerKey(toolName, input)
      const queue = audit.activeToolStartedAt.get(key)
      if (queue && queue.length > 0) {
        const startedAt = queue.shift()!
        if (queue.length === 0) audit.activeToolStartedAt.delete(key)
        const durationMs = Math.max(0, now - startedAt)
        audit.slowTools = recordSlowToolRun(audit.slowTools, {
          tool: toolName,
          label: formatToolAction(toolName, input, ctx.location.directory).slice(0, 96),
          durationMs,
        })
      }
      if (audit.activeToolCount > 0) audit.activeToolCount -= 1
      if (audit.activeToolCount === 0 && audit.activeToolIntervalStart > 0) {
        audit.totalToolWallMs += Math.max(0, now - audit.activeToolIntervalStart)
        audit.activeToolIntervalStart = 0
      }
    }

    const syncSessionInstruction = async (
      sessionID: string,
      state: ABSessionState,
    ): Promise<void> => {
      const eff = getEffectiveConfig(state)
      // Settings only. No round counter/budget (round budget/counter come from the latest dispatch /
      // prompt / ab_update_config note) so adding/resetting rounds never rewrites this cached entry.
      const value = {
        mode: "ab-mode",
        effort: eff.effort,
        modelA: eff.modelAEff,
        modelB: eff.modelBEff,
        exploreModel: eff.exploreModelEff || "inherit",
        planReviewMode: eff.planReviewMode,
        planReviewers: eff.planReviewers,
        planReviewArchModel: eff.planReviewArchModelEff,
        planReviewImplModel: eff.planReviewImplModelEff,
        strictScope: eff.strictScope,
        freshCoderReview: eff.freshCoderReview,
        autoWatchdog: eff.autoWatchdog,
        autoSaveDocs: eff.autoSaveDocs,
        reviewMode: eff.reviewMode,
        planApproval: eff.planApproval,
      }
      let serialized: string
      try {
        serialized = JSON.stringify(value)
      } catch {
        return
      }
      if (syncedInstructionHashBySession.get(sessionID) === serialized) return
      try {
        await ctx.session.instructions.entry.put({
          sessionID,
          key: INSTRUCTION_ENTRY_KEY,
          value,
        })
        // Record fingerprint ONLY after the host write resolves.
        syncedInstructionHashBySession.set(sessionID, serialized)
        if (syncedInstructionHashBySession.size > 500) {
          const first = syncedInstructionHashBySession.keys().next().value
          if (first && first !== sessionID) syncedInstructionHashBySession.delete(first)
        }
      } catch {
        // Non-fatal: clear any stale fingerprint so a later call retries this payload.
        syncedInstructionHashBySession.delete(sessionID)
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
      await reloadAgentsIfNeeded()
    }

    try {
      watcher = fs.watch(CONFIG_DIR, (_eventType, filename) => {
        if (selfWriting) return
        if (filename && filename !== "ab-mode.json") return
        if (watchTimer) clearTimeout(watchTimer)
        watchTimer = setTimeout(() => {
          const reloaded = readConfigFile()
          if (!reloaded) return
          try {
            configFileMtimeMs = fs.statSync(CONFIG_FILE).mtimeMs
          } catch {
            // Ignore.
          }
          if (JSON.stringify(reloaded) !== JSON.stringify(config)) {
            config = reloaded
            void ctx.storage.set("config", config as unknown as Record<string, unknown>).catch(() => {})
          }
          // Always compare against what the agents were actually built with.
          void reloadAgentsIfNeeded()
        }, 150)
      })
    } catch {
      // Watcher optional.
    }

    // 1. Register 7 agents: architect, investigator, plan-review-arch, plan-review-impl, architect-review, coder, coder-review
    await ctx.agent.transform((editor) => {
      const preset = EFFORT_PRESETS[config.effort]
      const modelARef = parseModelRef(withVariant(config.modelA, preset.modelAVariant))
      const modelBRef = parseModelRef(withVariant(config.modelB, preset.modelBVariant))
      const reviewARef = parseModelRef(withVariant(config.modelA, preset.reviewVariant))
      const reviewBRef = parseModelRef(withVariant(config.modelB, preset.reviewVariant))
      const planReviewArchSpec =
        config.planReviewModel && parseModelRef(config.planReviewModel)
          ? config.planReviewModel
          : config.modelA
      const planReviewArchRef = parseModelRef(
        withVariant(planReviewArchSpec, preset.reviewVariant),
      )

      // Context diet (rules are last-match-wins, so these go LAST in each list):
      //  - `skill: *` deny removes the 70+ skill catalogue from the agent's system prompt;
      //  - subagents never need Slack / Linear / Datadog / ... tools to plan-review, code or review, so
      //    every MCP tool is denied by `<server>_*`. `execute` itself stays allowed: denying it makes the
      //    host expose all MCP tools as separate direct tools (measured: coder input 15k -> 77k tokens).
      const skillDiet = [
        { action: "skill", resource: "*", effect: "deny" as const },
      ]
      const primarySkillDiet = [
        ...skillDiet,
        ...config.primarySkills.map((id) => ({ action: "skill", resource: id, effect: "allow" as const })),
      ]
      const subagentDiet = [
        ...skillDiet,
        ...mcpToolDenyRules(collectMcpServerNames(readOpencodeConfigs())),
        // A/B control tools belong to the primary agent only (a coder must not retune the session).
        { action: "ab_*", resource: "*", effect: "deny" as const },
      ]

      const primaryPermissions = [
        { action: "*", resource: "*", effect: "allow" as const },
        { action: "read", resource: "*.env.example", effect: "allow" as const },
        { action: "question", resource: "*", effect: "allow" as const },
        { action: "edit", resource: "*", effect: "deny" as const },
        { action: "edit", resource: `${DOCS_REL_DIR}/*`, effect: "allow" as const },
        { action: "edit", resource: `${DOCS_REL_DIR}/**`, effect: "allow" as const },
        { action: "edit", resource: `**/${DOCS_REL_DIR}/**`, effect: "allow" as const },
        { action: "edit", resource: `${PLAN_DIR}/*`, effect: "allow" as const },
        { action: "edit", resource: `${PLAN_DIR}/**`, effect: "allow" as const },
        { action: "edit", resource: ".opencode/plans/*", effect: "allow" as const },
        { action: "edit", resource: ".opencode/plans/**", effect: "allow" as const },
        { action: "edit", resource: "**/.opencode/plans/**", effect: "allow" as const },
        { action: "subagent", resource: "*", effect: "deny" as const },
        { action: "subagent", resource: "explore", effect: "allow" as const },
        { action: "subagent", resource: PLAN_REVIEW_ARCH_AGENT_ID, effect: "allow" as const },
        { action: "subagent", resource: PLAN_REVIEW_IMPL_AGENT_ID, effect: "allow" as const },
        { action: "subagent", resource: CODER_AGENT_ID, effect: "allow" as const },
        { action: "subagent", resource: CODER_REVIEW_AGENT_ID, effect: "allow" as const },
        { action: "subagent", resource: ARCHITECT_REVIEW_AGENT_ID, effect: "allow" as const },
        ...primarySkillDiet,
      ]

      editor.update(ARCHITECT_AGENT_ID, (agent) => {
        agent.name = "Architect"
        agent.description = "A/B Mode Feature Architect (Model A). Brainstorms, designs architecture, writes execution plans, runs blind plan review & code review; delegates all coding to the 'coder' subagent (Model B)."
        agent.mode = "primary"
        agent.hidden = false
        agent.color = "#7C6AF5"
        if (modelARef) agent.model = modelARef
        agent.instructions = buildArchitectInstructions(config.language)
        agent.permissions = primaryPermissions
      })

      editor.update(INVESTIGATOR_AGENT_ID, (agent) => {
        agent.name = "Investigator"
        agent.description = "A/B Mode Crash & Bug Investigator (Model A). Evidence-based root-cause forensics, hypothesis elimination, surgical fix planning, blind root-cause falsification & skeptical re-verification of 'coder' (Model B) fixes."
        agent.mode = "primary"
        agent.hidden = false
        agent.color = "#F97316"
        if (modelARef) agent.model = modelARef
        agent.instructions = buildInvestigatorInstructions(config.language)
        agent.permissions = primaryPermissions
      })

      editor.update(PLAN_REVIEW_ARCH_AGENT_ID, (agent) => {
        agent.name = "Plan Reviewer (Arch)"
        agent.description = "Fresh zero-context read-only Plan Reviewer (Model A, or Model C when configured). Fact-checks the plan against the repo, catches blind spots & enforces anti-scope-creep before human review."
        agent.mode = "subagent"
        agent.hidden = false
        agent.color = "#F59E0B"
        if (planReviewArchRef) agent.model = planReviewArchRef
        agent.instructions = buildPlanReviewArchInstructions()
        agent.permissions = [
          { action: "*", resource: "*", effect: "allow" },
          { action: "read", resource: "*.env.example", effect: "allow" },
          { action: "edit", resource: "*", effect: "deny" },
          { action: "question", resource: "*", effect: "deny" },
          { action: "subagent", resource: "*", effect: "deny" },
          ...subagentDiet,
        ]
      })

      editor.update(PLAN_REVIEW_IMPL_AGENT_ID, (agent) => {
        agent.name = "Plan Reviewer (Impl)"
        agent.description = "Fresh zero-context read-only Implementability Plan Reviewer (Model B). Verifies Allowed Files, contracts, repo symbols & testability before human review."
        agent.mode = "subagent"
        agent.hidden = false
        agent.color = "#06B6D4"
        if (reviewBRef) agent.model = reviewBRef
        agent.instructions = buildPlanReviewImplInstructions()
        agent.permissions = [
          { action: "*", resource: "*", effect: "allow" },
          { action: "read", resource: "*.env.example", effect: "allow" },
          { action: "edit", resource: "*", effect: "deny" },
          { action: "question", resource: "*", effect: "deny" },
          { action: "subagent", resource: "*", effect: "deny" },
          ...subagentDiet,
        ]
      })

      editor.update(ARCHITECT_REVIEW_AGENT_ID, (agent) => {
        agent.name = "Architect Reviewer"
        agent.description = "Fresh zero-context blind reviewer (Model A). Reviews Plan + git diff without prior conversation bias."
        agent.mode = "subagent"
        agent.hidden = false
        agent.color = "#A78BFA"
        if (reviewARef) agent.model = reviewARef
        agent.instructions = buildArchitectReviewInstructions()
        agent.permissions = [
          { action: "*", resource: "*", effect: "allow" },
          { action: "read", resource: "*.env.example", effect: "allow" },
          { action: "edit", resource: "*", effect: "deny" },
          { action: "question", resource: "*", effect: "deny" },
          { action: "subagent", resource: "*", effect: "deny" },
          ...subagentDiet,
        ]
      })

      editor.update(CODER_AGENT_ID, (agent) => {
        agent.name = "Coder"
        agent.description = "A/B Mode Coder subagent (Model B). Full-capability coding agent executing the Architect's plan (supports parallel multi-coder workstreams)."
        agent.mode = "subagent"
        agent.hidden = false
        agent.color = "#22C55E"
        if (modelBRef) agent.model = modelBRef
        agent.instructions = buildCoderInstructions()
        agent.permissions = [
          { action: "*", resource: "*", effect: "allow" },
          { action: "read", resource: "*.env.example", effect: "allow" },
          { action: "question", resource: "*", effect: "deny" },
          { action: "subagent", resource: "*", effect: "deny" },
          { action: "subagent", resource: "explore", effect: "allow" },
          // Always allow at static agent level; per-session `freshCoderReview` is enforced live in permission.evaluate
          { action: "subagent", resource: CODER_REVIEW_AGENT_ID, effect: "allow" },
          ...subagentDiet,
        ]
      })

      editor.update(CODER_REVIEW_AGENT_ID, (agent) => {
        agent.name = "Coder Reviewer"
        agent.description = "Fresh zero-context blind self-reviewer (Model B). Catches low-level bugs and plan misses before handing back to the Architect."
        agent.mode = "subagent"
        agent.hidden = false
        agent.color = "#10B981"
        if (reviewBRef) agent.model = reviewBRef
        agent.instructions = buildCoderReviewInstructions()
        agent.permissions = [
          { action: "*", resource: "*", effect: "allow" },
          { action: "read", resource: "*.env.example", effect: "allow" },
          { action: "edit", resource: "*", effect: "deny" },
          { action: "question", resource: "*", effect: "deny" },
          { action: "subagent", resource: "*", effect: "deny" },
          ...subagentDiet,
        ]
      })
    })

    // 1.5 Register Architect-only subagent inspection & self-healing tools
    const inspectSubagentSummary = async (targetSessionID: string): Promise<string> => {
      const lines: string[] = [`### Subagent Diagnostic: ${targetSessionID}`]
      try {
        const sResp = await ctx.session.get({ sessionID: targetSessionID })
        const info = ((sResp as any)?.data ?? sResp) as any
        const doneInfo = isSessionDoneFromInfo(info)
        lines.push(
          `- Agent: ${info?.agent ?? "(unknown)"} | Model: ${
            info?.model ? `${info.model.providerID}/${info.model.id}` : "(unknown)"
          }`,
          `- Session State: ${doneInfo.done ? `IDLE (outcome=${doneInfo.outcome ?? "none"})` : "RUNNING"}`,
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
          const summary = await inspectSubagentSummary(targetID)
          const auditLines = await auditLinesFor(targetID)
          if (auditLines.length > 0) {
            // Delivered here -> don't append the same audit again to the next tool result.
            const a = coderAudits.get(targetID)
            if (a) a.deliveredSeq = a.seq
          }
          return {
            content: auditLines.length > 0 ? `${summary}\n\n${auditLines.join("\n")}` : summary,
          }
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

      editor.add({
        name: "ab_update_config",
        description:
          "Apply real-time, SESSION-ONLY A/B mode configuration overrides requested by the user in chat. Takes effect immediately for the current session ONLY — NEVER modifies global ab-mode.json or other sessions. Supports effort (low/medium/high), role (architect/investigator), Model C (planReviewModel -> C+B or '' -> A+B), planReviewMode (auto/always/off), modelA, modelB, exploreModel ('' -> Model B default, 'inherit'/'modelA' -> Model A, or provider/model[#variant]), planApproval, reviewMode, strictScope, freshCoderReview, autoWatchdog, autoSaveDocs, and round budget.",
        options: { codemode: false },
        input: {
          type: "object",
          properties: {
            listModels: {
              type: "boolean",
              description:
                "Set true to list available configured models (useful when user asks to use Model C without naming a specific model).",
            },
            effort: {
              type: "string",
              enum: ["low", "medium", "high"],
              description:
                "Session-only verification intensity preset: 'low' (fast track, no blind reviews), 'medium' (fast everyday default, Coder stays medium accuracy, no coder-review), or 'high' (full blind reviews for major designs / high-risk changes).",
            },
            role: {
              type: "string",
              enum: ["architect", "investigator"],
              description:
                "Session-only switch of Model A's specialized prompt role: 'architect' (Feature/Architecture Planning) or 'investigator' (Crash/Bug Root-Cause Forensics & Fix Verification).",
            },
            planReviewModel: {
              type: "string",
              description:
                "Session-only Model C for blind plan review (switches reviewers to C+B). Accepts full 'provider/model' or fuzzy short name (e.g. 'kimi-k3.1-pro', 'glm-5.3'). Pass '' or 'none' or 'default' to clear Model C and restore default A+B for this session.",
            },
            planReviewMode: {
              type: "string",
              enum: ["auto", "always", "off"],
              description:
                "Session-only blind plan review mode: 'auto' (skip routine tasks < 150 effective code lines without cross-module/contract risk), 'always', or 'off'.",
            },
            modelA: {
              type: "string",
              description: "Session-only override for Model A (Architect & Architect Reviewer). Accepts full or short name.",
            },
            modelB: {
              type: "string",
              description: "Session-only override for Model B (Coder, Coder Reviewer & Plan Impl Reviewer). Accepts full or short name.",
            },
            exploreModel: {
              type: "string",
              description:
                "Session-only model for A/B-spawned `explore` subagents: '' (or 'modelB'/'default') = Model B with effort explore variant (default), 'inherit'/'modelA' = keep Model A / host explore model, or a custom 'provider/model[#variant]'.",
            },
            planApproval: {
              type: "string",
              enum: ["auto", "first-only", "confirm"],
              description: "Session-only plan approval policy: 'auto', 'first-only', or 'confirm'.",
            },
            reviewMode: {
              type: "string",
              enum: ["hybrid", "stateful", "fresh"],
              description: "Session-only code review mode for Model A: 'hybrid', 'stateful', or 'fresh'.",
            },
            strictScope: {
              type: "boolean",
              description: "Session-only toggle to hard-lock Coder edits to plan Section 3 Allowed Files.",
            },
            freshCoderReview: {
              type: "boolean",
              description: "Session-only toggle for Model B fresh blind self-review.",
            },
            autoWatchdog: {
              type: "boolean",
              description: "Session-only toggle for automatic Watchdog subagent monitoring.",
            },
            autoSaveDocs: {
              type: "boolean",
              description:
                "Session-only toggle for auto-saving project Q&A/issue docs, A/B plans & post-review plan supplements under .opencode/docs/.",
            },
            maxRounds: {
              type: "number",
              description: "Session-only max autonomous rounds (1-20).",
            },
            addRounds: {
              type: "number",
              description: "Add N rounds to current session budget.",
            },
            resetRounds: {
              type: "boolean",
              description: "Reset current session roundsUsed to 0.",
            },
          },
          additionalProperties: false,
        },
        execute: async (input: any, toolCtx: any) => {
          refreshConfigFromDisk()
          const sessionID = typeof toolCtx?.sessionID === "string" ? toolCtx.sessionID : ""
          const catalog = readOpenCodeModelCatalog([
            config.modelA,
            config.modelB,
            config.exploreModel,
            config.planReviewModel,
          ])

          if (input?.listModels === true) {
            const state = sessionID ? await getSessionState(sessionID) : undefined
            const eff = state ? getEffectiveConfig(state) : undefined
            return {
              content: [
                `Available configured models (${catalog.length}):`,
                ...catalog.map((m) => `- ${m}`),
                "",
                eff
                  ? `Current active session: Model A=${eff.modelA}, Model B=${eff.modelB}, Explore=${
                      eff.exploreModelEff || "(inherit)"
                    }, Plan Review=${eff.planReviewMode} (${eff.planReviewers}${
                      eff.planReviewModel ? `: ${eff.planReviewModel}` : ""
                    })`
                  : `Global defaults: Model A=${config.modelA}, Model B=${config.modelB}, Explore=${
                      config.exploreModel || "(Model B)"
                    }, Model C=${config.planReviewModel || "(none, default A+B)"}`,
              ].join("\n"),
            }
          }

          if (!sessionID) {
            return { content: "Cannot update session config: missing sessionID in tool context." }
          }

          const state = await getSessionState(sessionID)
          const applied: string[] = []
          const errors: string[] = []

          const resolveAndApplyModel = (
            rawVal: unknown,
            label: string,
            allowEmpty: boolean,
            onValue: (val: string) => void,
          ) => {
            if (typeof rawVal !== "string") return
            const res = resolveModelInput(rawVal, catalog)
            if (res.cleared) {
              if (allowEmpty) {
                onValue("")
              } else {
                errors.push(`${label} cannot be empty.`)
              }
              return
            }
            if (res.error || !res.resolved) {
              errors.push(
                `${label}: ${res.error ?? "invalid model"}${
                  res.candidates?.length ? ` Candidates: ${res.candidates.join(", ")}` : ""
                }`,
              )
              return
            }
            onValue(res.resolved)
          }

          const effInput = parseEffort(input?.effort)
          if (effInput) {
            state.effortOverride = effInput
            // Reset fine-grained verification overrides when switching effort unless explicitly passed in the same call
            if (input?.planReviewMode === undefined) state.planReviewModeOverride = undefined
            if (input?.freshCoderReview === undefined) state.freshCoderReviewOverride = undefined
            if (input?.reviewMode === undefined) state.reviewModeOverride = undefined
            applied.push(`effort=${effInput}`)
          }

          resolveAndApplyModel(input?.modelA, "modelA", false, (val) => {
            state.modelAOverride = val
            applied.push(`modelA=${val}`)
          })

          resolveAndApplyModel(input?.modelB, "modelB", false, (val) => {
            state.modelBOverride = val
            applied.push(`modelB=${val}`)
          })

          if (typeof input?.exploreModel === "string") {
            const rawExplore = input.exploreModel.trim()
            let parsedExplore = parseExploreModelSpec(rawExplore)
            const lowerExplore = rawExplore.toLowerCase()
            if (
              rawExplore &&
              !parsedExplore &&
              lowerExplore !== "modelb" &&
              lowerExplore !== "default" &&
              lowerExplore !== "none"
            ) {
              const resolvedExplore = resolveModelInput(rawExplore, catalog)
              if (resolvedExplore.resolved) parsedExplore = resolvedExplore.resolved
            }
            if (lowerExplore === "modelb" || lowerExplore === "default" || lowerExplore === "none") {
              parsedExplore = ""
            }
            if (
              rawExplore === "" ||
              lowerExplore === "modelb" ||
              lowerExplore === "default" ||
              lowerExplore === "none" ||
              parsedExplore !== ""
            ) {
              state.exploreModelOverride = parsedExplore
              applied.push(
                `exploreModel=${
                  parsedExplore === "inherit"
                    ? "inherit (Model A)"
                    : parsedExplore || "Model B (default)"
                }`,
              )
            } else {
              errors.push(
                `exploreModel: invalid "${input.exploreModel}" (use "", "inherit"/"modelA", or provider/model[#variant]).`,
              )
            }
          }

          resolveAndApplyModel(input?.planReviewModel, "planReviewModel (Model C)", true, (val) => {
            state.planReviewModelOverride = val
            applied.push(val ? `Model C=${val} (C+B)` : "Model C=off (restored default A+B)")
          })

          const prm = parsePlanReviewMode(input?.planReviewMode)
          if (prm) {
            state.planReviewModeOverride = prm
            applied.push(`planReviewMode=${prm}`)
          }

          const pa = parsePlanApproval(input?.planApproval)
          if (pa) {
            state.planApprovalOverride = pa
            applied.push(`planApproval=${pa}`)
          }

          const rm = parseReviewMode(input?.reviewMode)
          if (rm) {
            state.reviewModeOverride = rm
            applied.push(`reviewMode=${rm}`)
          }

          if (typeof input?.strictScope === "boolean") {
            state.strictScopeOverride = input.strictScope
            applied.push(`strictScope=${input.strictScope}`)
          }

          if (typeof input?.freshCoderReview === "boolean") {
            state.freshCoderReviewOverride = input.freshCoderReview
            applied.push(`freshCoderReview=${input.freshCoderReview}`)
          }

          if (typeof input?.autoWatchdog === "boolean") {
            state.autoWatchdogOverride = input.autoWatchdog
            applied.push(`autoWatchdog=${input.autoWatchdog}`)
          }

          if (typeof input?.autoSaveDocs === "boolean") {
            state.autoSaveDocsOverride = input.autoSaveDocs
            applied.push(`autoSaveDocs=${input.autoSaveDocs}`)
          }

          if (input?.resetRounds === true) {
            state.roundsUsed = 0
            state.lastWaveKey = undefined
            state.lastWaveAt = undefined
            applied.push("roundsUsed=0")
          }
          if (typeof input?.addRounds === "number" && input.addRounds > 0) {
            state.maxRounds = clampRounds(
              Math.max(state.maxRounds, state.roundsUsed) + Math.trunc(input.addRounds),
            )
            applied.push(`maxRounds=${state.maxRounds}`)
          }
          if (typeof input?.maxRounds === "number") {
            const clamped = clampRounds(input.maxRounds)
            state.maxRounds = clamped
            applied.push(`maxRounds=${clamped}`)
          }

          if (errors.length > 0 && applied.length === 0) {
            return {
              content: `Failed to apply session config update:\n- ${errors.join("\n- ")}`,
            }
          }

          // Strictly session-only: persist to session storage ONLY (NEVER write global ab-mode.json!)
          await saveSessionState(sessionID, state)
          await syncSessionInstruction(sessionID, state)

          // Live-switch current session role (architect <-> investigator) if requested
          if (input?.role === ARCHITECT_AGENT_ID || input?.role === INVESTIGATOR_AGENT_ID) {
            try {
              await ctx.session.switchAgent({ sessionID, agent: input.role })
              applied.push(`role=${input.role}`)
            } catch {
              // Non-fatal.
            }
          }

          // Live-switch current session model if Model A or effort changed
          const eff = getEffectiveConfig(state)
          if (typeof input?.modelA === "string" || effInput) {
            const ref = parseModelRef(eff.modelAEff) ?? parseModelRef(eff.modelA)
            if (ref) {
              try {
                await switchSessionModel(sessionID, ref)
              } catch {
                // Non-fatal.
              }
            }
          }

          const summaryLines = [
            `[ab-mode] Applied session-only live config (global config untouched): ${applied.join(", ") || "(no changes)"}`,
            ...(errors.length > 0 ? [`Warnings: ${errors.join(" | ")}`] : []),
            `Effective config for THIS session now:`,
            `- Effort: ${eff.effort} (reviewStepBudget=${eff.reviewStepBudget})`,
            `- Model A: ${eff.modelAEff}`,
            `- Model B: ${eff.modelBEff}`,
            `- Explore model: ${eff.exploreModelEff || "(inherit / host default explore model)"}`,
            `- Plan Review: mode=${eff.planReviewMode}, reviewers=${eff.planReviewers} (${eff.planReviewArchModelEff} + ${eff.planReviewImplModelEff})`,
            `- Plan Approval: ${eff.planApproval} | Code Review: ${eff.reviewMode}`,
            `- Rounds: ${state.roundsUsed}/${state.maxRounds} | strictScope=${eff.strictScope} | freshCoderReview=${eff.freshCoderReview} | autoWatchdog=${eff.autoWatchdog} | autoSaveDocs=${eff.autoSaveDocs}`,
          ]
          if (input?.resetRounds === true && !effInput && eff.effort === "high") {
            summaryLines.push(
              config.language === "en"
                ? "- Note: session effort is still `high`; for routine follow-up tasks you can lower it to `medium` via `ab_update_config({ effort: \"medium\" })`."
                : "- 提示：当前会话 effort 仍为 `high`；常规后续任务可通过 `ab_update_config({ effort: \"medium\" })` 降为 `medium`。",
            )
          }
          return { content: summaryLines.join("\n") }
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
        // Never touch subagent sessions (coder / reviewers): their prompts are written by Model A and
        // may legitimately contain phrases like "先讨论方案", which must not switch them into Architect.
        if (sessionInfo?.parentID) return
        const currentAgent = sessionInfo?.agent

        // (a) Already in Architect / Investigator mode -> explicit user round instructions take priority
        if (isPrimaryABAgent(currentAgent)) {
          const state = await getSessionState(sessionID)
          let changed = false

          // Only explicit round directives (they must mention 轮 / rounds) change the budget, so
          // ordinary requests like "把超时调到 30 秒" or "增加 3 次重试" never touch it.
          const directive = parseRoundDirective(text)
          if (directive?.kind === "reset") {
            state.roundsUsed = 0
            state.lastWaveKey = undefined
            state.lastWaveAt = undefined
            changed = true
          } else if (directive?.kind === "add") {
            state.maxRounds = clampRounds(Math.max(state.maxRounds, state.roundsUsed) + directive.n)
            changed = true
          } else if (directive?.kind === "set") {
            state.maxRounds = clampRounds(Math.max(directive.n, state.roundsUsed + 1))
            changed = true
          } else if (directive?.kind === "expand") {
            state.maxRounds = clampRounds(
              Math.max(state.maxRounds, state.roundsUsed) + Math.max(2, config.defaultRounds),
            )
            changed = true
          } else if (state.roundsUsed >= state.maxRounds && text && !USER_ACCEPT_STOP_RE.test(text)) {
            // User replied to continue after the autonomous cap paused: auto-grant fresh rounds.
            state.maxRounds = clampRounds(state.roundsUsed + Math.max(1, config.defaultRounds))
            changed = true
          }

          if (changed) {
            await saveSessionState(sessionID, state)
            await syncSessionInstruction(sessionID, state)
            // Appended to the NEW user message only (tail of the context) -> prompt cache stays valid.
            event.prompt.text = `${event.prompt.text}\n\n[ab-mode: User instruction updated round budget to ${state.roundsUsed}/${state.maxRounds} (remaining: ${Math.max(0, state.maxRounds - state.roundsUsed)}). Stay in A/B mode and proceed with dispatching '${CODER_AGENT_ID}' as needed.]`
          }
          return
        }

        // (b) Natural-language auto-trigger into Architect (planning) or Investigator (crash/bug forensics)
        if (!config.autoTrigger) return
        const triggeredAgent = matchAutoTriggerAgent(text)
        if (!triggeredAgent) return

        const state: ABSessionState = {
          maxRounds: config.defaultRounds,
          roundsUsed: 0,
          coderSessionID: undefined,
          updatedAt: Date.now(),
        }
        await saveSessionState(sessionID, state)

        await ctx.session.switchAgent({ sessionID, agent: triggeredAgent })
        const effAuto = getEffectiveConfig(state)
        const modelARef = parseModelRef(effAuto.modelAEff) ?? parseModelRef(effAuto.modelA)
        if (modelARef) {
          await switchSessionModel(sessionID, modelARef)
        }
        await syncSessionInstruction(sessionID, state)

        const roleTag =
          triggeredAgent === INVESTIGATOR_AGENT_ID
            ? "Investigator (Crash/Bug Forensics)"
            : "Architect (Feature Planning)"
        const phaseHint =
          triggeredAgent === INVESTIGATOR_AGENT_ID
            ? "Phase 1 (read-only forensics, evidence gathering & hypothesis elimination before drafting a surgical fix plan)"
            : "Phase 1 (brainstorm & clarify key decisions before drafting the plan)"
        event.prompt.text = `${event.prompt.text}\n\n[ab-mode auto-activated: Begin your reply with one brief blockquote line noting that A/B mode [${roleTag}, effort=${effAuto.effort}] was automatically activated (Model A: ${effAuto.modelAEff}, Model B: ${effAuto.modelBEff}, up to ${state.maxRounds} rounds, reviewMode: ${effAuto.reviewMode}, Tab to switch back to Build), then immediately address the user's request in ${phaseHint}.]`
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

        // Enforce live `freshCoderReview` toggle + cap excessive self-review loops (max 2 per round)
        if (
          event.agent === CODER_AGENT_ID &&
          event.action === "subagent" &&
          event.resources.includes(CODER_REVIEW_AGENT_ID)
        ) {
          const audit = await getOrInitCoderAudit(event.sessionID)
          const rootState = audit.parentSessionID
            ? await getSessionState(audit.parentSessionID)
            : undefined
          const effFresh = rootState
            ? getEffectiveConfig(rootState).freshCoderReview
            : config.freshCoderReview
          if (!effFresh) {
            event.effect = "deny"
            event.message =
              config.language === "en"
                ? `[ab-mode] Fresh \`${CODER_REVIEW_AGENT_ID}\` blind self-review is disabled for this session. Finish Stage A verification & self-reflection and report back to Architect.`
                : `[ab-mode] 本会话已关闭 ${CODER_REVIEW_AGENT_ID} 盲自审。请完成 Stage A 验证与自查后直接向 Architect 汇报。`
            return
          }
          if (
            audit.freshReviewDispatchesThisRound + audit.pendingFreshReviewSlots >=
            MAX_FRESH_CODER_REVIEWS_PER_ROUND
          ) {
            event.effect = "deny"
            event.message = `[ab-mode] 本轮已达到 ${CODER_REVIEW_AGENT_ID} 盲审上限（${MAX_FRESH_CODER_REVIEWS_PER_ROUND} 次）。请确认验证通过后直接向 Architect 汇报。`
            return
          }
          // Reserve a pending slot so parallel concurrent dispatches cannot bypass the per-round cap.
          audit.pendingFreshReviewSlots += 1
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

        if (event.agent === CODER_AGENT_ID && event.action === "edit") {
          const audit = await getOrInitCoderAudit(event.sessionID)
          const rootState = audit.parentSessionID
            ? await getSessionState(audit.parentSessionID)
            : undefined
          const effStrict = rootState
            ? getEffectiveConfig(rootState).strictScope
            : config.strictScope
          if (!effStrict) return
          if (audit.planParseStatus === "read_error") {
            event.effect = "deny"
            const planShown = audit.planPath ?? "(unknown plan path)"
            event.message =
              config.language === "en"
                ? `[ab-mode SCOPE GUARD] The active plan file is unreadable (${planShown}, parseStatus=read_error). Under strictScope, edits are denied until the plan file exists and can be parsed. Ask Architect to fix/recreate the plan file first.`
                : `[ab-mode SCOPE GUARD] 当前计划文件无法读取（${planShown}，parseStatus=read_error）。严格白名单模式下已拒绝写入：请先让 Architect 修复或重新生成可读的计划文件后再继续编码。`
            void upsertLiveActivity(event.sessionID, {
              event: {
                time: Date.now(),
                kind: "warn",
                label: `Scope Guard 拦截: 计划文件不可读 (${planShown})`,
              },
            })
            return
          }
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

        // Escalating Blind-Reviewer Hard Brake (BEFORE the read-only shell speed guards):
        // after real step budget + 2 distinct turns OR wall-clock timeout + 60s, hard-deny further
        // exploration tools. NEVER triggers on `fallbackTurns` (only on distinct messageIDs).
        if (
          event.agent &&
          READ_ONLY_REVIEW_AGENTS.has(event.agent) &&
          [
            "read",
            "grep",
            "glob",
            "shell",
            "bash",
            "webfetch",
            "websearch",
          ].includes(event.action)
        ) {
          let tracker = reviewerTrackers.get(event.sessionID)
          if (!tracker) {
            tracker = {
              turns: new Set(),
              fallbackTurns: 0,
              lastNudgedTurn: 0,
              startedAt: Date.now(),
            }
            reviewerTrackers.set(event.sessionID, tracker)
          }
          const reviewMsgID = event.source?.messageID
          if (typeof reviewMsgID === "string" && reviewMsgID) {
            tracker.turns.add(reviewMsgID)
          }
          const rootEffBrake = getEffectiveConfig(await getSessionState(permMeta.rootSessionID))
          const reviewBudgetBrake = MODEL_B_REVIEW_AGENTS.has(event.agent)
            ? rootEffBrake.reviewStepBudgetB
            : rootEffBrake.reviewStepBudget
          const elapsedBrake = Date.now() - tracker.startedAt
          const overTurns = tracker.turns.size >= reviewBudgetBrake + 2
          const overTime = elapsedBrake >= rootEffBrake.reviewTimeBudgetMs + 60_000
          if (overTurns || overTime) {
            event.effect = "deny"
            event.message =
              config.language === "en"
                ? `[ab-mode REVIEW HARD BRAKE] Blind review exceeded its hard limit (${
                    overTurns
                      ? `${tracker.turns.size} turns >= budget ${reviewBudgetBrake} + 2`
                      : `${formatDurationMs(elapsedBrake)} >= time limit + 60s`
                  }). Stop using tools and output your final structured Verdict now.`
                : `[ab-mode REVIEW HARD BRAKE] 盲审已超过硬性上限（${
                    overTurns
                      ? `${tracker.turns.size} 轮 >= 预算 ${reviewBudgetBrake} + 2`
                      : `${formatDurationMs(elapsedBrake)} >= 时限 + 60s`
                  }）。请立即停止使用工具，直接输出最终结构化 Verdict！`
            return
          }
        }

        if (event.action === "shell" && event.agent && READ_ONLY_REVIEW_AGENTS.has(event.agent)) {
          const writeCmd = event.resources.find((cmd) =>
            isWriteShellCommand(cmd, { allowedWriteRoots: TEMP_WRITE_ROOTS }),
          )
          if (writeCmd) {
            event.effect = "deny"
            event.message = `[ab-mode READ-ONLY GUARD] \`${event.agent}\` 是严格只读盲审 Agent，禁止执行会修改文件或 git 状态的 shell 命令：${writeCmd}`
            return
          }

          // Plan reviewers review a PLAN (no code written yet): build/test runs are pure latency.
          if (event.agent === PLAN_REVIEW_ARCH_AGENT_ID || event.agent === PLAN_REVIEW_IMPL_AGENT_ID) {
            const verifyCmd = event.resources.find((cmd) => isVerifyCommand(cmd))
            if (verifyCmd) {
              event.effect = "deny"
              event.message =
                config.language === "en"
                  ? `[ab-mode SPEED GUARD] Plan reviewers must not run builds/tests (${verifyCmd}). Check the plan statically against the code and emit your Verdict.`
                  : `[ab-mode SPEED GUARD] 方案盲审禁止运行构建/测试（${verifyCmd}）。请静态核对方案与代码后直接输出 Verdict。`
              return
            }
          }

          // Duplicate Full-Test Speed Guard: prevent blind reviewers from burning minutes re-running
          // full test/build suites that Coder's Objective Audit already verified as PASSED after the last edit.
          if (
            event.agent === CODER_REVIEW_AGENT_ID ||
            event.agent === ARCHITECT_REVIEW_AGENT_ID
          ) {
            const rootID = permMeta.rootSessionID
            const coderID =
              event.agent === CODER_REVIEW_AGENT_ID
                ? permMeta.parentID
                : latestCoderByParent.get(rootID)
            const cAudit = coderID ? coderAudits.get(coderID) : undefined
            if (cAudit) {
              const verifiedClean = isCoderVerifiedCleanForSpeedGuard({
                lastEditSeq: cAudit.lastEditSeq,
                lastVerifySeq: cAudit.lastVerifySeq,
                lastVerifyStatus: cAudit.lastVerifyStatus,
                planVerifyCommands: cAudit.planVerifyCommands,
                planVerifyObserved: cAudit.planVerifyObserved,
                extraVerifyByCmd: cAudit.extraVerifyByCmd,
                isParallelWave: cAudit.isParallelWave,
              })
              if (verifiedClean) {
                const verifyCmd = event.resources.find((cmd) =>
                  isVerifyCommand(cmd, cAudit.planVerifyCommands, {
                    workdir: (event as any)?.input?.workdir,
                    repoRoot: ctx.location.directory,
                  }),
                )
                if (verifyCmd) {
                  let block = event.agent === CODER_REVIEW_AGENT_ID
                  if (!block && event.agent === ARCHITECT_REVIEW_AGENT_ID) {
                    const rootEff = getEffectiveConfig(await getSessionState(rootID))
                    const rootMeta = await resolveSessionMeta(rootID)
                    if (rootEff.effort !== "high" && rootMeta.agent !== INVESTIGATOR_AGENT_ID) {
                      block = true
                    }
                  }
                  if (block) {
                    event.effect = "deny"
                    event.message =
                      config.language === "en"
                        ? `[ab-mode SPEED GUARD] Skipped duplicate verification command (${verifyCmd}): Coder already passed all post-edit verification commands (exit=0, confirmed by Objective Coder Audit). Focus on \`git diff\` & code logic and emit your Verdict now.`
                        : `[ab-mode SPEED GUARD] 已拦截重复验证命令（${verifyCmd}）：Objective Coder Audit 已确认 Coder 在最后一次编辑后全部验证命令通过（exit=0）。盲审只需专注审查 \`git diff\` 与代码逻辑，无需重跑测试，请直接输出 Verdict。`
                    return
                  }
                }
              }
            }
          }
          return
        }

        // Model A (architect / investigator) must not write source code through the shell: that both
        // breaks the A-plans / B-codes contract and burns the expensive model's tokens on coding.
        // Hard-deny (never "ask") so automation never stalls on a permission prompt; Model A gets an
        // actionable error and delegates to `coder`. Temp dirs and plan dirs stay allowed.
        if (event.action === "shell" && isPrimaryABAgent(event.agent) && event.effect !== "deny") {
          const writeCmd = event.resources.find((cmd) =>
            isWriteShellCommand(cmd, { allowedWriteRoots: PRIMARY_ALLOWED_WRITE_ROOTS }),
          )
          if (writeCmd) {
            event.effect = "deny"
            event.message =
              config.language === "en"
                ? `[ab-mode] Model A (${event.agent}) tried to run a shell command that modifies files / git / packages: ${writeCmd}\nIn A/B mode, source edits, git mutations and package installs must be delegated to the '${CODER_AGENT_ID}' subagent. Writes under /tmp, ${DOCS_REL_DIR}/ and plan dirs are allowed.`
                : `[ab-mode] Model A（${event.agent}）试图执行会修改文件 / git / 依赖的 shell 命令：${writeCmd}\nA/B 模式下源码改动、git 变更和依赖安装必须交给 '${CODER_AGENT_ID}'（Model B）子代理执行；写入 /tmp、${DOCS_REL_DIR}/ 与计划目录不受限。`
          }
          return
        }

        // Only `architect` may invoke ab_inspect_subagent / ab_interrupt_subagent / ab_update_config
        if (
          ARCHITECT_ONLY_TOOLS.has(event.action) &&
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
    //    MONITORING NOTE: live TUI updates are fire-and-forget (serialized per child) so they never add
    //    latency to the agent's tool call; only routing decisions that must land before execution are awaited.
    await ctx.tool.hook("execute.before", async (event: any) => {
      try {
        refreshConfigFromDisk()
        const sessionID: string | undefined = event?.sessionID ?? event?.context?.sessionID
        if (!sessionID) return
        const toolName = String(event?.tool ?? "")

        const meta = await resolveSessionMeta(sessionID)
        if (!isOwnedByThisLocation(meta)) return
        if (isPrimaryABAgent(meta.agent)) {
          const sbMsgID = event?.messageID ?? event?.context?.messageID
          if (typeof sbMsgID === "string" && sbMsgID) {
            const key = serialStartedKey(sessionID, sbMsgID)
            const started = (primarySerialBatchStartedByMsg.get(key) ?? 0) + 1
            primarySerialBatchStartedByMsg.set(key, started)
            if (primarySerialBatchStartedByMsg.size > 500) {
              const first = primarySerialBatchStartedByMsg.keys().next().value
              if (first && first !== key) primarySerialBatchStartedByMsg.delete(first)
            }
            const existingBatch = primarySerialBatchState.get(sessionID)
            if (existingBatch && existingBatch.currentMsgID === sbMsgID && started >= 2) {
              existingBatch.startedCount = Math.max(existingBatch.startedCount, started)
              existingBatch.currentMsgCandidate = false
            }
          }
        }
        if (meta.agent && TRACKED_SUBAGENTS.has(meta.agent)) {
          const actionLabel = formatToolAction(toolName, event?.input, ctx.location.directory)
          const timeoutMs =
            (toolName === "shell" || toolName === "bash") &&
            typeof event?.input?.timeout === "number" &&
            event.input.timeout > 0
              ? event.input.timeout
              : null
          if (toolName === "shell" || toolName === "bash") {
            const shellCmd = String(event?.input?.command ?? "").trim()
            if (shellCmd) {
              const prevCmd = activeShellCommands.get(sessionID)
              // Parallel shells in one session: keep an existing long-build command instead of
              // letting a short sibling shell overwrite (and later erase) it.
              if (!prevCmd || isLongBuildCommand(shellCmd) || !isLongBuildCommand(prevCmd)) {
                activeShellCommands.set(sessionID, shellCmd)
              }
              if (meta.agent === CODER_AGENT_ID) {
                // Launch-bound verification: record the `lastEditSeq` this shell started on (FIFO
                // per normalized command) so a late result from before a newer edit is dropped.
                const audit = await getOrInitCoderAudit(sessionID)
                const cmdKey = normalizeVerifySegment(shellCmd)
                if (cmdKey) {
                  const queue = audit.inFlightShellEditSeqs.get(cmdKey) ?? []
                  queue.push(audit.lastEditSeq)
                  if (queue.length > 16) queue.shift()
                  audit.inFlightShellEditSeqs.set(cmdKey, queue)
                }
              }
            }
          }
          void upsertLiveActivity(sessionID, {
            agent: meta.agent,
            status: "running",
            activeTool: toolName,
            activeToolTimeoutMs: timeoutMs,
            watchdogNotified: false,
            currentAction: actionLabel,
            event: { time: Date.now(), kind: "start", label: actionLabel },
          })
          if (meta.agent === CODER_AGENT_ID) {
            const timerAudit = await getOrInitCoderAudit(sessionID)
            const now = Date.now()
            const key = toolTimerKey(toolName, event?.input)
            const queue = timerAudit.activeToolStartedAt.get(key) ?? []
            queue.push(now)
            if (queue.length > 16) queue.shift()
            timerAudit.activeToolStartedAt.set(key, queue)
            if (timerAudit.activeToolCount === 0) timerAudit.activeToolIntervalStart = now
            timerAudit.activeToolCount += 1
          }
        }

        if (toolName !== "subagent") return
        const targetAgent = event?.input?.agent

        // Route A/B-spawned `explore` subagents to the configured explore model (Model B by default).
        // Only touches A/B sessions (primary architect/investigator or coder) and only when unset.
        if (
          targetAgent === "explore" &&
          event?.input &&
          !event.input.model &&
          (isPrimaryABAgent(meta.agent) || meta.agent === CODER_AGENT_ID)
        ) {
          const effExplore = getEffectiveConfig(
            await getSessionState(meta.rootSessionID),
          )
          if (effExplore.exploreModelEff) {
            event.input.model = effExplore.exploreModelEff
          }
          return
        }

        if (READ_ONLY_REVIEW_AGENTS.has(String(targetAgent ?? ""))) {
          // Always enforce ZERO prior conversation context on every blind reviewer!
          if (event.input.sessionID) {
            delete event.input.sessionID
          }
          // Blind-review preload pack (runs BEFORE the explicit-model early return so explicit-model
          // reviews still receive it; idempotent via PRELOADED_REVIEW_MARKER).
          if (event?.input && typeof event.input === "object") {
            const reviewPrompt = typeof event.input.prompt === "string" ? event.input.prompt : ""
            if (reviewPrompt && !reviewPrompt.includes(PRELOADED_REVIEW_MARKER)) {
              let preloadBlock = ""
              const workdir = ctx.location.directory
              const isPlanReview =
                targetAgent === PLAN_REVIEW_ARCH_AGENT_ID || targetAgent === PLAN_REVIEW_IMPL_AGENT_ID
              if (isPlanReview) {
                let planPath = extractPlanPathFromText(reviewPrompt, workdir)
                if (!planPath) {
                  const state = await getSessionState(sessionID)
                  planPath = state.planPath
                }
                if (planPath) {
                  const statPath = statPathForWorkdir(workdir)
                  const snapshot = readPlanSnapshot(planPath, statPath)
                  const concrete = snapshot.allowedFiles
                    .filter((p) => !/[*?\[]/.test(p))
                    .slice(0, 30)
                  const fileExistence = concrete.map((p) => ({
                    path: p,
                    exists: statPath(p) !== undefined,
                  }))
                  preloadBlock = buildPlanReviewPreloadBlock({ planPath, snapshot, fileExistence })
                }
              } else {
                let audit: CoderAudit | undefined
                if (targetAgent === CODER_REVIEW_AGENT_ID) {
                  audit = coderAudits.get(sessionID)
                } else if (targetAgent === ARCHITECT_REVIEW_AGENT_ID) {
                  const coderID =
                    latestCoderByParent.get(meta.rootSessionID ?? sessionID) ??
                    latestCoderByParent.get(sessionID)
                  audit = coderID ? coderAudits.get(coderID) : undefined
                }
                const { gitStatusShort, gitDiffStat } = await readGitReviewPreload(workdir)
                let verifySummaryLine: string | undefined
                if (audit) {
                  const vs = summarizeVerificationState({
                    lastEditSeq: audit.lastEditSeq,
                    lastVerifySeq: audit.lastVerifySeq,
                    lastVerifyStatus: audit.lastVerifyStatus,
                    planVerifyCommands: audit.planVerifyCommands,
                    planVerifyObserved: audit.planVerifyObserved,
                    extraVerifyByCmd: audit.extraVerifyByCmd,
                  })
                  const details = [
                    ...vs.missingPlanCommands.map((c) => `missing: ${c}`),
                    ...vs.failedPlanCommands.map((c) => `${c.cmd} (${c.status.toUpperCase()})`),
                    ...vs.failedExtraCommands.map((c) => `${c.cmd} (${c.status.toUpperCase()})`),
                  ]
                  verifySummaryLine = `Post-edit verification: ${vs.status.toUpperCase()}${
                    audit.lastEditSeq === 0 ? " (no edits yet)" : ""
                  }${details.length ? `; ${details.join(" ; ")}` : ""}`
                }
                preloadBlock = buildCodeReviewPreloadBlock({
                  gitStatusShort,
                  gitDiffStat,
                  planPath: audit?.planPath,
                  editedFiles: audit
                    ? Array.from(audit.editedFiles).map((p) => displayPath(p, workdir))
                    : undefined,
                  verifySummaryLine,
                })
              }
              if (preloadBlock) {
                event.input.prompt = `${reviewPrompt}\n\n${preloadBlock}`
              }
            }
          }
          if (event.input.model) return
          if (targetAgent === CODER_REVIEW_AGENT_ID) {
            const audit = await getOrInitCoderAudit(sessionID)
            const parentID = audit.parentSessionID ?? sessionID
            event.input.model = getEffectiveConfig(await getSessionState(parentID)).coderReviewModelEff
            return
          }
          const eff = getEffectiveConfig(await getSessionState(sessionID))
          event.input.model =
            targetAgent === PLAN_REVIEW_ARCH_AGENT_ID
              ? eff.planReviewArchModelEff
              : targetAgent === PLAN_REVIEW_IMPL_AGENT_ID
                ? eff.planReviewImplModelEff
                : eff.architectReviewModelEff
          return
        }

        if (targetAgent !== CODER_AGENT_ID) return

        const state = await getSessionState(sessionID)
        const eff = getEffectiveConfig(state)
        const promptText = String(event?.input?.prompt ?? "")
        const detectedPlan = extractPlanPathFromText(promptText, ctx.location.directory)
        const activePlan = detectedPlan ?? state.planPath
        let dispatchSnap: PlanSnapshot | undefined
        if (activePlan) {
          dispatchSnap = readPlanSnapshot(activePlan, statPathForWorkdir(ctx.location.directory))
          state.planPath = dispatchSnap.planPath
          state.allowedFiles = [...dispatchSnap.allowedFiles]
          state.verifyCommands = [...dispatchSnap.verifyCommands]
          state.planSnapshot = dispatchSnap
          // Storage only — the `ab-mode-state` instruction entry is NOT rewritten here (KV cache stays intact).
          await saveSessionState(sessionID, state)
        }
        if (dispatchSnap) {
          // Per-call snapshot handoff: WeakMap on event.input (host preserves identity) + optional callID map.
          // NEVER share by waveKey/messageID: parallel coders in the same turn share the messageID.
          const inputObj =
            event?.input && typeof event.input === "object" ? (event.input as object) : undefined
          if (inputObj) dispatchPlanSnapshotByInput.set(inputObj, dispatchSnap)
          const callID =
            typeof event?.callID === "string" && event.callID
              ? event.callID
              : typeof event?.callId === "string" && event.callId
                ? event.callId
                : undefined
          if (callID) {
            dispatchPlanSnapshotByCallID.set(callID, dispatchSnap)
            if (dispatchPlanSnapshotByCallID.size > 500) {
              const first = dispatchPlanSnapshotByCallID.keys().next().value
              if (first && first !== callID) dispatchPlanSnapshotByCallID.delete(first)
            }
          }
        }

        if (!event.input.model) {
          event.input.model = eff.modelBEff
        }
        // NOTE: Do NOT force-inject `state.coderSessionID` when Architect omits `sessionID`,
        // because omitting `sessionID` is how Architect spawns parallel multi-coder workstreams!

        const targetChildID = event.input.sessionID
        if (targetChildID && coderAudits.has(targetChildID)) {
          const audit = coderAudits.get(targetChildID)!
          audit.freshReviewDispatchesThisRound = 0
          audit.pendingFreshReviewSlots = 0
          audit.selfReflectionNudgesThisRound = 0
          audit.inFlightShellEditSeqs.clear()
          audit.activeToolStartedAt.clear()
          audit.activeToolCount = 0
          audit.activeToolIntervalStart = 0
          if (dispatchSnap) applyPlanSnapshotToAudit(audit, dispatchSnap)
          else if (state.planSnapshot) applyPlanSnapshotToAudit(audit, state.planSnapshot)
          // Heavy-context reuse advisory (per dispatch, never attached to persistent audit).
          if (audit.turns.size >= 25 || audit.toolCalls >= 60) {
            let reuseNote: string | undefined
            if (audit.turns.size >= 35 || audit.toolCalls >= 90) {
              reuseNote = buildCoderReuseHeavyContextNote({
                language: config.language,
                turns: audit.turns.size,
                toolCalls: audit.toolCalls,
              })
            } else {
              try {
                const ctxResp = await ctx.session.context({ sessionID: targetChildID })
                const usage = extractLatestAssistantUsage(ctxResp)
                const totalTokens = usage.inputTokens + usage.cacheRead
                if (totalTokens >= 120_000) {
                  reuseNote = buildCoderReuseHeavyContextNote({
                    language: config.language,
                    turns: audit.turns.size,
                    toolCalls: audit.toolCalls,
                    totalTokens,
                  })
                }
              } catch {
                // Advisory only; ignore context query failures.
              }
            }
            if (reuseNote) {
              const inputObj =
                event?.input && typeof event.input === "object" ? (event.input as object) : undefined
              if (inputObj) reuseHeavyNoticeByInput.set(inputObj, reuseNote)
              const callID =
                typeof event?.callID === "string" && event.callID
                  ? event.callID
                  : typeof event?.callId === "string" && event.callId
                    ? event.callId
                    : undefined
              if (callID) {
                reuseHeavyNoticeByCallID.set(callID, reuseNote)
                if (reuseHeavyNoticeByCallID.size > 500) {
                  const first = reuseHeavyNoticeByCallID.keys().next().value
                  if (first && first !== callID) reuseHeavyNoticeByCallID.delete(first)
                }
              }
            }
          }
        }
        resetPrimarySerialBatch(sessionID)
      } catch {
        // Safe fallback.
      }
    })

    // 5. After tool execution: audit delivery to Model A, round accounting, CoderAudit tracking,
    //    Anti-Lazy Guard, live TUI events. Every note is APPENDED to the trailing tool result only
    //    (never `event.system` / instruction entries), so the cached prompt prefix is never invalidated.
    await ctx.tool.hook("execute.after", async (event: any) => {
      try {
        const sessionID: string | undefined = event?.sessionID ?? event?.context?.sessionID
        if (!sessionID) return
        const hookMeta = await resolveSessionMeta(sessionID)
        if (!isOwnedByThisLocation(hookMeta)) return
        const toolName = String(event?.tool ?? "")
        const workdir = ctx.location.directory
        // Settle coder tool timing BEFORE every early return (subagent/read/edit/toolFailed paths).
        if (hookMeta.agent === CODER_AGENT_ID || coderAudits.has(sessionID)) {
          settleCoderToolTiming(sessionID, toolName, event?.input)
        }
        let oneShotNudgeAppended = false
        if (toolName === "shell" || toolName === "bash") {
          const completedCmd = String(event?.input?.command ?? "").trim()
          // Only clear when the completed shell matches the tracked command (parallel shell safety:
          // a finished short command must not erase a still-running long build command).
          if (!completedCmd || activeShellCommands.get(sessionID) === completedCmd) {
            activeShellCommands.delete(sessionID)
          }
        }

        // (0) Deliver queued Objective Coder Audits to Model A on its next tool call in the root session
        //     (typically the `git status` / `git diff` it runs right after a coder's <background-result>).
        if (!hookMeta.parentID && event?.result && toolName !== "ab_inspect_subagent") {
          const blocks = await collectUndeliveredAudits(sessionID)
          if (blocks.length > 0) appendResultNote(event.result, blocks.join("\n\n"))
        }

        // (0.4) Primary Model A cost guardrails (trailing result notes only -> 0 KV cache break)
        if (
          !hookMeta.parentID &&
          isPrimaryABAgent(hookMeta.agent) &&
          event?.status === "completed" &&
          event?.result
        ) {
          let exploreState = primaryExploreState.get(sessionID)
          if (!exploreState) {
            exploreState = { turns: new Set(), fallbackTurns: 0, usedExplore: false, nudged: false }
            primaryExploreState.set(sessionID, exploreState)
          }
          if (toolName === "subagent" && String(event?.input?.agent ?? "") === "explore") {
            exploreState.usedExplore = true
            exploreState.turns.clear()
            exploreState.fallbackTurns = 0
          } else {
            const shellCmd =
              toolName === "shell" || toolName === "bash"
                ? String(event?.input?.command ?? "")
                : ""
            const explored =
              toolName === "read" ||
              toolName === "grep" ||
              toolName === "glob" ||
              (shellCmd.length > 0 && isReadOnlyExploreShell(shellCmd))
            if (explored) {
              const msgID = event?.messageID ?? event?.context?.messageID
              if (typeof msgID === "string" && msgID) {
                exploreState.turns.add(msgID)
              } else {
                exploreState.fallbackTurns += 1
              }
              const turnCount = exploreState.turns.size || exploreState.fallbackTurns
              if (!exploreState.usedExplore && !exploreState.nudged && turnCount >= 3) {
                exploreState.nudged = true
                oneShotNudgeAppended = true
                appendResultNote(event.result, buildPrimaryExploreOutsourceNudge(config.language))
              }
            }
          }
          const callCount = (primaryToolCallCount.get(sessionID) ?? 0) + 1
          primaryToolCallCount.set(sessionID, callCount)
          if (callCount % 6 === 0) {
            const nudge = await maybeBuildContextWatermarkNudge(sessionID)
            if (nudge) {
              oneShotNudgeAppended = true
              appendResultNote(event.result, nudge)
            }
          }
        }

        // (0.45) Noisy-output guards for primary Model A (trailing result notes only -> 0 KV cache break)
        if (
          !hookMeta.parentID &&
          isPrimaryABAgent(hookMeta.agent) &&
          event?.status === "completed" &&
          event?.result
        ) {
          const outLen = collectResultText(event.result).length
          if (toolName === "read") {
            const rawPath =
              event?.input?.path ?? event?.input?.filePath ?? event?.input?.file
            if (typeof rawPath === "string" && isNoisyBinaryOrGeneratedReadPath(rawPath)) {
              const count = (noisyReadCountBySession.get(sessionID) ?? 0) + 1
              noisyReadCountBySession.set(sessionID, count)
              if (!noisyReadNudged.has(sessionID) && (outLen >= 20_000 || count >= 2)) {
                noisyReadNudged.add(sessionID)
                oneShotNudgeAppended = true
                appendResultNote(event.result, buildNoisyReadNudge(config.language, rawPath))
              }
            }
          }
          if (
            (toolName === "execute" || toolName === "shell" || toolName === "bash") &&
            outLen >= 20_000 &&
            !hugeExecuteNudged.has(sessionID)
          ) {
            hugeExecuteNudged.add(sessionID)
            oneShotNudgeAppended = true
            appendResultNote(event.result, buildHugeExecuteNudge(config.language, outLen))
          }
        }

        // (0.5) Auto-track the active plan doc whenever Model A writes/edits a plan file under
        //       `.opencode/docs/plans/` (or legacy plan dirs), so session state & Coder Audit know it immediately.
        if (
          !hookMeta.parentID &&
          isPrimaryABAgent(hookMeta.agent) &&
          event?.status === "completed" &&
          (toolName === "write" || toolName === "edit" || toolName === "patch" || toolName === "apply_patch")
        ) {
          const rawP = event?.input?.path ?? event?.input?.filePath ?? event?.input?.file
          if (typeof rawP === "string" && isPlanDocPath(rawP, workdir, PLAN_DIR)) {
            const absPlan = canonicalPath(rawP, workdir)
            const snap = readPlanSnapshot(absPlan, statPathForWorkdir(workdir))
            const state = await getSessionState(sessionID)
            state.planPath = snap.planPath
            state.allowedFiles = [...snap.allowedFiles]
            state.verifyCommands = [...snap.verifyCommands]
            state.planSnapshot = snap
            await saveSessionState(sessionID, state)
            // Live-sync the edited plan snapshot to any existing coder audit on that same plan.
            for (const audit of coderAudits.values()) {
              if (audit.parentSessionID === sessionID && audit.planPath === absPlan) {
                applyPlanSnapshotToAudit(audit, snap)
              }
            }
            resetPrimaryExploreTurns(sessionID)
            resetPrimarySerialBatch(sessionID)
            const planNudgeKey = `${sessionID}:${absPlan}`
            if (toolName === "write" && event?.result && !planSelfCheckNudged.has(planNudgeKey)) {
              planSelfCheckNudged.add(planNudgeKey)
              oneShotNudgeAppended = true
              appendResultNote(event.result, buildPlanSelfCheckNudge(config.language))
            }
          }
        }

        // (a) Architect / Coder dispatched a tracked subagent
        if (toolName === "subagent" && TRACKED_SUBAGENTS.has(String(event?.input?.agent ?? ""))) {
          const targetAgent = String(event.input.agent)
          // Consume the per-call plan snapshot recorded in execute.before (deleted on ALL exits).
          const inputObj =
            event?.input && typeof event.input === "object" ? (event.input as object) : undefined
          let dispatchSnap: PlanSnapshot | undefined
          if (inputObj) {
            dispatchSnap = dispatchPlanSnapshotByInput.get(inputObj)
            if (dispatchSnap) dispatchPlanSnapshotByInput.delete(inputObj)
          }
          const dispatchCallID =
            typeof event?.callID === "string" && event.callID
              ? event.callID
              : typeof event?.callId === "string" && event.callId
                ? event.callId
                : undefined
          if (dispatchCallID) {
            const byCall = dispatchPlanSnapshotByCallID.get(dispatchCallID)
            if (byCall) {
              dispatchPlanSnapshotByCallID.delete(dispatchCallID)
              if (!dispatchSnap) dispatchSnap = byCall
            }
          }
          // Consume & clear the transient heavy-context reuse advisory on ALL exits (completed or not).
          let reuseHeavyNote: string | undefined
          if (inputObj) {
            reuseHeavyNote = reuseHeavyNoticeByInput.get(inputObj)
            if (reuseHeavyNote) reuseHeavyNoticeByInput.delete(inputObj)
          }
          if (dispatchCallID) {
            const byCall = reuseHeavyNoticeByCallID.get(dispatchCallID)
            if (byCall) {
              reuseHeavyNoticeByCallID.delete(dispatchCallID)
              if (!reuseHeavyNote) reuseHeavyNote = byCall
            }
          }
          const settleCoderReviewPendingSlot = async (): Promise<void> => {
            if (targetAgent !== CODER_REVIEW_AGENT_ID) return
            let audit = coderAudits.get(sessionID)
            if (!audit) {
              if (!(await isCoderSession(sessionID))) return
              audit = await getOrInitCoderAudit(sessionID)
            }
            audit.pendingFreshReviewSlots = Math.max(0, audit.pendingFreshReviewSlots - 1)
          }

          if (event?.status !== "completed") {
            await settleCoderReviewPendingSlot()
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
            // Fallback when host cloned event.input between hooks: parse the prompt's plan directly
            // (never trust mutable parent state when the prompt specifies a plan).
            if (!dispatchSnap) {
              const promptText = String(event?.input?.prompt ?? "")
              const detectedPlan = extractPlanPathFromText(promptText, workdir)
              if (detectedPlan) {
                dispatchSnap = readPlanSnapshot(detectedPlan, statPathForWorkdir(workdir))
              }
            }
            const state = await getSessionState(sessionID)
            const waveKey: string | undefined = event?.messageID ?? event?.context?.messageID
            const now = Date.now()
            const parallelSameWave = isSameWave(state, waveKey, now)
            if (!parallelSameWave) {
              state.roundsUsed += 1
              state.lastWaveKey = waveKey
              state.lastWaveAt = now
            }
            resetPrimaryExploreTurns(sessionID)
            resetPrimarySerialBatch(sessionID)
            if (childSessionID) {
              state.coderSessionID = childSessionID
              latestCoderByParent.set(sessionID, childSessionID)
              const audit = await getOrInitCoderAudit(childSessionID)
              audit.parentSessionID = sessionID
              audit.freshReviewDispatchesThisRound = 0
              audit.pendingFreshReviewSlots = 0
              audit.selfReflectionNudgesThisRound = 0
              audit.inFlightShellEditSeqs.clear()
              audit.waveRound = state.roundsUsed
              audit.isParallelWave = parallelSameWave
              if (parallelSameWave) {
                for (const other of coderAudits.values()) {
                  if (other === audit) continue
                  if (
                    other.parentSessionID === sessionID &&
                    other.waveRound === state.roundsUsed
                  ) {
                    other.isParallelWave = true
                  }
                }
              }
              if (dispatchSnap) applyPlanSnapshotToAudit(audit, dispatchSnap)
              else if (state.planSnapshot) applyPlanSnapshotToAudit(audit, state.planSnapshot)
              void upsertLiveActivity(childSessionID, {
                agent: CODER_AGENT_ID,
                taskLabel,
                rootSessionID: sessionID,
                model: getEffectiveConfig(state).modelBEff,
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
            const effState = getEffectiveConfig(state)
            const allowedForNote = dispatchSnap?.allowedFiles ?? state.allowedFiles ?? []
            const scopeSummary =
              effState.strictScope && allowedForNote.length
                ? ` | Scope Guard: ${allowedForNote.length} allowed files`
                : ""
            const waveTag = parallelSameWave ? " (parallel in same round)" : ""
            const note = `[ab-mode] Coder Round ${state.roundsUsed}/${state.maxRounds}${waveTag} dispatched${
              childSessionID ? ` (sessionID: ${childSessionID})` : ""
            }${scopeSummary}. Remaining optional rounds: ${remaining} (stop immediately if review passes).${
              reuseHeavyNote ? `\n${reuseHeavyNote}` : ""
            }`
            appendResultNote(event.result, note)
            return
          }

          // Track blind reviewer launch (`plan-review-arch`, `plan-review-impl`, `coder-review`, `architect-review`)
          if (childSessionID) {
            const rootID = hookMeta.rootSessionID
            const rootEff = getEffectiveConfig(await getSessionState(rootID))
            const explicitModel =
              typeof event?.input?.model === "string" && event.input.model.trim()
                ? event.input.model.trim()
                : undefined
            const modelSpec =
              explicitModel ??
              (targetAgent === PLAN_REVIEW_ARCH_AGENT_ID
                ? rootEff.planReviewArchModel
                : targetAgent === ARCHITECT_REVIEW_AGENT_ID
                  ? rootEff.modelA
                  : rootEff.modelB)
            const isPlanReview =
              targetAgent === PLAN_REVIEW_ARCH_AGENT_ID || targetAgent === PLAN_REVIEW_IMPL_AGENT_ID
            void upsertLiveActivity(childSessionID, {
              agent: targetAgent,
              taskLabel,
              rootSessionID: rootID,
              model: modelSpec,
              status: "running",
              currentAction: isPlanReview
                ? `方案盲审已启动 (${rootEff.planReviewers})，核查方案与仓库代码…`
                : "盲审已启动，读取计划与 diff…",
              event: {
                time: Date.now(),
                kind: "start",
                label: isPlanReview
                  ? `${targetAgent} 方案盲审启动 (${modelSpec})`
                  : `${targetAgent} 盲审启动`,
              },
            })
          }

          if (targetAgent === CODER_REVIEW_AGENT_ID && (await isCoderSession(sessionID))) {
            const audit = await getOrInitCoderAudit(sessionID)
            audit.seq += 1
            audit.freshReviewsTotal += 1
            audit.freshReviewDispatchesThisRound += 1
            audit.pendingFreshReviewSlots = Math.max(0, audit.pendingFreshReviewSlots - 1)
            if (childSessionID) {
              reviewParentCoderByChild.set(childSessionID, sessionID)
              audit.freshReviewRuns.set(childSessionID, {
                childSessionID,
                agent: CODER_REVIEW_AGENT_ID,
                targetEditSeq: audit.lastEditSeq,
                status: "running",
                startedAt: Date.now(),
              })
              if (reviewParentCoderByChild.size > 500) {
                const first = reviewParentCoderByChild.keys().next().value
                if (first && first !== childSessionID) reviewParentCoderByChild.delete(first)
              }
              if (audit.freshReviewRuns.size > 200) {
                const first = audit.freshReviewRuns.keys().next().value
                if (first && first !== childSessionID) audit.freshReviewRuns.delete(first)
              }
            }
          } else if (targetAgent === CODER_REVIEW_AGENT_ID) {
            // Missing childSessionID / not yet registered: still release the pending slot.
            await settleCoderReviewPendingSlot()
          }
          return
        }

        const toolFailed = event?.status !== "completed"

        // (b) Track tool completions inside any tracked subagent for the live TUI view (non-blocking)
        if (hookMeta.agent && TRACKED_SUBAGENTS.has(hookMeta.agent)) {
          const actionLabel = formatToolAction(toolName, event?.input, workdir)
          let suffix = ""
          let kind: ABActivityItem["kind"] = toolFailed ? "error" : "done"
          if (!toolFailed && (toolName === "shell" || toolName === "bash")) {
            const ec = extractShellExitCode(event.result)
            if (ec !== undefined && ec !== 0) {
              suffix = ` (exit=${ec})`
              kind = "error"
            }
          }
          void upsertLiveActivity(sessionID, {
            agent: hookMeta.agent,
            status: "running",
            activeTool: null,
            activeToolTimeoutMs: null,
            currentAction: "Model thinking…",
            incrementStep: true,
            event: { time: Date.now(), kind, label: `${actionLabel}${suffix}` },
          })
        }

        // (b.4) Context-lean guardrails (trailing tool result only -> 0 KV cache break)
        if (!toolFailed && event?.result && !hookMeta.parentID && isPrimaryABAgent(hookMeta.agent)) {
          if (!architectContextNudged.has(sessionID)) {
            const outLen = collectResultText(event.result).length
            const hugeRead =
              toolName === "read" &&
              event?.input?.offset == null &&
              event?.input?.limit == null &&
              outLen >= 20_000
            const hugeShell =
              (toolName === "shell" || toolName === "bash") && outLen >= 25_000
            if (hugeRead || hugeShell) {
              architectContextNudged.add(sessionID)
              oneShotNudgeAppended = true
              appendResultNote(
                event.result,
                config.language === "en"
                  ? `[ab-mode CONTEXT TIP] ${
                      hugeRead ? "That unsliced read" : "That shell output"
                    } was ${
                      hugeRead ? "≥20k" : "≥25k"
                    } chars and stays in your main context for the whole session. Slice reads with \`offset\`/\`limit\`, filter shell output with \`head\`/\`tail\`/\`grep\`, and delegate broad searches to Model-B \`explore\` subagents to keep main context < 200k.`
                  : `[ab-mode CONTEXT TIP] ${
                      hugeRead ? "刚才未分片的读取" : "刚才的 shell 输出"
                    }达 ${
                      hugeRead ? "≥20k" : "≥25k"
                    } 字符，会一直留在主上下文。请用 \`offset\`/\`limit\` 分片 \`read\`，用 \`head\`/\`tail\`/\`grep\` 过滤 shell 输出，并把大范围搜索交给 Model-B \`explore\` 子代理，把主上下文控制在 200k 以内。`,
              )
            }
          }
        }
        // (b.45) Consecutive single read-only shell/execute parallelization tip (independent state,
        //        evaluated AFTER all one-shot nudges so it never collides on the same tool result).
        if (!hookMeta.parentID && isPrimaryABAgent(hookMeta.agent)) {
          const sbMsgID = event?.messageID ?? event?.context?.messageID
          if (typeof sbMsgID === "string" && sbMsgID) {
            let st = primarySerialBatchState.get(sessionID)
            if (!st) {
              st = {
                currentMsgID: "",
                startedCount: 0,
                completedCount: 0,
                currentMsgCandidate: false,
                consecutiveSingleTurns: 0,
                nudged: false,
              }
              primarySerialBatchState.set(sessionID, st)
            }
            // Failed/result-less turns still advance the state machine (breaking the streak) but
            // are never eligible candidates for the tip.
            const isSerialBatchCandidate =
              !toolFailed &&
              Boolean(event?.result) &&
              (toolName === "execute" ||
                ((toolName === "shell" || toolName === "bash") &&
                  isReadOnlyExploreShell(String(event?.input?.command ?? ""))))
            if (sbMsgID !== st.currentMsgID) {
              if (st.currentMsgID) {
                const wasSingle = Math.max(st.startedCount, st.completedCount) === 1
                st.consecutiveSingleTurns =
                  wasSingle && st.currentMsgCandidate ? st.consecutiveSingleTurns + 1 : 0
              }
              st.currentMsgID = sbMsgID
              st.completedCount = 1
              st.startedCount = Math.max(getSerialStartedCount(sessionID, sbMsgID), 1)
              st.currentMsgCandidate = isSerialBatchCandidate
            } else {
              st.completedCount += 1
              st.startedCount = Math.max(st.startedCount, getSerialStartedCount(sessionID, sbMsgID))
              if (!isSerialBatchCandidate) st.currentMsgCandidate = false
            }
            if (
              event?.result &&
              !st.nudged &&
              !oneShotNudgeAppended &&
              Math.max(st.startedCount, st.completedCount) === 1 &&
              st.currentMsgCandidate &&
              st.consecutiveSingleTurns >= 2
            ) {
              st.nudged = true
              appendResultNote(event.result, buildSerialBatchTip(config.language))
            }
          }
        }
        if (
          !toolFailed &&
          event?.result &&
          hookMeta.agent &&
          TRACKED_SUBAGENTS.has(hookMeta.agent) &&
          !hugeReadNudged.has(sessionID)
        ) {
          const readonlyReviewer = READ_ONLY_REVIEW_AGENTS.has(hookMeta.agent)
          const hugeReadThreshold = readonlyReviewer ? 15_000 : 30_000
          const hugeReadLabel = readonlyReviewer ? "15k" : "30k"
          if (
            toolName === "read" &&
            event?.input?.offset == null &&
            event?.input?.limit == null &&
            collectResultText(event.result).length >= hugeReadThreshold
          ) {
            hugeReadNudged.add(sessionID)
            appendResultNote(
              event.result,
              config.language === "en"
                ? `[ab-mode CONTEXT TIP] That unsliced full-file read was ≥${hugeReadLabel} chars. Use \`grep\` to find exact lines, then \`read\` with \`offset\` + \`limit\` (batch parallel slices) to keep your context lean.`
                : `[ab-mode CONTEXT TIP] 刚才未分片的整文件读取 ≥${hugeReadLabel} 字符。请先用 \`grep\` 定位精确行号，再用 \`read\` 带 \`offset\`/\`limit\` 分片（可并行批量读），保持上下文精简。`,
            )
          }
        }

        // (b.5) Blind Reviewer Step-Budget Escalation (distinct LLM turns, trailing result only -> 0 KV cache break)
        if (
          hookMeta.agent &&
          READ_ONLY_REVIEW_AGENTS.has(hookMeta.agent) &&
          event?.result
        ) {
          let tracker = reviewerTrackers.get(sessionID)
          if (!tracker) {
            tracker = { turns: new Set(), fallbackTurns: 0, lastNudgedTurn: 0, startedAt: Date.now() }
            reviewerTrackers.set(sessionID, tracker)
          }
          const msgID = event?.messageID ?? event?.context?.messageID
          if (typeof msgID === "string" && msgID) {
            tracker.turns.add(msgID)
          } else {
            tracker.fallbackTurns += 1
          }
          const turnCount = tracker.turns.size || tracker.fallbackTurns
          const rootEffForBudget = getEffectiveConfig(await getSessionState(hookMeta.rootSessionID))
          const budget = MODEL_B_REVIEW_AGENTS.has(hookMeta.agent)
            ? rootEffForBudget.reviewStepBudgetB
            : rootEffForBudget.reviewStepBudget
          const elapsedMs = Date.now() - tracker.startedAt
          const overTime = elapsedMs >= rootEffForBudget.reviewTimeBudgetMs
          if ((turnCount >= budget || overTime) && turnCount > tracker.lastNudgedTurn) {
            tracker.lastNudgedTurn = turnCount
            const why = overTime
              ? `${formatDurationMs(elapsedMs)} / ${formatDurationMs(rootEffForBudget.reviewTimeBudgetMs)}`
              : `${turnCount}/${budget} turns`
            appendResultNote(
              event.result,
              config.language === "en"
                ? `[ab-mode STEP BUDGET] Review budget reached (${why}, effort=${rootEffForBudget.effort}). STOP now and output your final structured Verdict immediately — further read/grep/glob/shell calls will be hard-denied.`
                : `[ab-mode STEP BUDGET] 盲审预算已到（${why}，effort=${rootEffForBudget.effort}）。立即停止探索并输出最终结构化 Verdict —— 继续调用 read/grep/glob/shell 将被硬性拦截！`,
            )
          } else if (turnCount === budget - 1 && turnCount > tracker.lastNudgedTurn) {
            tracker.lastNudgedTurn = turnCount
            appendResultNote(
              event.result,
              config.language === "en"
                ? `[ab-mode REVIEW WRAP-UP] Almost at review budget (${turnCount}/${budget} turns, effort=${rootEffForBudget.effort}). Finish remaining checks and emit your final structured Verdict in the next turn.`
                : `[ab-mode REVIEW WRAP-UP] 盲审预算即将用尽（${turnCount}/${budget} 轮，effort=${rootEffForBudget.effort}）。请收束剩余检查，下一轮直接输出最终结构化 Verdict。`,
            )
          }
        }

        // (c) Live guardrails & verification audit inside `coder` subagent sessions
        if (!(await isCoderSession(sessionID))) return
        const audit = await getOrInitCoderAudit(sessionID)
        audit.seq += 1
        audit.toolCalls += 1
        const coderMsgID = event?.messageID ?? event?.context?.messageID
        if (typeof coderMsgID === "string" && coderMsgID) {
          audit.turns.add(coderMsgID)
        }

        if (toolName === "read") {
          const p = event?.input?.path
          if (!toolFailed && typeof p === "string") audit.readFiles.add(canonicalPath(p, workdir))
          return
        }

        if (
          toolName === "edit" ||
          toolName === "write" ||
          toolName === "patch" ||
          toolName === "apply_patch"
        ) {
          if (toolFailed) return
          audit.lastEditSeq = audit.seq
          audit.lastVerifyStatus = "none"
          audit.planVerifyObserved.clear()
          audit.extraVerifyByCmd.clear()
          const touched: string[] = []
          if (typeof event?.input?.path === "string") touched.push(event.input.path)
          const metaFiles = event?.result?.metadata?.files
          if (Array.isArray(metaFiles)) {
            for (const f of metaFiles) {
              const fp = typeof f === "string" ? f : f?.file ?? f?.path
              if (typeof fp === "string" && fp) touched.push(fp)
            }
          }
          for (const p of touched) audit.editedFiles.add(canonicalPath(p, workdir))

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
          const cmdKey = normalizeVerifySegment(cmd)
          const queue = cmdKey ? audit.inFlightShellEditSeqs.get(cmdKey) : undefined
          const startedEditSeq = queue && queue.length > 0 ? queue.shift()! : audit.lastEditSeq
          if (cmdKey && queue && queue.length === 0) audit.inFlightShellEditSeqs.delete(cmdKey)
          const staleResult = startedEditSeq < audit.lastEditSeq
          if (!staleResult && !toolFailed && GIT_DIFF_CMD_RE.test(cmd)) {
            audit.lastDiffSeq = audit.seq
          }
          // Only real build/test/lint tools or the plan's own Section 7 commands count as verification
          // (`mkdir`, `npm install`, ad-hoc scripts no longer satisfy "verified after last edit").
          if (
            isVerifyCommand(cmd, audit.planVerifyCommands, {
              workdir: event?.input?.workdir,
              repoRoot: workdir,
            })
          ) {
            if (staleResult) {
              // This run started before a newer edit landed: its result must never overwrite newer state.
              audit.staleVerifyDrops += 1
              appendResultNote(
                event.result,
                `[ab-mode STAGE A] 该验证命令在更晚一次编辑之前就已启动（started@edit#${startedEditSeq} < lastEdit#${audit.lastEditSeq}），结果已过期并被丢弃。请基于当前代码重新运行验证。`,
              )
            } else {
              const exitCode = extractShellExitCode(event.result)
              // Exit codes hidden by a pipe (`pytest | tail -3`) or `|| true` no longer count as a pass;
              // failure signatures in the output always win.
              const status = classifyVerifyRun({
                command: cmd,
                exitCode,
                toolFailed,
                output: collectResultText(event.result),
              })
              audit.lastVerifySeq = audit.seq
              audit.lastVerifyStatus = status
              audit.lastVerifyExitCode = exitCode
              const shortCmd = cmd.length > 90 ? `${cmd.slice(0, 90)}…` : cmd
              audit.verifyCommands.push({ cmd: shortCmd, status, exitCode })
              if (audit.verifyCommands.length > 5) audit.verifyCommands.shift()
              const matchedPlanCmds = matchPlanVerifyCommands(cmd, audit.planVerifyCommands, {
                workdir: event?.input?.workdir,
                repoRoot: workdir,
              })
              if (matchedPlanCmds.length > 0) {
                for (const planCmd of matchedPlanCmds) audit.planVerifyObserved.set(planCmd, status)
              } else if (cmdKey) {
                // Non-plan verification command: rerunning the same command replaces its old outcome.
                audit.extraVerifyByCmd.set(cmdKey, status)
              }

              if (status === "failed") {
                appendResultNote(
                  event.result,
                  `[ab-mode STAGE A] 上述验证命令失败（exit=${exitCode ?? "?"}，或输出中检测到失败标记）。请先修复根因并重跑直到真正通过，再进入自我反思与独立 review。`,
                )
                return
              }
              if (status === "unknown" && exitCode === 0) {
                appendResultNote(
                  event.result,
                  "[ab-mode STAGE A] 该验证命令的退出码被管道掩盖（如 `| tail`），插件无法确认是否通过。请用 `set -o pipefail; <cmd> | tail -n 40` 重跑一次。",
                )
              }
            }
          }

          // Cache-friendly Stage A -> Stage B transition nudge, appended ONCE per edit generation
          // to the trailing tool result only (never mutating `event.system`).
          const rootStateForCoder = audit.parentSessionID
            ? await getSessionState(audit.parentSessionID)
            : undefined
          const effFreshForCoder = rootStateForCoder
            ? getEffectiveConfig(rootStateForCoder).freshCoderReview
            : config.freshCoderReview
          const verifySummaryForCoder = summarizeVerificationState({
            lastEditSeq: audit.lastEditSeq,
            lastVerifySeq: audit.lastVerifySeq,
            lastVerifyStatus: audit.lastVerifyStatus,
            planVerifyCommands: audit.planVerifyCommands,
            planVerifyObserved: audit.planVerifyObserved,
            extraVerifyByCmd: audit.extraVerifyByCmd,
          })
          const reviewSummaryForCoder = summarizeFreshCoderReviews({
            enabled: effFreshForCoder,
            lastEditSeq: audit.lastEditSeq,
            runs: audit.freshReviewRuns.values(),
          })
          if (
            shouldTriggerCoderSelfReflection({
              editedCount: audit.editedFiles.size,
              lastEditSeq: audit.lastEditSeq,
              lastVerifySeq: audit.lastVerifySeq,
              lastVerifyStatus: audit.lastVerifyStatus,
              lastDiffSeq: audit.lastDiffSeq,
              stageBNudgedEditSeq: audit.stageBNudgedEditSeq,
              freshCoderReview: effFreshForCoder,
              freshReviewsThisRound: audit.freshReviewDispatchesThisRound,
              selfReflectionNudgesThisRound: audit.selfReflectionNudgesThisRound,
              aggregateVerifyStatus: verifySummaryForCoder.status,
              hasActiveOrCompletedReviewForLatestEdit:
                reviewSummaryForCoder.hasActiveOrCompletedForLatestEdit,
            })
          ) {
            audit.stageBNudgedEditSeq = audit.lastEditSeq
            audit.selfReflectionNudgesThisRound += 1
            appendResultNote(
              event.result,
              buildCoderSelfReflectionNudge(config.language, effFreshForCoder, CODER_REVIEW_AGENT_ID),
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

    // 6.5 Compaction re-arms the watermark & cache-truncation checks immediately (even at max tier).
    const resetWatermarkState = (sessionID: string): void => {
      contextWatermarkLevel.delete(sessionID)
      cacheTruncationWarned.delete(sessionID)
      contextWatermarkInFlight.delete(sessionID)
      const cachedMeta = sessionMetaCache.get(sessionID)
      const rootID = cachedMeta?.rootSessionID
      if (rootID && rootID !== sessionID) {
        contextWatermarkLevel.delete(rootID)
        cacheTruncationWarned.delete(rootID)
        contextWatermarkInFlight.delete(rootID)
      }
    }
    await ctx.session.hook("compaction", async (event: any) => {
      try {
        const sid: string | undefined = event?.sessionID
        if (typeof sid === "string" && sid) resetWatermarkState(sid)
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

            if (evType === "session.compacted") {
              const sid = (data.sessionID ?? data.rootSessionID) as string | undefined
              if (typeof sid === "string" && sid) resetWatermarkState(sid)
              if (
                typeof data.rootSessionID === "string" &&
                data.rootSessionID &&
                data.rootSessionID !== sid
              ) {
                resetWatermarkState(data.rootSessionID)
              }
              continue
            }

            if (evType === "session.agent.selected") {
              const sid = data.sessionID as string | undefined
              if (!sid) continue
              const selMeta = await resolveSessionMeta(sid)
              if (!isOwnedByThisLocation(selMeta)) continue
              refreshConfigFromDisk()
              // Refresh via a fresh host read whenever the event omits agent/model so the 60s meta
              // cache never serves a stale agent across Tab switches.
              let selectedAgent: string | undefined =
                typeof data.agent === "string" ? data.agent : undefined
              let currentModel: unknown = data.model
              if (selectedAgent === undefined || currentModel === undefined) {
                try {
                  const sResp = await ctx.session.get({ sessionID: sid })
                  const info = ((sResp as any)?.data ?? sResp) as any
                  if (selectedAgent === undefined && typeof info?.agent === "string") {
                    selectedAgent = info.agent
                  }
                  if (currentModel === undefined) currentModel = info?.model
                } catch {
                  // Fall back to cached meta below.
                }
              }
              if (selectedAgent === undefined) selectedAgent = selMeta.agent
              const cachedMeta = sessionMetaCache.get(sid)
              sessionMetaCache.set(sid, {
                ...(cachedMeta ?? {
                  parentID: selMeta.parentID,
                  rootSessionID: selMeta.rootSessionID,
                  directory: selMeta.directory,
                  model: selMeta.model,
                }),
                agent: selectedAgent,
                fetchedAt: Date.now(),
              })
              if (isPrimaryABAgent(selectedAgent)) {
                const state = await getSessionState(sid)
                const effSel = getEffectiveConfig(state)
                const targetRef = parseModelRef(effSel.modelAEff) ?? parseModelRef(effSel.modelA)
                if (targetRef) {
                  // Prefer event-provided model, else the fresh session.get above; skip switchModel
                  // ONLY on exact providerID + id + (variant ?? "") match.
                  if (!modelRefMatches(currentModel, targetRef)) {
                    try {
                      await switchSessionModel(sid, targetRef)
                    } catch {
                      // Non-fatal.
                    }
                  } else {
                    const cached = sessionMetaCache.get(sid)
                    if (cached) {
                      sessionMetaCache.set(sid, {
                        ...cached,
                        model:
                          typeof currentModel === "string"
                            ? currentModel
                            : currentModel && typeof currentModel === "object"
                              ? modelRefToString({
                                  providerID: String(
                                    (currentModel as any).providerID ?? targetRef.providerID,
                                  ),
                                  id: String((currentModel as any).id ?? targetRef.id),
                                  variant:
                                    typeof (currentModel as any).variant === "string"
                                      ? (currentModel as any).variant
                                      : undefined,
                                })
                              : modelRefToString(targetRef),
                        fetchedAt: Date.now(),
                      })
                    }
                  }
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
                syncedInstructionHashBySession.delete(sid)
              }
              continue
            }

            // Detect subagent streaming heartbeats, retries, permissions, and completion
            const targetSid = (data.childSessionID ?? data.sessionID) as string | undefined
            if (!targetSid) continue

            const isTerminalSuccess =
              evType === "session.execution.succeeded" ||
              evType === "session.idle" ||
              (evType === "experimental.job.updated" && data.status === "completed")
            const isTerminalError =
              evType === "session.execution.failed" ||
              evType === "session.execution.interrupted" ||
              (evType === "experimental.job.updated" &&
                (data.status === "failed" || data.status === "cancelled"))

            // Resolve terminal `coder-review` runs & verdicts before live-state fallback handling.
            if (isTerminalSuccess) {
              await finalizeCoderReviewRun(targetSid, "completed")
            } else if (isTerminalError) {
              const cancelled =
                evType === "session.execution.interrupted" ||
                (evType === "experimental.job.updated" && data.status === "cancelled")
              await finalizeCoderReviewRun(targetSid, cancelled ? "cancelled" : "failed")
            }

            // Completion-event fallback: emit a full schema-valid terminal state even if the child
            // is missing from memory (server restart / plugin reload), so the TUI never stays stuck.
            if (!liveStates.has(targetSid)) {
              if (!isTerminalSuccess && !isTerminalError) continue
              const fbMeta = await resolveSessionMeta(targetSid)
              if (
                !fbMeta.parentID ||
                !fbMeta.agent ||
                !TRACKED_SUBAGENTS.has(fbMeta.agent) ||
                !isOwnedByThisLocation(fbMeta)
              ) {
                continue
              }
              const rootStateFb = await getSessionState(fbMeta.rootSessionID).catch(() => undefined)
              const effFb = rootStateFb ? getEffectiveConfig(rootStateFb) : undefined
              const nowFb = Date.now()
              const defaultModelFb =
                fbMeta.agent === PLAN_REVIEW_ARCH_AGENT_ID
                  ? effFb?.planReviewArchModel ?? config.modelA
                  : fbMeta.agent === ARCHITECT_REVIEW_AGENT_ID
                    ? effFb?.modelAEff ?? config.modelA
                    : effFb?.modelBEff ?? config.modelB
              const terminalStatus: "idle" | "error" = isTerminalError ? "error" : "idle"
              const fallbackState: ABSubagentLiveState = {
                rootSessionID: fbMeta.rootSessionID,
                childSessionID: targetSid,
                agent: fbMeta.agent,
                taskLabel: "",
                model: fbMeta.model ?? defaultModelFb,
                round: Math.max(1, rootStateFb?.roundsUsed ?? 1),
                maxRounds: rootStateFb?.maxRounds ?? config.defaultRounds,
                status: terminalStatus,
                currentAction:
                  terminalStatus === "error"
                    ? `已停止 (${evType})`
                    : "已完成，结果已回传",
                activeTool: null,
                activeToolTimeoutMs: null,
                pendingPermissions: 0,
                watchdogNotified: false,
                editedCount: coderAudits.get(targetSid)?.editedFiles.size ?? 0,
                stepCount: 0,
                startedAt: nowFb,
                lastActivityAt: nowFb,
                recentEvents: [
                  {
                    time: nowFb,
                    kind: terminalStatus === "error" ? "error" : "done",
                    label:
                      terminalStatus === "error"
                        ? `执行中止: ${evType}`
                        : "本轮执行完毕",
                  },
                ],
              }
              liveStates.set(targetSid, fallbackState)
              watchdogMeta.delete(targetSid)
              activeShellCommands.delete(targetSid)
              emitLiveState(fallbackState)
              continue
            }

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

            if (isTerminalSuccess) {
              watchdogMeta.delete(targetSid)
              activeShellCommands.delete(targetSid)
              const prevLive = liveStates.get(targetSid)
              const durLabel = prevLive
                ? ` (${formatDurationMs(Date.now() - prevLive.startedAt)}, ${prevLive.stepCount} 步)`
                : ""
              await upsertLiveActivity(targetSid, {
                status: "idle",
                activeTool: null,
                activeToolTimeoutMs: null,
                pendingPermissions: 0,
                watchdogNotified: false,
                currentAction: `已完成${durLabel}，结果已回传`,
                event: { time: Date.now(), kind: "done", label: `本轮执行完毕${durLabel}` },
              })
            } else if (isTerminalError) {
              watchdogMeta.delete(targetSid)
              activeShellCommands.delete(targetSid)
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
    const pruneStaleLiveStates = (now: number) => {
      if (architectContextNudged.size > 500) architectContextNudged.clear()
      if (contextWatermarkLevel.size > 500) contextWatermarkLevel.clear()
      if (contextWatermarkInFlight.size > 500) contextWatermarkInFlight.clear()
      if (cacheTruncationWarned.size > 500) cacheTruncationWarned.clear()
      if (noisyReadNudged.size > 500) noisyReadNudged.clear()
      if (noisyReadCountBySession.size > 500) noisyReadCountBySession.clear()
      if (hugeExecuteNudged.size > 500) hugeExecuteNudged.clear()
      if (syncedInstructionHashBySession.size > 500) syncedInstructionHashBySession.clear()
      if (lastAuditPollAt.size > 500) lastAuditPollAt.clear()
      if (reviewParentCoderByChild.size > 500) reviewParentCoderByChild.clear()
      if (primaryToolCallCount.size > 500) primaryToolCallCount.clear()
      if (primaryExploreState.size > 500) primaryExploreState.clear()
      if (primarySerialBatchState.size > 500) primarySerialBatchState.clear()
      if (primarySerialBatchStartedByMsg.size > 500) primarySerialBatchStartedByMsg.clear()
      if (planSelfCheckNudged.size > 500) planSelfCheckNudged.clear()
      for (const [childID, live] of liveStates.entries()) {
        if (live.status === "running") continue
        if (now - live.lastActivityAt < LIVE_STATE_RETENTION_MS) continue
        liveStates.delete(childID)
        watchdogMeta.delete(childID)
        activeShellCommands.delete(childID)
        lastHeartbeatEmitAt.delete(childID)
        sessionMetaCache.delete(childID)
        reviewerTrackers.delete(childID)
        hugeReadNudged.delete(childID)
      }
    }

    let watchdogTickRunning = false
    const runWatchdogTick = async () => {
      if (watchdogTickRunning) return // never overlap ticks (slow host calls)
      watchdogTickRunning = true
      const now = Date.now()
      const wokenRootsThisTick = new Set<string>()
      try {
        pruneStaleLiveStates(now)
        for (const [childID, live] of liveStates.entries()) {
          if (live.status !== "running") continue

          try {
            // Step 1: Verify real session state on server (auto-heal missed completion events)
            const sResp = await ctx.session.get({ sessionID: childID })
            const info = ((sResp as any)?.data ?? sResp) as any
            const doneInfo = isSessionDoneFromInfo(info)

            if (doneInfo.done) {
              watchdogMeta.delete(childID)
              activeShellCommands.delete(childID)
              const outcome = doneInfo.outcome ?? "idle"
              await upsertLiveActivity(childID, {
                status: outcome === "failed" || outcome === "interrupted" ? "error" : "idle",
                activeTool: null,
                activeToolTimeoutMs: null,
                pendingPermissions: 0,
                watchdogNotified: false,
                currentAction: `已完成 (${outcome})`,
              })
              continue
            }

            // Step 2: Check pending permissions on subagent
            let pendingPerms: any[] = []
            try {
              const pResp = await ctx.permission.list({ sessionID: childID })
              const list = (pResp as any)?.data ?? pResp
              pendingPerms = Array.isArray(list) ? list : []
            } catch {
              // Ignore.
            }
            if (pendingPerms.length !== live.pendingPermissions) {
              await upsertLiveActivity(childID, {
                pendingPermissions: pendingPerms.length,
                preserveTimestamp: true,
              })
            }

            const rootStateForWatchdog = await getSessionState(live.rootSessionID)
            if (!getEffectiveConfig(rootStateForWatchdog).autoWatchdog) continue

            const wMeta = watchdogMeta.get(childID) ?? { lastNotifiedAt: 0, notifyCount: 0 }

            // Permission waits need the USER, not Model A: surface them in the TUI only (no LLM wake-up,
            // no extra Model A tokens, no synthetic message injected into the Architect's context).
            if (pendingPerms.length === 0 && (wMeta.permWaitSince || wMeta.permNotified)) {
              // Permission wait resolved: re-arm the notice for the next wait in this run.
              delete wMeta.permWaitSince
              wMeta.permNotified = false
              watchdogMeta.set(childID, wMeta)
            }
            if (pendingPerms.length > 0) {
              if (!wMeta.permWaitSince) wMeta.permWaitSince = now
              watchdogMeta.set(childID, wMeta)
              if (now - wMeta.permWaitSince >= WATCHDOG_PERM_WAIT_MS && !wMeta.permNotified) {
                wMeta.permNotified = true
                await upsertLiveActivity(childID, {
                  watchdogNotified: true,
                  preserveTimestamp: true,
                  event: {
                    time: now,
                    kind: "warn",
                    label: `Watchdog: 等待你审批 ${pendingPerms.length} 个权限请求`,
                  },
                })
              }
              continue
            }

            const silentMs = now - live.lastActivityAt
            const isShell = live.activeTool === "shell" || live.activeTool === "bash"
            const activeShellCmd = activeShellCommands.get(childID)
            const stallThresholdMs = computeWatchdogStallThresholdMs({
              isShell,
              activeShellCmd,
              activeToolTimeoutMs: live.activeToolTimeoutMs,
              shellStallMs: WATCHDOG_SHELL_STALL_MS,
              longBuildStallMs: WATCHDOG_LONG_BUILD_STALL_MS,
              nonShellStallMs: WATCHDOG_NON_SHELL_STALL_MS,
              timeoutGraceMs: WATCHDOG_SHELL_TIMEOUT_GRACE_MS,
              maxStallMs: WATCHDOG_SHELL_MAX_STALL_MS,
            })
            if (silentMs < stallThresholdMs) continue

            if (wMeta.notifyCount >= WATCHDOG_MAX_NOTIFIES_PER_CHILD) continue
            if (wMeta.lastNotifiedAt > 0 && now - wMeta.lastNotifiedAt < WATCHDOG_COOLDOWN_MS) continue

            // Long-build process pre-check (AFTER cooldown gating, BEFORE waking Model A):
            // if a CPU-active build process is still compiling, only emit a TUI notice and wait.
            // If `ps` fails or finds nothing, fall through to the normal Watchdog wake.
            if (
              isShell &&
              activeShellCmd &&
              isLongBuildCommand(activeShellCmd) &&
              silentMs < WATCHDOG_SHELL_MAX_STALL_MS
            ) {
              const psStdout = await readPsSnapshot()
              if (psStdout && hasActiveBuildProcess(psStdout, activeShellCmd)) {
                wMeta.lastNotifiedAt = now
                watchdogMeta.set(childID, wMeta)
                await upsertLiveActivity(childID, {
                  preserveTimestamp: true,
                  event: {
                    time: now,
                    kind: "warn",
                    label: "Watchdog: 检测到活跃构建进程仍在编译，继续等待（未唤醒 Model A）",
                  },
                })
                continue
              }
            }

            // At most one synthetic wake per root session per tick (parallel coders share a root).
            if (wokenRootsThisTick.has(live.rootSessionID)) continue

            // Only wake Architect / Investigator when the main session is idle (never interrupt a running turn)
            const rootResp = await ctx.session.get({ sessionID: live.rootSessionID })
            const rootInfo = ((rootResp as any)?.data ?? rootResp) as any
            if (!isPrimaryABAgent(rootInfo?.agent)) continue
            const rootBusy = rootInfo?.time?.busy
            const rootIdle = rootInfo?.time?.idle
            const rootIsBusy =
              typeof rootBusy === "number" && (typeof rootIdle !== "number" || rootBusy > rootIdle)
            if (rootIsBusy) continue

            wokenRootsThisTick.add(live.rootSessionID)
            wMeta.lastNotifiedAt = now
            wMeta.notifyCount += 1
            watchdogMeta.set(childID, wMeta)

            await upsertLiveActivity(childID, {
              watchdogNotified: true,
              preserveTimestamp: true,
              event: {
                time: now,
                kind: "warn",
                label: `Watchdog: ${Math.floor(silentMs / 1000)}s 无输出，已自动唤醒 Architect 巡检`,
              },
            })

            // Appended as a new message at the tail of the root conversation -> prompt cache stays valid.
            await ctx.session.synthetic({
              sessionID: live.rootSessionID,
              description: `ab-mode Watchdog: 自动巡检 ${live.agent}`,
              text: `[ab-mode WATCHDOG] Subagent \`${childID}\` (${live.agent}, model=${live.model}) has produced no new output for ${Math.floor(
                silentMs / 1000,
              )}s while running: \`${live.currentAction}\`.

Please inspect this subagent yourself right now so the user does NOT have to do it manually:
1. Call \`ab_inspect_subagent({ sessionID: "${childID}" })\` (and if it's running a shell command, optionally check process CPU/output with a read-only shell command like \`ps\`).
2. If it is genuinely making progress on a legitimate long task (e.g. heavy backtest/build with active CPU), give the user a 1-sentence reassurance and continue waiting.
3. If it is hung, deadlocked, waiting on stdin, or running a broken/runaway command, call \`ab_interrupt_subagent({ sessionID: "${childID}", reason: "..." })\` and immediately recover/re-dispatch with fixed instructions.`,
            })
          } catch {
            // Keep watchdog resilient across ticks.
          }
        }
      } finally {
        watchdogTickRunning = false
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
          "进入 A/B 双模型模式：/ab [--low|--fast|--medium|--high] [--debug|-d|--plan] [--new|-n] [--auto|--first-only|--confirm] [--plan-review=auto|always|off] [--model-c=...] [--rounds=1..20] [任务]",
        execute: async ({ sessionID, prompt, delivery }) => {
          refreshConfigFromDisk()
          const parsed = parseABCommandArgs(prompt.text ?? "")
          if (parsed.errors.length > 0) {
            await replyStatus(
              sessionID,
              "ab-mode: 参数错误",
              `参数错误：\n- ${parsed.errors.join("\n- ")}`,
            )
            return
          }

          const targetAgent =
            parsed.role ??
            (parsed.taskText && looksLikeDebugTask(parsed.taskText)
              ? INVESTIGATOR_AGENT_ID
              : ARCHITECT_AGENT_ID)
          const roleTitle =
            targetAgent === INVESTIGATOR_AGENT_ID
              ? "Investigator（崩溃/Bug 根因排查与修复验证）"
              : "Architect（需求规划与架构设计）"

          const state: ABSessionState = {
            maxRounds: parsed.rounds ?? config.defaultRounds,
            roundsUsed: 0,
            coderSessionID: undefined,
            effortOverride: parsed.effort,
            modelAOverride: parsed.modelA,
            modelBOverride: parsed.modelB,
            planReviewModelOverride: parsed.planReviewModel,
            planReviewModeOverride: parsed.planReviewMode,
            reviewModeOverride: parsed.reviewMode,
            strictScopeOverride: parsed.strictScope,
            autoSaveDocsOverride: parsed.autoSaveDocs,
            planApprovalOverride: parsed.planApproval,
            planPath: undefined,
            allowedFiles: undefined,
            planSnapshot: undefined,
            updatedAt: Date.now(),
          }
          const eff = getEffectiveConfig(state)
          const modelARef = parseModelRef(eff.modelAEff) ?? parseModelRef(eff.modelA)

          let targetSessionID = sessionID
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
              title: parsed.taskText
                ? `${targetAgent === INVESTIGATOR_AGENT_ID ? "A/B Debug" : "A/B"}: ${parsed.taskText.slice(0, 48)}`
                : targetAgent === INVESTIGATOR_AGENT_ID
                  ? "A/B Investigator"
                  : "A/B Architect",
              agent: targetAgent,
              ...(modelARef ? { model: modelARef } : {}),
              location: targetLocation,
            } as any)
            targetSessionID = ((created as any)?.data?.id ?? (created as any)?.id) as string
          }

          latestCoderByParent.delete(targetSessionID)
          // Same-session `/ab` task reset: clear all per-task reminder/watermark state for this session.
          contextWatermarkLevel.delete(targetSessionID)
          contextWatermarkInFlight.delete(targetSessionID)
          cacheTruncationWarned.delete(targetSessionID)
          primaryToolCallCount.delete(targetSessionID)
          primaryExploreState.delete(targetSessionID)
          primarySerialBatchState.delete(targetSessionID)
          for (const key of Array.from(primarySerialBatchStartedByMsg.keys())) {
            if (key.startsWith(`${targetSessionID}\u0000`)) {
              primarySerialBatchStartedByMsg.delete(key)
            }
          }
          hugeReadNudged.delete(targetSessionID)
          architectContextNudged.delete(targetSessionID)
          for (const key of Array.from(planSelfCheckNudged)) {
            if (key.startsWith(`${targetSessionID}:`)) planSelfCheckNudged.delete(key)
          }
          noisyReadNudged.delete(targetSessionID)
          noisyReadCountBySession.delete(targetSessionID)
          hugeExecuteNudged.delete(targetSessionID)
          lastAuditPollAt.delete(targetSessionID)
          await saveSessionState(targetSessionID, state)

          if (!parsed.openInNewTab) {
            await ctx.session.switchAgent({ sessionID: targetSessionID, agent: targetAgent })
            if (modelARef) {
              await switchSessionModel(targetSessionID, modelARef)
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
              `ab-mode: 已进入 ${targetAgent === INVESTIGATOR_AGENT_ID ? "Investigator" : "Architect"} 模式`,
              `已进入 A/B 模式 — **${roleTitle}**（验证强度 \`effort=${eff.effort}\`）：
- Model A（主控 & Review）：\`${eff.modelAEff}\`
- Model B（编码 & 自审）：\`${eff.modelBEff}\`
- 方案盲审（人工审批前）：\`${eff.planReviewMode}\`（${eff.planReviewers}：\`${eff.planReviewArchModelEff}\` + \`${eff.planReviewImplModelEff}\`；盲审步数预算 \`${eff.reviewStepBudget}\` 轮）
- 计划审批策略：\`${eff.planApproval}\` · 最大上限：\`${state.maxRounds}\` 轮（Review 通过即止）
- A 侧 Code Review：\`${eff.reviewMode}\` · B 盲自审：\`${
                eff.freshCoderReview ? "开" : "关"
              }\` · 白名单锁范围：\`${eff.strictScope ? "开" : "关"}\` · 默认存文档：\`${
                eff.autoSaveDocs ? `${DOCS_REL_DIR}/` : "关"
              }\`
- 切换档位/角色：\`/ab --low\`（极速）、\`/ab --medium\`（默认）、\`/ab --high\`（全量严检）、\`/ab --debug\`（根因排查），或按 \`Tab\` 切换
- 对话框实时覆盖任意配置（仅当前 Session 生效，不改全局）：如「开 high 全面检查」「降到 low 极速跑完」「用 kimi-k3.1-pro 做 C 模型加强 review」；改全局配置走 \`/ab-config\`

直接描述你的需求或贴入崩溃/报错信息即可开始。`,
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
