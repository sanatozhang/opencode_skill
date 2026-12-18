import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFile } from "node:child_process"
import { Plugin } from "@opencode/plugin"
import {
  FocusRecapRpc,
  type DriftStatePayload,
  type FocusAnchorPayload,
  type FocusRecapConfigPayload,
  type FocusRecapSessionState,
  type GitSafetyPayload,
  type RecapEntryPayload,
} from "./rpc.js"
import {
  classifyGitSafety,
  classifyVerifyRun,
  cleanAnchorText,
  computeIsDefaultBranch,
  decideAnchorUpdate,
  isVerifyShellCommand,
  parseGitStatusPorcelainV2,
  parseModelRef,
  readSmallModelFromConfigs,
  strongerOutcome,
  type RecapOutcome,
} from "./lib.js"

/**
 * Focus & Recap Plugin for OpenCode V2 (Server part)
 *
 * Works globally across BOTH normal sessions (`build`, `plan`, etc.) AND A/B mode
 * (`architect` + `coder` / `coder-review` / `architect-review` subagents):
 *
 *   1. Persistent Context-Aware Focus Anchor:
 *      - Automatically distills (from session title, recent turns, latest recap, and A/B plan files)
 *        or lets the user lock via `/focus` the Core Topic, Constraints, and Out-of-Scope boundaries.
 *      - Injects via `session.instructions.entry` (KV-cache friendly, survives `/compact`)
 *        and propagates automatically into child subagents (including A/B mode Coder/Reviewer).
 *   2. Execution Drift Guard:
 *      - Periodically checks multi-step tool trajectories & file edits against the Focus Anchor
 *        using an out-of-band lightweight model call (zero main-session history pollution).
 *      - Stays silent when aligned; appends a KV-cache-safe trailing correction nudge only on drift.
 *   3. Bottom Execution Recap:
 *      - When any root session finishes a turn, computes instant hard telemetry (duration, edited
 *        files excluding temp scratch, verification status, subagents used) + an out-of-band concise
 *        summary with `waitingForUser` detection pushed to TUI.
 *   4. Multi-Location Ownership Isolation:
 *      - Each plugin instance strictly handles only sessions belonging to `ctx.location.directory`,
 *        eliminating duplicate LLM calls and cross-instance state races.
 */

const PLUGIN_ID = "focus-recap"
const INSTRUCTION_ENTRY_KEY = "focus-anchor"
const CONFIG_DIR = path.join(os.homedir(), ".config", "opencode")
const CONFIG_FILE = path.join(CONFIG_DIR, "focus-recap.json")
const PLAN_DIR = path.join(os.homedir(), ".opencode", "plan")

const MAX_HISTORY_ITEMS = 10
const MAX_RECENT_ACTIONS = 16
const DRIFT_COOLDOWN_MS = 40_000
const MAX_DRIFT_CHECKS_PER_TURN = 3
const HELPER_TIMEOUT_MS = 18_000
const GIT_STATUS_TTL_MS = 3_000
const GIT_ERROR_TTL_MS = 10_000
const GIT_DEFAULT_BRANCH_TTL_MS = 60_000
const GIT_CMD_TIMEOUT_MS = 2_000

const DEFAULT_CONFIG: FocusRecapConfigPayload = {
  enabled: true,
  language: "zh",
  recapEnabled: true,
  recapShowByDefault: true,
  focusEnabled: true,
  driftGuardEnabled: true,
  gitGuardEnabled: true,
  autoSteerOnDrift: true,
  propagateToSubagents: true,
  driftCheckInterval: 8,
  helperModel: "",
}

interface StoredSessionData {
  anchor: FocusAnchorPayload | null
  history: RecapEntryPayload[]
  lastRecappedMessageID?: string
}

interface TurnTracker {
  startedAt: number
  userPrompt: string
  toolCount: number
  stepsSinceDriftCheck: number
  driftChecksDone: number
  lastDriftCheckAt: number
  lastLiveEmitAt: number
  editedFiles: Set<string>
  verifyCommands: Array<{ cmd: string; passed: boolean }>
  subagentCounts: Map<string, number>
  recentActions: string[]
  drift: DriftStatePayload
  /** Drift correction to append to the next tool result of `targetSessionID` (or the root). */
  pendingCorrection: { targetSessionID: string; text: string } | null
  driftCheckInFlight: boolean
  /**
   * Set when the root session went idle. The next tool activity (e.g. the root being woken by a
   * subagent's <background-result>, which does NOT pass through the `prompt` hook) starts a fresh
   * tracker, so per-turn drift-check budgets, durations and step counts never leak across turns.
   */
  closed: boolean
}

interface SessionMeta {
  parentID: string | null
  rootSessionID: string
  directory: string | null
  title: string
  agent: string
  model?: { providerID: string; id: string }
  fetchedAt: number
}

const TRIVIAL_PROMPT_RE =
  /^(?:ok|okay|yes|yep|yeah|sure|go|continue|done|lgtm|approved|y|n|no|1|2|3|好|好的|行|可以|同意|继续|开始|按推荐|按这个来|没问题|确认|是的|对|嗯|谢谢|thanks|thx)[\s!！。.?？,，]*$/i

function loadConfig(): FocusRecapConfigPayload {
  try {
    if (!fs.existsSync(CONFIG_FILE)) return { ...DEFAULT_CONFIG }
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")) as Partial<FocusRecapConfigPayload>
    return {
      enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_CONFIG.enabled,
      language: raw.language === "en" ? "en" : "zh",
      recapEnabled:
        typeof raw.recapEnabled === "boolean" ? raw.recapEnabled : DEFAULT_CONFIG.recapEnabled,
      recapShowByDefault:
        typeof raw.recapShowByDefault === "boolean"
          ? raw.recapShowByDefault
          : DEFAULT_CONFIG.recapShowByDefault,
      focusEnabled:
        typeof raw.focusEnabled === "boolean" ? raw.focusEnabled : DEFAULT_CONFIG.focusEnabled,
      driftGuardEnabled:
        typeof raw.driftGuardEnabled === "boolean"
          ? raw.driftGuardEnabled
          : DEFAULT_CONFIG.driftGuardEnabled,
      gitGuardEnabled:
        typeof raw.gitGuardEnabled === "boolean"
          ? raw.gitGuardEnabled
          : DEFAULT_CONFIG.gitGuardEnabled,
      autoSteerOnDrift:
        typeof raw.autoSteerOnDrift === "boolean"
          ? raw.autoSteerOnDrift
          : DEFAULT_CONFIG.autoSteerOnDrift,
      propagateToSubagents:
        typeof raw.propagateToSubagents === "boolean"
          ? raw.propagateToSubagents
          : DEFAULT_CONFIG.propagateToSubagents,
      driftCheckInterval:
        typeof raw.driftCheckInterval === "number" && Number.isFinite(raw.driftCheckInterval)
          ? Math.min(30, Math.max(4, Math.floor(raw.driftCheckInterval)))
          : DEFAULT_CONFIG.driftCheckInterval,
      helperModel: typeof raw.helperModel === "string" ? raw.helperModel.trim() : "",
    }
  } catch {
    return { ...DEFAULT_CONFIG }
  }
}

function saveConfig(cfg: FocusRecapConfigPayload): void {
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true })
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2) + "\n", "utf8")
  } catch {
    // Non-fatal.
  }
}

function cleanSingleLine(text: string, maxLen: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim()
  if (collapsed.length <= maxLen) return collapsed
  return collapsed.slice(0, Math.max(1, maxLen - 1)).trimEnd() + "…"
}

function normalizeStringArray(val: unknown, maxItems: number, maxLen: number): string[] {
  if (!Array.isArray(val)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of val) {
    if (typeof item !== "string") continue
    const cleaned = cleanSingleLine(item, maxLen)
    if (!cleaned || seen.has(cleaned.toLowerCase())) continue
    seen.add(cleaned.toLowerCase())
    out.push(cleaned)
    if (out.length >= maxItems) break
  }
  return out
}

function normalizeRecapEntry(raw: any): RecapEntryPayload | null {
  if (!raw || typeof raw !== "object" || typeof raw.id !== "string") return null
  return {
    id: raw.id,
    completedAt: typeof raw.completedAt === "number" ? raw.completedAt : Date.now(),
    durationMs: typeof raw.durationMs === "number" ? raw.durationMs : 0,
    outcome:
      raw.outcome === "failed" || raw.outcome === "interrupted" ? raw.outcome : "succeeded",
    summary: typeof raw.summary === "string" ? raw.summary : "",
    changes: typeof raw.changes === "string" ? raw.changes : "",
    nextStep: typeof raw.nextStep === "string" ? raw.nextStep : "",
    waitingForUser: typeof raw.waitingForUser === "boolean" ? raw.waitingForUser : false,
    onTopic: typeof raw.onTopic === "boolean" ? raw.onTopic : true,
    toolCount: typeof raw.toolCount === "number" ? raw.toolCount : 0,
    editedFiles: Array.isArray(raw.editedFiles)
      ? raw.editedFiles.filter((x: unknown): x is string => typeof x === "string")
      : [],
    verifyStatus:
      raw.verifyStatus === "passed" || raw.verifyStatus === "failed" ? raw.verifyStatus : "none",
    subagents: Array.isArray(raw.subagents)
      ? raw.subagents.filter((x: unknown): x is string => typeof x === "string")
      : [],
    summarizing: typeof raw.summarizing === "boolean" ? raw.summarizing : false,
  }
}

function normalizeAnchor(raw: any): FocusAnchorPayload | null {
  if (!raw || typeof raw !== "object" || typeof raw.topic !== "string" || !raw.topic.trim()) {
    return null
  }
  const source: FocusAnchorPayload["source"] =
    raw.source === "manual" || raw.source === "plan" ? raw.source : "auto"
  return {
    topic: cleanSingleLine(raw.topic, 80),
    constraints: normalizeStringArray(raw.constraints, 4, 80),
    outOfScope: normalizeStringArray(raw.outOfScope, 3, 80),
    locked: Boolean(raw.locked),
    source,
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : Date.now(),
  }
}

function extractJsonObject(raw: string): Record<string, any> | null {
  const text = raw.trim()
  if (!text) return null
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced ? fenced[1].trim() : text
  const start = candidate.indexOf("{")
  const end = candidate.lastIndexOf("}")
  if (start === -1 || end <= start) return null
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1))
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function isTempScratchPath(rawPath: string): boolean {
  if (!rawPath) return false
  const norm = rawPath.replace(/\\/g, "/")
  return (
    norm.startsWith("/tmp/") ||
    norm.startsWith("/private/tmp/") ||
    norm.startsWith("/var/folders/") ||
    norm.startsWith("/private/var/folders/")
  )
}

function isPlanFilePath(rawPath: string, workdir: string): boolean {
  if (!rawPath || !rawPath.endsWith(".md")) return false
  const resolved = path.isAbsolute(rawPath) ? rawPath : path.resolve(workdir, rawPath)
  return (
    resolved.startsWith(PLAN_DIR + path.sep) ||
    resolved.includes(`${path.sep}.opencode${path.sep}plans${path.sep}`) ||
    resolved.includes(`${path.sep}.opencode${path.sep}docs${path.sep}plans${path.sep}`)
  )
}

function toRelPath(rawPath: string, workdir: string): string {
  if (!rawPath) return ""
  const resolved = path.isAbsolute(rawPath) ? rawPath : path.resolve(workdir, rawPath)
  const rel = path.relative(workdir, resolved)
  if (!rel || rel.startsWith("..")) {
    const home = os.homedir()
    return resolved.startsWith(home) ? "~" + resolved.slice(home.length) : resolved
  }
  return rel
}

function extractSessionIDFromResult(result: any): string | undefined {
  for (const candidate of [
    result?.metadata?.sessionID,
    result?.sessionID,
    result?.output?.sessionID,
  ]) {
    if (typeof candidate === "string" && /^ses[_-]?[A-Za-z0-9_-]{6,}$/.test(candidate)) return candidate
  }
  const text =
    typeof result === "string"
      ? result
      : typeof result?.content === "string"
        ? result.content
        : JSON.stringify(result ?? "")
  const m = text.match(/\bses_[A-Za-z0-9_-]{8,}\b/)
  return m ? m[0] : undefined
}

function isChildSessionDoneFromInfo(info: any): boolean {
  const status = info?.status
  const busy = info?.time?.busy
  const idle = info?.time?.idle
  if (status === "busy" || status === "running") return false
  if (typeof busy === "number" && (typeof idle !== "number" || busy > idle)) return false
  if (
    info?.outcome ||
    info?.idleOutcome ||
    info?.idle_outcome ||
    status === "idle" ||
    (typeof idle === "number" && (typeof busy !== "number" || idle >= busy))
  ) {
    return true
  }
  return false
}

function extractShellExitCode(result: any): number | undefined {
  if (typeof result?.metadata?.exitCode === "number") return result.metadata.exitCode
  if (typeof result?.metadata?.exit === "number") return result.metadata.exit
  const text =
    typeof result === "string"
      ? result
      : typeof result?.content === "string"
        ? result.content
        : ""
  const m = text.match(/(?:exit(?:\s+code)?|status)\s*[:=]\s*(-?\d+)/i)
  return m ? Number(m[1]) : undefined
}

function appendResultNote(result: any, note: string): void {
  if (!result || typeof result !== "object") return
  if (typeof result.content === "string") {
    result.content = `${result.content}\n\n${note}`
    return
  }
  if (Array.isArray(result.content)) {
    result.content.push({ type: "text", text: `\n\n${note}` })
  }
}

function formatToolAction(toolName: string, input: any, workdir: string): string {
  const t = toolName.toLowerCase()
  if (t === "edit" || t === "write" || t === "read") {
    const p = input?.path ?? input?.filePath ?? input?.file ?? ""
    return `${t} ${p ? toRelPath(String(p), workdir) : ""}`.trim()
  }
  if (t === "shell" || t === "bash") {
    const cmd = cleanSingleLine(String(input?.command ?? ""), 90)
    return `shell: ${cmd}`
  }
  if (t === "subagent") {
    const ag = String(input?.agent ?? "subagent")
    const desc = cleanSingleLine(String(input?.description ?? ""), 50)
    return `subagent(${ag})${desc ? `: ${desc}` : ""}`
  }
  if (t === "grep" || t === "glob") {
    const pat = cleanSingleLine(String(input?.pattern ?? ""), 50)
    return `${t}: ${pat}`
  }
  return t
}

function renderAnchorInstruction(anchor: FocusAnchorPayload, forSubagent: boolean): string {
  const lines: string[] = [
    forSubagent
      ? "[Focus Anchor — Inherited Parent Session Scope]"
      : "[Focus Anchor — Active Session Scope]",
    `Core Topic: ${anchor.topic}`,
  ]
  if (anchor.constraints.length > 0) {
    lines.push("Constraints:")
    for (const c of anchor.constraints) lines.push(`- ${c}`)
  }
  if (anchor.outOfScope.length > 0) {
    lines.push("Out of Scope (DO NOT do):")
    for (const o of anchor.outOfScope) lines.push(`- ${o}`)
  }
  lines.push(
    anchor.locked
      ? "Rule (LOCKED by user): Stay strictly within the Core Topic and Constraints above. Do NOT drift into unrelated refactoring, speculative edits, or out-of-scope work."
      : "Rule: Keep execution aligned with the Core Topic and Constraints above. Avoid drifting into unrelated changes unless the user explicitly pivots to a new topic.",
  )
  return lines.join("\n")
}

function anchorFingerprint(anchor: FocusAnchorPayload | null): string {
  if (!anchor) return ""
  return JSON.stringify([anchor.topic, anchor.constraints, anchor.outOfScope, anchor.locked])
}

function extractMessageText(msg: any): string {
  if (!msg) return ""
  if (typeof msg.text === "string") return msg.text
  const parts = Array.isArray(msg.content)
    ? msg.content
    : Array.isArray(msg.parts)
      ? msg.parts
      : []
  const chunks: string[] = []
  for (const p of parts) {
    if (p?.type === "text" && typeof p.text === "string") {
      chunks.push(p.text)
    }
  }
  return chunks.join("\n").trim()
}

function heuristicHeadline(text: string, lang: "zh" | "en"): string {
  if (!text) return lang === "en" ? "Execution completed" : "执行已完成"
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/^#+\s*/, "").replace(/^\*\*|\*\*$/g, "").replace(/^[-*•]\s*/, "").trim())
    .filter((l) => l.length > 0 && !l.startsWith("```") && !l.startsWith("|") && !l.startsWith("---"))
  if (lines.length === 0) return cleanSingleLine(text, 70)
  return cleanSingleLine(lines[0], 72)
}

function heuristicWaitingForUser(text: string): boolean {
  if (!text) return false
  const tail = text.slice(-260)
  return /[？?]\s*$/.test(tail) || /(?:请确认|请选择|要我.*吗|是否需要|选\s*[12AB]|回复\s*GO)/i.test(tail)
}

function detectChinesePreference(text: string): boolean {
  return /[\u4e00-\u9fff]/.test(text)
}

function createEmptyDrift(): DriftStatePayload {
  return {
    status: "unchecked",
    reason: "",
    checkedAt: 0,
    stepCount: 0,
  }
}

function createTurnTracker(userPrompt: string): TurnTracker {
  return {
    startedAt: Date.now(),
    userPrompt,
    toolCount: 0,
    stepsSinceDriftCheck: 0,
    driftChecksDone: 0,
    lastDriftCheckAt: 0,
    lastLiveEmitAt: 0,
    editedFiles: new Set(),
    verifyCommands: [],
    subagentCounts: new Map(),
    recentActions: [],
    drift: createEmptyDrift(),
    pendingCorrection: null,
    driftCheckInFlight: false,
    closed: false,
  }
}

function parsePlanMarkdown(planPath: string): {
  title: string
  goals: string[]
  outOfScope: string[]
} | null {
  try {
    if (!fs.existsSync(planPath)) return null
    const content = fs.readFileSync(planPath, "utf8").slice(0, 12_000)
    const lines = content.split(/\r?\n/)
    let title = ""
    const goals: string[] = []
    const outOfScope: string[] = []
    let section: "none" | "goal" | "out" = "none"

    for (const rawLine of lines) {
      const line = rawLine.trim()
      if (!title && line.startsWith("# ")) {
        title = cleanSingleLine(cleanAnchorText(line.slice(2)), 72)
        continue
      }
      if (/^#{2,3}\s+/.test(line)) {
        const heading = line.replace(/^#{2,3}\s+/, "").toLowerCase()
        if (/(?:non-?goal|out\s*of\s*scope|不做|不涉及|边界外|排除)/.test(heading)) {
          section = "out"
        } else if (/(?:goal|objective|scope|target|目标|约束|要求|范围)/.test(heading)) {
          section = "goal"
        } else {
          section = "none"
        }
        continue
      }
      const bullet = line.match(/^[-*•]\s+(.+)/)
      if (bullet) {
        const item = cleanSingleLine(cleanAnchorText(bullet[1]), 76)
        if (!item) continue
        if (section === "goal" && goals.length < 4) goals.push(item)
        else if (section === "out" && outOfScope.length < 3) outOfScope.push(item)
      }
    }

    if (!title && goals.length === 0) return null
    return { title: title || goals[0] || "", goals, outOfScope }
  } catch {
    return null
  }
}

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    let config = loadConfig()
    const localDir = path.resolve(ctx.location.directory)

    const sessionMetaCache = new Map<string, SessionMeta>()
    const activeTurns = new Map<string, TurnTracker>()
    const runningRoots = new Set<string>()
    const runningChildrenByRoot = new Map<string, Set<string>>()
    const childLastVerifiedAt = new Map<string, number>()
    const syncedAnchorHashBySession = new Map<string, string>()
    /** Per-session serialization tail for `syncAnchorToSession` so concurrent boundaries never race. */
    const anchorSyncInFlight = new Map<string, Promise<void>>()
    const recapInFlight = new Set<string>()
    const recapRerun = new Map<string, { outcome: RecapOutcome; force: boolean; turn: TurnTracker | undefined }>()
    const anchorInFlight = new Set<string>()
    /** Anchor fingerprint last delivered to each child session via its subagent prompt. */
    const childAnchorHash = new Map<string, string>()
    /** Root sessions whose stale anchor entry was already removed while the plugin is disabled. */
    const disabledCleanupDone = new Set<string>()
    /** Debounced terminal events per root: idle + execution.* may both fire for one execution. */
    const pendingRecap = new Map<
      string,
      { timer: ReturnType<typeof setTimeout>; outcome: RecapOutcome; turn: TurnTracker | undefined }
    >()
    const RECAP_DEBOUNCE_MS = 400
    /** When each root's last turn segment was closed (to recognize late duplicate terminal events). */
    const lastCloseAt = new Map<string, number>()
    const LATE_TERMINAL_EVENT_WINDOW_MS = 2_000
    /** Anchor fingerprint actually appended to a given subagent tool input (read back in execute.after). */
    const sentAnchorByInput = new WeakMap<object, string>()
    /**
     * Subagents that must always start with fresh context (ab-mode blind reviewers): another plugin may
     * strip a mistakenly passed `sessionID`, so never skip their anchor block based on a resumed child.
     */
    const FRESH_CONTEXT_SUBAGENTS = new Set([
      "plan-review-arch",
      "plan-review-impl",
      "architect-review",
      "coder-review",
    ])

    const storageKey = (rootSessionID: string) => `focus-recap:session:${rootSessionID}`

    const getStored = async (rootSessionID: string): Promise<StoredSessionData> => {
      try {
        const raw = (await ctx.storage.get(storageKey(rootSessionID))) as
          | Partial<StoredSessionData>
          | undefined
        const history = Array.isArray(raw?.history)
          ? raw.history
              .map(normalizeRecapEntry)
              .filter((x): x is RecapEntryPayload => x !== null)
              .slice(0, MAX_HISTORY_ITEMS)
          : []
        return {
          anchor: normalizeAnchor(raw?.anchor),
          history,
          lastRecappedMessageID:
            typeof raw?.lastRecappedMessageID === "string" ? raw.lastRecappedMessageID : undefined,
        }
      } catch {
        return { anchor: null, history: [] }
      }
    }

    const saveStored = async (rootSessionID: string, data: StoredSessionData): Promise<void> => {
      try {
        await ctx.storage.set(storageKey(rootSessionID), data as any)
      } catch {
        // Non-fatal.
      }
    }

    /**
     * Serialized read-modify-write of a root's stored data. Every writer goes through here, so a slow
     * writer (e.g. recap awaiting the session transcript) can no longer overwrite a concurrent anchor
     * change such as a manual `/focus` lock with its stale copy.
     */
    const storeLocks = new Map<string, Promise<unknown>>()
    const updateStored = <T>(
      rootSessionID: string,
      mutate: (data: StoredSessionData) => T | { skipSave: true; value: T },
    ): Promise<T> => {
      const prev = storeLocks.get(rootSessionID) ?? Promise.resolve()
      const next = prev
        .catch(() => {})
        .then(async () => {
          const data = await getStored(rootSessionID)
          const out = mutate(data) as any
          if (out && typeof out === "object" && out.skipSave === true) return out.value as T
          await saveStored(rootSessionID, data)
          return out as T
        })
      storeLocks.set(rootSessionID, next)
      void next
        .catch(() => {})
        .then(() => {
          if (storeLocks.get(rootSessionID) === next) storeLocks.delete(rootSessionID)
        })
      return next
    }

    const resolveSessionMeta = async (sessionID: string, force = false): Promise<SessionMeta> => {
      const cached = sessionMetaCache.get(sessionID)
      if (cached && !force && Date.now() - cached.fetchedAt < 30_000) {
        return cached
      }
      let parentID: string | null = null
      let directory: string | null = cached?.directory ?? null
      let title = cached?.title ?? ""
      let agent = cached?.agent ?? ""
      let model = cached?.model
      let rootSessionID = sessionID
      try {
        const resp = await ctx.session.get({ sessionID })
        const info = ((resp as any)?.data ?? resp) as any
        parentID = typeof info?.parentID === "string" && info.parentID ? info.parentID : null
        if (typeof info?.directory === "string" && info.directory) directory = info.directory
        if (typeof info?.title === "string" && info.title) title = info.title
        if (typeof info?.agent === "string" && info.agent) agent = info.agent
        if (info?.model?.providerID && info?.model?.id) {
          model = { providerID: String(info.model.providerID), id: String(info.model.id) }
        }
        let cursor = parentID
        let hops = 0
        while (cursor && hops < 5) {
          rootSessionID = cursor
          const pCached = sessionMetaCache.get(cursor)
          if (pCached && Date.now() - pCached.fetchedAt < 60_000) {
            rootSessionID = pCached.rootSessionID
            if (!directory && pCached.directory) directory = pCached.directory
            if (!title && pCached.title) title = pCached.title
            break
          }
          try {
            const pResp = await ctx.session.get({ sessionID: cursor })
            const pInfo = ((pResp as any)?.data ?? pResp) as any
            if (!directory && typeof pInfo?.directory === "string" && pInfo.directory) {
              directory = pInfo.directory
            }
            if (!title && typeof pInfo?.title === "string" && pInfo.title) {
              title = pInfo.title
            }
            const nextParent =
              typeof pInfo?.parentID === "string" && pInfo.parentID ? pInfo.parentID : null
            if (!nextParent) {
              rootSessionID = cursor
              break
            }
            cursor = nextParent
          } catch {
            break
          }
          hops += 1
        }
      } catch {
        // Keep best-effort fallback.
      }
      const meta: SessionMeta = {
        parentID,
        rootSessionID,
        directory,
        title,
        agent,
        model,
        fetchedAt: Date.now(),
      }
      sessionMetaCache.set(sessionID, meta)
      return meta
    }

    const isOwnedByThisLocation = (meta: SessionMeta): boolean => {
      if (!meta.directory) return true
      try {
        return path.resolve(meta.directory) === localDir
      } catch {
        return meta.directory === ctx.location.directory
      }
    }

    let smallModelCache: { at: number; ref: { providerID: string; id: string } | undefined } | null = null
    const resolveHelperModel = async (
      sessionID: string,
    ): Promise<{ providerID: string; id: string } | undefined> => {
      // 1. Explicit plugin config
      const configured = parseModelRef(config.helperModel)
      if (configured) return configured
      // 2. OpenCode's `small_model` (project opencode.json first, then global): recap / anchor / drift
      //    calls are tiny classification tasks and must never silently run on the expensive main model.
      if (!smallModelCache || Date.now() - smallModelCache.at > 60_000) {
        smallModelCache = {
          at: Date.now(),
          ref: readSmallModelFromConfigs([
            path.join(localDir, "opencode.json"),
            path.join(localDir, ".opencode", "opencode.json"),
            path.join(CONFIG_DIR, "opencode.json"),
          ]),
        }
      }
      if (smallModelCache.ref) return smallModelCache.ref
      // 3. Host default model, then the session's own model
      try {
        const def = await ctx.model.default()
        const d = ((def as any)?.data ?? def) as any
        if (d?.providerID && (d?.modelID || d?.id)) {
          return { providerID: String(d.providerID), id: String(d.modelID ?? d.id) }
        }
      } catch {
        // Fall through.
      }
      const meta = await resolveSessionMeta(sessionID)
      if (meta.model) return meta.model
      return undefined
    }

    const generateHelperText = async (
      sessionID: string,
      prompt: string,
    ): Promise<string | null> => {
      const model = await resolveHelperModel(sessionID)
      if (!model) return null
      const genApi = (ctx as any)?.experimental?.generate?.text ?? (ctx as any)?.generate?.text
      if (typeof genApi !== "function") return null

      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), HELPER_TIMEOUT_MS)
      try {
        const res = await genApi(
          {
            model,
            prompt,
          },
          { signal: controller.signal },
        )
        const payload = (res as any)?.data ?? res
        if (typeof payload === "string") return payload
        if (typeof payload?.text === "string") return payload.text
        return null
      } catch {
        return null
      } finally {
        clearTimeout(timer)
      }
    }

    const syncAnchorToSession = async (
      targetSessionID: string,
      anchor: FocusAnchorPayload | null,
      forSubagent: boolean,
    ): Promise<void> => {
      // Serialize per session: idle + prompt boundaries can fire concurrently, and both used to
      // observe the same stale `syncedAnchorHashBySession` then issue duplicate `entry.put` calls.
      const previous = anchorSyncInFlight.get(targetSessionID) ?? Promise.resolve()
      const task = previous.catch(() => {}).then(async () => {
        const effectiveAnchor = config.enabled && config.focusEnabled ? anchor : null
        const nextHash = effectiveAnchor
          ? `${forSubagent ? "sub:" : "root:"}${anchorFingerprint(effectiveAnchor)}`
          : ""
        const prevHash = syncedAnchorHashBySession.get(targetSessionID)
        if (prevHash === nextHash) return

        try {
          if (effectiveAnchor) {
            await ctx.session.instructions.entry.put({
              sessionID: targetSessionID,
              key: INSTRUCTION_ENTRY_KEY,
              value: renderAnchorInstruction(effectiveAnchor, forSubagent),
            })
          } else if (prevHash !== undefined) {
            await ctx.session.instructions.entry.remove({
              sessionID: targetSessionID,
              key: INSTRUCTION_ENTRY_KEY,
            })
          }
          syncedAnchorHashBySession.set(targetSessionID, nextHash)
        } catch {
          // Non-fatal: session may be closed or ephemeral.
        }
      })
      anchorSyncInFlight.set(targetSessionID, task)
      try {
        await task
      } finally {
        if (anchorSyncInFlight.get(targetSessionID) === task) {
          anchorSyncInFlight.delete(targetSessionID)
        }
      }
    }

    /**
     * KV-cache-aware root anchor sync: the anchor instruction entry is only (re)written at turn
     * boundaries (prompt admission / root idle), never in the middle of a running tool loop.
     * Mid-turn anchor changes are still enforced immediately via the Drift Guard (which reads storage).
     */
    const syncRootAnchorAtBoundary = async (rootSessionID: string): Promise<void> => {
      if (runningRoots.has(rootSessionID)) return
      const stored = await getStored(rootSessionID)
      await syncAnchorToSession(rootSessionID, stored.anchor, false)
    }

    const removeAnchorEntriesEverywhere = async (): Promise<void> => {
      for (const [sid, hash] of Array.from(syncedAnchorHashBySession.entries())) {
        if (hash) await syncAnchorToSession(sid, null, false)
      }
      childAnchorHash.clear()
    }

    // Local git safety probing (zero LLM cost, no optional index locks, short-lived caches).
    const gitStatusCache = new Map<
      string,
      { at: number; payload: GitSafetyPayload | null; ok: boolean }
    >()
    const gitDefaultBranchCache = new Map<string, { at: number; branch: string }>()
    const gitProbeInFlight = new Map<string, Promise<GitSafetyPayload | null>>()
    /** Bumped on invalidation so an older in-flight probe cannot overwrite a newer cached result. */
    const gitProbeEpoch = new Map<string, number>()

    const normalizeGitDir = (dir: string): string => {
      try {
        return path.resolve(dir)
      } catch {
        return dir
      }
    }

    const runGit = (dir: string, args: string[], timeoutMs = GIT_CMD_TIMEOUT_MS): Promise<string | null> =>
      new Promise((resolve) => {
        try {
          execFile(
            "git",
            args,
            { cwd: dir, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
            (err, stdout) => {
              if (err) resolve(null)
              else resolve(typeof stdout === "string" ? stdout : String(stdout ?? ""))
            },
          )
        } catch {
          resolve(null)
        }
      })

    const resolveGitDefaultBranch = async (dir: string): Promise<string> => {
      const cached = gitDefaultBranchCache.get(dir)
      if (cached && Date.now() - cached.at < GIT_DEFAULT_BRANCH_TTL_MS) return cached.branch
      let branch = ""
      const sym = await runGit(dir, [
        "symbolic-ref",
        "--quiet",
        "--short",
        "refs/remotes/origin/HEAD",
      ])
      if (sym) {
        const ref = sym.trim()
        if (ref) {
          const slash = ref.indexOf("/")
          branch = slash >= 0 && slash < ref.length - 1 ? ref.slice(slash + 1) : ref
        }
      }
      if (!branch) {
        if ((await runGit(dir, ["show-ref", "--verify", "--quiet", "refs/heads/main"])) !== null) {
          branch = "main"
        } else if (
          (await runGit(dir, ["show-ref", "--verify", "--quiet", "refs/heads/master"])) !== null
        ) {
          branch = "master"
        }
      }
      gitDefaultBranchCache.set(dir, { at: Date.now(), branch })
      return branch
    }

    const probeGitSafety = async (
      rawDir: string,
      opts?: { force?: boolean },
    ): Promise<GitSafetyPayload | null> => {
      const dir = normalizeGitDir(rawDir)
      if (!opts?.force) {
        const cached = gitStatusCache.get(dir)
        if (cached) {
          const ttl = cached.ok ? GIT_STATUS_TTL_MS : GIT_ERROR_TTL_MS
          if (Date.now() - cached.at < ttl) return cached.payload
        }
      }
      const existing = gitProbeInFlight.get(dir)
      if (existing && !opts?.force) return existing
      if (existing) {
        try {
          await existing
        } catch {
          // Ignore; a forced probe starts fresh below.
        }
      }

      const epoch = gitProbeEpoch.get(dir) ?? 0
      const remember = (entry: { at: number; payload: GitSafetyPayload | null; ok: boolean }) => {
        if ((gitProbeEpoch.get(dir) ?? 0) === epoch) gitStatusCache.set(dir, entry)
      }
      const task = (async (): Promise<GitSafetyPayload | null> => {
        try {
          const stdout = await runGit(dir, [
            "--no-optional-locks",
            "status",
            "--porcelain=v2",
            "--branch",
          ])
          if (stdout === null) {
            remember({ at: Date.now(), payload: null, ok: false })
            return null
          }
          const parsed = parseGitStatusPorcelainV2(stdout)
          const defaultBranch = await resolveGitDefaultBranch(dir)
          const isDefaultBranch = computeIsDefaultBranch(parsed.branch, defaultBranch)
          let unmergedCount = 0
          if (!isDefaultBranch && defaultBranch && !parsed.isInitial) {
            const bases = [
              `refs/heads/${defaultBranch}`,
              `refs/remotes/origin/${defaultBranch}`,
            ]
            for (const base of bases) {
              const out = await runGit(dir, ["rev-list", "--count", `${base}..HEAD`])
              if (out !== null) {
                const n = Number.parseInt(out.trim(), 10)
                unmergedCount = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
                break
              }
            }
          }
          const payload: GitSafetyPayload = {
            branch: parsed.branch,
            defaultBranch,
            isDefaultBranch,
            dirtyCount: parsed.dirtyCount,
            aheadCount: parsed.aheadCount,
            hasUpstream: parsed.hasUpstream,
            unmergedCount,
            level: classifyGitSafety({
              branch: parsed.branch,
              isDefaultBranch,
              dirtyCount: parsed.dirtyCount,
              aheadCount: parsed.aheadCount,
              hasUpstream: parsed.hasUpstream,
              unmergedCount,
            }),
          }
          remember({ at: Date.now(), payload, ok: true })
          return payload
        } catch {
          remember({ at: Date.now(), payload: null, ok: false })
          return null
        }
      })()
      gitProbeInFlight.set(dir, task)
      try {
        return await task
      } finally {
        if (gitProbeInFlight.get(dir) === task) gitProbeInFlight.delete(dir)
      }
    }

    const invalidateGitCache = (rawDir: string): void => {
      const dir = normalizeGitDir(rawDir)
      gitProbeEpoch.set(dir, (gitProbeEpoch.get(dir) ?? 0) + 1)
      gitStatusCache.delete(dir)
      gitProbeInFlight.delete(dir)
    }

    const buildSessionState = async (
      rootSessionID: string,
      gitForce = false,
    ): Promise<FocusRecapSessionState> => {
      const meta = sessionMetaCache.get(rootSessionID)
      const [stored, git] = await Promise.all([
        getStored(rootSessionID),
        config.enabled && config.gitGuardEnabled
          ? probeGitSafety(meta?.directory || localDir, { force: gitForce }).catch(() => null)
          : Promise.resolve(null),
      ])
      const turn = activeTurns.get(rootSessionID)
      return {
        rootSessionID,
        running: runningRoots.has(rootSessionID),
        activeSubagents: runningChildrenByRoot.get(rootSessionID)?.size ?? 0,
        agent: meta?.agent ?? "",
        liveSteps: turn?.toolCount ?? 0,
        liveEditedCount: turn?.editedFiles.size ?? 0,
        anchor: stored.anchor,
        latestRecap: stored.history[0] ?? null,
        historyCount: stored.history.length,
        drift: turn?.drift ?? createEmptyDrift(),
        git,
        updatedAt: Date.now(),
      }
    }

    let rpcReg: Awaited<ReturnType<typeof ctx.rpc.register<typeof FocusRecapRpc>>> | null = null

    /** Host-verify tracked children (5s cooldown each) and prune any that already finished. */
    const verifyRunningChildren = async (rootID: string): Promise<void> => {
      const children = runningChildrenByRoot.get(rootID)
      if (!children || children.size === 0) return
      const now = Date.now()
      const due: string[] = []
      for (const cid of children) {
        if (now - (childLastVerifiedAt.get(cid) ?? 0) >= 5_000) due.push(cid)
      }
      if (due.length === 0) return
      const results = await Promise.allSettled(
        due.map(async (cid) => {
          const resp = await ctx.session.get({ sessionID: cid })
          return { cid, info: ((resp as any)?.data ?? resp) as any }
        }),
      )
      let changed = false
      for (let i = 0; i < results.length; i++) {
        const cid = due[i]
        const r = results[i]
        if (r.status === "fulfilled") {
          childLastVerifiedAt.set(cid, Date.now())
          if (isChildSessionDoneFromInfo(r.value.info)) {
            if (children.delete(cid)) changed = true
            childLastVerifiedAt.delete(cid)
          }
        } else {
          const msg = String((r.reason as any)?.message ?? r.reason ?? "")
          if (/not[\s_-]?found|404/i.test(msg)) {
            if (children.delete(cid)) changed = true
            childLastVerifiedAt.delete(cid)
          }
        }
      }
      if (children.size === 0) runningChildrenByRoot.delete(rootID)
      if (changed) await emitState(rootID)
    }

    const emitState = async (rootSessionID: string): Promise<FocusRecapSessionState> => {
      const state = await buildSessionState(rootSessionID)
      if (rpcReg) {
        void rpcReg.events.emit("state", state).catch(() => {})
      }
      return state
    }

    const buildConversationSnippet = async (rootSessionID: string): Promise<string> => {
      try {
        const ctxResp = await ctx.session.context({ sessionID: rootSessionID })
        const msgs = Array.isArray(ctxResp)
          ? ctxResp
          : Array.isArray((ctxResp as any)?.data)
            ? (ctxResp as any).data
            : []
        const lines: string[] = []
        let userCount = 0
        let assistantCount = 0
        for (let i = msgs.length - 1; i >= 0 && lines.length < 6; i--) {
          const m = msgs[i]
          const role = m?.type ?? m?.role
          const txt = extractMessageText(m)
          if (!txt) continue
          if (role === "user" && userCount < 4) {
            userCount += 1
            lines.unshift(`User: ${cleanSingleLine(txt, 220)}`)
          } else if (role === "assistant" && assistantCount < 2) {
            assistantCount += 1
            lines.unshift(`Assistant: ${cleanSingleLine(txt, 220)}`)
          }
        }
        return lines.join("\n")
      } catch {
        return ""
      }
    }

    const updateFocusAnchorFromPrompt = async (
      rootSessionID: string,
      userText: string,
      forceRefresh = false,
    ): Promise<void> => {
      if (!config.enabled || !config.focusEnabled) return
      if (anchorInFlight.has(rootSessionID)) return

      const trimmed = userText.trim()
      if (!forceRefresh) {
        if (trimmed.length < 4 || TRIVIAL_PROMPT_RE.test(trimmed)) return
        if (trimmed.startsWith("/")) return
      }

      const stored = await getStored(rootSessionID)
      if (!forceRefresh && stored.anchor?.locked) return

      anchorInFlight.add(rootSessionID)
      try {
        const meta = await resolveSessionMeta(rootSessionID)
        const latestRecap = stored.history[0]
        const needTranscript = forceRefresh || !stored.anchor || trimmed.length < 24
        const recentTranscript = needTranscript
          ? await buildConversationSnippet(rootSessionID)
          : ""

        const preferZh = config.language !== "en"

        const prevBlock = stored.anchor
          ? JSON.stringify({
              topic: stored.anchor.topic,
              constraints: stored.anchor.constraints,
              outOfScope: stored.anchor.outOfScope,
              source: stored.anchor.source,
            })
          : "null"

        const promptParts = [
          "You maintain a concrete, high-signal Focus Anchor for a coding assistant session so execution never drifts off-topic.",
          `Session Title: ${meta.title || "(untitled)"}`,
          `Previous Focus Anchor: ${prevBlock}`,
          latestRecap
            ? `Latest Completed Turn Recap: ${latestRecap.summary}${latestRecap.changes ? ` | ${latestRecap.changes}` : ""}`
            : "",
          recentTranscript ? `Recent Conversation Context:\n${recentTranscript}` : "",
          trimmed ? `Latest User Message: ${trimmed.slice(0, 1200)}` : "",
          "",
          "CRITICAL Rules:",
          "1. Ground `topic` in the CONCRETE subject (specific plugin, repo, service, bug, PR, or feature) from the context above.",
          '2. NEVER output vague meta-topics like "评估现有方案做得更好", "继续修复代码问题", "处理这个问题", or "review and improve". Always name the actual subject!',
          forceRefresh || !stored.anchor
            ? "3. Produce a fresh anchor from the context."
            : '3. STABILITY FIRST: if the Previous Focus Anchor still covers the latest message (follow-ups like "做得更好", "继续", "按方案A做", answers to questions, small refinements), return exactly {"keep":true}. Do NOT re-word an anchor that is still correct.',
          '4. Only return a new anchor when the user explicitly pivots to a different subject ("pivot": true) or adds a material NEW constraint / out-of-scope item ("pivot": false). If Previous source is "plan", only a real pivot to an unrelated task may replace it.',
          `5. Write values in ${preferZh ? "concise Chinese" : "concise English"}.`,
          "6. Return STRICT JSON only (no markdown prose), either:",
          '{"keep":true}',
          "or",
          '{"pivot":false,"topic":"<=56 chars concrete goal naming the actual target","constraints":["0-4 short concrete rules"],"outOfScope":["0-3 explicit do-not-do items"]}',
        ].filter(Boolean)

        const raw = await generateHelperText(rootSessionID, promptParts.join("\n"))
        const parsed = raw ? extractJsonObject(raw) : null

        let nextAnchor: FocusAnchorPayload | null = null
        const decision = decideAnchorUpdate(stored.anchor, parsed, forceRefresh)
        if (decision.action === "replace") {
          nextAnchor = {
            topic: cleanSingleLine(String(decision.topic), 72),
            constraints: normalizeStringArray(decision.constraints, 4, 80),
            outOfScope: normalizeStringArray(decision.outOfScope, 3, 80),
            locked: false,
            source: "auto",
            updatedAt: Date.now(),
          }
        } else if (!stored.anchor && trimmed) {
          nextAnchor = {
            topic: cleanSingleLine(meta.title || trimmed, 72),
            constraints: [],
            outOfScope: [],
            locked: false,
            source: "auto",
            updatedAt: Date.now(),
          }
        }

        if (!nextAnchor) return

        const changed = await updateStored(rootSessionID, (fresh) => {
          if (!forceRefresh && fresh.anchor?.locked) return { skipSave: true as const, value: false }
          if (anchorFingerprint(fresh.anchor) === anchorFingerprint(nextAnchor)) {
            return { skipSave: true as const, value: false }
          }
          fresh.anchor = nextAnchor
          return true
        })
        if (!changed) return
        // Entry rewrite is deferred to the next turn boundary if a turn is running.
        await syncRootAnchorAtBoundary(rootSessionID)
        await emitState(rootSessionID)
      } finally {
        anchorInFlight.delete(rootSessionID)
      }
    }

    const syncPlanToFocusAnchor = async (rootSessionID: string, planPath: string): Promise<void> => {
      if (!config.enabled || !config.focusEnabled) return
      const parsed = parsePlanMarkdown(planPath)
      if (!parsed || !parsed.title) return

      const changed = await updateStored(rootSessionID, (stored) => {
        // Respect user's manually locked topic
        if (stored.anchor?.locked && stored.anchor.source === "manual") {
          return { skipSave: true as const, value: false }
        }
        const nextAnchor: FocusAnchorPayload = {
          topic: parsed.title,
          constraints: parsed.goals.length > 0 ? parsed.goals : stored.anchor?.constraints ?? [],
          outOfScope:
            parsed.outOfScope.length > 0 ? parsed.outOfScope : stored.anchor?.outOfScope ?? [],
          locked: false,
          source: "plan",
          updatedAt: Date.now(),
        }
        if (anchorFingerprint(stored.anchor) === anchorFingerprint(nextAnchor)) {
          return { skipSave: true as const, value: false }
        }
        stored.anchor = nextAnchor
        return true
      })
      if (!changed) return
      await syncRootAnchorAtBoundary(rootSessionID)
      await emitState(rootSessionID)
    }

    const runDriftCheck = async (
      rootSessionID: string,
      actingSessionID: string,
      turn: TurnTracker,
    ): Promise<void> => {
      if (!config.enabled || !config.focusEnabled || !config.driftGuardEnabled) return
      if (turn.driftCheckInFlight) return
      if (turn.driftChecksDone >= MAX_DRIFT_CHECKS_PER_TURN) return
      if (Date.now() - turn.lastDriftCheckAt < DRIFT_COOLDOWN_MS) return

      const stored = await getStored(rootSessionID)
      const anchor = stored.anchor
      if (!anchor) return

      turn.driftCheckInFlight = true
      turn.lastDriftCheckAt = Date.now()
      turn.stepsSinceDriftCheck = 0
      turn.driftChecksDone += 1

      try {
        const preferZh = config.language !== "en"
        const editedList = Array.from(turn.editedFiles).slice(0, 12)
        const prompt = [
          "You are a strict, low-false-positive Drift Guard for a coding agent.",
          `Focus Anchor Topic: ${anchor.topic}`,
          `Constraints: ${anchor.constraints.length ? anchor.constraints.join("; ") : "(none)"}`,
          `Out of Scope: ${anchor.outOfScope.length ? anchor.outOfScope.join("; ") : "(none)"}`,
          `Latest User Prompt: ${turn.userPrompt.slice(0, 500)}`,
          `Files Edited This Turn: ${editedList.length ? editedList.join(", ") : "(none yet)"}`,
          `Recent Tool Actions (${turn.toolCount} total steps):`,
          ...turn.recentActions.slice(-12).map((a) => `- ${a}`),
          "",
          "Rules:",
          "- Reading files, grepping, checking logs, running builds/tests, or small prerequisite fixes are ALIGNED (NOT drift).",
          '- Only mark "off-track" when the agent is clearly editing unrelated modules, refactoring unrequested systems, or violating explicit Constraints/Out of Scope.',
          '- Mark "warning" only for borderline scope creep.',
          `- Write reason & correction in ${preferZh ? "concise Chinese" : "concise English"}.`,
          'Return STRICT JSON only: {"status":"aligned"|"warning"|"off-track","reason":"<=60 chars","correction":"<=120 chars imperative reminder if not aligned, else empty string"}',
        ].join("\n")

        const raw = await generateHelperText(rootSessionID, prompt)
        const parsed = raw ? extractJsonObject(raw) : null
        if (!parsed) return

        const st =
          parsed.status === "off-track" || parsed.status === "warning" || parsed.status === "aligned"
            ? (parsed.status as DriftStatePayload["status"])
            : "aligned"
        const reason = typeof parsed.reason === "string" ? cleanSingleLine(parsed.reason, 72) : ""
        const correction =
          typeof parsed.correction === "string" ? cleanSingleLine(parsed.correction, 160) : ""

        turn.drift = {
          status: st,
          reason,
          checkedAt: Date.now(),
          stepCount: turn.toolCount,
        }

        if (
          config.autoSteerOnDrift &&
          (st === "off-track" || (st === "warning" && anchor.locked))
        ) {
          const nudge =
            correction || `Stop unrelated work and refocus strictly on: ${anchor.topic}`
          // Routed to the session whose activity triggered the check (or the root orchestrator) —
          // never to an unrelated parallel sibling. Delivered by APPENDING to a tool result only,
          // so no instruction entry / system prefix changes (KV cache safe).
          turn.pendingCorrection = {
            targetSessionID: actingSessionID,
            text: `[focus-recap DRIFT GUARD · ${st.toUpperCase()}] ${
              reason ? `${reason}. ` : ""
            }${nudge} (Focus Topic: ${anchor.topic})`,
          }
        }

        await emitState(rootSessionID)
      } finally {
        turn.driftCheckInFlight = false
      }
    }

    const generateRecapForRoot = async (
      rootSessionID: string,
      outcome: "succeeded" | "failed" | "interrupted",
      force = false,
      turnOverride?: TurnTracker,
    ): Promise<void> => {
      if (!config.enabled || !config.recapEnabled) return
      if (recapInFlight.has(rootSessionID)) {
        // Previously dropped silently: a turn that ended while the last recap's helper call (<=18s)
        // was still running never got a recap. Queue one re-run (latest turn, most severe outcome).
        const queued = recapRerun.get(rootSessionID)
        recapRerun.set(rootSessionID, {
          outcome: strongerOutcome(queued?.outcome, outcome),
          force: force || Boolean(queued?.force),
          turn: turnOverride ?? queued?.turn,
        })
        return
      }
      recapInFlight.add(rootSessionID)

      try {
        const stored = await getStored(rootSessionID)
        const turn = turnOverride ?? activeTurns.get(rootSessionID)

        let msgs: any[] = []
        try {
          const ctxResp = await ctx.session.context({ sessionID: rootSessionID })
          msgs = Array.isArray(ctxResp)
            ? ctxResp
            : Array.isArray((ctxResp as any)?.data)
              ? (ctxResp as any).data
              : []
        } catch {
          msgs = []
        }

        let lastUserIdx = -1
        for (let i = msgs.length - 1; i >= 0; i--) {
          const role = msgs[i]?.type ?? msgs[i]?.role
          if (role === "user") {
            lastUserIdx = i
            break
          }
        }

        const turnAssistants: any[] = []
        if (lastUserIdx >= 0) {
          for (let i = lastUserIdx + 1; i < msgs.length; i++) {
            const role = msgs[i]?.type ?? msgs[i]?.role
            if (role === "assistant") turnAssistants.push(msgs[i])
          }
        }

        let lastAssistantWithText: any = null
        let matchedEarlierTurn = false
        let earlierTurnAssistants: any[] = []
        for (let i = turnAssistants.length - 1; i >= 0; i--) {
          if (extractMessageText(turnAssistants[i])) {
            lastAssistantWithText = turnAssistants[i]
            break
          }
        }
        if (!lastAssistantWithText) {
          for (let i = msgs.length - 1; i >= 0; i--) {
            const m = msgs[i]
            if ((m?.type ?? m?.role) === "assistant" && extractMessageText(m)) {
              lastAssistantWithText = m
              matchedEarlierTurn = true
              let uIdx = -1
              for (let j = i - 1; j >= 0; j--) {
                if ((msgs[j]?.type ?? msgs[j]?.role) === "user") {
                  uIdx = j
                  break
                }
              }
              lastUserIdx = uIdx
              for (let j = Math.max(0, uIdx + 1); j <= i; j++) {
                if ((msgs[j]?.type ?? msgs[j]?.role) === "assistant") {
                  earlierTurnAssistants.push(msgs[j])
                }
              }
              break
            }
          }
        }

        const effectiveAssistants = matchedEarlierTurn ? earlierTurnAssistants : turnAssistants
        const effectiveTurn = matchedEarlierTurn ? undefined : turn
        const lastAssistant =
          lastAssistantWithText ?? effectiveAssistants[effectiveAssistants.length - 1] ?? null
        const lastUser = lastUserIdx >= 0 ? msgs[lastUserIdx] : null

        if (!lastAssistant && !effectiveTurn?.toolCount) return

        const assistantID = String(lastAssistant?.id ?? `turn_${Date.now()}`)
        if (!force && stored.lastRecappedMessageID === assistantID) {
          return
        }

        // Reconstruct telemetry from context messages when live `effectiveTurn` isn't available
        const inferredEdited = new Set<string>(
          effectiveTurn ? Array.from(effectiveTurn.editedFiles) : [],
        )
        const inferredSubagents = new Map<string, number>(
          effectiveTurn ? Array.from(effectiveTurn.subagentCounts.entries()) : [],
        )
        let inferredTools = effectiveTurn?.toolCount ?? 0
        if (!effectiveTurn && effectiveAssistants.length > 0) {
          const workdir = ctx.location.directory
          for (const am of effectiveAssistants) {
            const parts = Array.isArray(am?.content) ? am.content : []
            for (const p of parts) {
              if (p?.type === "tool") {
                inferredTools += 1
                const tn = String(p?.name ?? "").toLowerCase()
                if (tn === "edit" || tn === "write" || tn === "patch" || tn === "apply_patch") {
                  const rawP = p?.state?.input?.path ?? p?.state?.input?.filePath
                  if (typeof rawP === "string" && rawP && !isTempScratchPath(rawP)) {
                    inferredEdited.add(toRelPath(rawP, workdir))
                  }
                } else if (tn === "subagent") {
                  const ag = String(p?.state?.input?.agent ?? "subagent")
                  inferredSubagents.set(ag, (inferredSubagents.get(ag) ?? 0) + 1)
                }
              }
            }
          }
        }

        const assistantText = extractMessageText(lastAssistant)
        const userText = effectiveTurn?.userPrompt || extractMessageText(lastUser)
        if (!assistantText && inferredTools === 0) return

        const completedAt = effectiveTurn
          ? Date.now()
          : typeof lastAssistant?.time?.completed === "number"
            ? lastAssistant.time.completed
            : typeof lastAssistant?.time?.streamed === "number"
              ? lastAssistant.time.streamed
              : Date.now()
        const inferredStart =
          effectiveTurn?.startedAt ??
          (typeof lastUser?.time?.created === "number" ? lastUser.time.created : completedAt)
        const durationMs = Math.max(0, completedAt - inferredStart)
        const editedFiles = Array.from(inferredEdited)
        const verifyStatus: RecapEntryPayload["verifyStatus"] =
          !effectiveTurn || effectiveTurn.verifyCommands.length === 0
            ? "none"
            : effectiveTurn.verifyCommands.every((v) => v.passed)
              ? "passed"
              : "failed"
        const subagents = Array.from(inferredSubagents.entries()).map(([k, n]) =>
          n > 1 ? `${k}×${n}` : k,
        )

        // Stage 1: Emit immediate hard-telemetry recap (0ms perceived delay)
        const isEn = config.language === "en"
        const preliminaryChangesParts: string[] = []
        if (editedFiles.length > 0) {
          preliminaryChangesParts.push(
            isEn
              ? `Edited ${editedFiles.length} file(s): ${editedFiles.slice(0, 3).join(", ")}${
                  editedFiles.length > 3 ? "…" : ""
                }`
              : `改动 ${editedFiles.length} 文件: ${editedFiles.slice(0, 3).join(", ")}${
                  editedFiles.length > 3 ? "…" : ""
                }`,
          )
        }
        if (verifyStatus === "passed") {
          preliminaryChangesParts.push(isEn ? "Verify passed ✓" : "验证通过 ✓")
        } else if (verifyStatus === "failed") {
          preliminaryChangesParts.push(isEn ? "Verify failed ✗" : "验证存在失败 ✗")
        }
        if (subagents.length > 0) {
          preliminaryChangesParts.push(
            isEn ? `Subagents: ${subagents.join(", ")}` : `子代理: ${subagents.join(", ")}`,
          )
        }

        const entry: RecapEntryPayload = {
          id: assistantID,
          completedAt,
          durationMs,
          outcome,
          summary: heuristicHeadline(assistantText, config.language),
          changes: preliminaryChangesParts.join(" · "),
          nextStep: "",
          waitingForUser: heuristicWaitingForUser(assistantText),
          onTopic: effectiveTurn?.drift.status !== "off-track",
          toolCount: inferredTools,
          editedFiles: editedFiles.slice(0, 12),
          verifyStatus,
          subagents,
          summarizing: true,
        }

        // Re-read inside the lock: `stored` was loaded before the transcript fetch, and saving it back
        // wholesale used to revert anchor changes (e.g. a manual /focus lock) made in the meantime.
        await updateStored(rootSessionID, (fresh) => {
          fresh.lastRecappedMessageID = assistantID
          const existingIdx = fresh.history.findIndex((h) => h.id === assistantID)
          if (existingIdx >= 0) {
            fresh.history[existingIdx] = entry
          } else {
            fresh.history.unshift(entry)
            if (fresh.history.length > MAX_HISTORY_ITEMS) fresh.history.length = MAX_HISTORY_ITEMS
          }
          return true
        })
        await emitState(rootSessionID)

        // Stage 2: Out-of-band concise AI summary (~1s, zero main-session pollution)
        const preferZh = config.language !== "en"
        const recapPrompt = [
          "Summarize the latest completed coding-assistant turn into a super concise bottom-bar Recap.",
          `Focus Anchor Topic: ${stored.anchor?.topic ?? "(none)"}`,
          `Execution Outcome: ${outcome}`,
          `User Request: ${userText.slice(0, 600)}`,
          `Telemetry: ${entry.toolCount} tools, edited=[${editedFiles.slice(0, 8).join(", ")}], verify=${verifyStatus}, subagents=[${subagents.join(", ")}]`,
          `Assistant Final Reply:\n${assistantText.slice(0, 2400)}`,
          "",
          `Write in ${preferZh ? "concise Chinese" : "concise English"}.`,
          "Field rules:",
          "- summary: <=60 chars, concrete outcome/conclusion.",
          "- changes: <=75 chars, key files modified & verification result, or key findings if read-only.",
          "- nextStep: <=60 chars, concrete pending action/decision/risk if any, else empty string.",
          "- waitingForUser: true ONLY if the assistant explicitly asked the user a question, requested confirmation/choice, or is blocked waiting for user input.",
          '- verify: "passed" if tests/build/healthcheck/verification succeeded in the reply, "failed" if failed, else "none".',
          "Return STRICT JSON only:",
          '{"summary":"","changes":"","nextStep":"","waitingForUser":false,"verify":"none","onTopic":true}',
        ].join("\n")

        const raw = await generateHelperText(rootSessionID, recapPrompt)
        const parsed = raw ? extractJsonObject(raw) : null
        const updated = await updateStored(rootSessionID, (latestStored) => {
          const target = latestStored.history.find((h) => h.id === assistantID)
          if (!target) return { skipSave: true as const, value: false }
          if (parsed) {
            if (typeof parsed.summary === "string" && parsed.summary.trim()) {
              target.summary = cleanSingleLine(parsed.summary, 72)
            }
            if (typeof parsed.changes === "string" && parsed.changes.trim()) {
              target.changes = cleanSingleLine(parsed.changes, 84)
            }
            if (typeof parsed.nextStep === "string") {
              target.nextStep = cleanSingleLine(parsed.nextStep, 72)
            }
            if (typeof parsed.waitingForUser === "boolean") {
              target.waitingForUser = parsed.waitingForUser
            }
            if (typeof parsed.onTopic === "boolean") {
              target.onTopic = parsed.onTopic
            }
            if (
              target.verifyStatus === "none" &&
              (parsed.verify === "passed" || parsed.verify === "failed")
            ) {
              target.verifyStatus = parsed.verify
            }
          }
          target.summarizing = false
          return true
        })
        if (updated) await emitState(rootSessionID)
      } finally {
        recapInFlight.delete(rootSessionID)
        const rerun = recapRerun.get(rootSessionID)
        if (rerun) {
          recapRerun.delete(rootSessionID)
          void generateRecapForRoot(rootSessionID, rerun.outcome, rerun.force, rerun.turn)
        }
      }
    }

    // 1. Expose typed RPC contract for TUI slot, panel, and `/focus` + `/recap` commands
    rpcReg = await ctx.rpc.register(FocusRecapRpc, {
      snapshot: async ({ rootSessionID }) => {
        const meta = await resolveSessionMeta(rootSessionID)
        const rootID = meta.rootSessionID
        await verifyRunningChildren(rootID)
        const stored = await getStored(rootID)
        const state = await buildSessionState(rootID)
        return {
          state,
          config: { ...config },
          history: stored.history,
        }
      },
      setFocus: async ({ sessionID, topic, constraints, outOfScope, lock }) => {
        const meta = await resolveSessionMeta(sessionID)
        const rootID = meta.rootSessionID
        const cleanedTopic = cleanSingleLine(topic, 80)
        await updateStored(rootID, (stored) => {
          stored.anchor = {
            topic: cleanedTopic,
            constraints:
              constraints !== undefined
                ? normalizeStringArray(constraints, 4, 80)
                : stored.anchor?.constraints ?? [],
            outOfScope:
              outOfScope !== undefined
                ? normalizeStringArray(outOfScope, 3, 80)
                : stored.anchor?.outOfScope ?? [],
            locked: lock ?? true,
            source: "manual",
            updatedAt: Date.now(),
          }
          return true
        })
        await syncRootAnchorAtBoundary(rootID)
        const state = await emitState(rootID)
        return { state }
      },
      addFocusRule: async ({ sessionID, kind, rule }) => {
        const meta = await resolveSessionMeta(sessionID)
        const rootID = meta.rootSessionID
        const cleanedRule = cleanSingleLine(rule, 80)
        if (!cleanedRule) {
          return { state: await buildSessionState(rootID) }
        }
        await updateStored(rootID, (stored) => {
        const base: FocusAnchorPayload = stored.anchor ?? {
          topic: cleanSingleLine(meta.title || cleanedRule, 72),
          constraints: [],
          outOfScope: [],
          locked: true,
          source: "manual",
          updatedAt: Date.now(),
        }
        const nextConstraints =
          kind === "constraint"
            ? normalizeStringArray([...base.constraints, cleanedRule], 4, 80)
            : base.constraints
        const nextOut =
          kind === "outOfScope"
            ? normalizeStringArray([...base.outOfScope, cleanedRule], 3, 80)
            : base.outOfScope
        const nextAnchor: FocusAnchorPayload = {
          ...base,
          constraints: nextConstraints,
          outOfScope: nextOut,
          locked: true,
          source: "manual",
          updatedAt: Date.now(),
        }
        stored.anchor = nextAnchor
        return true
        })
        await syncRootAnchorAtBoundary(rootID)
        const state = await emitState(rootID)
        return { state }
      },
      refreshFocus: async ({ sessionID }) => {
        const meta = await resolveSessionMeta(sessionID)
        const rootID = meta.rootSessionID
        await updateFocusAnchorFromPrompt(rootID, "", true)
        const state = await buildSessionState(rootID)
        return { state }
      },
      clearFocus: async ({ sessionID, unlockOnly }) => {
        const meta = await resolveSessionMeta(sessionID)
        const rootID = meta.rootSessionID
        await updateStored(rootID, (stored) => {
          if (unlockOnly && stored.anchor) {
            stored.anchor = { ...stored.anchor, locked: false, updatedAt: Date.now() }
          } else {
            stored.anchor = null
          }
          return true
        })
        await syncRootAnchorAtBoundary(rootID)
        const turn = activeTurns.get(rootID)
        if (turn) {
          turn.drift = createEmptyDrift()
          turn.pendingCorrection = null
        }
        const state = await emitState(rootID)
        return { state }
      },
      regenerateRecap: async ({ sessionID }) => {
        const meta = await resolveSessionMeta(sessionID)
        const rootID = meta.rootSessionID
        await generateRecapForRoot(rootID, "succeeded", true)
        const state = await buildSessionState(rootID, true)
        return { state }
      },
      updateConfig: async (input) => {
        config = {
          enabled: input.enabled ?? config.enabled,
          language: input.language === "en" ? "en" : input.language === "zh" ? "zh" : config.language,
          recapEnabled: input.recapEnabled ?? config.recapEnabled,
          recapShowByDefault: input.recapShowByDefault ?? config.recapShowByDefault,
          focusEnabled: input.focusEnabled ?? config.focusEnabled,
          driftGuardEnabled: input.driftGuardEnabled ?? config.driftGuardEnabled,
          gitGuardEnabled: input.gitGuardEnabled ?? config.gitGuardEnabled,
          autoSteerOnDrift: input.autoSteerOnDrift ?? config.autoSteerOnDrift,
          propagateToSubagents: input.propagateToSubagents ?? config.propagateToSubagents,
          driftCheckInterval:
            typeof input.driftCheckInterval === "number"
              ? Math.min(30, Math.max(4, Math.floor(input.driftCheckInterval)))
              : config.driftCheckInterval,
          helperModel:
            typeof input.helperModel === "string" ? input.helperModel.trim() : config.helperModel,
        }
        saveConfig(config)
        if (!config.enabled || !config.focusEnabled) {
          // Turning the plugin (or the anchor) off must also retract anchors already injected into
          // sessions — previously the early `!config.enabled` returns left them active forever.
          await removeAnchorEntriesEverywhere()
        } else {
          disabledCleanupDone.clear()
        }
        if (rpcReg) {
          void rpcReg.events.emit("configUpdated", { ...config }).catch(() => {})
        }
        return { config: { ...config } }
      },
    })

    // 2. Hook user prompt admission: start TurnTracker, sync anchor at this turn boundary, and
    //    asynchronously refresh the Focus Anchor (applied at the NEXT boundary, never mid-turn).
    await ctx.session.hook("prompt", async (event: any) => {
      try {
        const sessionID: string | undefined = event?.sessionID
        if (!sessionID) return
        if (!config.enabled) {
          // Retract an anchor left over from before the plugin was disabled (once per session).
          if (!disabledCleanupDone.has(sessionID)) {
            disabledCleanupDone.add(sessionID)
            try {
              await ctx.session.instructions.entry.remove({ sessionID, key: INSTRUCTION_ENTRY_KEY })
            } catch {
              // Entry may not exist.
            }
            syncedAnchorHashBySession.delete(sessionID)
          }
          return
        }
        const meta = await resolveSessionMeta(sessionID)
        if (meta.parentID || !isOwnedByThisLocation(meta)) return

        const text = typeof event?.prompt?.text === "string" ? event.prompt.text : ""
        activeTurns.set(sessionID, createTurnTracker(text))

        // Turn boundary: apply any anchor change produced since the last turn BEFORE the model runs.
        // (`syncAnchorToSession` is fingerprint-gated, so an unchanged anchor writes nothing.)
        const stored = await getStored(sessionID)
        await syncAnchorToSession(sessionID, stored.anchor, false)
        runningRoots.add(sessionID)
        void emitState(sessionID)

        // Fire-and-forget background context-aware Focus Anchor refresh (zero added latency).
        void updateFocusAnchorFromPrompt(sessionID, text, false)
      } catch {
        // Never block prompt admission.
      }
    })

    // 3. Hook compaction: preserve Focus Anchor across automatic/manual `/compact`
    await ctx.session.hook("compaction", async (event: any) => {
      try {
        if (!config.enabled || !config.focusEnabled) return
        const sessionID: string | undefined = event?.sessionID
        if (!sessionID) return
        const meta = await resolveSessionMeta(sessionID)
        if (!isOwnedByThisLocation(meta)) return

        const stored = await getStored(meta.rootSessionID)
        if (!stored.anchor) return

        const anchorNote = [
          "CRITICAL — Preserve the session's active Focus Anchor verbatim in the compacted summary:",
          renderAnchorInstruction(stored.anchor, Boolean(meta.parentID)),
        ].join("\n")

        if (Array.isArray(event.system)) {
          event.system.push({ type: "text", text: anchorNote })
        }
      } catch {
        // Non-fatal.
      }
    })

    // 4. Before tool execution: propagate the Focus Anchor into subagents (incl. ab-mode Coder/Reviewers)
    //    through the subagent PROMPT only. Children never get an instruction entry written while they
    //    run (that would invalidate their prompt cache mid-flight); a resumed child only receives the
    //    anchor again if it changed since the last time it was delivered to that child.
    await ctx.tool.hook("execute.before", async (event: any) => {
      try {
        if (!config.enabled || !config.focusEnabled || !config.propagateToSubagents) return
        if (String(event?.tool ?? "") !== "subagent") return
        const sessionID: string | undefined = event?.sessionID ?? event?.context?.sessionID
        if (!sessionID) return

        const meta = await resolveSessionMeta(sessionID)
        if (!isOwnedByThisLocation(meta)) return

        const stored = await getStored(meta.rootSessionID)
        if (!stored.anchor) return

        const input = event?.input
        if (!input || typeof input !== "object" || typeof input.prompt !== "string") return
        if (input.prompt.includes("<focus-anchor>")) return

        const fp = anchorFingerprint(stored.anchor)
        const resumedID =
          typeof input.sessionID === "string" && input.sessionID && !FRESH_CONTEXT_SUBAGENTS.has(String(input.agent ?? ""))
            ? input.sessionID
            : undefined
        if (resumedID) {
          if (childAnchorHash.get(resumedID) === fp) return
          childAnchorHash.set(resumedID, fp)
        }
        input.prompt = `${input.prompt}\n\n<focus-anchor>\n${renderAnchorInstruction(stored.anchor, true)}\n</focus-anchor>`
        sentAnchorByInput.set(input, fp)
      } catch {
        // Never block subagent dispatch.
      }
    })

    // 5. After tool execution: track telemetry (root + subagents), sync plan anchor, run Drift Guard
    await ctx.tool.hook("execute.after", async (event: any) => {
      try {
        if (!config.enabled) return
        const sessionID: string | undefined = event?.sessionID ?? event?.context?.sessionID
        if (!sessionID) return

        const meta = await resolveSessionMeta(sessionID)
        if (!isOwnedByThisLocation(meta)) return

        const toolName = String(event?.tool ?? "")
        const rootID = meta.rootSessionID
        const workdir = ctx.location.directory

        let turn = activeTurns.get(rootID)
        if (!turn || turn.closed) {
          // New activity after the root went idle (subagent work, or the root woken by a
          // <background-result>): start a fresh segment that inherits the last user request.
          turn = createTurnTracker(turn?.userPrompt ?? "")
          activeTurns.set(rootID, turn)
        }
        // Child subagent tool calls must not mark the root session itself as running.
        if (!meta.parentID) runningRoots.add(rootID)

        if (toolName === "subagent") {
          const subAgent = String(event?.input?.agent ?? "subagent")
          turn.subagentCounts.set(subAgent, (turn.subagentCounts.get(subAgent) ?? 0) + 1)
          const childID = extractSessionIDFromResult(event?.result)
          if (childID) {
            sessionMetaCache.set(childID, {
              parentID: sessionID,
              rootSessionID: rootID,
              directory: meta.directory,
              title: meta.title,
              agent: subAgent,
              fetchedAt: Date.now(),
            })
            let children = runningChildrenByRoot.get(rootID)
            if (!children) {
              children = new Set<string>()
              runningChildrenByRoot.set(rootID, children)
            }
            children.add(childID)
            childLastVerifiedAt.set(childID, Date.now())
            void emitState(rootID)
            // Remember which anchor this (fresh) child was spawned with, so a later resume
            // does not repeat an unchanged anchor block.
            const sentFp =
              event?.input && typeof event.input === "object" ? sentAnchorByInput.get(event.input) : undefined
            if (sentFp) {
              childAnchorHash.set(childID, sentFp)
            } else if (
              typeof event?.input?.prompt === "string" &&
              event.input.prompt.includes("<focus-anchor>") &&
              !childAnchorHash.has(childID)
            ) {
              const stored = await getStored(rootID)
              if (stored.anchor) childAnchorHash.set(childID, anchorFingerprint(stored.anchor))
            }
          }
        }

        // Record hard telemetry
        turn.toolCount += 1
        turn.stepsSinceDriftCheck += 1
        const actionLabel = formatToolAction(toolName, event?.input, workdir)
        const prefix = meta.parentID ? `[${meta.agent || "sub"}] ` : ""
        turn.recentActions.push(`${prefix}${actionLabel}`)
        if (turn.recentActions.length > MAX_RECENT_ACTIONS) {
          turn.recentActions.shift()
        }

        let editedNow = false
        const lowerTool = toolName.toLowerCase()
        if (
          lowerTool === "edit" ||
          lowerTool === "write" ||
          lowerTool === "patch" ||
          lowerTool === "apply_patch"
        ) {
          const paths: string[] = []
          const rawPath = event?.input?.path ?? event?.input?.filePath ?? event?.input?.file
          if (typeof rawPath === "string" && rawPath) paths.push(rawPath)
          const metaFiles = event?.result?.metadata?.files
          if (Array.isArray(metaFiles)) {
            for (const f of metaFiles) {
              const fp = typeof f === "string" ? f : f?.file ?? f?.path
              if (typeof fp === "string" && fp) paths.push(fp)
            }
          }
          for (const p of paths) {
            // Auto-sync A/B mode Plan file goal & out-of-scope directly into Focus Anchor!
            if (isPlanFilePath(p, workdir)) {
              void syncPlanToFocusAnchor(rootID, path.isAbsolute(p) ? p : path.resolve(workdir, p))
            } else if (!isTempScratchPath(p)) {
              turn.editedFiles.add(toRelPath(p, workdir))
              editedNow = true
            }
          }
        } else if (lowerTool === "shell" || lowerTool === "bash") {
          const cmd = String(event?.input?.command ?? "")
          if (isVerifyShellCommand(cmd)) {
            const exitCode = extractShellExitCode(event?.result)
            const output =
              typeof event?.result?.content === "string"
                ? event.result.content
                : Array.isArray(event?.result?.content)
                  ? event.result.content.map((c: any) => (typeof c?.text === "string" ? c.text : "")).join("\n")
                  : ""
            // Masked exit codes (`pytest | tail`) are no longer reported as a pass.
            const passed = classifyVerifyRun(cmd, exitCode, event?.status === "completed", output)
            if (passed !== undefined) turn.verifyCommands.push({ cmd: cleanSingleLine(cmd, 80), passed })
          }
        }

        // Deliver a queued Drift Guard correction to the session that drifted (or the root
        // orchestrator) by appending to its tool result — zero KV cache impact.
        if (
          turn.pendingCorrection &&
          event?.result &&
          (sessionID === turn.pendingCorrection.targetSessionID || sessionID === rootID)
        ) {
          appendResultNote(event.result, turn.pendingCorrection.text)
          turn.pendingCorrection = null
        }

        // Throttled live progress update to TUI (every 3 steps or on file edit, max once/2s)
        const now = Date.now()
        if ((editedNow || turn.toolCount % 3 === 0) && now - turn.lastLiveEmitAt >= 2000) {
          turn.lastLiveEmitAt = now
          void emitState(rootID)
        }

        // Periodically trigger async Drift Guard when executing multi-step work
        if (
          config.focusEnabled &&
          config.driftGuardEnabled &&
          turn.stepsSinceDriftCheck >= config.driftCheckInterval &&
          (turn.editedFiles.size > 0 || turn.toolCount >= config.driftCheckInterval)
        ) {
          void runDriftCheck(rootID, sessionID, turn)
        }
      } catch {
        // Never break tool execution.
      }
    })

    // Long-lived servers see many sessions: bound the per-session maps (Map keeps insertion order,
    // so dropping the oldest keys is a cheap LRU-ish prune). Turns idle > 6h are stale.
    const MAX_TRACKED_SESSIONS = 300
    const TURN_STALE_MS = 6 * 60 * 60 * 1000
    const pruneMap = (m: Map<string, unknown>) => {
      const excess = m.size - MAX_TRACKED_SESSIONS
      if (excess <= 0) return
      let i = 0
      for (const key of m.keys()) {
        if (i++ >= excess) break
        if (runningRoots.has(key) || recapInFlight.has(key)) continue
        m.delete(key)
      }
    }
    const pruneTimer = setInterval(() => {
      const now = Date.now()
      for (const [sid, turn] of activeTurns) {
        if (!runningRoots.has(sid) && now - turn.startedAt > TURN_STALE_MS) activeTurns.delete(sid)
      }
      for (const [dir, entry] of gitStatusCache) {
        if (now - entry.at > 10 * 60 * 1000) gitStatusCache.delete(dir)
      }
      for (const [dir, entry] of gitDefaultBranchCache) {
        if (now - entry.at > 10 * 60 * 1000) gitDefaultBranchCache.delete(dir)
      }
      pruneMap(sessionMetaCache)
      pruneMap(activeTurns)
      pruneMap(syncedAnchorHashBySession)
      pruneMap(childAnchorHash)
      pruneMap(lastCloseAt)
      if (disabledCleanupDone.size > MAX_TRACKED_SESSIONS) disabledCleanupDone.clear()
      for (const [root, kids] of runningChildrenByRoot) {
        if (kids.size === 0) runningChildrenByRoot.delete(root)
      }
      if (childLastVerifiedAt.size > MAX_TRACKED_SESSIONS) {
        const live = new Set<string>()
        for (const kids of runningChildrenByRoot.values()) for (const cid of kids) live.add(cid)
        for (const cid of childLastVerifiedAt.keys()) {
          if (!live.has(cid)) childLastVerifiedAt.delete(cid)
        }
      }
    }, 10 * 60 * 1000)
    ;(pruneTimer as any).unref?.()

    // 6. Subscribe to server events: strictly filtered by `isOwnedByThisLocation`
    const eventController = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          signal: eventController.signal,
        })) {
          try {
            if (!config.enabled) continue
            const evType = String((event as any)?.type ?? "")
            const data = (event as any)?.data as Record<string, any> | undefined
            if (!data) continue

            if (evType === "session.agent.selected") {
              const sid = data.sessionID as string | undefined
              if (!sid) continue
              const meta = await resolveSessionMeta(sid, true)
              if (meta.parentID || !isOwnedByThisLocation(meta)) continue
              // Agent switch already changes the system prompt -> a good boundary to sync the anchor.
              await syncRootAnchorAtBoundary(sid)
              void emitState(sid)
              continue
            }

            const sid = data.sessionID as string | undefined
            if (!sid) continue

            if (
              evType === "session.execution.succeeded" ||
              evType === "session.execution.failed" ||
              evType === "session.execution.interrupted" ||
              evType === "session.idle"
            ) {
              const meta = await resolveSessionMeta(sid)
              if (!isOwnedByThisLocation(meta)) continue
              // Invalidate before the child-session branch so a subagent finishing a commit/push
              // (e.g. ab-mode coder) refreshes the parent's Git safety badge immediately.
              invalidateGitCache(meta.directory || localDir)
              if (meta.parentID) {
                const children = runningChildrenByRoot.get(meta.rootSessionID)
                if (children?.delete(sid)) {
                  if (children.size === 0) runningChildrenByRoot.delete(meta.rootSessionID)
                  childLastVerifiedAt.delete(sid)
                  void emitState(meta.rootSessionID)
                } else {
                  childLastVerifiedAt.delete(sid)
                }
                continue
              }

              const outcome: RecapOutcome =
                evType === "session.execution.failed"
                  ? "failed"
                  : evType === "session.execution.interrupted"
                    ? "interrupted"
                    : "succeeded"

              const pending = pendingRecap.get(sid)
              if (!pending && evType === "session.idle" && !runningRoots.has(sid)) continue

              // A late second terminal event of the PREVIOUS execution must not close a turn that the
              // user has already started (that would mark it idle and allow a mid-turn anchor rewrite).
              const current = activeTurns.get(sid)
              const closedAt = lastCloseAt.get(sid) ?? 0
              const newTurnStarted =
                Boolean(current) &&
                !current!.closed &&
                closedAt > 0 &&
                current!.startedAt > closedAt &&
                Date.now() - closedAt < LATE_TERMINAL_EVENT_WINDOW_MS
              if (newTurnStarted) {
                if (pending) pending.outcome = strongerOutcome(pending.outcome, outcome)
                continue
              }

              // Close the current turn segment now (before any new activity can start a new one).
              const closingTurn = pending?.turn ?? current
              if (closingTurn) closingTurn.closed = true
              runningRoots.delete(sid)
              if (!pending) lastCloseAt.set(sid, Date.now())

              // `session.idle` and `session.execution.*` can both fire for one execution in either
              // order: debounce briefly and keep the most severe outcome (failed > interrupted > ok).
              if (pending) clearTimeout(pending.timer)
              const entry = {
                timer: undefined as unknown as ReturnType<typeof setTimeout>,
                outcome: strongerOutcome(pending?.outcome, outcome),
                turn: closingTurn,
              }
              entry.timer = setTimeout(() => {
                if (pendingRecap.get(sid) === entry) pendingRecap.delete(sid)
                void generateRecapForRoot(sid, entry.outcome, false, entry.turn)
              }, RECAP_DEBOUNCE_MS)
              pendingRecap.set(sid, entry)

              // Root is idle: this is a turn boundary, apply any deferred anchor change now.
              void syncRootAnchorAtBoundary(sid)
              void emitState(sid)
            }
          } catch {
            // Keep event loop alive.
          }
        }
      } catch {
        // Subscription aborted on unload.
      }
    })()

    return () => {
      eventController.abort()
      clearInterval(pruneTimer)
      for (const p of pendingRecap.values()) clearTimeout(p.timer)
      pendingRecap.clear()
    }
  },
})
