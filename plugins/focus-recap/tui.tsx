import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import {
  FocusRecapRpc,
  type FocusAnchorPayload,
  type FocusRecapConfigPayload,
  type FocusRecapSessionState,
  type RecapEntryPayload,
} from "./rpc.js"
import { formatGitSafetyBadge } from "./lib.js"

/**
 * Focus & Recap Plugin for OpenCode V2 (TUI part)
 *
 * - Bilingual UI (`zh` default / `en`), switchable live via `/focus`
 * - Bottom Recap bar (`session.composer.top`): concise summary of the latest execution turn
 *   plus the active Focus Anchor (auto-collapses to 1 compact line with live step telemetry
 *   while running so it coexists cleanly with `ab-mode`).
 * - History & Focus side panel (`session.panel`): `/recap history`
 * - Zero-token slash commands:
 *     - `/recap [history|now]`
 *     - `/focus [<topic>|+ <rule>|! <out-of-scope>|refresh|unlock|clear]`
 */

const PANEL_NAME = "focus-recap.panel"
type Lang = "zh" | "en"

function formatDuration(ms: number): string {
  if (!ms || ms < 1000) return "<1s"
  const sec = Math.floor(ms / 1000)
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  return `${min}m${rem < 10 ? "0" : ""}${rem}s`
}

function formatClock(ts: number): string {
  if (!ts) return ""
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** Display-column-aware truncation (CJK/fullwidth = 2 cols, ASCII = 1 col). */
function truncateCols(text: string, maxCols: number): string {
  if (!text || maxCols <= 0) return ""
  let cols = 0
  let out = ""
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0
    const w =
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0x1f300 && cp <= 0x1faf8)
        ? 2
        : 1
    if (cols + w > maxCols - 1) {
      return out.trimEnd() + "…"
    }
    cols += w
    out += ch
  }
  return out
}

function anchorSourceTag(anchor: FocusAnchorPayload, lang: Lang): string {
  if (lang === "en") {
    if (anchor.locked) return "Locked"
    if (anchor.source === "plan") return "Plan"
    return "Auto"
  }
  if (anchor.locked) return "已锁"
  if (anchor.source === "plan") return "计划"
  return "自动"
}

function driftBadge(
  status: FocusRecapSessionState["drift"]["status"],
  lang: Lang,
): { label: string; color: string } {
  if (lang === "en") {
    if (status === "off-track") return { label: "✗ Off-track", color: "#EF4444" }
    if (status === "warning") return { label: "⚠ Drift warn", color: "#F59E0B" }
    if (status === "aligned") return { label: "✓ On topic", color: "#22C55E" }
    return { label: "● Guard on", color: "#94A3B8" }
  }
  if (status === "off-track") return { label: "✗ 偏离主题", color: "#EF4444" }
  if (status === "warning") return { label: "⚠ 注意偏离", color: "#F59E0B" }
  if (status === "aligned") return { label: "✓ 贴合主题", color: "#22C55E" }
  return { label: "● 守卫中", color: "#94A3B8" }
}

function gitLevelColor(level: "clean" | "warn" | "alert"): string {
  if (level === "alert") return "#EF4444"
  if (level === "warn") return "#F59E0B"
  return "#22C55E"
}

function recapMetaLine(r: RecapEntryPayload, lang: Lang): string {
  const isEn = lang === "en"
  const parts: string[] = [`◆ Recap`, formatClock(r.completedAt)]
  if (r.durationMs > 0) parts.push(formatDuration(r.durationMs))
  if (r.toolCount > 0) parts.push(isEn ? `${r.toolCount} steps` : `${r.toolCount}步`)
  if (r.editedFiles.length > 0) {
    parts.push(isEn ? `${r.editedFiles.length} files` : `改${r.editedFiles.length}文件`)
  }
  if (r.verifyStatus === "passed") parts.push(isEn ? "verify ✓" : "验证✓")
  else if (r.verifyStatus === "failed") parts.push(isEn ? "verify ✗" : "验证✗")
  if (r.subagents.length > 0) parts.push(r.subagents.join(","))
  if (r.outcome === "failed") parts.push(isEn ? "failed" : "失败")
  else if (r.outcome === "interrupted") parts.push(isEn ? "interrupted" : "已中断")
  if (r.summarizing) parts.push(isEn ? "summarizing…" : "总结中…")
  return parts.filter(Boolean).join(" · ")
}

export default Plugin.define({
  id: "focus-recap.tui",
  setup(context) {
    const [stateByRoot, setStateByRoot] = createSignal<Record<string, FocusRecapSessionState>>({})
    const [historyByRoot, setHistoryByRoot] = createSignal<Record<string, RecapEntryPayload[]>>({})
    const [config, setConfig] = createSignal<FocusRecapConfigPayload | null>(null)
    const [collapsed, setCollapsed] = createSignal(false)
    const [forceExpanded, setForceExpanded] = createSignal(false)
    const fetchedRoots = new Set<string>()

    const rpc = context.client.rpc(FocusRecapRpc)
    const lang = (): Lang => (config()?.language === "en" ? "en" : "zh")
    const tr = (zh: string, en: string) => (lang() === "en" ? en : zh)

    const resolveSessionID = (slotSessionID?: string): string | undefined => {
      if (slotSessionID) return slotSessionID
      const route = context.ui.router.current() as { type?: string; sessionID?: string } | undefined
      return route?.type === "session" ? route.sessionID : undefined
    }

    const resolveRootID = (sessionID: string | undefined): string | undefined => {
      if (!sessionID) return undefined
      try {
        return context.data.session.root(sessionID) || sessionID
      } catch {
        return sessionID
      }
    }

    const snapshotInFlight = new Set<string>()
    /** Stable comparison key: `updatedAt` is wall-clock noise on every snapshot build. */
    const stateSignature = (state: FocusRecapSessionState): string => {
      const { updatedAt: _updatedAt, ...rest } = state
      return JSON.stringify(rest)
    }
    const historySignature = (history: RecapEntryPayload[]): string => JSON.stringify(history)

    const fetchSnapshot = async (rootSessionID: string | undefined, force = false) => {
      if (!rootSessionID) return
      if (!force && fetchedRoots.has(rootSessionID)) return
      if (snapshotInFlight.has(rootSessionID)) return
      fetchedRoots.add(rootSessionID)
      snapshotInFlight.add(rootSessionID)
      try {
        const res = (await rpc.snapshot({ rootSessionID })) as {
          state: FocusRecapSessionState
          config: FocusRecapConfigPayload
          history: RecapEntryPayload[]
        }
        if (res?.config) {
          setConfig(res.config)
          if (!force && res.config.recapShowByDefault === false) {
            setCollapsed(true)
          }
        }
        if (res?.state) {
          const nextState = res.state
          setStateByRoot((prev) => {
            const cur = prev[nextState.rootSessionID]
            if (cur && stateSignature(cur) === stateSignature(nextState)) return prev
            return { ...prev, [nextState.rootSessionID]: nextState }
          })
        }
        if (Array.isArray(res?.history)) {
          const key = res.state?.rootSessionID ?? rootSessionID
          setHistoryByRoot((prev) => {
            if (historySignature(prev[key] ?? []) === historySignature(res.history)) return prev
            return { ...prev, [key]: res.history }
          })
        }
      } catch {
        fetchedRoots.delete(rootSessionID)
      } finally {
        snapshotInFlight.delete(rootSessionID)
      }
    }

    const unsubState = rpc.events.on("state", (event) => {
      const st = event.data as FocusRecapSessionState
      if (!st?.rootSessionID) return
      setStateByRoot((prev) => ({ ...prev, [st.rootSessionID]: st }))
      if (st.latestRecap) {
        setHistoryByRoot((prev) => {
          const cur = prev[st.rootSessionID] ?? []
          const idx = cur.findIndex((item) => item.id === st.latestRecap!.id)
          const next =
            idx >= 0
              ? cur.map((item, i) => (i === idx ? st.latestRecap! : item))
              : [st.latestRecap!, ...cur].slice(0, 10)
          return { ...prev, [st.rootSessionID]: next }
        })
      }
    })

    const unsubConfig = rpc.events.on("configUpdated", (event) => {
      const cfg = event.data as FocusRecapConfigPayload
      if (cfg) setConfig(cfg)
    })

    const toggleHistoryPanel = () => {
      const current = context.ui.panel.current()
      if (current?.name === PANEL_NAME) {
        context.ui.panel.close()
        return
      }
      const sid = resolveSessionID()
      const rootID = resolveRootID(sid)
      if (!rootID) {
        context.ui.toast.show({
          title: "Focus & Recap",
          message: tr("请在会话内打开 Recap 历史面板", "Open Recap history inside a session"),
          variant: "warning",
          duration: 2000,
        })
        return
      }
      void fetchSnapshot(rootID, true)
      context.ui.panel.open(PANEL_NAME)
    }

    const openFocusMenu = async () => {
      const sid = resolveSessionID()
      const rootID = resolveRootID(sid)
      if (rootID) await fetchSnapshot(rootID, true)

      while (true) {
        const cfg = config()
        const curLang = lang()
        const st = rootID ? stateByRoot()[rootID] : undefined
        const anchor = st?.anchor ?? null

        const options: Array<{
          title: string
          value: string
          description?: string
          category?: string
        }> = []

        if (rootID) {
          options.push(
            {
              title: anchor
                ? tr(
                    `锁定/修改当前主题: ${truncateCols(anchor.topic, 46)}`,
                    `Lock/Edit Topic: ${truncateCols(anchor.topic, 46)}`,
                  )
                : tr(
                    "设置并锁定当前会话主题 (/focus <主题>)",
                    "Set & lock session topic (/focus <topic>)",
                  ),
              value: "focus:set",
              description: anchor
                ? tr(
                    `[${anchorSourceTag(anchor, curLang)}] · 同时约束普通模式与 A/B 子代理`,
                    `[${anchorSourceTag(anchor, curLang)}] · Applies to normal mode & A/B subagents`,
                  )
                : tr(
                    "输入目标主题，防止执行与压缩过程中跑偏",
                    "Prevent drift across execution and compaction",
                  ),
              category: tr("当前会话主题锚点", "Session Focus Anchor"),
            },
            {
              title: tr(
                "从近期对话重新提炼具体主题 (/focus refresh)",
                "Re-extract topic from recent context (/focus refresh)",
              ),
              value: "focus:refresh",
              description: tr(
                "结合会话标题、最近 Recap 与上下文重新生成精准主题锚点",
                "Uses session title, latest recap, and recent turns",
              ),
              category: tr("当前会话主题锚点", "Session Focus Anchor"),
            },
            {
              title: tr(
                "编辑约束条件 / 不做清单 (/focus + 约束 · /focus ! 不做)",
                "Edit Constraints / Out-of-Scope (/focus + rule · /focus ! ban)",
              ),
              value: "focus:constraints",
              description: anchor
                ? tr(
                    `约束 ${anchor.constraints.length} 条 · 不做 ${anchor.outOfScope.length} 条`,
                    `${anchor.constraints.length} constraints · ${anchor.outOfScope.length} out-of-scope`,
                  )
                : tr("需先设置主题锚点", "Set a core topic first"),
              category: tr("当前会话主题锚点", "Session Focus Anchor"),
            },
          )
          if (anchor?.locked) {
            options.push({
              title: tr("解锁主题（恢复自动演进）", "Unlock topic (resume auto-updates)"),
              value: "focus:unlock",
              description: tr(
                "保留当前主题，但允许随后续新话题自动更新",
                "Keep topic but allow auto-refinement on new turns",
              ),
              category: tr("当前会话主题锚点", "Session Focus Anchor"),
            })
          }
          if (anchor) {
            options.push({
              title: tr("清除当前主题锚点", "Clear session Focus Anchor"),
              value: "focus:clear",
              description: tr("移除本会话的 focus-anchor 注入", "Remove focus-anchor instruction"),
              category: tr("当前会话主题锚点", "Session Focus Anchor"),
            })
          }
          options.push(
            {
              title: tr("立即重新生成本轮 Recap (/recap now)", "Regenerate latest Recap (/recap now)"),
              value: "recap:now",
              description: tr(
                "基于当前会话最近一轮执行刷新底部总结",
                "Refresh bottom summary from the latest turn",
              ),
              category: tr("Recap 面板", "Recap Panel"),
            },
            {
              title: collapsed()
                ? tr("展开底部 Recap 卡片", "Expand bottom Recap card")
                : tr("折叠底部 Recap 卡片", "Collapse bottom Recap card"),
              value: "recap:toggle",
              description: tr("快捷命令: /recap", "Shortcut: /recap"),
              category: tr("Recap 面板", "Recap Panel"),
            },
            {
              title: tr(
                "打开 Recap 历史与焦点侧边栏 (/recap history)",
                "Open Recap history & Focus panel (/recap history)",
              ),
              value: "recap:panel",
              description: tr(
                `查看最近 ${st?.historyCount ?? 0} 条执行总结与完整锚点`,
                `View last ${st?.historyCount ?? 0} recaps and full anchor`,
              ),
              category: tr("Recap 面板", "Recap Panel"),
            },
          )
        }

        if (cfg) {
          options.push(
            {
              title: `语言 / Language: ${cfg.language === "en" ? "English (en)" : "中文 (zh)"}`,
              value: "language",
              description: tr(
                "切换 Recap 总结、主题锚点与界面语言（中文 / English）",
                "Switch Recap summary, Focus Anchor & UI language (Chinese / English)",
              ),
              category: tr("全局设置", "Global Settings"),
            },
            {
              title: tr(
                `插件总开关: ${cfg.enabled ? "已开启 ✓" : "已关闭"}`,
                `Plugin Enabled: ${cfg.enabled ? "ON ✓" : "OFF"}`,
              ),
              value: "toggle:enabled",
              description: tr("控制整个 focus-recap 插件（默认开启）", "Master toggle (default ON)"),
              category: tr("全局设置", "Global Settings"),
            },
            {
              title: tr(
                `底部 Recap 总结: ${cfg.recapEnabled ? "已开启 ✓" : "已关闭"}`,
                `Bottom Recap Summary: ${cfg.recapEnabled ? "ON ✓" : "OFF"}`,
              ),
              value: "toggle:recapEnabled",
              description: tr(
                "每次执行完成后在底部生成最近一轮结果总结",
                "Show concise summary bar after each execution turn",
              ),
              category: tr("全局设置", "Global Settings"),
            },
            {
              title: tr(
                `主题锚点注入: ${cfg.focusEnabled ? "已开启 ✓" : "已关闭"}`,
                `Focus Anchor Injection: ${cfg.focusEnabled ? "ON ✓" : "OFF"}`,
              ),
              value: "toggle:focusEnabled",
              description: tr(
                "KV-Cache 安全注入 focus-anchor，抗 /compact 遗忘",
                "KV-cache safe injection, survives /compact",
              ),
              category: tr("全局设置", "Global Settings"),
            },
            {
              title: tr(
                `约束 A/B 模式与子代理: ${cfg.propagateToSubagents ? "已开启 ✓" : "已关闭"}`,
                `Constrain A/B & Subagents: ${cfg.propagateToSubagents ? "ON ✓" : "OFF"}`,
              ),
              value: "toggle:propagateToSubagents",
              description: tr(
                "将主题锚点自动同步到 Coder / Reviewer 等所有子代理",
                "Propagate Focus Anchor into Coder, Reviewer & all subagents",
              ),
              category: tr("全局设置", "Global Settings"),
            },
            {
              title: tr(
                `执行中偏离守卫 (Drift Guard): ${cfg.driftGuardEnabled ? "已开启 ✓" : "已关闭"}`,
                `Drift Guard: ${cfg.driftGuardEnabled ? "ON ✓" : "OFF"}`,
              ),
              value: "toggle:driftGuardEnabled",
              description: tr(
                `每 ${cfg.driftCheckInterval} 步工具调用后台异步检查一次是否跑偏`,
                `Checks alignment asynchronously every ${cfg.driftCheckInterval} tool steps`,
              ),
              category: tr("全局设置", "Global Settings"),
            },
            {
              title: tr(
                `Git 安全指示灯: ${cfg.gitGuardEnabled ? "已开启 ✓" : "已关闭"}`,
                `Git Safety Indicator: ${cfg.gitGuardEnabled ? "ON ✓" : "OFF"}`,
              ),
              value: "toggle:gitGuardEnabled",
              description: tr(
                "显示当前分支 / 未提交 / 未推送 / 未合流状态",
                "Show branch, dirty, unpushed & unmerged status",
              ),
              category: tr("全局设置", "Global Settings"),
            },
            {
              title: tr(
                `偏离时自动纠偏提醒: ${cfg.autoSteerOnDrift ? "已开启 ✓" : "已关闭"}`,
                `Auto-Steer on Drift: ${cfg.autoSteerOnDrift ? "ON ✓" : "OFF"}`,
              ),
              value: "toggle:autoSteerOnDrift",
              description: tr(
                "仅在判定跑偏时于最新工具结果末尾附带纠偏提示（不破缓存）",
                "Append KV-cache-safe correction nudge only when off-track",
              ),
              category: tr("全局设置", "Global Settings"),
            },
          )
        }

        const choice = await context.ui.dialog.select({
          title: tr("Focus & Recap 控制中心 (Esc 退出)", "Focus & Recap Control Center (Esc to exit)"),
          options,
        })
        if (!choice) return

        if (choice === "language" && cfg) {
          const picked = await context.ui.dialog.select({
            title: "选择插件语言 / Select Plugin Language",
            current: cfg.language,
            options: [
              { title: "中文 (zh) — 默认", value: "zh", description: "总结、主题锚点与界面使用中文" },
              { title: "English (en)", value: "en", description: "Use English for Recaps, Focus Anchor & UI" },
            ],
          })
          if (picked && (picked === "zh" || picked === "en") && picked !== cfg.language) {
            const res = (await rpc.updateConfig({ language: picked })) as {
              config: FocusRecapConfigPayload
            }
            if (res?.config) setConfig(res.config)
            context.ui.toast.show({
              title: "Focus & Recap",
              message: picked === "en" ? "Language switched to English (en)" : "语言已切换为中文 (zh)",
              variant: "success",
              duration: 2200,
            })
          }
          continue
        }

        if (choice === "focus:set" && rootID) {
          const nextTopic = await context.ui.dialog.prompt({
            title: tr("设置并锁定本会话主题", "Set & lock session topic"),
            placeholder:
              anchor?.topic ||
              tr(
                "例如：只修登录超时问题，不重构鉴权模块",
                "e.g. Fix login timeout only, do not refactor auth module",
              ),
          })
          if (nextTopic && nextTopic.trim()) {
            await rpc.setFocus({ sessionID: rootID, topic: nextTopic.trim(), lock: true })
            context.ui.toast.show({
              title: "Focus Anchor",
              message: tr(
                `已锁定主题：${truncateCols(nextTopic.trim(), 52)}`,
                `Locked topic: ${truncateCols(nextTopic.trim(), 52)}`,
              ),
              variant: "success",
              duration: 2500,
            })
          }
          continue
        }

        if (choice === "focus:refresh" && rootID) {
          context.ui.toast.show({
            title: "Focus Anchor",
            message: tr("正在结合近期对话重新提炼主题…", "Re-extracting topic from recent context…"),
            variant: "info",
            duration: 1800,
          })
          const res = (await rpc.refreshFocus({ sessionID: rootID })) as {
            state: FocusRecapSessionState
          }
          if (res?.state?.anchor) {
            context.ui.toast.show({
              title: "Focus Anchor",
              message: tr(
                `已更新主题：${truncateCols(res.state.anchor.topic, 52)}`,
                `Updated topic: ${truncateCols(res.state.anchor.topic, 52)}`,
              ),
              variant: "success",
              duration: 2500,
            })
          }
          continue
        }

        if (choice === "focus:constraints" && rootID) {
          if (!anchor) {
            context.ui.toast.show({
              title: "Focus Anchor",
              message: tr("请先设置一个核心主题", "Set a core topic first"),
              variant: "warning",
              duration: 2000,
            })
            continue
          }
          const cRaw = await context.ui.dialog.prompt({
            title: tr(
              "约束条件（用 ; 分隔，留空则清空）",
              "Constraints (separate with ; or leave empty to clear)",
            ),
            placeholder:
              anchor.constraints.join("; ") ||
              tr("例如：必须保留旧接口兼容; 补全单测", "e.g. Keep API backward compatible; add unit tests"),
          })
          if (cRaw !== undefined) {
            const oRaw = await context.ui.dialog.prompt({
              title: tr(
                "明确不做 / Out of Scope（用 ; 分隔，留空则清空）",
                "Out of Scope (separate with ; or leave empty to clear)",
              ),
              placeholder:
                anchor.outOfScope.join("; ") ||
                tr("例如：不要改前端样式; 不要升级依赖", "e.g. Do not change CSS; do not upgrade deps"),
            })
            const constraints = cRaw
              .split(/[;；]/)
              .map((s) => s.trim())
              .filter(Boolean)
            const outOfScope =
              oRaw !== undefined
                ? oRaw
                    .split(/[;；]/)
                    .map((s) => s.trim())
                    .filter(Boolean)
                : anchor.outOfScope
            await rpc.setFocus({
              sessionID: rootID,
              topic: anchor.topic,
              constraints,
              outOfScope,
              lock: true,
            })
            context.ui.toast.show({
              title: "Focus Anchor",
              message: tr(
                `已更新约束（${constraints.length}）与不做清单（${outOfScope.length}）`,
                `Updated constraints (${constraints.length}) & out-of-scope (${outOfScope.length})`,
              ),
              variant: "success",
              duration: 2500,
            })
          }
          continue
        }

        if (choice === "focus:unlock" && rootID) {
          await rpc.clearFocus({ sessionID: rootID, unlockOnly: true })
          context.ui.toast.show({
            title: "Focus Anchor",
            message: tr("已解锁主题（恢复自动演进）", "Topic unlocked (auto-updates resumed)"),
            variant: "info",
            duration: 2000,
          })
          continue
        }

        if (choice === "focus:clear" && rootID) {
          await rpc.clearFocus({ sessionID: rootID, unlockOnly: false })
          context.ui.toast.show({
            title: "Focus Anchor",
            message: tr("已清除当前会话主题锚点", "Cleared session Focus Anchor"),
            variant: "info",
            duration: 2000,
          })
          continue
        }

        if (choice === "recap:now" && rootID) {
          context.ui.toast.show({
            title: "Recap",
            message: tr("正在刷新最近一次执行总结…", "Refreshing latest Recap…"),
            variant: "info",
            duration: 1800,
          })
          void rpc.regenerateRecap({ sessionID: rootID })
          return
        }

        if (choice === "recap:toggle") {
          setCollapsed((v) => !v)
          return
        }

        if (choice === "recap:panel") {
          toggleHistoryPanel()
          return
        }

        if (choice.startsWith("toggle:") && cfg) {
          const field = choice.slice("toggle:".length) as keyof FocusRecapConfigPayload
          const nextVal = !cfg[field]
          const res = (await rpc.updateConfig({ [field]: nextVal } as any)) as {
            config: FocusRecapConfigPayload
          }
          if (res?.config) setConfig(res.config)
          context.ui.toast.show({
            title: "Focus & Recap",
            message: tr(
              `${field} 已${nextVal ? "开启" : "关闭"}`,
              `${field} turned ${nextVal ? "ON" : "OFF"}`,
            ),
            variant: "success",
            duration: 2000,
          })
          continue
        }
      }
    }

    const handleRecapCommand = async (rawInput?: string) => {
      const arg = (rawInput ?? "").trim().toLowerCase()
      const sid = resolveSessionID()
      const rootID = resolveRootID(sid)

      if (arg === "history" || arg === "h" || arg === "panel" || arg === "log") {
        toggleHistoryPanel()
        return
      }
      if (arg === "now" || arg === "refresh" || arg === "run") {
        if (!rootID) return
        context.ui.toast.show({
          title: "Recap",
          message: tr("正在重新生成本轮总结…", "Regenerating latest Recap…"),
          variant: "info",
          duration: 1800,
        })
        await rpc.regenerateRecap({ sessionID: rootID })
        setCollapsed(false)
        return
      }
      if (arg === "show" || arg === "open") {
        setCollapsed(false)
        setForceExpanded(true)
        return
      }
      if (arg === "hide" || arg === "close") {
        setCollapsed(true)
        setForceExpanded(false)
        return
      }

      const curState = rootID ? stateByRoot()[rootID] : undefined
      if ((curState?.activeSubagents ?? 0) > 0 && !forceExpanded()) {
        setCollapsed(false)
        setForceExpanded(true)
        context.ui.toast.show({
          title: "Recap",
          message: tr("已展开底部 Recap", "Expanded bottom Recap"),
          variant: "info",
          duration: 1800,
        })
        return
      }

      setCollapsed((v) => {
        const next = !v
        if (next) setForceExpanded(false)
        context.ui.toast.show({
          title: "Recap",
          message: next
            ? tr("已折叠底部 Recap（再次输入 /recap 展开）", "Collapsed bottom Recap (/recap to expand)")
            : tr("已展开底部 Recap", "Expanded bottom Recap"),
          variant: "info",
          duration: 1800,
        })
        return next
      })
    }

    const handleFocusCommand = async (rawInput?: string) => {
      const arg = (rawInput ?? "").trim()
      if (!arg) {
        await openFocusMenu()
        return
      }
      const sid = resolveSessionID()
      const rootID = resolveRootID(sid)
      if (!rootID) {
        context.ui.toast.show({
          title: "Focus Anchor",
          message: tr("请在会话内使用 /focus", "Run /focus inside a session"),
          variant: "warning",
          duration: 2000,
        })
        return
      }
      const lower = arg.toLowerCase()
      if (lower === "clear" || lower === "off" || lower === "reset") {
        await rpc.clearFocus({ sessionID: rootID, unlockOnly: false })
        context.ui.toast.show({
          title: "Focus Anchor",
          message: tr("已清除本会话主题锚点", "Cleared Focus Anchor"),
          variant: "info",
          duration: 2000,
        })
        return
      }
      if (lower === "unlock") {
        await rpc.clearFocus({ sessionID: rootID, unlockOnly: true })
        context.ui.toast.show({
          title: "Focus Anchor",
          message: tr("已解锁主题，允许随新对话自动更新", "Topic unlocked for auto-updates"),
          variant: "info",
          duration: 2000,
        })
        return
      }
      if (lower === "refresh" || lower === "reextract" || lower === "sync") {
        context.ui.toast.show({
          title: "Focus Anchor",
          message: tr("正在结合近期对话重新提炼主题…", "Re-extracting topic from recent context…"),
          variant: "info",
          duration: 1800,
        })
        const res = (await rpc.refreshFocus({ sessionID: rootID })) as {
          state: FocusRecapSessionState
        }
        if (res?.state?.anchor) {
          context.ui.toast.show({
            title: "Focus Anchor",
            message: tr(
              `已更新主题：${truncateCols(res.state.anchor.topic, 52)}`,
              `Updated topic: ${truncateCols(res.state.anchor.topic, 52)}`,
            ),
            variant: "success",
            duration: 2500,
          })
        }
        return
      }
      if (arg.startsWith("+ ") || arg.startsWith("+")) {
        const rule = arg.slice(1).trim()
        if (rule) {
          await rpc.addFocusRule({ sessionID: rootID, kind: "constraint", rule })
          context.ui.toast.show({
            title: "Focus Anchor",
            message: tr(
              `已添加约束：${truncateCols(rule, 48)}`,
              `Added constraint: ${truncateCols(rule, 48)}`,
            ),
            variant: "success",
            duration: 2200,
          })
          return
        }
      }
      if (arg.startsWith("! ") || arg.startsWith("!") || arg.startsWith("！")) {
        const rule = arg.slice(1).trim()
        if (rule) {
          await rpc.addFocusRule({ sessionID: rootID, kind: "outOfScope", rule })
          context.ui.toast.show({
            title: "Focus Anchor",
            message: tr(
              `已添加不做项：${truncateCols(rule, 48)}`,
              `Added out-of-scope: ${truncateCols(rule, 48)}`,
            ),
            variant: "success",
            duration: 2200,
          })
          return
        }
      }

      await rpc.setFocus({ sessionID: rootID, topic: arg, lock: true })
      context.ui.toast.show({
        title: "Focus Anchor",
        message: tr(
          `已锁定主题：${truncateCols(arg, 52)}`,
          `Locked topic: ${truncateCols(arg, 52)}`,
        ),
        variant: "success",
        duration: 2500,
      })
    }

    // 1. Bottom Recap & Focus Anchor bar right above the composer (`session.composer.top`)
    const disposeComposerSlot = context.ui.slot({
      append: "session.composer.top",
      render: (props: { sessionID?: string }) => {
        const rootID = createMemo(() => resolveRootID(resolveSessionID(props?.sessionID)))

        createEffect(() => {
          const rid = rootID()
          if (!rid) return
          void fetchSnapshot(rid)
          // RPC `state` events are lost when the server reloads plugins (e.g. after editing a plugin
          // file) while this TUI stays open: the Recap card then freezes on a stale snapshot forever
          // (e.g. showing an old "❓ 待你确认" badge while the session is actually busy). Poll the
          // cheap local snapshot as a self-healing baseline so the card always converges.
          const poll = setInterval(() => void fetchSnapshot(rid, true), 2500)
          onCleanup(() => clearInterval(poll))
        })

        const st = createMemo(() => {
          const rid = rootID()
          return rid ? stateByRoot()[rid] : undefined
        })

        // Auto-expanded recap falls back to auto-collapse once all subagents finish.
        createEffect(() => {
          if ((st()?.activeSubagents ?? 0) === 0) setForceExpanded(false)
        })

        const cfg = createMemo(() => config())

        const isEnabled = createMemo(() => cfg()?.enabled !== false)
        const recapEnabled = createMemo(() => isEnabled() && cfg()?.recapEnabled !== false)
        const focusEnabled = createMemo(() => isEnabled() && cfg()?.focusEnabled !== false)
        const gitGuardEnabled = createMemo(() => isEnabled() && cfg()?.gitGuardEnabled !== false)

        const showFullRecap = createMemo(() => {
          const s = st()
          if (!s || !recapEnabled()) return false
          if (s.running) return false
          if (!s.latestRecap) return false
          if ((s.activeSubagents ?? 0) > 0 && !forceExpanded()) return false
          return !collapsed()
        })

        const showCompactStrip = createMemo(() => {
          const s = st()
          if (!s || !isEnabled()) return false
          if (showFullRecap()) return false
          if ((s.activeSubagents ?? 0) > 0) return true
          if (s.running) {
            return Boolean(
              (focusEnabled() && s.anchor) || s.drift.status !== "unchecked" || s.liveSteps > 0,
            )
          }
          if (collapsed() && recapEnabled() && s.latestRecap) return true
          if (focusEnabled() && s.anchor?.locked) return true
          // Git safety light stays visible when idle even without a recap or anchor.
          if (gitGuardEnabled() && s.git && s.git.level !== "clean") return true
          return false
        })

        const borderColor = createMemo(() => {
          const s = st()
          const r = s?.latestRecap
          if (
            r?.outcome === "failed" ||
            r?.outcome === "interrupted" ||
            s?.drift.status === "off-track"
          ) {
            return "#EF4444"
          }
          if (
            r?.verifyStatus === "failed" ||
            s?.drift.status === "warning" ||
            r?.onTopic === false
          ) {
            return "#F59E0B"
          }
          if (r?.waitingForUser) {
            return "#38BDF8"
          }
          return "#22C55E"
        })

        return (
          <>
            <Show when={showFullRecap() && st()?.latestRecap}>
              {(recapAccessor) => {
                const r = () => recapAccessor()
                const s = () => st()!
                const curLang = () => lang()
                const rightBadge = () => {
                  const l = curLang()
                  if (s().drift.status === "off-track" || s().drift.status === "warning") {
                    return driftBadge(s().drift.status, l)
                  }
                  if (r().waitingForUser) {
                    return {
                      label: l === "en" ? "❓ Needs input" : "❓ 待你确认",
                      color: "#38BDF8",
                    }
                  }
                  if (s().drift.status === "aligned" || r().onTopic) {
                    return {
                      label: l === "en" ? "✓ On topic" : "✓ 贴合主题",
                      color: "#22C55E",
                    }
                  }
                  return {
                    label: l === "en" ? "⚠ Possible drift" : "⚠ 疑似偏离",
                    color: "#F59E0B",
                  }
                }

                return (
                  <box
                    flexDirection="column"
                    paddingLeft={1}
                    paddingRight={1}
                    marginBottom={1}
                    border
                    borderStyle="rounded"
                    borderColor={borderColor()}
                  >
                    <box flexDirection="row" justifyContent="space-between">
                      <text fg={borderColor()}>{recapMetaLine(r(), curLang())}</text>
                      <text fg={rightBadge().color}>{`${rightBadge().label}  [/recap]`}</text>
                    </box>
                    <text fg={context.theme.text.base}>
                      {`  ${curLang() === "en" ? "Summary" : "结论"}: ${truncateCols(r().summary, 92)}`}
                    </text>
                    <Show when={Boolean(r().changes)}>
                      <text fg={context.theme.text.muted}>
                        {`  ${curLang() === "en" ? "Changes" : "变动"}: ${truncateCols(r().changes, 92)}`}
                      </text>
                    </Show>
                    <Show when={Boolean(r().nextStep)}>
                      <text fg={r().waitingForUser ? "#38BDF8" : "#F59E0B"}>
                        {`  ${
                          r().waitingForUser
                            ? curLang() === "en"
                              ? "Action"
                              : "待确认"
                            : curLang() === "en"
                              ? "Next"
                              : "下步"
                        }: ${truncateCols(r().nextStep, 90)}`}
                      </text>
                    </Show>
                    <Show when={focusEnabled() && s().anchor}>
                      {(anchorAccessor) => (
                        <text fg={context.theme.text.muted}>
                          {`  🎯 ${curLang() === "en" ? "Focus" : "主题"}[${anchorSourceTag(
                            anchorAccessor(),
                            curLang(),
                          )}]: ${truncateCols(anchorAccessor().topic, 76)}  (/focus)`}
                        </text>
                      )}
                    </Show>
                    <Show when={gitGuardEnabled() && s().git}>
                      {(gitAccessor) => (
                        <text fg={gitLevelColor(gitAccessor().level)}>
                          {`  ${formatGitSafetyBadge(gitAccessor(), curLang(), false)}`}
                        </text>
                      )}
                    </Show>
                  </box>
                )
              }}
            </Show>

            <Show when={showCompactStrip() && st()}>
              {(stateAccessor) => {
                const s = () => stateAccessor()
                const curLang = () => lang()
                const badge = () => driftBadge(s().drift.status, curLang())
                const gitCompact = () =>
                  gitGuardEnabled() && s().git
                    ? formatGitSafetyBadge(s().git!, curLang(), true)
                    : ""
                const gitWarnCompact = () =>
                  gitGuardEnabled() && s().git && s().git.level !== "clean"
                    ? formatGitSafetyBadge(s().git!, curLang(), true)
                    : ""
                const stripColor = () =>
                  s().drift.status === "off-track"
                    ? "#EF4444"
                    : s().drift.status === "warning"
                      ? "#F59E0B"
                      : !s().running && gitGuardEnabled() && s().git && s().git.level !== "clean"
                        ? gitLevelColor(s().git!.level)
                        : context.theme.text.muted

                const activeSubagentsLine = () => {
                  const isEn = curLang() === "en"
                  const n = s().activeSubagents ?? 0
                  const topic = s().anchor?.topic || s().latestRecap?.summary || ""
                  const suffix = topic ? ` · ${truncateCols(topic, 60)}` : ""
                  const count = isEn
                    ? `${n} subagent${n === 1 ? "" : "s"} running`
                    : `${n} 个子代理运行中`
                  return `◆ Recap · ${count}${suffix}`
                }

                const liveTelemetry = () => {
                  if (!s().running) return ""
                  const isEn = curLang() === "en"
                  const bits: string[] = []
                  if (s().liveSteps > 0) {
                    bits.push(isEn ? `${s().liveSteps} steps` : `${s().liveSteps}步`)
                  }
                  if (s().liveEditedCount > 0) {
                    bits.push(isEn ? `${s().liveEditedCount} files` : `改${s().liveEditedCount}文件`)
                  }
                  return bits.length ? ` · ${bits.join(" · ")}` : ""
                }

                const leftBaseText = () =>
                  s().running
                    ? s().anchor
                      ? `🎯 ${curLang() === "en" ? "Focus" : "主题"}[${anchorSourceTag(
                          s().anchor!,
                          curLang(),
                        )}]: ${truncateCols(s().anchor!.topic, 64)}${liveTelemetry()}`
                      : `${curLang() === "en" ? "🎯 Drift Guard active" : "🎯 执行守卫运行中"}${liveTelemetry()}`
                    : (s().activeSubagents ?? 0) > 0
                      ? activeSubagentsLine()
                      : s().latestRecap && collapsed()
                        ? `◆ Recap (${curLang() === "en" ? "collapsed" : "已折叠"}): ${truncateCols(
                            s().latestRecap!.summary,
                            64,
                          )}`
                        : s().anchor
                          ? `🎯 ${curLang() === "en" ? "Focus" : "主题"}[${anchorSourceTag(
                              s().anchor!,
                              curLang(),
                            )}]: ${truncateCols(s().anchor!.topic, 68)}`
                          : ""

                const leftText = () => {
                  const base = leftBaseText()
                  const gitWarn = gitWarnCompact()
                  if (!gitWarn) return base
                  if (!base) return gitCompact() || gitWarn
                  return `${base} · ${gitWarn}`
                }

                return (
                  <box
                    flexDirection="row"
                    justifyContent="space-between"
                    paddingLeft={1}
                    paddingRight={1}
                    marginBottom={1}
                  >
                    <text fg={stripColor()}>{leftText()}</text>
                    <text fg={badge().color}>
                      {s().running
                        ? s().drift.reason
                          ? `${badge().label}: ${truncateCols(s().drift.reason, 30)}`
                          : `${badge().label}  [/focus]`
                        : (collapsed() && Boolean(s().latestRecap)) ||
                            (s().activeSubagents ?? 0) > 0
                          ? curLang() === "en"
                            ? `[/recap expand]`
                            : `[/recap 展开]`
                          : `[/focus]`}
                    </text>
                  </box>
                )
              }}
            </Show>
          </>
        )
      },
    })

    // 2. Full Recap History & Focus Anchor side panel (`session.panel`)
    const disposePanelSlot = context.ui.slot({
      append: "session.panel",
      render: (panel: any) => (
        <Show when={panel.name === PANEL_NAME}>
          <RecapHistoryPanel
            panel={panel}
            lang={lang}
            rootID={resolveRootID(panel.sessionID)}
            stateByRoot={stateByRoot}
            historyByRoot={historyByRoot}
            onRefresh={(rid) => void rpc.regenerateRecap({ sessionID: rid })}
            onOpenFocus={() => void openFocusMenu()}
          />
        </Show>
      ),
    })

    // 3. Register `/recap` and `/focus` zero-token TUI slash commands
    const disposeAppSlot = context.ui.slot({
      append: "app",
      render: () => {
        context.keymap.layer(() => ({
          mode: "global",
          priority: 10,
          commands: [
            {
              id: "focus-recap.recap",
              title: tr(
                "切换底部 Recap 卡片 / 查看历史 (/recap [history|now])",
                "Toggle bottom Recap card / history (/recap [history|now])",
              ),
              group: "Focus & Recap",
              palette: true,
              slash: { name: "recap", arguments: true },
              run: (input) => void handleRecapCommand(input),
            },
            {
              id: "focus-recap.focus",
              title: tr(
                "管理主题锚点、语言与防跑偏 (/focus [主题|+约束|!不做|refresh|clear])",
                "Manage Focus Anchor, language & Drift Guard (/focus [topic|+rule|!ban|refresh|clear])",
              ),
              group: "Focus & Recap",
              palette: true,
              slash: { name: "focus", arguments: true },
              run: (input) => void handleFocusCommand(input),
            },
          ],
        }))
        return null
      },
    })

    return () => {
      unsubState()
      unsubConfig()
      disposeComposerSlot()
      disposePanelSlot()
      disposeAppSlot()
    }
  },
})

function RecapHistoryPanel(props: {
  panel: any
  lang: () => Lang
  rootID: string | undefined
  stateByRoot: () => Record<string, FocusRecapSessionState>
  historyByRoot: () => Record<string, RecapEntryPayload[]>
  onRefresh: (rootID: string) => void
  onOpenFocus: () => void
}) {
  const context = usePlugin()
  const state = createMemo(() => (props.rootID ? props.stateByRoot()[props.rootID] : undefined))
  const history = createMemo(() => (props.rootID ? props.historyByRoot()[props.rootID] ?? [] : []))
  const isEn = () => props.lang() === "en"

  context.keymap.layer(() => ({
    commands: [
      {
        id: "focus-recap.panel.refresh",
        bind: "r",
        run: () => {
          if (props.rootID) props.onRefresh(props.rootID)
        },
      },
      {
        id: "focus-recap.panel.focus",
        bind: "f",
        run: () => props.onOpenFocus(),
      },
      {
        id: "focus-recap.panel.close",
        bind: "q",
        run: () => props.panel.close(),
      },
    ],
  }))

  onCleanup(() => {})

  return (
    <box flexDirection="column" padding={1} gap={1}>
      <box flexDirection="row" justifyContent="space-between">
        <text fg="#22C55E">
          {isEn() ? "◆ Focus & Recap History" : "◆ Focus & Recap 历史面板"}
        </text>
        <text fg={context.theme.text.muted}>
          {isEn() ? "[r] Refresh  [f] Focus Menu  [q] Close" : "[r] 刷新总结  [f] 管理主题  [q] 关闭"}
        </text>
      </box>

      <Show when={state()?.git}>
        {(gitAccessor) => (
          <text fg={gitLevelColor(gitAccessor().level)}>
            {formatGitSafetyBadge(gitAccessor(), props.lang(), false)}
          </text>
        )}
      </Show>

      <box flexDirection="column" border borderStyle="rounded" paddingLeft={1} paddingRight={1}>
        <text fg="#A78BFA">
          {isEn() ? "🎯 Active Focus Anchor" : "🎯 当前主题锚点 (Focus Anchor)"}
        </text>
        <Show
          when={state()?.anchor}
          fallback={
            <text fg={context.theme.text.muted}>
              {isEn()
                ? "  No Focus Anchor yet. Use /focus <topic> to lock one."
                : "  暂未提取到主题锚点，使用 /focus <主题> 可手动锁定"}
            </text>
          }
        >
          {(anchorAccessor) => (
            <>
              <text fg={context.theme.text.base}>
                {`  [${anchorSourceTag(anchorAccessor(), props.lang())}] ${anchorAccessor().topic}`}
              </text>
              <Show when={anchorAccessor().constraints.length > 0}>
                <text fg={context.theme.text.muted}>
                  {`  ${isEn() ? "Constraints" : "约束"}: ${anchorAccessor().constraints.join(
                    isEn() ? "; " : "；",
                  )}`}
                </text>
              </Show>
              <Show when={anchorAccessor().outOfScope.length > 0}>
                <text fg="#F59E0B">
                  {`  ${isEn() ? "Out of Scope" : "不做"}: ${anchorAccessor().outOfScope.join(
                    isEn() ? "; " : "；",
                  )}`}
                </text>
              </Show>
            </>
          )}
        </Show>
      </box>

      <text fg={context.theme.text.base}>
        {isEn() ? `Recent Recaps (${history().length})` : `最近执行总结 (${history().length})`}
      </text>
      <Show
        when={history().length > 0}
        fallback={
          <text fg={context.theme.text.muted}>
            {isEn()
              ? "  No execution recaps yet."
              : "  暂无执行记录，完成一轮对话后将自动生成 Recap"}
          </text>
        }
      >
        <For each={history()}>
          {(item) => (
            <box flexDirection="column" border borderStyle="rounded" paddingLeft={1} paddingRight={1}>
              <box flexDirection="row" justifyContent="space-between">
                <text fg={item.outcome === "failed" ? "#EF4444" : "#22C55E"}>
                  {recapMetaLine(item, props.lang())}
                </text>
                <Show when={item.waitingForUser}>
                  <text fg="#38BDF8">{isEn() ? "❓ Needs input" : "❓ 待你确认"}</text>
                </Show>
              </box>
              <text fg={context.theme.text.base}>
                {`  ${isEn() ? "Summary" : "结论"}: ${item.summary}`}
              </text>
              <Show when={Boolean(item.changes)}>
                <text fg={context.theme.text.muted}>
                  {`  ${isEn() ? "Changes" : "变动"}: ${item.changes}`}
                </text>
              </Show>
              <Show when={Boolean(item.nextStep)}>
                <text fg={item.waitingForUser ? "#38BDF8" : "#F59E0B"}>
                  {`  ${
                    item.waitingForUser
                      ? isEn()
                        ? "Action"
                        : "待确认"
                      : isEn()
                        ? "Next"
                        : "下步"
                  }: ${item.nextStep}`}
                </text>
              </Show>
            </box>
          )}
        </For>
      </Show>
    </box>
  )
}
