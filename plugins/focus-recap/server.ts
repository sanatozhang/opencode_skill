import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Plugin } from "@opencode/plugin"
import {
  FocusRecapRpc,
  type DriftStatePayload,
  type FocusAnchorPayload,
  type FocusRecapConfigPayload,
  type FocusRecapSessionState,
  type RecapEntryPayload,
} from "./rpc.js"

/**
 * Focus & Recap Plugin for OpenCode V2 (Server part)
 *
 * Works globally across BOTH normal sessions (`build`, `plan`, etc.) AND A/B mode
 * (`architect` + `coder` / `coder-review` / `architect-review` subagents):
 *
 *   1. Persistent Focus Anchor:
 *      - Automatically distills (or lets the user lock via `/focus`) the discussed
 *        Core Topic, Constraints, and Out-of-Scope boundaries.
 *      - Injects via `session.instructions.entry` (KV-cache friendly, survives `/compact`)
 *        and automatically propagates into child subagents (including A/B mode Coder/Reviewer).
 *   2. Execution Drift Guard:
 *      - Periodically checks multi-step tool trajectories & file edits against the Focus Anchor
 *        using an out-of-band lightweight model call (zero main-session history pollution).
 *      - Stays silent when aligned; appends a KV-cache-safe trailing correction nudge only on drift.
 *   3. Bottom Execution Recap:
 *      - When any root session finishes a turn, computes instant hard telemetry (duration, edited
 *        files, verification status, subagents used) + an out-of-band concise summary pushed to TUI.
 */

const PLUGIN_ID = "focus-recap"
const INSTRUCTION_ENTRY_KEY = "focus-anchor"
const CONFIG_DIR = path.join(os.homedir(), ".config", "opencode")
const CONFIG_FILE = path.join(CONFIG_DIR, "focus-recap.json")

const MAX_HISTORY_ITEMS = 10
const MAX_RECENT_ACTIONS = 16
const DRIFT_COOLDOWN_MS = 40_000
const MAX_DRIFT_CHECKS_PER_TURN = 3
const HELPER_TIMEOUT_MS = 18_000

const DEFAULT_CONFIG: FocusRecapConfigPayload = {
  enabled: true,
  recapEnabled: true,
  recapShowByDefault: true,
  focusEnabled: true,
  driftGuardEnabled: true,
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
  editedFiles: Set<string>
  verifyCommands: Array<{ cmd: string; passed: boolean }>
  subagentCounts: Map<string, number>
  recentActions: string[]
  drift: DriftStatePayload
  pendingCorrection: string | null
  driftCheckInFlight: boolean
}

interface SessionMeta {
  parentID: string | null
  rootSessionID: string
  agent: string
  model?: { providerID: string; id: string }
  fetchedAt: number
}

const TRIVIAL_PROMPT_RE =
  /^(?:ok|okay|yes|yep|yeah|sure|go|continue|done|lgtm|approved|y|n|no|1|2|3|好|好的|行|可以|同意|继续|开始|按推荐|按这个来|没问题|确认|是的|对|嗯|谢谢|thanks|thx)[\s!！。.?？,，]*$/i

const VERIFY_CMD_RE =
  /\b(pytest|unittest|jest|vitest|mocha|npm\s+test|pnpm\s+test|yarn\s+test|bun\s+test|cargo\s+test|go\s+test|swift\s+test|gradle\w*\s+.*test|mvn\s+test|tsc\b|eslint\b|ruff\b|mypy\b|flake8\b|lint-imports|npm\s+run\s+(?:build|lint|typecheck|check|test)|pnpm\s+(?:build|lint|typecheck|test)|cargo\s+(?:check|clippy|build)|go\s+(?:build|vet)|xcodebuild)\b/i

function loadConfig(): FocusRecapConfigPayload {
  try {
    if (!fs.existsSync(CONFIG_FILE)) return { ...DEFAULT_CONFIG }
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")) as Partial<FocusRecapConfigPayload>
    return {
      enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_CONFIG.enabled,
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

function parseModelRef(spec: string): { providerID: string; id: string } | undefined {
  const trimmed = spec.trim()
  if (!trimmed) return undefined
  const idx = trimmed.indexOf("/")
  if (idx <= 0 || idx === trimmed.length - 1) return undefined
  return {
    providerID: trimmed.slice(0, idx),
    id: trimmed.slice(idx + 1),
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
  const text =
    typeof result === "string"
      ? result
      : typeof result?.content === "string"
        ? result.content
        : JSON.stringify(result ?? "")
  const m = text.match(/\bses_[A-Za-z0-9_-]{8,}\b/)
  return m ? m[0] : undefined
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

function heuristicHeadline(text: string): string {
  if (!text) return "执行已完成"
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/^#+\s*/, "").replace(/^\*\*|\*\*$/g, "").replace(/^[-*•]\s*/, "").trim())
    .filter((l) => l.length > 0 && !l.startsWith("```") && !l.startsWith("|") && !l.startsWith("---"))
  if (lines.length === 0) return cleanSingleLine(text, 70)
  return cleanSingleLine(lines[0], 72)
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
    editedFiles: new Set(),
    verifyCommands: [],
    subagentCounts: new Map(),
    recentActions: [],
    drift: createEmptyDrift(),
    pendingCorrection: null,
    driftCheckInFlight: false,
  }
}

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    let config = loadConfig()

    const sessionMetaCache = new Map<string, SessionMeta>()
    const storedCache = new Map<string, StoredSessionData>()
    const activeTurns = new Map<string, TurnTracker>()
    const runningRoots = new Set<string>()
    const syncedAnchorHashBySession = new Map<string, string>()
    const recapInFlight = new Set<string>()

    const storageKey = (rootSessionID: string) => `focus-recap:session:${rootSessionID}`

    const getStored = async (rootSessionID: string): Promise<StoredSessionData> => {
      const hit = storedCache.get(rootSessionID)
      if (hit) return hit
      try {
        const raw = (await ctx.storage.get(storageKey(rootSessionID))) as
          | Partial<StoredSessionData>
          | undefined
        const data: StoredSessionData = {
          anchor: raw?.anchor ?? null,
          history: Array.isArray(raw?.history) ? raw.history.slice(0, MAX_HISTORY_ITEMS) : [],
          lastRecappedMessageID:
            typeof raw?.lastRecappedMessageID === "string" ? raw.lastRecappedMessageID : undefined,
        }
        storedCache.set(rootSessionID, data)
        return data
      } catch {
        const fresh: StoredSessionData = { anchor: null, history: [] }
        storedCache.set(rootSessionID, fresh)
        return fresh
      }
    }

    const saveStored = async (rootSessionID: string, data: StoredSessionData): Promise<void> => {
      storedCache.set(rootSessionID, data)
      try {
        await ctx.storage.set(storageKey(rootSessionID), data as any)
      } catch {
        // Non-fatal.
      }
    }

    const resolveSessionMeta = async (sessionID: string, force = false): Promise<SessionMeta> => {
      const cached = sessionMetaCache.get(sessionID)
      if (cached && !force && Date.now() - cached.fetchedAt < 30_000) {
        return cached
      }
      let parentID: string | null = null
      let agent = cached?.agent ?? ""
      let model = cached?.model
      let rootSessionID = sessionID
      try {
        const resp = await ctx.session.get({ sessionID })
        const info = ((resp as any)?.data ?? resp) as any
        parentID = typeof info?.parentID === "string" && info.parentID ? info.parentID : null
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
            break
          }
          try {
            const pResp = await ctx.session.get({ sessionID: cursor })
            const pInfo = ((pResp as any)?.data ?? pResp) as any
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
        agent,
        model,
        fetchedAt: Date.now(),
      }
      sessionMetaCache.set(sessionID, meta)
      return meta
    }

    const resolveHelperModel = async (
      sessionID: string,
    ): Promise<{ providerID: string; id: string } | undefined> => {
      const configured = parseModelRef(config.helperModel)
      if (configured) return configured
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
    }

    const buildSessionState = async (rootSessionID: string): Promise<FocusRecapSessionState> => {
      const stored = await getStored(rootSessionID)
      const turn = activeTurns.get(rootSessionID)
      const meta = sessionMetaCache.get(rootSessionID)
      return {
        rootSessionID,
        running: runningRoots.has(rootSessionID),
        agent: meta?.agent ?? "",
        anchor: stored.anchor,
        latestRecap: stored.history[0] ?? null,
        historyCount: stored.history.length,
        drift: turn?.drift ?? createEmptyDrift(),
        updatedAt: Date.now(),
      }
    }

    let rpcReg: Awaited<ReturnType<typeof ctx.rpc.register<typeof FocusRecapRpc>>> | null = null

    const emitState = async (rootSessionID: string): Promise<FocusRecapSessionState> => {
      const state = await buildSessionState(rootSessionID)
      if (rpcReg) {
        void rpcReg.events.emit("state", state).catch(() => {})
      }
      return state
    }

    const updateFocusAnchorFromPrompt = async (
      rootSessionID: string,
      userText: string,
    ): Promise<void> => {
      if (!config.enabled || !config.focusEnabled) return
      const trimmed = userText.trim()
      if (trimmed.length < 6 || TRIVIAL_PROMPT_RE.test(trimmed)) return
      if (trimmed.startsWith("/")) return

      const stored = await getStored(rootSessionID)
      if (stored.anchor?.locked) {
        await syncAnchorToSession(rootSessionID, stored.anchor, false)
        return
      }

      const preferZh = detectChinesePreference(trimmed)
      const prevBlock = stored.anchor
        ? JSON.stringify({
            topic: stored.anchor.topic,
            constraints: stored.anchor.constraints,
            outOfScope: stored.anchor.outOfScope,
          })
        : "null"

      const prompt = [
        "You maintain a concise Focus Anchor for a coding assistant session so it never drifts off-topic.",
        `Previous Focus Anchor: ${prevBlock}`,
        `Latest User Message: ${trimmed.slice(0, 1400)}`,
        "",
        "Rules:",
        "1. If the user is continuing, clarifying, or adding constraints to the previous topic, KEEP the core topic and only refine/append constraints or outOfScope.",
        "2. Only replace `topic` if the user explicitly pivots to a brand-new unrelated task.",
        `3. Write values in ${preferZh ? "concise Chinese" : "concise English"}.`,
        "4. Return STRICT JSON only (no markdown prose):",
        '{"topic":"<=60 chars core goal","constraints":["0-4 short concrete rules"],"outOfScope":["0-3 explicit do-not-do items"],"changed":true}',
      ].join("\n")

      const raw = await generateHelperText(rootSessionID, prompt)
      const parsed = raw ? extractJsonObject(raw) : null

      let nextAnchor: FocusAnchorPayload | null = null
      if (parsed && typeof parsed.topic === "string" && parsed.topic.trim()) {
        const topic = cleanSingleLine(parsed.topic, 72)
        const constraints = normalizeStringArray(parsed.constraints, 4, 80)
        const outOfScope = normalizeStringArray(parsed.outOfScope, 3, 80)
        nextAnchor = {
          topic,
          constraints,
          outOfScope,
          locked: false,
          source: "auto",
          updatedAt: Date.now(),
        }
      } else if (!stored.anchor) {
        // Clean heuristic fallback only if there was no anchor yet
        nextAnchor = {
          topic: cleanSingleLine(trimmed, 72),
          constraints: [],
          outOfScope: [],
          locked: false,
          source: "auto",
          updatedAt: Date.now(),
        }
      }

      if (!nextAnchor) return

      const freshStored = await getStored(rootSessionID)
      if (freshStored.anchor?.locked) return

      const changed = anchorFingerprint(freshStored.anchor) !== anchorFingerprint(nextAnchor)
      if (!changed) {
        await syncAnchorToSession(rootSessionID, freshStored.anchor, false)
        return
      }

      freshStored.anchor = nextAnchor
      await saveStored(rootSessionID, freshStored)
      await syncAnchorToSession(rootSessionID, nextAnchor, false)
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
        const preferZh = detectChinesePreference(anchor.topic + " " + turn.userPrompt)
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
            correction ||
            `Stop unrelated work and refocus strictly on: ${anchor.topic}`
          turn.pendingCorrection = `[focus-recap DRIFT GUARD · ${st.toUpperCase()}] ${reason ? `${reason}. ` : ""}${nudge} (Focus Topic: ${anchor.topic})`
          // Keep target session ID noted so either root or child catches the next tool output
          if (actingSessionID !== rootSessionID) {
            await syncAnchorToSession(actingSessionID, anchor, true)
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
    ): Promise<void> => {
      if (!config.enabled || !config.recapEnabled) return
      if (recapInFlight.has(rootSessionID)) return
      recapInFlight.add(rootSessionID)

      try {
        const stored = await getStored(rootSessionID)
        const turn = activeTurns.get(rootSessionID)

        let msgs: any[] = []
        try {
          const ctxResp = await ctx.session.context({ sessionID: rootSessionID })
          msgs = Array.isArray(ctxResp) ? ctxResp : Array.isArray((ctxResp as any)?.data) ? (ctxResp as any).data : []
        } catch {
          msgs = []
        }

        // Find the latest turn (the most recent user message and all following assistant steps)
        // Also support `/recap now` while a turn is mid-tool-call by falling back to the latest assistant message with text.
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

        // Pick the latest assistant message that contains actual text; if none in current turn, scan backwards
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
              // Find the user message right before it and collect only that turn's assistants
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
                  if (typeof rawP === "string" && rawP) inferredEdited.add(toRelPath(rawP, workdir))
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
          : (typeof lastAssistant?.time?.completed === "number"
              ? lastAssistant.time.completed
              : typeof lastAssistant?.time?.streamed === "number"
                ? lastAssistant.time.streamed
                : Date.now())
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
        const subagents = effectiveTurn
          ? Array.from(effectiveTurn.subagentCounts.entries()).map(([k, n]) =>
              n > 1 ? `${k}×${n}` : k,
            )
          : []

        // Stage 1: Emit immediate hard-telemetry recap (0ms perceived delay)
        const preliminaryChangesParts: string[] = []
        if (editedFiles.length > 0) {
          preliminaryChangesParts.push(
            `改动 ${editedFiles.length} 文件: ${editedFiles.slice(0, 3).join(", ")}${
              editedFiles.length > 3 ? "…" : ""
            }`,
          )
        }
        if (verifyStatus === "passed") preliminaryChangesParts.push("验证通过 ✓")
        else if (verifyStatus === "failed") preliminaryChangesParts.push("验证存在失败 ✗")
        if (subagents.length > 0) preliminaryChangesParts.push(`子代理: ${subagents.join(", ")}`)

        const entry: RecapEntryPayload = {
          id: assistantID,
          completedAt,
          durationMs,
          outcome,
          summary: heuristicHeadline(assistantText),
          changes: preliminaryChangesParts.join(" · "),
          nextStep: "",
          onTopic: turn?.drift.status !== "off-track",
          toolCount: inferredTools,
          editedFiles: editedFiles.slice(0, 12),
          verifyStatus,
          subagents,
          summarizing: true,
        }

        stored.lastRecappedMessageID = assistantID
        const existingIdx = stored.history.findIndex((h) => h.id === assistantID)
        if (existingIdx >= 0) {
          stored.history[existingIdx] = entry
        } else {
          stored.history.unshift(entry)
          if (stored.history.length > MAX_HISTORY_ITEMS) {
            stored.history.length = MAX_HISTORY_ITEMS
          }
        }
        await saveStored(rootSessionID, stored)
        await emitState(rootSessionID)

        // Stage 2: Out-of-band concise AI summary (~1s, zero main-session pollution)
        const preferZh = detectChinesePreference(userText + " " + assistantText)
        const recapPrompt = [
          "Summarize the latest completed coding-assistant turn into a super concise bottom-bar Recap.",
          `Focus Anchor Topic: ${stored.anchor?.topic ?? "(none)"}`,
          `Execution Outcome: ${outcome}`,
          `User Request: ${userText.slice(0, 600)}`,
          `Telemetry: ${entry.toolCount} tools, edited=[${editedFiles.slice(0, 8).join(", ")}], verify=${verifyStatus}, subagents=[${subagents.join(", ")}]`,
          `Assistant Final Reply:\n${assistantText.slice(0, 2200)}`,
          "",
          `Write in ${preferZh ? "concise Chinese" : "concise English"}.`,
          "Return STRICT JSON only:",
          '{"summary":"<=65 chars: what was accomplished or concluded","changes":"<=75 chars: key files changed & verification result, or key findings if read-only","nextStep":"<=65 chars: pending action/risk/question if any, else empty string","onTopic":true}',
        ].join("\n")

        const raw = await generateHelperText(rootSessionID, recapPrompt)
        const parsed = raw ? extractJsonObject(raw) : null
        const latestStored = await getStored(rootSessionID)
        const target = latestStored.history.find((h) => h.id === assistantID)
        if (target) {
          if (parsed) {
            if (typeof parsed.summary === "string" && parsed.summary.trim()) {
              target.summary = cleanSingleLine(parsed.summary, 76)
            }
            if (typeof parsed.changes === "string" && parsed.changes.trim()) {
              target.changes = cleanSingleLine(parsed.changes, 86)
            }
            if (typeof parsed.nextStep === "string") {
              target.nextStep = cleanSingleLine(parsed.nextStep, 76)
            }
            if (typeof parsed.onTopic === "boolean") {
              target.onTopic = parsed.onTopic
            }
          }
          target.summarizing = false
          await saveStored(rootSessionID, latestStored)
          await emitState(rootSessionID)
        }
      } finally {
        recapInFlight.delete(rootSessionID)
      }
    }

    // 1. Expose typed RPC contract for TUI slot, panel, and `/focus` + `/recap` commands
    rpcReg = await ctx.rpc.register(FocusRecapRpc, {
      snapshot: async ({ rootSessionID }) => {
        const meta = await resolveSessionMeta(rootSessionID)
        const rootID = meta.rootSessionID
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
        const stored = await getStored(rootID)
        const cleanedTopic = cleanSingleLine(topic, 80)
        const nextAnchor: FocusAnchorPayload = {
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
        stored.anchor = nextAnchor
        await saveStored(rootID, stored)
        await syncAnchorToSession(rootID, nextAnchor, false)
        const state = await emitState(rootID)
        return { state }
      },
      clearFocus: async ({ sessionID, unlockOnly }) => {
        const meta = await resolveSessionMeta(sessionID)
        const rootID = meta.rootSessionID
        const stored = await getStored(rootID)
        if (unlockOnly && stored.anchor) {
          stored.anchor = {
            ...stored.anchor,
            locked: false,
            updatedAt: Date.now(),
          }
          await saveStored(rootID, stored)
          await syncAnchorToSession(rootID, stored.anchor, false)
        } else {
          stored.anchor = null
          await saveStored(rootID, stored)
          await syncAnchorToSession(rootID, null, false)
        }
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
        const state = await buildSessionState(rootID)
        return { state }
      },
      updateConfig: async (input) => {
        config = {
          enabled: input.enabled ?? config.enabled,
          recapEnabled: input.recapEnabled ?? config.recapEnabled,
          recapShowByDefault: input.recapShowByDefault ?? config.recapShowByDefault,
          focusEnabled: input.focusEnabled ?? config.focusEnabled,
          driftGuardEnabled: input.driftGuardEnabled ?? config.driftGuardEnabled,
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
        if (rpcReg) {
          void rpcReg.events.emit("configUpdated", { ...config }).catch(() => {})
        }
        return { config: { ...config } }
      },
    })

    // 2. Hook user prompt admission: start TurnTracker & asynchronously update Focus Anchor
    await ctx.session.hook("prompt", async (event: any) => {
      try {
        if (!config.enabled) return
        const sessionID: string | undefined = event?.sessionID
        if (!sessionID) return
        const meta = await resolveSessionMeta(sessionID)
        // Only root sessions own Focus Anchor & Recap turns (never subagents)
        if (meta.parentID) return

        const text = typeof event?.prompt?.text === "string" ? event.prompt.text : ""
        activeTurns.set(sessionID, createTurnTracker(text))
        runningRoots.add(sessionID)

        // Ensure existing anchor is synced before execution starts
        const stored = await getStored(sessionID)
        if (stored.anchor) {
          void syncAnchorToSession(sessionID, stored.anchor, false)
        }
        void emitState(sessionID)

        // Fire-and-forget background Focus Anchor extraction (zero added latency!)
        void updateFocusAnchorFromPrompt(sessionID, text)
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

    // 4. Before tool execution: propagate Focus Anchor into ALL subagents (incl. ab-mode Coder/Reviewer!)
    await ctx.tool.hook("execute.before", async (event: any) => {
      try {
        if (!config.enabled || !config.focusEnabled || !config.propagateToSubagents) return
        if (String(event?.tool ?? "") !== "subagent") return
        const sessionID: string | undefined = event?.sessionID ?? event?.context?.sessionID
        if (!sessionID) return

        const meta = await resolveSessionMeta(sessionID)
        const rootID = meta.rootSessionID
        const stored = await getStored(rootID)
        if (!stored.anchor) return

        const input = event?.input
        if (!input || typeof input !== "object") return

        if (typeof input.sessionID === "string" && input.sessionID) {
          // Resuming an existing child session (e.g., Coder Round 2/3): sync via instruction entry
          void syncAnchorToSession(input.sessionID, stored.anchor, true)
          return
        }

        // Fresh subagent spawn (Coder Round 1, Coder Reviewer, Architect Reviewer, Explore, General):
        // Append compact `<focus-anchor>` constraint block so Step 1 is immediately bound by the topic!
        if (typeof input.prompt === "string" && !input.prompt.includes("<focus-anchor>")) {
          const anchorBlock = `\n\n<focus-anchor>\n${renderAnchorInstruction(stored.anchor, true)}\n</focus-anchor>`
          input.prompt = `${input.prompt}${anchorBlock}`
        }
      } catch {
        // Never block subagent dispatch.
      }
    })

    // 5. After tool execution: track telemetry (root + subagents), sync child anchor, run Drift Guard
    await ctx.tool.hook("execute.after", async (event: any) => {
      try {
        if (!config.enabled) return
        const sessionID: string | undefined = event?.sessionID ?? event?.context?.sessionID
        if (!sessionID) return

        const toolName = String(event?.tool ?? "")
        const meta = await resolveSessionMeta(sessionID)
        const rootID = meta.rootSessionID
        const workdir = ctx.location.directory

        let turn = activeTurns.get(rootID)
        if (!turn) {
          turn = createTurnTracker("")
          activeTurns.set(rootID, turn)
        }

        // Track subagent spawn & sync Focus Anchor to child session instruction entry
        if (toolName === "subagent") {
          const subAgent = String(event?.input?.agent ?? "subagent")
          turn.subagentCounts.set(subAgent, (turn.subagentCounts.get(subAgent) ?? 0) + 1)
          const childID = extractSessionIDFromResult(event?.result)
          if (childID) {
            sessionMetaCache.set(childID, {
              parentID: sessionID,
              rootSessionID: rootID,
              agent: subAgent,
              fetchedAt: Date.now(),
            })
            if (config.focusEnabled && config.propagateToSubagents) {
              const stored = await getStored(rootID)
              if (stored.anchor) {
                void syncAnchorToSession(childID, stored.anchor, true)
              }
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

        const lowerTool = toolName.toLowerCase()
        if (lowerTool === "edit" || lowerTool === "write" || lowerTool === "patch" || lowerTool === "apply_patch") {
          const rawPath = event?.input?.path ?? event?.input?.filePath ?? event?.input?.file
          if (typeof rawPath === "string" && rawPath) {
            turn.editedFiles.add(toRelPath(rawPath, workdir))
          }
        } else if (lowerTool === "shell" || lowerTool === "bash") {
          const cmd = String(event?.input?.command ?? "")
          if (VERIFY_CMD_RE.test(cmd)) {
            const exitCode = extractShellExitCode(event?.result)
            const passed = event?.status === "completed" && (exitCode === undefined || exitCode === 0)
            turn.verifyCommands.push({ cmd: cleanSingleLine(cmd, 80), passed })
          }
        }

        // Deliver any queued Drift Guard correction safely onto the trailing tool result (zero KV cache bust!)
        if (turn.pendingCorrection && event?.result) {
          appendResultNote(event.result, turn.pendingCorrection)
          turn.pendingCorrection = null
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

    // 6. Subscribe to server events: detect root execution completion -> generate Bottom Recap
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
              if (!meta.parentID) {
                const stored = await getStored(sid)
                if (stored.anchor) {
                  void syncAnchorToSession(sid, stored.anchor, false)
                }
                void emitState(sid)
              }
              continue
            }

            if (evType === "session.created") {
              const sid = (data.sessionID ?? data.id) as string | undefined
              const parentID = data.parentID as string | undefined
              if (sid && parentID && config.focusEnabled && config.propagateToSubagents) {
                const parentMeta = await resolveSessionMeta(parentID)
                const stored = await getStored(parentMeta.rootSessionID)
                if (stored.anchor) {
                  void syncAnchorToSession(sid, stored.anchor, true)
                }
              }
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
              if (meta.parentID) continue // Only root sessions own the bottom Recap

              if (evType === "session.idle" && !runningRoots.has(sid)) {
                continue
              }

              runningRoots.delete(sid)
              const outcome: "succeeded" | "failed" | "interrupted" =
                evType === "session.execution.failed"
                  ? "failed"
                  : evType === "session.execution.interrupted"
                    ? "interrupted"
                    : "succeeded"

              void emitState(sid)
              void generateRecapForRoot(sid, outcome, false)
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
    }
  },
})
