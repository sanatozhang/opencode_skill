import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount, untrack } from "solid-js"
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import {
  ABModeRpc,
  type ABActivityItem,
  type ABGetConfigOutput,
  type ABSubagentLiveState,
} from "./rpc.js"
import { reconcileRootLiveItems } from "./lib.js"

/**
 * A/B Dual-Model Collaboration Plugin — TUI Live Monitor & Interactive Config Center
 *
 * Commands (only 2 TUI commands + 1 server `/ab` = 3 total!):
 *   - `/ab-config` : Interactive 2-level settings & session control dialog (zero LLM tokens!)
 *   - `/ab-watch`  : Toggle live Subagent activity split panel (`j` jump, `k` interrupt, `f` fullscreen)
 */

const PANEL_NAME = "ab-mode.watch"
const STALE_WARN_SEC = 25
const STALE_DANGER_SEC = 60

function formatElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000))
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  return `${min}m${rem < 10 ? "0" : ""}${rem}s`
}

function formatClock(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function agentBadge(agent: string): { label: string; color: string } {
  if (agent === "coder") return { label: "Coder (B)", color: "#22C55E" }
  if (agent === "coder-review") return { label: "Coder Reviewer (B 盲审)", color: "#10B981" }
  if (agent === "architect-review") return { label: "Architect Reviewer (A 盲审)", color: "#A78BFA" }
  if (agent === "plan-review-arch") return { label: "Plan Review (方案盲审)", color: "#F59E0B" }
  if (agent === "plan-review-impl") return { label: "Plan Review (B 可施工性)", color: "#06B6D4" }
  return { label: agent, color: "#7C6AF5" }
}

function eventSymbol(kind: ABActivityItem["kind"]): string {
  if (kind === "start") return "▸"
  if (kind === "done") return "✓"
  if (kind === "warn") return "!"
  return "✗"
}

function shortModel(model: string): string {
  if (!model) return ""
  const slash = model.indexOf("/")
  return slash >= 0 ? model.slice(slash + 1) : model
}

function truncateLabel(label: string, max = 34): string {
  if (!label) return ""
  return label.length > max ? `${label.slice(0, max - 1)}…` : label
}

function truncateAction(action: string, max = 52): string {
  if (!action) return ""
  return action.length > max ? `${action.slice(0, max - 1)}…` : action
}

type ABLang = "zh" | "en"

function approvalLabel(mode: string, lang: ABLang): string {
  if (lang === "en") {
    if (mode === "auto") return "auto (full auto, no pause)"
    if (mode === "first-only") return "first-only (review first draft once)"
    return "confirm (ask every time)"
  }
  if (mode === "auto") return "auto (全自动不停顿)"
  if (mode === "first-only") return "first-only (只看第一版方案)"
  return "confirm (每次确认)"
}

function reviewModeLabel(mode: string, lang: ABLang): string {
  if (lang === "en") {
    if (mode === "hybrid") return "hybrid (stateful + blind final review)"
    if (mode === "fresh") return "fresh (zero-context blind every round)"
    return "stateful (main session context only)"
  }
  if (mode === "hybrid") return "hybrid (主会话核对 + 终审盲审)"
  if (mode === "fresh") return "fresh (每轮零上下文盲审)"
  return "stateful (仅主会话带上下文审)"
}

function planReviewModeLabel(mode: string, lang: ABLang): string {
  if (lang === "en") {
    if (mode === "always") return "always (blind review every plan)"
    if (mode === "off") return "off (skip blind plan review)"
    return "auto (trigger if ≥150 effective code lines)"
  }
  if (mode === "always") return "always (每次方案必审)"
  if (mode === "off") return "off (关闭方案盲审)"
  return "auto (有效代码改动 ≥150 行自动盲审)"
}

function effortLabel(effort: string, lang: ABLang): string {
  if (lang === "en") {
    if (effort === "low") return "low (fast track — no blind reviews)"
    if (effort === "high") return "high (full blind reviews — major designs)"
    return "medium (default — fast everyday balance)"
  }
  if (effort === "low") return "low (极速模式 · 无盲审)"
  if (effort === "high") return "high (全量严检 · 重大设计/高风险)"
  return "medium (默认 · 日常快速平衡)"
}

export default Plugin.define({
  id: "ab-mode.tui",
  setup(context) {
    const [itemsByChild, setItemsByChild] = createSignal<Record<string, ABSubagentLiveState>>({})
    const [now, setNow] = createSignal(Date.now())
    const [uiLang, setUiLang] = createSignal<ABLang>("zh")
    const [compactMonitor, setCompactMonitor] = createSignal(true)
    const fetchedRoots = new Set<string>()
    const snapshotInFlight = new Set<string>()

    const tr = (zh: string, en: string) => (uiLang() === "en" ? en : zh)

    const tickTimer = setInterval(() => setNow(Date.now()), 1000)

    const rpc = context.client.rpc(ABModeRpc)
    void rpc
      .getConfig({})
      .then((res) => {
        const l = (res as ABGetConfigOutput)?.config?.language
        if (l === "en" || l === "zh") setUiLang(l)
      })
      .catch(() => {})
    const unsubscribeActivity = rpc.events.on("activity", (event) => {
      const payload = event.data as ABSubagentLiveState
      if (!payload?.childSessionID) return
      setItemsByChild((prev) => ({
        ...prev,
        [payload.childSessionID]: payload,
      }))
    })

    const unsubscribeOpenTab = rpc.events.on("openTab", (event) => {
      const targetDir = (event as any)?.location?.directory
      const localDir = (context.location ?? context.data.location.default())?.directory
      if (targetDir && localDir && targetDir !== localDir) return
      const newSid = (event.data as { sessionID?: string })?.sessionID
      if (!newSid) return
      if (context.ui.tabs.enabled()) {
        context.ui.tabs.open(newSid)
        context.ui.tabs.focus(newSid)
      } else {
        context.ui.router.navigate({ type: "session", sessionID: newSid })
      }
    })

    const refreshSnapshot = (rootSessionID: string | undefined, force = false) => {
      if (!rootSessionID) return
      if (!force && fetchedRoots.has(rootSessionID)) return
      if (snapshotInFlight.has(rootSessionID)) return
      snapshotInFlight.add(rootSessionID)
      fetchedRoots.add(rootSessionID)
      const localChildIDs = untrack(() =>
        Object.values(itemsByChild())
          .filter((it) => it.rootSessionID === rootSessionID && it.status === "running")
          .map((it) => it.childSessionID),
      )
      void rpc
        .snapshot({
          rootSessionID,
          ...(localChildIDs.length > 0 ? { childSessionIDs: localChildIDs } : {}),
        })
        .then((res) => {
          const payload = res as {
            items?: ABSubagentLiveState[]
            checkedChildSessionIDs?: string[]
          }
          const list = payload?.items ?? []
          setItemsByChild((prev) =>
            reconcileRootLiveItems(prev, rootSessionID, list, payload?.checkedChildSessionIDs),
          )
        })
        .catch(() => {
          fetchedRoots.delete(rootSessionID)
        })
        .finally(() => {
          snapshotInFlight.delete(rootSessionID)
        })
    }

    const resolveSessionID = (slotSessionID?: string): string | undefined => {
      if (slotSessionID) return slotSessionID
      const route = context.ui.router.current() as { type?: string; sessionID?: string } | undefined
      return route?.type === "session" ? route.sessionID : undefined
    }

    const listForRoot = (rootID: string | undefined): ABSubagentLiveState[] => {
      if (!rootID) return []
      return Object.values(itemsByChild())
        .filter((it) => it.rootSessionID === rootID)
        .sort((a, b) => {
          if (a.status === "running" && b.status !== "running") return -1
          if (b.status === "running" && a.status !== "running") return 1
          return b.lastActivityAt - a.lastActivityAt
        })
    }

    const openChildSession = (childID: string) => {
      try {
        context.ui.panel.close()
      } catch {
        // Ignore if no panel open.
      }
      if (context.ui.tabs.enabled()) {
        context.ui.tabs.open(childID)
        context.ui.tabs.focus(childID)
      } else {
        context.ui.router.navigate({ type: "session", sessionID: childID })
      }
    }

    const interruptChildSession = async (childID: string) => {
      try {
        await context.client.session.interrupt({ sessionID: childID })
        context.ui.toast.show({
          title: "A/B Monitor",
          message: `已发送中断请求给子会话 ${childID}`,
          variant: "warning",
          duration: 3000,
        })
      } catch (err) {
        context.ui.toast.show({
          title: "A/B Monitor",
          message: `中断失败：${String(err)}`,
          variant: "error",
          duration: 4000,
        })
      }
    }

    const toggleWatchPanel = () => {
      const cur = context.ui.panel.current() as { name?: string } | undefined
      if (cur?.name === PANEL_NAME) {
        context.ui.panel.close()
      } else {
        refreshSnapshot(resolveSessionID(), true)
        const opened = context.ui.panel.open(PANEL_NAME)
        if (!opened) {
          context.ui.toast.show({
            message: "请在会话页面内打开实时监控面板",
            variant: "warning",
          })
        }
      }
    }

    // Secondary menu: pick a model from live provider catalog (plus optional clear & custom input)
    const pickModel = async (
      title: string,
      currentSpec: string,
      opts?: { allowClear?: boolean; clearTitle?: string; clearDescription?: string },
    ): Promise<string | undefined> => {
      const loc = context.location ?? context.data.location.default()
      try {
        await context.data.location.model.sync(loc)
      } catch {
        // Use cached list if sync fails.
      }
      const rawModels = (context.data.location.model.list(loc) ?? []) as Array<{
        id: string
        providerID: string
        name?: string
        status?: string
      }>

      const currentProvider = currentSpec.includes("/") ? currentSpec.split("/")[0] : ""
      const providerPriority = (pid: string): number => {
        if (currentProvider && pid === currentProvider) return 0
        if (pid === "google") return 1
        if (pid === "anthropic") return 2
        if (pid === "openai") return 3
        if (pid === "deepseek") return 4
        return 10
      }

      const sorted = [...rawModels]
        .filter((m) => m.id && m.providerID && m.status !== "deprecated")
        .sort((a, b) => {
          const pa = providerPriority(a.providerID)
          const pb = providerPriority(b.providerID)
          if (pa !== pb) return pa - pb
          return a.id.localeCompare(b.id)
        })

      const options: Array<{
        title: string
        value: string
        description?: string
        category?: string
      }> = []

      if (opts?.allowClear) {
        options.push({
          title: opts.clearTitle ?? "恢复默认：不启用 Model C（使用 A + B 盲审）",
          value: "__clear__",
          description:
            opts.clearDescription ?? (!currentSpec ? "当前选中" : "清空 Model C，恢复默认 A + B"),
          category: "默认",
        })
      }

      for (const m of sorted) {
        const full = `${m.providerID}/${m.id}`
        options.push({
          title: m.name ? `${m.name} (${full})` : full,
          value: full,
          description: full === currentSpec ? "当前选中" : undefined,
          category: m.providerID,
        })
      }

      options.push({
        title: "自定义输入 (provider/model 或带 #variant)…",
        value: "__custom__",
        description: "例如 google/gemini-2.5-pro#high",
        category: "其他",
      })

      const picked = await context.ui.dialog.select({
        title,
        current: currentSpec || (opts?.allowClear ? "__clear__" : undefined),
        options,
      })
      if (!picked) return undefined
      if (picked === "__clear__") return ""
      if (picked === "__custom__") {
        const typed = await context.ui.dialog.prompt({
          title: `${title} — 自定义模型 ID`,
          placeholder: currentSpec || "provider/model",
        })
        return typed?.trim() || undefined
      }
      return picked
    }

    // Main interactive 2-level config & session control menu (`/ab-config`)
    const openConfigMenu = async () => {
      const sessionID = resolveSessionID()

      // Loop back to main menu after applying a setting; Esc exits cleanly.
      while (true) {
        let data: ABGetConfigOutput
        try {
          data = (await rpc.getConfig(sessionID ? { sessionID } : {})) as ABGetConfigOutput
        } catch (err) {
          context.ui.toast.show({
            title: "A/B Config",
            message: `读取配置失败：${String(err)}`,
            variant: "error",
            duration: 4000,
          })
          return
        }

        const c = data.config
        const s = data.session
        const curLang: ABLang = c.language === "en" ? "en" : "zh"
        setUiLang(curLang)
        const L = (zh: string, en: string) => (curLang === "en" ? en : zh)

        const options: Array<{
          title: string
          value: string
          description: string
          category: string
        }> = [
          {
            title: L(
              `验证强度 (effort): ${effortLabel(c.effort, curLang)}`,
              `Verification Effort: ${effortLabel(c.effort, curLang)}`,
            ),
            value: "effort",
            description: L(
              "一键联动盲审开关、步数预算与模型思考档位（low 极速 / medium 日常默认 / high 全量严检）",
              "Preset for blind reviews, step budgets & model thinking variants (low / medium / high)",
            ),
            category: L("模型与流程", "Models & Workflow"),
          },
          {
            title: `语言 / Language: ${curLang === "en" ? "English (en)" : "中文 (zh)"}`,
            value: "language",
            description: L(
              "切换 A/B 模式界面、提示与 Architect 默认回复语言（中文 / English）",
              "Switch A/B mode UI, notices & Architect default language (Chinese / English)",
            ),
            category: L("模型与流程", "Models & Workflow"),
          },
          {
            title: L(`Model A（规划 & Review）: ${c.modelA}`, `Model A (Plan & Review): ${c.modelA}`),
            value: "modelA",
            description: L(
              "展开选择 Model A（Architect & 盲审）",
              "Select Model A (Architect & Blind Reviewer)",
            ),
            category: L("模型与流程", "Models & Workflow"),
          },
          {
            title: L(`Model B（编码 & 盲自审）: ${c.modelB}`, `Model B (Coder & Self-Review): ${c.modelB}`),
            value: "modelB",
            description: L(
              "展开选择 Model B（Coder & 盲自审）",
              "Select Model B (Coder & Blind Self-Reviewer)",
            ),
            category: L("模型与流程", "Models & Workflow"),
          },
          {
            title: L(
              `Explore 模型（A/B 派发 explore）: ${
                !c.exploreModel
                  ? `跟随 Model B (${shortModel(c.modelB)})`
                  : c.exploreModel === "inherit"
                    ? "继承 Model A"
                    : c.exploreModel
              }`,
              `Explore Model (A/B explore subagents): ${
                !c.exploreModel
                  ? `Model B (${shortModel(c.modelB)})`
                  : c.exploreModel === "inherit"
                    ? "Inherit Model A"
                    : c.exploreModel
              }`,
            ),
            value: "exploreModel",
            description: L(
              "A/B 主代理或 Coder 派发 explore 子代理时使用的模型（默认跟随 Model B 并自动带 explore 档位）",
              "Model used by A/B-spawned explore subagents (default: Model B with explore variant)",
            ),
            category: L("模型与流程", "Models & Workflow"),
          },
          {
            title: L(
              `方案盲审模式: ${planReviewModeLabel(c.planReviewMode, curLang)}`,
              `Plan Blind Review: ${planReviewModeLabel(c.planReviewMode, curLang)}`,
            ),
            value: "planReviewMode",
            description: L(
              "A 写完方案后、人工审批前先跑无上下文双模型盲审（支持在对话框实时指定）",
              "Run zero-context dual-model plan review before human approval (chat-overridable)",
            ),
            category: L("模型与流程", "Models & Workflow"),
          },
          {
            title: L(
              `方案盲审 Model C（可选）: ${
                c.planReviewModel ? `${c.planReviewModel} (C+B)` : "未启用（默认 A+B）"
              }`,
              `Plan Review Model C (Optional): ${
                c.planReviewModel ? `${c.planReviewModel} (C+B)` : "Not set (default A+B)"
              }`,
            ),
            value: "planReviewModel",
            description: L(
              "留空默认 A+B 盲审；设置后自动变为 C+B（保持 2 份意见不混乱，也支持对话框实时指定）",
              "Empty = default A+B; when set = C+B (2 voices only; also overridable live in chat)",
            ),
            category: L("模型与流程", "Models & Workflow"),
          },
          {
            title: L(
              `计划审批策略: ${approvalLabel(c.planApproval, curLang)}`,
              `Plan Approval: ${approvalLabel(c.planApproval, curLang)}`,
            ),
            value: "planApproval",
            description: L(
              "控制写完方案后是全自动、只看第一版，还是每次确认",
              "Control pause policy after drafting a plan",
            ),
            category: L("模型与流程", "Models & Workflow"),
          },
          {
            title: L(
              `默认最大轮数: ${c.defaultRounds} 轮 (软上限，用户回复继续自动扩容，最高 20)`,
              `Default Max Rounds: ${c.defaultRounds} (soft cap, user continue auto-expands up to 20)`,
            ),
            value: "defaultRounds",
            description: L(
              "修改全局默认最大 A↔B 迭代轮数（同步应用到当前会话；用户指令优先级更高）",
              "Default autonomous A↔B rounds (syncs to active session; user prompts override)",
            ),
            category: L("模型与流程", "Models & Workflow"),
          },
          {
            title: L(
              `A 侧 Review 模式: ${reviewModeLabel(c.reviewMode, curLang)}`,
              `Review Mode (Model A): ${reviewModeLabel(c.reviewMode, curLang)}`,
            ),
            value: "reviewMode",
            description: L(
              "控制 Model A 是否启用无上下文独立盲审",
              "Control whether Model A runs fresh-context blind review",
            ),
            category: L("模型与流程", "Models & Workflow"),
          },
          {
            title: L(
              `B 侧无上下文盲自审: ${c.freshCoderReview ? "已开启" : "已关闭"}`,
              `Blind Coder Self-Review: ${c.freshCoderReview ? "ON" : "OFF"}`,
            ),
            value: "toggle:freshCoderReview",
            description: L(
              "回车切换 — Coder 反思后再单开零上下文 B 盲审",
              "Toggle — spawn fresh zero-context coder-review before handoff",
            ),
            category: L("护栏与开关", "Guardrails & Toggles"),
          },
          {
            title: L(
              `文件白名单硬锁 (strictScope): ${c.strictScope ? "已开启" : "已关闭"}`,
              `Strict Plan File Whitelist (strictScope): ${c.strictScope ? "ON" : "OFF"}`,
            ),
            value: "toggle:strictScope",
            description: L(
              "回车切换 — 拒绝 Coder 修改计划 Allowed Files 之外的文件",
              "Toggle — block Coder edits outside plan Allowed Files",
            ),
            category: L("护栏与开关", "Guardrails & Toggles"),
          },
          {
            title: L(
              `自动卡顿巡检 (autoWatchdog): ${c.autoWatchdog ? "已开启" : "已关闭"}`,
              `Auto Watchdog (autoWatchdog): ${c.autoWatchdog ? "ON" : "OFF"}`,
            ),
            value: "toggle:autoWatchdog",
            description: L(
              "回车切换 — 子会话长时间无响应或等权限时自动唤醒 Architect 检查/恢复",
              "Toggle — wake Architect to inspect/recover silent or permission-blocked subagents",
            ),
            category: L("护栏与开关", "Guardrails & Toggles"),
          },
          {
            title: L(
              `默认保存项目文档 (.opencode/docs): ${c.autoSaveDocs !== false ? "已开启" : "已关闭"}`,
              `Auto-Save Project Docs (.opencode/docs): ${c.autoSaveDocs !== false ? "ON" : "OFF"}`,
            ),
            value: "toggle:autoSaveDocs",
            description: L(
              "回车切换 — 自动保存项目问题分析、A/B 方案与 Review 后补充到项目内 .opencode/docs/",
              "Toggle — persist project Q&A/issues, A/B plans & post-review supplements under .opencode/docs/",
            ),
            category: L("护栏与开关", "Guardrails & Toggles"),
          },
          {
            title: L(
              `自然语言自动识别: ${c.autoTrigger ? "已开启" : "已关闭"}`,
              `Natural-Language Auto-Trigger: ${c.autoTrigger ? "ON" : "OFF"}`,
            ),
            value: "toggle:autoTrigger",
            description: L(
              "回车切换 — 说「我们先讨论方案」自动切入 A/B 模式",
              "Toggle — auto-activate A/B mode on planning phrases",
            ),
            category: L("护栏与开关", "Guardrails & Toggles"),
          },
          {
            title: L(
              `监控面板紧凑折叠 (/ab-fold): ${compactMonitor() ? "已开启" : "已关闭"}`,
              `Compact Monitor Folding (/ab-fold): ${compactMonitor() ? "ON" : "OFF"}`,
            ),
            value: "toggle:compactMonitor",
            description: L(
              "回车切换（仅本机界面，不写配置）— 多子代理并行时折叠为单行卡片 + 单个共享页脚",
              "Toggle locally (no config write) — fold parallel subagent cards into 1-line rows + shared footer",
            ),
            category: L("护栏与开关", "Guardrails & Toggles"),
          },
        ]

        if (sessionID && s) {
          options.push(
            {
              title: L(
                "新 Tab 开启下一个 A/B 需求（独立上下文）",
                "Open New Tab for Next A/B Task (Fresh Context)",
              ),
              value: "session:newtab",
              description: L(
                "新建独立 Session 并在新 Tab 自动打开 Architect，不污染当前任务",
                "Create a fresh Architect session in a new Tab",
              ),
              category: L("当前会话控制", "Current Session"),
            },
            {
              title: L(
                `本会话轮次管理 (当前 ${s.roundsUsed}/${s.maxRounds})`,
                `Session Rounds (${s.roundsUsed}/${s.maxRounds})`,
              ),
              value: "session:rounds",
              description: L(
                "展开：+3 / +1 轮 / 设为 3–20 轮 / 重置轮次",
                "Expand: +3 / +1 / set 3–20 / reset rounds",
              ),
              category: L("当前会话控制", "Current Session"),
            },
            {
              title: L("查看本会话状态与 Coder 审计", "View Session Status & Coder Audit"),
              value: "session:status",
              description: s.planPath
                ? L(
                    `Plan: ${s.planPath} · 白名单 ${s.allowedFiles.length} 文件`,
                    `Plan: ${s.planPath} · ${s.allowedFiles.length} allowed files`,
                  )
                : L(
                    "查看计划路径、白名单与最近一次验证/盲审记录",
                    "Inspect plan path, whitelist, and recent verification/review logs",
                  ),
              category: L("当前会话控制", "Current Session"),
            },
            {
              title: L("打开 Subagent 实时监控面板 (/ab-watch)", "Open Live Subagent Monitor (/ab-watch)"),
              value: "session:watch",
              description: L(
                "在右侧分屏实时查看 Coder/Reviewer 每一步工具调用",
                "View real-time Coder/Reviewer tool steps in side panel",
              ),
              category: L("当前会话控制", "Current Session"),
            },
            {
              title: L("切入当前 Subagent 子会话", "Jump into Active Subagent Session"),
              value: "session:jump",
              description: s.coderSessionID
                ? L(`跳转到子会话 ${s.coderSessionID}`, `Jump to ${s.coderSessionID}`)
                : L("当前暂无子会话", "No subagent session yet"),
              category: L("当前会话控制", "Current Session"),
            },
          )
        }

        const choice = await context.ui.dialog.select({
          title: L("A/B 模式设置中心 (Esc 退出)", "A/B Mode Control Center (Esc to exit)"),
          options,
        })
        if (!choice) return

        if (choice === "effort") {
          const picked = await context.ui.dialog.select({
            title: L("选择验证强度 (effort — 一键联动盲审与思考档位)", "Select Verification Effort"),
            current: c.effort,
            options: [
              {
                title: L(
                  "medium — 日常默认（推荐：无嵌套 coder-review，Model B 保持 medium 精度）",
                  "medium — Everyday Default (Recommended: fast, Coder keeps medium accuracy)",
                ),
                value: "medium",
                description: L(
                  "方案盲审按需(≥150行) · 关 coder-review · 轻量 hybrid 验收 · 重大设计自动升 high",
                  "planReview=auto (≥150L) · freshCoderReview=off · light hybrid · auto-escalates on major designs",
                ),
              },
              {
                title: L(
                  "low — 极速模式（小修/明确单点改动，跳过全部盲审）",
                  "low — Fast Track (Small edits, skip all blind reviews)",
                ),
                value: "low",
                description: L(
                  "planReview=off · freshCoderReview=off · stateful 验收 · 精简 4 节方案",
                  "planReview=off · freshCoderReview=off · stateful review · compact 4-section plan",
                ),
              },
              {
                title: L(
                  "high — 全量严检（重大架构设计 / 不可逆迁移 / 高风险崩溃）",
                  "high — Full Thorough Checks (Major design / risky changes)",
                ),
                value: "high",
                description: L(
                  "方案双盲审必跑 · 开 coder-review · 终审 architect-review · 附步数刹车防发散",
                  "planReview=always · freshCoderReview=on · blind final review + step-budget brakes",
                ),
              },
            ],
          })
          if (picked && picked !== c.effort) {
            await rpc.updateConfig({
              ...(sessionID ? { sessionID } : {}),
              effort: picked as "low" | "medium" | "high",
            })
            context.ui.toast.show({
              title: "A/B Config",
              message: L(
                `验证强度已切换为 ${picked}（已联动更新盲审策略与当前会话）`,
                `Effort switched to ${picked} (synced review presets & active session)`,
              ),
              variant: "success",
              duration: 2600,
            })
          }
          continue
        }

        if (choice === "language") {
          const picked = await context.ui.dialog.select({
            title: "选择插件语言 / Select Plugin Language",
            current: curLang,
            options: [
              {
                title: "中文 (zh) — 默认",
                value: "zh",
                description: "A/B 界面、守卫提示与 Architect 默认输出使用中文",
              },
              {
                title: "English (en)",
                value: "en",
                description: "Use English for A/B UI, guardrails & Architect replies",
              },
            ],
          })
          if (picked && (picked === "zh" || picked === "en") && picked !== curLang) {
            await rpc.updateConfig({
              ...(sessionID ? { sessionID } : {}),
              language: picked,
            })
            setUiLang(picked)
            context.ui.toast.show({
              title: "A/B Config",
              message:
                picked === "en" ? "Language switched to English (en)" : "语言已切换为中文 (zh)",
              variant: "success",
              duration: 2200,
            })
          }
          continue
        }

        // Handle toggles inline
        if (choice === "toggle:compactMonitor") {
          const nextVal = !compactMonitor()
          setCompactMonitor(nextVal)
          context.ui.toast.show({
            title: "A/B Config",
            message: L(
              `监控紧凑折叠已${nextVal ? "开启" : "关闭"}`,
              `Compact monitor ${nextVal ? "ON" : "OFF"}`,
            ),
            variant: "success",
            duration: 2000,
          })
          continue
        }

        if (choice.startsWith("toggle:")) {
          const field = choice.slice("toggle:".length) as
            | "freshCoderReview"
            | "strictScope"
            | "autoWatchdog"
            | "autoSaveDocs"
            | "autoTrigger"
          const currentVal = field === "autoSaveDocs" ? c.autoSaveDocs !== false : Boolean(c[field])
          const nextVal = !currentVal
          await rpc.updateConfig({
            ...(sessionID ? { sessionID } : {}),
            [field]: nextVal,
          })
          context.ui.toast.show({
            title: "A/B Config",
            message: `${field} 已${nextVal ? "开启" : "关闭"}`,
            variant: "success",
            duration: 2000,
          })
          continue
        }

        if (choice === "modelA") {
          const picked = await pickModel("选择 Model A（规划 & Review）", c.modelA)
          if (picked && picked !== c.modelA) {
            await rpc.updateConfig({ ...(sessionID ? { sessionID } : {}), modelA: picked })
            context.ui.toast.show({
              title: "A/B Config",
              message: `Model A 已切换为 ${picked}`,
              variant: "success",
              duration: 2500,
            })
          }
          continue
        }

        if (choice === "modelB") {
          const picked = await pickModel("选择 Model B（编码 & 盲自审）", c.modelB)
          if (picked && picked !== c.modelB) {
            await rpc.updateConfig({ ...(sessionID ? { sessionID } : {}), modelB: picked })
            context.ui.toast.show({
              title: "A/B Config",
              message: `Model B 已切换为 ${picked}`,
              variant: "success",
              duration: 2500,
            })
          }
          continue
        }

        if (choice === "exploreModel") {
          const currentExplore = c.exploreModel ?? ""
          const picked = await context.ui.dialog.select({
            title: L(
              "选择 A/B 派发 explore 子代理使用的模型 (exploreModel)",
              "Select Model for A/B `explore` Subagents",
            ),
            current:
              currentExplore === "inherit"
                ? "inherit"
                : currentExplore
                  ? "__custom__"
                  : "__modelB__",
            options: [
              {
                title: L(
                  `跟随 Model B（默认：${shortModel(c.modelB)}，自动 explore 档位）`,
                  `Model B (default: ${shortModel(c.modelB)}, auto explore variant)`,
                ),
                value: "__modelB__",
                description: L(
                  "A/B 派发的 explore 子代理使用 Model B，省钱且速度更快",
                  "Route A/B-spawned explore subagents to Model B (cheaper & faster)",
                ),
              },
              {
                title: L(
                  `继承 Model A（不覆盖宿主 explore 模型）`,
                  "Inherit Model A (no override)",
                ),
                value: "inherit",
                description: L(
                  `不注入 model，保持宿主默认 explore 模型 (${shortModel(c.modelA)})`,
                  `Do not inject model; keep host default explore model (${shortModel(c.modelA)})`,
                ),
              },
              {
                title: L("选择自定义模型…", "Pick a custom model…"),
                value: "__custom__",
                description: L(
                  "指定任意 provider/model 或带 #variant",
                  "Choose any provider/model (optionally with #variant)",
                ),
              },
            ],
          })
          if (picked !== undefined) {
            let nextSpec: string | undefined
            if (picked === "__modelB__") nextSpec = ""
            else if (picked === "inherit") nextSpec = "inherit"
            else if (picked === "__custom__") {
              const custom = await pickModel(
                L("选择 explore 自定义模型", "Select custom explore model"),
                currentExplore !== "inherit" ? currentExplore : "",
              )
              if (custom !== undefined) nextSpec = custom
            } else {
              nextSpec = picked
            }
            if (nextSpec !== undefined && nextSpec !== currentExplore) {
              await rpc.updateConfig({
                ...(sessionID ? { sessionID } : {}),
                exploreModel: nextSpec,
              })
              context.ui.toast.show({
                title: "A/B Config",
                message:
                  nextSpec === ""
                    ? L("explore 模型已恢复为 Model B 默认", "Explore model restored to Model B default")
                    : nextSpec === "inherit"
                      ? L("explore 模型已设为继承 Model A", "Explore model set to inherit Model A")
                      : L(`explore 模型已设为 ${nextSpec}`, `Explore model set to ${nextSpec}`),
                variant: "success",
                duration: 2500,
              })
            }
          }
          continue
        }

        if (choice === "planReviewMode") {
          const picked = await context.ui.dialog.select({
            title: L("选择方案盲审触发时机 (planReviewMode)", "Select Plan Blind Review Mode"),
            current: c.planReviewMode,
            options: [
              {
                title: L("auto — 有效代码改动 ≥150 行自动盲审（推荐）", "auto — trigger if ≥150 effective lines (Recommended)"),
                value: "auto",
                description: L(
                  "排除格式化/注释/空行后 <150 行的日常改动自动跳过；≥150 行或高风险方案自动跑盲审",
                  "Skip routine edits (<150 effective lines excl. formatting/comments); auto-run on ≥150 lines",
                ),
              },
              {
                title: L("always — 每次方案必审", "always — blind review every plan"),
                value: "always",
                description: L(
                  "无论改动大小，每次 A 出方案都先跑无上下文双盲审再交人工复审",
                  "Always run zero-context dual plan review before human approval",
                ),
              },
              {
                title: L("off — 关闭自动方案盲审", "off — disable automatic plan review"),
                value: "off",
                description: L(
                  "默认跳过，仍可在对话框临时说「审一下方案 / 用 C 模型加强 review」实时触发",
                  "Skip by default; still triggerable anytime live via chat prompt",
                ),
              },
            ],
          })
          if (picked && picked !== c.planReviewMode) {
            await rpc.updateConfig({
              ...(sessionID ? { sessionID } : {}),
              planReviewMode: picked as "auto" | "always" | "off",
            })
            context.ui.toast.show({
              title: "A/B Config",
              message: L(`方案盲审模式已设为 ${picked}`, `Plan review mode set to ${picked}`),
              variant: "success",
              duration: 2500,
            })
          }
          continue
        }

        if (choice === "planReviewModel") {
          const picked = await pickModel(
            L("选择方案盲审 Model C（可选，留空恢复默认 A+B）", "Select Optional Plan Review Model C"),
            c.planReviewModel,
            {
              allowClear: true,
              clearTitle: L(
                "恢复默认：不启用 Model C（使用 A + B 盲审）",
                "Restore Default: No Model C (use A + B)",
              ),
              clearDescription: L(
                !c.planReviewModel ? "当前默认" : "清空 Model C，恢复默认 A + B",
                !c.planReviewModel ? "Currently active" : "Clear Model C and use A + B",
              ),
            },
          )
          if (picked !== undefined && picked !== c.planReviewModel) {
            await rpc.updateConfig({
              ...(sessionID ? { sessionID } : {}),
              planReviewModel: picked,
            })
            context.ui.toast.show({
              title: "A/B Config",
              message: picked
                ? L(`Model C 已设为 ${picked}（方案盲审切换为 C + B）`, `Model C set to ${picked} (C + B)`)
                : L("已清空 Model C，方案盲审恢复默认 A + B", "Cleared Model C; restored default A + B"),
              variant: "success",
              duration: 2600,
            })
          }
          continue
        }

        if (choice === "planApproval") {
          const picked = await context.ui.dialog.select({
            title: "选择计划审批策略 (planApproval)",
            current: c.planApproval,
            options: [
              {
                title: "first-only — 只看第一版方案（推荐）",
                value: "first-only",
                description: "第一版给你过眼，认可或给意见后全程自动执行不再二次停顿",
              },
              {
                title: "auto — 全自动不停顿",
                value: "auto",
                description: "写完计划落盘后直接派发 Coder 执行与 Review 闭环",
              },
              {
                title: "confirm — 每次确认",
                value: "confirm",
                description: "每次定稿或修改计划都停下来等待明确确认",
              },
            ],
          })
          if (picked && picked !== c.planApproval) {
            await rpc.updateConfig({
              ...(sessionID ? { sessionID } : {}),
              planApproval: picked as "auto" | "first-only" | "confirm",
            })
            context.ui.toast.show({
              title: "A/B Config",
              message: `计划审批策略已设为 ${picked}`,
              variant: "success",
              duration: 2500,
            })
          }
          continue
        }

        if (choice === "defaultRounds") {
          const picked = await context.ui.dialog.select({
            title: "选择默认最大迭代轮数 (软上限，通过即止，用户回复继续自动扩容)",
            current: String(c.defaultRounds),
            options: [
              { title: "1 轮", value: "1", description: "单次实现 + Review" },
              { title: "2 轮", value: "2", description: "最多 1 次修复迭代" },
              { title: "3 轮（推荐）", value: "3", description: "默认平衡质量与成本" },
              { title: "4 轮", value: "4", description: "适合较复杂多文件任务" },
              { title: "5 轮", value: "5", description: "适合大型多模块任务" },
              { title: "8 轮", value: "8", description: "重型工程连续迭代" },
              { title: "10 轮", value: "10", description: "超长自主迭代上限" },
            ],
          })
          if (picked && Number(picked) !== c.defaultRounds) {
            await rpc.updateConfig({
              ...(sessionID ? { sessionID } : {}),
              defaultRounds: Number(picked),
            })
            context.ui.toast.show({
              title: "A/B Config",
              message: `默认最大轮数已设为 ${picked}（当前会话已同步生效）`,
              variant: "success",
              duration: 2500,
            })
          }
          continue
        }

        if (choice === "reviewMode") {
          const picked = await context.ui.dialog.select({
            title: "选择 A 侧 Review 模式 (reviewMode)",
            current: c.reviewMode,
            options: [
              {
                title: "hybrid — 混合模式（推荐）",
                value: "hybrid",
                description: "主会话带上下文核对 + 终审前派发无上下文盲审兜底",
              },
              {
                title: "stateful — 纯带上下文",
                value: "stateful",
                description: "仅主会话 Architect 审，最省 Model A token",
              },
              {
                title: "fresh — 每轮无上下文盲审",
                value: "fresh",
                description: "每轮都派发零上下文 architect-review，审查最严格",
              },
            ],
          })
          if (picked && picked !== c.reviewMode) {
            await rpc.updateConfig({
              ...(sessionID ? { sessionID } : {}),
              reviewMode: picked as "hybrid" | "stateful" | "fresh",
            })
            context.ui.toast.show({
              title: "A/B Config",
              message: `A 侧 Review 模式已设为 ${picked}`,
              variant: "success",
              duration: 2500,
            })
          }
          continue
        }

        if (choice === "session:newtab") {
          const task = await context.ui.dialog.prompt({
            title: "新 Tab 开启下一个 A/B 需求（留空则仅打开空白 Architect Tab）",
            placeholder: "描述你的下一个需求（可选，直接回车跳过）",
          })
          // If user pressed Esc (undefined), go back to config menu; empty string "" still opens new tab.
          if (task === undefined) continue
          try {
            const curSess = sessionID ? context.data.session.get(sessionID) : undefined
            const dir =
              (curSess as any)?.location?.directory ??
              (context.location ?? context.data.location.default())?.directory
            const res = (await rpc.createNewSession({
              ...(dir ? { directory: dir } : {}),
              ...(task.trim() ? { taskText: task.trim() } : {}),
            })) as { sessionID: string }
            if (res?.sessionID) {
              openChildSession(res.sessionID)
            }
          } catch (err) {
            context.ui.toast.show({
              title: "A/B Config",
              message: `新建 A/B Tab 失败：${String(err)}`,
              variant: "error",
              duration: 4000,
            })
          }
          return
        }

        if (choice === "session:rounds" && sessionID && s) {
          const picked = await context.ui.dialog.select({
            title: `本会话轮次管理 (已用 ${s.roundsUsed} / 上限 ${s.maxRounds}，对话中回复「继续」也会自动扩容)`,
            options: [
              {
                title: "本会话上限 +3 轮 (最高 20)",
                value: "add:3",
                description: "保留上下文与计划，立刻追加 3 轮修复机会",
              },
              {
                title: "本会话上限 +1 轮 (最高 20)",
                value: "add:1",
                description: "触顶时临时增加 1 轮修复机会",
              },
              {
                title: "重置轮次 (0) 并开启新任务",
                value: "reset",
                description: "清零已用轮次、解绑旧 Coder 子会话和白名单",
              },
              { title: "设为 3 轮", value: "set:3" },
              { title: "设为 5 轮", value: "set:5" },
              { title: "设为 8 轮", value: "set:8" },
              { title: "设为 10 轮", value: "set:10" },
              { title: "设为 20 轮", value: "set:20" },
            ],
          })
          if (picked) {
            let res: { roundsUsed: number; maxRounds: number }
            if (picked === "reset") {
              res = (await rpc.updateSessionRounds({
                sessionID,
                action: "reset",
              })) as { roundsUsed: number; maxRounds: number }
            } else if (picked.startsWith("add:")) {
              res = (await rpc.updateSessionRounds({
                sessionID,
                action: "add",
                value: Number(picked.slice(4)),
              })) as { roundsUsed: number; maxRounds: number }
            } else {
              res = (await rpc.updateSessionRounds({
                sessionID,
                action: "set",
                value: Number(picked.slice(4)),
              })) as { roundsUsed: number; maxRounds: number }
            }
            context.ui.toast.show({
              title: "A/B Config",
              message: `本会话轮次：${res.roundsUsed} / ${res.maxRounds}`,
              variant: "success",
              duration: 2500,
            })
          }
          continue
        }

        if (choice === "session:status" && s) {
          const lines = [
            `验证强度 (effort): ${c.effort}`,
            `Model A: ${c.modelA} (codeReview=${c.reviewMode}, planApproval=${c.planApproval})`,
            `Model B: ${c.modelB} (freshCoderReview=${c.freshCoderReview ? "开" : "关"})`,
            `Explore 模型: ${
              !c.exploreModel
                ? `跟随 Model B (${c.modelB})`
                : c.exploreModel === "inherit"
                  ? "继承 Model A"
                  : c.exploreModel
            }`,
            `方案盲审: mode=${c.planReviewMode} · ${
              c.planReviewModel ? `C+B (${c.planReviewModel} + ${c.modelB})` : `默认 A+B (${c.modelA} + ${c.modelB})`
            }`,
            ...(s.overrides.length > 0 ? [`本会话实时覆盖: ${s.overrides.join(", ")}`] : []),
            `本会话轮次: ${s.roundsUsed} / ${s.maxRounds}`,
            `计划文档: ${s.planPath ?? "(尚未生成)"}`,
            `文件白名单 (${s.allowedFiles.length}): ${
              s.allowedFiles.length > 0 ? s.allowedFiles.join(", ") : "(暂无)"
            }`,
            "",
            ...(s.auditLines.length > 0 ? s.auditLines : ["Coder 审计: 尚无执行记录"]),
          ]
          await context.ui.dialog.alert({
            title: "A/B 当前会话状态与审计",
            message: lines.join("\n"),
          })
          continue
        }

        if (choice === "session:watch") {
          toggleWatchPanel()
          return
        }

        if (choice === "session:jump") {
          const list = listForRoot(sessionID)
          const targetID = list[0]?.childSessionID ?? s?.coderSessionID
          if (!targetID) {
            context.ui.toast.show({
              message: "当前会话暂无运行中或历史 Coder/Reviewer 子会话",
              variant: "info",
            })
            continue
          }
          openChildSession(targetID)
          return
        }
      }
    }

    // 1. Live compact monitor bar directly above the main session composer
    const disposeComposerSlot = context.ui.slot({
      append: "session.composer.top",
      render: (slotProps: { sessionID?: string }) => {
        const rootID = createMemo(() => resolveSessionID(slotProps?.sessionID))
        const activeItems = createMemo(() =>
          listForRoot(rootID()).filter((it) => it.status === "running"),
        )
        const hasActive = createMemo(() => activeItems().length > 0)

        createEffect(() => {
          refreshSnapshot(rootID(), false)
        })

        // Self-healing 10s poll: depends ONLY on rootID() and boolean hasActive() so the timer
        // is never torn down / recreated by 1s clock ticks or array identity changes.
        createEffect(() => {
          const rid = rootID()
          const active = hasActive()
          if (!rid || !active) return
          const timer = setInterval(() => {
            void refreshSnapshot(rid, true)
          }, 10_000)
          onCleanup(() => clearInterval(timer))
        })

        const topBorderColor = () => {
          const items = activeItems()
          if (items.length === 0) return "#22C55E"
          if (items.some((it) => it.pendingPermissions > 0)) return "#F59E0B"
          if (items.some((it) => it.watchdogNotified)) return "#A78BFA"
          const maxIdle = Math.max(
            ...items.map((it) => Math.max(0, Math.floor((now() - it.lastActivityAt) / 1000))),
          )
          const anyLongShell = items.some(
            (it) => it.activeTool === "shell" || it.activeTool === "bash",
          )
          const dangerSec = anyLongShell ? 180 : STALE_DANGER_SEC
          if (maxIdle >= dangerSec) return "#EF4444"
          if (maxIdle >= STALE_WARN_SEC) return "#F59E0B"
          return agentBadge(items[0]!.agent).color
        }

        return (
          <Show when={activeItems().length > 0}>
            <box
              flexDirection="column"
              paddingLeft={1}
              paddingRight={1}
              marginBottom={1}
              border
              borderStyle="rounded"
              borderColor={topBorderColor()}
            >
              <For each={activeItems()}>
                {(item) => {
                  const badge = agentBadge(item.agent)
                  const elapsed = () => formatElapsed(now() - item.startedAt)
                  const idleSec = () => Math.max(0, Math.floor((now() - item.lastActivityAt) / 1000))
                  const isShell = () => item.activeTool === "shell" || item.activeTool === "bash"
                  const dangerSec = () => (isShell() ? 180 : STALE_DANGER_SEC)
                  const shortLabel = truncateLabel(item.taskLabel)
                  const modelShort = shortModel(item.model)
                  const compactMulti = () => compactMonitor() && activeItems().length >= 2
                  const compactSingle = () => compactMonitor() && activeItems().length === 1
                  const urgent = () =>
                    item.pendingPermissions > 0 ||
                    item.watchdogNotified ||
                    idleSec() >= dangerSec()
                  const headerText = () =>
                    tr(
                      `● [${badge.label}${shortLabel ? ` · ${shortLabel}` : ""} · ${modelShort}] R${item.round}/${item.maxRounds} · ${elapsed()} · ${item.stepCount}步 · 改${item.editedCount}文件`,
                      `● [${badge.label}${shortLabel ? ` · ${shortLabel}` : ""} · ${modelShort}] R${item.round}/${item.maxRounds} · ${elapsed()} · ${item.stepCount} steps · ${item.editedCount} files`,
                    )
                  const compactStale = () => {
                    if (item.pendingPermissions > 0) return `🔒 ${item.pendingPermissions}`
                    if (item.watchdogNotified) return `🔍 ${idleSec()}s`
                    const s = idleSec()
                    if (s >= dangerSec()) return `⚠️ ${s}s`
                    if (s >= STALE_WARN_SEC) return `⏳ ${s}s`
                    return `${s}s`
                  }
                  const staleText = () => {
                    if (item.pendingPermissions > 0) {
                      return tr(
                        ` 🔒 等待 ${item.pendingPermissions} 项权限审批`,
                        ` 🔒 Waiting on ${item.pendingPermissions} permission(s)`,
                      )
                    }
                    if (item.watchdogNotified) {
                      return tr(
                        ` 🔍 已自动派 Architect 巡检 (${idleSec()}s)`,
                        ` 🔍 Watchdog woke Architect (${idleSec()}s)`,
                      )
                    }
                    const s = idleSec()
                    if (isShell()) {
                      if (s >= 180) {
                        return tr(
                          ` ⏱ 长命令运行 ${s}s（将由 Architect 自动巡检）`,
                          ` ⏱ Long shell ${s}s (Architect auto-check)`,
                        )
                      }
                      if (s >= STALE_WARN_SEC) {
                        return tr(
                          ` ⏱ shell 运行中 (${s}s 无新输出)`,
                          ` ⏱ shell running (${s}s quiet)`,
                        )
                      }
                      return tr(` · 活跃 ${s}s 前`, ` · active ${s}s ago`)
                    }
                    if (s >= STALE_DANGER_SEC) {
                      return tr(
                        ` ⚠️ 已 ${s}s 无响应（Watchdog 将自动唤醒 Architect）`,
                        ` ⚠️ Silent ${s}s (Watchdog waking Architect)`,
                      )
                    }
                    if (s >= STALE_WARN_SEC) {
                      return tr(
                        ` ⏳ ${s}s 无新动作（模型长思考中）`,
                        ` ⏳ ${s}s quiet (model thinking)`,
                      )
                    }
                    return tr(` · 活跃 ${s}s 前`, ` · active ${s}s ago`)
                  }
                  const staleColor = () => {
                    if (item.pendingPermissions > 0) return "#F59E0B"
                    if (item.watchdogNotified) return "#A78BFA"
                    const s = idleSec()
                    if (s >= dangerSec()) return "#EF4444"
                    if (s >= STALE_WARN_SEC) return "#F59E0B"
                    return context.theme.text.muted
                  }
                  const tailEvents = () => item.recentEvents.slice(-3)
                  const eventColor = (ev: ABActivityItem) =>
                    ev.kind === "error"
                      ? "#EF4444"
                      : ev.kind === "warn"
                        ? "#F59E0B"
                        : context.theme.text.muted

                  return (
                    <Show
                      when={compactMulti()}
                      fallback={
                        <Show
                          when={compactSingle()}
                          fallback={
                            <box flexDirection="column">
                              <box flexDirection="row" justifyContent="space-between">
                                <text fg={badge.color}>{headerText()}</text>
                                <text fg={staleColor()}>{staleText()}</text>
                              </box>
                              <text fg={context.theme.text.base}>{`  ▸ ${item.currentAction}`}</text>
                              <For each={tailEvents()}>
                                {(ev) => (
                                  <text fg={eventColor(ev)}>
                                    {`    ${eventSymbol(ev.kind)} ${formatClock(ev.time)} ${ev.label}`}
                                  </text>
                                )}
                              </For>
                            </box>
                          }
                        >
                          <box flexDirection="column">
                            <box flexDirection="row" justifyContent="space-between">
                              <text fg={badge.color}>{headerText()}</text>
                              <text fg={staleColor()}>{staleText()}</text>
                            </box>
                            <text fg={context.theme.text.base}>{`  ▸ ${item.currentAction}`}</text>
                            <For each={item.recentEvents.slice(-1)}>
                              {(ev) => (
                                <text fg={eventColor(ev)}>
                                  {`    ${eventSymbol(ev.kind)} ${formatClock(ev.time)} ${ev.label}`}
                                </text>
                              )}
                            </For>
                          </box>
                        </Show>
                      }
                    >
                      <box flexDirection="column">
                        <box flexDirection="row" justifyContent="space-between">
                          <text fg={badge.color}>
                            {tr(
                              `● [${badge.label}${shortLabel ? ` · ${shortLabel}` : ""} · ${modelShort}] R${item.round}/${item.maxRounds} · ${elapsed()} · ${item.stepCount}步 · 改${item.editedCount}文件 · ▸ ${truncateAction(item.currentAction)}`,
                              `● [${badge.label}${shortLabel ? ` · ${shortLabel}` : ""} · ${modelShort}] R${item.round}/${item.maxRounds} · ${elapsed()} · ${item.stepCount} steps · ${item.editedCount} files · ▸ ${truncateAction(item.currentAction)}`,
                            )}
                          </text>
                          <text fg={staleColor()}>{` ${compactStale()}`}</text>
                        </box>
                        <Show when={urgent()}>
                          <text fg={staleColor()}>{`  ${staleText().trim()}`}</text>
                        </Show>
                      </box>
                    </Show>
                  )
                }}
              </For>
              <text fg={context.theme.text.muted}>
                {compactMonitor()
                  ? tr(
                      `  /ab-fold 展开详细 · /ab-watch 实时日志 ([j] 切入子会话 · [k] 中断) · /ab-config 设置`,
                      `  /ab-fold expand · /ab-watch live log ([j] jump · [k] interrupt) · /ab-config settings`,
                    )
                  : tr(
                      `  /ab-fold 紧凑折叠 · /ab-watch 实时日志 ([j] 切入子会话 · [k] 中断) · /ab-config 设置`,
                      `  /ab-fold compact · /ab-watch live log ([j] jump · [k] interrupt) · /ab-config settings`,
                    )}
              </text>
            </box>
          </Show>
        )
      },
    })

    // 2. Expandable live log panel (`session.panel`) opened via `/ab-watch`
    const disposePanelSlot = context.ui.slot({
      append: "session.panel",
      render: (panel: any) => (
        <Show when={panel.name === PANEL_NAME}>
          <WatchPanel
            panel={panel}
            lang={uiLang}
            now={now}
            listForRoot={listForRoot}
            refreshSnapshot={refreshSnapshot}
            onJump={openChildSession}
            onInterrupt={interruptChildSession}
          />
        </Show>
      ),
    })

    // 3. Register TUI commands: `/ab-config`, `/ab-watch` & `/ab-fold`
    const disposeAppSlot = context.ui.slot({
      append: "app",
      render: () => {
        context.keymap.layer(() => ({
          mode: "global",
          priority: 10,
          commands: [
            {
              id: "ab-mode.config",
              title: "A/B 模式设置中心（交互式二级菜单）",
              group: "A/B Mode",
              palette: true,
              slash: { name: "ab-config" },
              run: () => void openConfigMenu(),
            },
            {
              id: "ab-mode.watch",
              title: "A/B Subagent 实时监控面板",
              group: "A/B Mode",
              palette: true,
              slash: { name: "ab-watch" },
              run: () => toggleWatchPanel(),
            },
            {
              id: "ab-mode.fold",
              title: "切换 A/B 监控面板紧凑折叠模式",
              group: "A/B Mode",
              palette: true,
              slash: { name: "ab-fold" },
              run: () => {
                const nextVal = !compactMonitor()
                setCompactMonitor(nextVal)
                context.ui.toast.show({
                  title: "A/B Monitor",
                  message: nextVal
                    ? tr("已开启紧凑折叠模式", "Compact monitor enabled")
                    : tr("已展开详细监控卡片", "Expanded monitor enabled"),
                  variant: "info",
                  duration: 1800,
                })
              },
            },
          ],
        }))
        return null
      },
    })

    return () => {
      clearInterval(tickTimer)
      unsubscribeActivity()
      unsubscribeOpenTab()
      disposeComposerSlot()
      disposePanelSlot()
      disposeAppSlot()
    }
  },
})

function WatchPanel(props: {
  panel: any
  lang: () => ABLang
  now: () => number
  listForRoot: (rootID: string | undefined) => ABSubagentLiveState[]
  refreshSnapshot: (rootID: string | undefined, force?: boolean) => void
  onJump: (childID: string) => void
  onInterrupt: (childID: string) => Promise<void>
}) {
  const context = usePlugin()
  const isEn = () => props.lang() === "en"
  createEffect(() => props.refreshSnapshot(props.panel.sessionID, true))

  // Automatically grab keyboard focus when the panel opens so j / k / f / q work immediately!
  onMount(() => {
    try {
      props.panel.focus?.()
    } catch {
      // Ignore if host rejects focus.
    }
  })

  const items = createMemo(() => props.listForRoot(props.panel.sessionID))
  const primary = createMemo(() => items()[0])

  context.keymap.layer(() => ({
    commands: [
      {
        id: "ab-mode.panel.close",
        title: "关闭监控面板",
        bind: "q",
        run: () => props.panel.close(),
      },
      {
        id: "ab-mode.panel.fullscreen",
        title: "切换全屏",
        bind: "f",
        run: () => props.panel.toggleFullscreen(),
      },
      {
        id: "ab-mode.panel.jump",
        title: "切入子会话",
        bind: "j",
        run: () => {
          const t = primary()
          if (t) {
            props.onJump(t.childSessionID)
          } else {
            context.ui.toast.show({ message: "当前没有可切入的子会话", variant: "info" })
          }
        },
      },
      {
        id: "ab-mode.panel.interrupt",
        title: "中断当前子会话",
        bind: "k",
        run: () => {
          const t = primary()
          if (t && t.status === "running") {
            void props.onInterrupt(t.childSessionID)
          } else {
            context.ui.toast.show({ message: "当前没有运行中的子会话", variant: "info" })
          }
        },
      },
    ],
  }))

  onCleanup(() => {})

  return (
    <box flexDirection="column" padding={1}>
      <text fg="#7C6AF5">
        {isEn()
          ? `══ A/B Subagent Live Monitor ${props.panel.focused ? "[Focused]" : "[Click panel to focus]"} ══`
          : `══ A/B Subagent 实时监控面板 ${props.panel.focused ? "[已聚焦]" : "[点击面板激活快捷键]"} ══`}
      </text>
      <text fg={context.theme.text.muted}>
        {isEn()
          ? "Keys: [j] Jump into subagent  [k] Interrupt hung subagent  [f] Fullscreen  [q/Esc] Close"
          : "快捷键: [j] 切入子会话  [k] 中断卡死子会话  [f] 全屏  [q/Esc] 关闭"}
      </text>
      <Show
        when={items().length > 0}
        fallback={
          <text fg={context.theme.text.muted}>
            {isEn()
              ? "\nNo active Coder / Reviewer subagent activity for this session yet."
              : "\n当前会话暂无 Coder / Reviewer 子会话活动记录。派发任务后将实时刷新每一步工具调用。"}
          </text>
        }
      >
        <For each={items()}>
          {(item) => {
            const badge = agentBadge(item.agent)
            const elapsed = () => formatElapsed(props.now() - item.startedAt)
            const idleSec = () =>
              Math.max(0, Math.floor((props.now() - item.lastActivityAt) / 1000))
            const statusTag = () =>
              item.status === "running"
                ? `RUNNING ${elapsed()} (活跃 ${idleSec()}s 前)`
                : item.status === "error"
                  ? "STOPPED/ERROR"
                  : "DONE"
            return (
              <box flexDirection="column" marginTop={1}>
                <text fg={badge.color}>
                  {`${badge.label}${item.taskLabel ? ` [${item.taskLabel}]` : ""} · ${item.model} · ${statusTag()}`}
                </text>
                <text fg={context.theme.text.muted}>
                  {`Session: ${item.childSessionID} · Round ${item.round}/${item.maxRounds} · ${item.stepCount} steps · ${item.editedCount} files edited`}
                </text>
                <text fg={context.theme.text.base}>{`当前: ${item.currentAction}`}</text>
                <For each={item.recentEvents.slice(-15)}>
                  {(ev) => (
                    <text
                      fg={
                        ev.kind === "error"
                          ? "#EF4444"
                          : ev.kind === "warn"
                            ? "#F59E0B"
                            : context.theme.text.muted
                      }
                    >
                      {`  ${eventSymbol(ev.kind)} ${formatClock(ev.time)} ${ev.label}`}
                    </text>
                  )}
                </For>
              </box>
            )
          }}
        </For>
      </Show>
    </box>
  )
}
