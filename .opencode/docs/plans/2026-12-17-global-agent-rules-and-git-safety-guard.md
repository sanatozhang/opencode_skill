# Execution Plan: 全局 Agent 根目录规则优化 + Git 交付硬兜底（`focus-recap` & `ab-mode`）

## 1. Context, Goals, Key Decisions & Non-Goals

### Goals
1. **优化并统一本机 3 份全局根目录规则文件**，消除冗余/冲突与 token 浪费，补充简短高遵循率的**通用代码规范 + 工程交付与 Git 规范**：
   - `~/.config/opencode/AGENTS.md`：压缩历史叙事冗余、新增「工程交付、代码与 Git 规范」、修复「发版」小节与 `push / merge / PR` 的文案冲突。
   - `~/.claude/CLAUDE.md`：补齐与 OpenCode 对齐的核心全局偏好、代码规范、Git/文档交付规范与发版边界（保留 `--brand=claude`）。
   - `~/.codex/AGENTS.md`：将内联的 389 行（~16KB）`plaud-*` 录音 skill 拆出到 `~/.codex/docs/plaud-skills.md` 改为按需读取（削减 ~84% 无效常驻 token），同时补齐与 OpenCode 对齐的核心全局规范（保留 `--brand=codex`）。
2. **`focus-recap` 增加零-token「Git 安全指示灯」**：
   - 自动检测当前会话目录的 git 状态（当前分支、是否默认分支、未提交改动数、未 push commit 数、非默认分支未合并回默认分支的 commit 数），在底部 Recap 卡片（展开/折叠）及历史侧边栏展示清晰的颜色分级提示（绿/黄/红），解决多项目多 Session 并发遗忘提交/推送/合并的问题。
3. **`ab-mode` 增加 PASS 收尾 Git 闭环提醒**：
   - 在 Architect / Investigator 的 Phase 3 PASS 指引与 `Objective Coder Audit` 尾部提醒中明确：因 Model A 无 git 写权限，验收通过且存在未提交/未推送/未合流改动时，派发 `coder` 完成 Git 闭环（个人项目 merge 回 default 并 push；公司项目建 PR），除非用户明确要求保留在分支。

### Key Decisions
- **个人 vs 公司仓库划分沿用既有规则**：`~/code/` 与 `~/Desktop/self/code/` 为个人项目（验收通过默认 `merge` 回 default 并 `push`）；其余仓库（如 `~/Desktop/code/`）为公司项目（默认 `push` 并建 PR）。
- **代码保全 vs 发版严格划界**：`commit / push / 个人项目 merge 回 default / 公司项目建 PR` 为默认执行的代码保全；`打 tag / 构建 release / publish 脚本 / 发更新通知` 才算发版，仍须当次明确指令。
- **Git 探测纯本地、零 LLM 消耗、不触发锁竞态与无意义 TUI 重渲染**：使用 `git --no-optional-locks status --porcelain=v2 --branch` 单命令解析分支/upstream/ahead/dirty，配合轻量默认分支探测与 `rev-list --count`，缓存 3s（失败缓存 10s，默认分支缓存 60s；主/子会话 `session.idle` / `execution.*` / `/recap now` 强制失效刷新）；`GitSafetyPayload` 不包含壁钟 `checkedAt` 字段，避免 `stateSignature` 抖动。
- **多 worktree 兼容**：`focus-recap` 探测 git 时优先使用会话自身的 `meta.directory`（回退 `localDir`），保证 worktree 会话展示自身目录状态。
- **Estimated Effective Diff**: ~220 lines of TypeScript/TSX/tests + ~120 lines net across global rule markdown files.

### Non-Goals (Do NOT Touch)
- 不修改 `~/.claude/skills/`、`~/.codex/skills/`、`~/.config/opencode/memory/` 或 `~/.config/opencode/docs/` 已有文档。
- 不修改 `ab-mode` 权限护栏（Model A 仍禁止直接执行 git 写命令，不放开 shell 写拦截）。
- 不做定时后台 `cron` 自动 `git push`（由 Agent 在里程碑/收尾主动 push + `focus-recap` 实时指示灯兜底，避免后台静默推送半成品或触发钩子冲突）。
- 不触碰另一 worktree `/Users/sanato.zhang/code/opencode_skill-fix`（`fix/review-findings`）。

---

## 2. Design, Contracts & Reference Patterns

### A. 通用代码规范 + 工程交付与 Git 规范（写入 3 份全局规则的核心段）
保持极简（全部 ≤ 10 条短句，无历史叙事）：
- **代码规范（3 条）**：
  1. **先读后改，遵循既有风格**：改代码前先读周边实现与仓库约定，复用现有抽象，不另起炉灶重复造轮子。
  2. **最小改动，拒绝过度设计**：只改任务直接相关的代码，不顺手格式化或重构无关文件（减少多 Session 合并冲突）；不为假想需求提前加抽象/兼容层。
  3. **真实验证，不掩盖失败**：改完必须跑对应编译/类型检查/测试或真实命令，修 bug 优先补最小回归测试；绝不删断言、吞异常或加忽略注解蒙混过关；不硬编码密钥/本机绝对路径，临时脚本放 `/tmp`。
- **工程交付与 Git 规范（5 条）**：
  1. **分支与并发隔离**：新需求/修 bug 先建独立分支（`feat/...`、`fix/...`）；同仓库多 Session 并发或工作区已有他人/其他会话未提交改动时优先用 `git worktree` 隔离，严禁覆盖或 `reset --hard`/`clean` 清理陌生改动。
  2. **小步原子 Commit + 及时 Push**：每完成一个独立功能/可编译且验证通过的单元即 `commit`；里程碑及收尾均 `git push` 留底（遵守仓库前置构建/lint 规则）。
  3. **默认收尾合流**：除非用户明说「先别合并 / 留在分支」，验证通过（测试构建全绿，或用户正向确认/开启下一任务）即主动闭环——**个人项目**（`~/code/`、`~/Desktop/self/code/`）`merge` 回默认分支并 `push`（清理已合分支/worktree）；**公司项目**（其余仓库）`push` 后直接建 PR；仍待人工/真机验收时先 `commit + push` 并在末尾标注待合并。
  4. **文档默认保留入库**：方案、架构分析、问题/崩溃排查结论默认落盘项目内 `.opencode/docs/`（`plans/`、`issues/`）并随代码 `commit + push`（确认未被 `.gitignore` 忽略）。
  5. **收尾 1 行 Git 回执**：凡改过代码或文档，回复末尾必须附 1 行经 `git status -sb` 核实的状态（如 `Git: feat/xxx → 已合并 main 并 push (abc1234)` 或 `Git: feat/xxx 已 push，待验收后合回 main`）。

### B. `focus-recap` Git Safety Data Contract

In `plugins/focus-recap/rpc.ts`:
```ts
export interface GitSafetyPayload {
  branch: string           // e.g. "main", "feat/x", "(detached)"
  defaultBranch: string    // e.g. "main", "master", ""
  isDefaultBranch: boolean
  dirtyCount: number       // staged + unstaged + untracked + unmerged files
  aheadCount: number       // commits ahead of upstream (>=0)
  hasUpstream: boolean
  unmergedCount: number    // commits ahead of defaultBranch when !isDefaultBranch (>=0)
  level: "clean" | "warn" | "alert"
}
```
- Add `GitSafetySchema` (`additionalProperties: false`, all 8 fields required).
- Add `git: GitSafetyPayload | null` to `FocusRecapSessionState` and `SessionStateSchema` (both `properties` and `required`).
- Add `gitGuardEnabled: boolean` to `FocusRecapConfigPayload`, `ConfigSchema` (`properties` and `required`), and `FocusRecapRpc.methods.updateConfig.input.properties`.

In `plugins/focus-recap/lib.ts` (pure, side-effect-free, unit-tested):
```ts
export type GitSafetyLevel = "clean" | "warn" | "alert"

export interface ParsedGitStatus {
  branch: string
  hasUpstream: boolean
  aheadCount: number
  dirtyCount: number
  isInitial: boolean
}

export function parseGitStatusPorcelainV2(stdout: string): ParsedGitStatus
export function computeIsDefaultBranch(branch: string, defaultBranch: string): boolean
export function classifyGitSafety(input: {
  branch: string
  isDefaultBranch: boolean
  dirtyCount: number
  aheadCount: number
  hasUpstream: boolean
  unmergedCount: number
}): GitSafetyLevel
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
  compact?: boolean,
): string
```
- **统一判定口径（无二义性）**：
  - `parseGitStatusPorcelainV2`：`hasUpstream` 仅在同时出现 `# branch.upstream` 与 `# branch.ab` 时为 `true`（远端分支被删的 upstream-gone 场景无 `# branch.ab`，按 `hasUpstream: false` 处理）。
  - `computeIsDefaultBranch(branch, defaultBranch)`：`branch === "(detached)"` → `false`；`defaultBranch === ""`（无远端 HEAD 且本地无 `main`/`master`，如纯本地 `develop`/`trunk` 仓库）→ `true`（避免误报黄灯）；其余情况 `branch === defaultBranch`。
  - `classifyGitSafety`：
    - `"alert"` (`#EF4444`)：`dirtyCount > 0`
    - `"warn"` (`#F59E0B`)：`dirtyCount === 0` 且满足 `branch === "(detached)" || aheadCount > 0 || (!hasUpstream && !isDefaultBranch) || (!isDefaultBranch && unmergedCount > 0)`
    - `"clean"` (`#22C55E`)：其余全部情况（含干净的 Unborn HEAD、干净且无远端的默认分支、已同步的默认分支）。

### C. Reference Patterns
- Pure helper + unit test pattern: `plugins/focus-recap/lib.ts` + `tests/focus-recap.lib.test.ts`
- Config + RPC + TUI menu toggle pattern: `plugins/focus-recap/rpc.ts`, `plugins/focus-recap/server.ts`, `plugins/focus-recap/tui.tsx`
- Static instruction & Objective Coder Audit pattern: `plugins/ab-mode/server.ts` (lines 853–870, 925–938, 2335–2386)

---

## 3. Allowed Files (File-by-File Change Plan)

### Workstream 1 — 本机全局根目录规则文件（Coder 1 独占）
- `/Users/sanato.zhang/.config/opencode/AGENTS.md` — 精简历史叙事，新增「代码规范」+「工程交付与 Git 规范」，微调「发版 / 发布」划界，移除旧重复 commit 条目。
- `/Users/sanato.zhang/.claude/CLAUDE.md` — 补齐与 OpenCode 对齐的核心全局规范（中文、禁 `plaud-work`、代码规范、Git/文档交付规范、发版禁令、PR reviewer、默认服务器 114、DeviceHub），保留 `--brand=claude`。
- `/Users/sanato.zhang/.codex/docs/plaud-skills.md` — 新建，无损迁出原 `~/.codex/AGENTS.md` 内联的 7 个 `plaud-*` 录音 skill 完整正文。
- `/Users/sanato.zhang/.codex/AGENTS.md` — 用 1 行按需触发指针替代 389 行内联 `plaud-*` 正文，补齐与 OpenCode 对齐的核心全局规范，保留 `--brand=codex`。

### Workstream 2 — `opencode_skill` 插件硬兜底与测试（Coder 2 独占）
- `plugins/focus-recap/rpc.ts` — 新增 `GitSafetyPayload`、`GitSafetySchema`；扩展 `FocusRecapSessionState.git` 与 `FocusRecapConfigPayload.gitGuardEnabled`。
- `plugins/focus-recap/lib.ts` — 新增纯函数 `parseGitStatusPorcelainV2`、`classifyGitSafety`、`formatGitSafetyBadge`。
- `plugins/focus-recap/server.ts` — 新增异步本地 git 探测（带 3s 目录缓存与 60s 默认分支缓存、2s 子进程超时、非 git 静默返回 `null`）；在 `buildSessionState` 填入 `git`，在 `session.idle` / `execution.*` / `regenerateRecap` 强制刷新；接入 `gitGuardEnabled` 配置。
- `plugins/focus-recap/tui.tsx` — 底部 Recap 展开卡片显示 1 行 Git 安全条（绿/黄/红）；折叠条空闲且 `level !== "clean"` 时追加精简警告标签；侧边历史面板展示 Git 状态；`/focus` 菜单新增 `gitGuardEnabled` 开关。
- `focus-recap.example.json` — 新增 `"gitGuardEnabled": true`。
- `plugins/ab-mode/server.ts` — 在 Architect/Investigator Phase 3 PASS 规则与 `formatAuditSummary` 补充「Model A 无 git 写权限，PASS 收尾如需 commit/push/merge/PR 需派 `coder` 完成并附 1 行 Git 回执」指引。
- `tests/focus-recap.lib.test.ts` — 为 `parseGitStatusPorcelainV2`、`classifyGitSafety`、`formatGitSafetyBadge` 补充完整单元测试。
- `README.md` — 补充 `focus-recap` Git 安全指示灯与 `gitGuardEnabled` 说明。

---

## 4. Atomic Step-by-Step Implementation Guide

### Workstream 1（Coder 1）
1. 先 `mkdir -p /Users/sanato.zhang/.codex/docs`，按标记注释 `<!-- plaud-skills:start -->` 到 `<!-- plaud-skills:end -->` 整段无损迁出 `/Users/sanato.zhang/.codex/AGENTS.md` 中的全部 `plaud-*` skill 正文到 `/Users/sanato.zhang/.codex/docs/plaud-skills.md`（按 marker 匹配，不依赖固定行号）。
2. 先读取最新 `/Users/sanato.zhang/.config/opencode/AGENTS.md` 再更新：保留所有既有功能性约束（沟通偏好、工作流偏好、发版、PR reviewer、通知渠道、Linear 含 2026-12-17 新增的 Issue Type/角色 Label 规范、记忆库、默认服务器 114、DeviceHub + `DEVELOPER_DIR`），合并第 16 行，新增 `## 工程交付、代码与 Git 规范（所有 Agent 必守）`，修正 `## 发版 / 发布` 边界句，去掉冗长日期/故事括号，确保全文精炼。
3. 更新 `/Users/sanato.zhang/.claude/CLAUDE.md` 与 `/Users/sanato.zhang/.codex/AGENTS.md`：同步写入相同的精简核心段（沟通偏好、禁 `plaud-work`、工程交付/代码/Git 规范、发版禁令、PR 默认 reviewer、默认服务器 114、DeviceHub），各自保留专属 Slack `--brand=claude` / `--brand=codex` 段落，并在 `~/.codex/AGENTS.md` 保留 1 行 Plaud 录音按需加载指针指向 `~/.codex/docs/plaud-skills.md`。

### Workstream 2（Coder 2）
1. **在 `~/code/opencode_skill` 新建功能分支**（如 `git checkout -b feat/git-safety-guard`），再开始改源码。
2. 更新 `plugins/focus-recap/rpc.ts`：定义 `GitSafetyPayload` + `GitSafetySchema`，加入 `FocusRecapSessionState.git`（`anyOf: [null, GitSafetySchema]`）及 `FocusRecapConfigPayload.gitGuardEnabled`（同步 `ConfigSchema` 和 `updateConfig.input`）。
3. 更新 `plugins/focus-recap/lib.ts`：实现 `parseGitStatusPorcelainV2`、`computeIsDefaultBranch`、`classifyGitSafety`、`formatGitSafetyBadge`（支持 `zh`/`en` 与 `compact` 模式）。
4. 更新 `plugins/focus-recap/server.ts`：
   - `DEFAULT_CONFIG`、`loadConfig`、`updateConfig` 支持 `gitGuardEnabled`（默认 `true`）。
   - 使用 `node:child_process` `execFile` 实现统一缓存契约：`probeGitSafety(dir: string, opts?: { force?: boolean }): Promise<GitSafetyPayload | null>` 与 `invalidateGitCache(dir: string): void`：
     - 主探测命令为 `git --no-optional-locks status --porcelain=v2 --branch`（timeout 2000ms，成功状态缓存 3s，失败/非 git 返回 `null` 并缓存 10s；`opts?.force` 绕过状态缓存；并发请求通过 in-flight `Map` 去重）。
     - 默认分支解析 `resolveDefaultBranch(dir)`（独立缓存 60s）：依次尝试 `git symbolic-ref --quiet --short refs/remotes/origin/HEAD`（剥离 `<remote>/` 前缀）→ 检查 `refs/heads/main` → `refs/heads/master` → `""`。
     - 用 `computeIsDefaultBranch(parsed.branch, defaultBranch)` 计算 `isDefaultBranch`；仅当 `!isDefaultBranch && defaultBranch && !parsed.isInitial` 时执行 `git rev-list --count <baseRef>..HEAD` 计算 `unmergedCount`（优先 `refs/heads/<defaultBranch>`，回退 `refs/remotes/origin/<defaultBranch>`，失败记 0）。
     - `buildSessionState(rootSessionID, gitForce = false)`：目录取 `sessionMetaCache.get(rootSessionID)?.directory || localDir`；当 `config.enabled && config.gitGuardEnabled` 时调用 `probeGitSafety(dir, { force: gitForce })`，否则 `null`。
     - `regenerateRecap` 调用 `buildSessionState(rootID, true)`；在事件循环的 `session.idle` / `session.execution.*` 分支中，**先于 `if (meta.parentID)`** 调用 `invalidateGitCache(meta.directory || localDir)`，确保子代理（如 `ab-mode` `coder`）完成 commit/push 后 TUI 立即刷新最新 git 状态。
5. 更新 `plugins/focus-recap/tui.tsx` & `focus-recap.example.json`：
   - 新增 `gitGuardEnabled` memo（`isEnabled() && cfg()?.gitGuardEnabled !== false`）。
   - 展开卡片（`showFullRecap()`）中，仅当 `gitGuardEnabled() && s().git` 时增加 1 行 Git 安全状态（`alert` 红色 `#EF4444`、`warn` 黄色 `#F59E0B`、`clean` 绿色 `#22C55E`）；此时不渲染折叠条，避免重复。
   - 扩展 `showCompactStrip()`：空闲时增加 `if (gitGuardEnabled() && s.git && s.git.level !== "clean") return true`（即使 `latestRecap === null` 且无 locked anchor 或关闭 `recapEnabled` 也能亮灯）；并在 `tui.tsx` 左侧文本分支补齐既无 `latestRecap` 又无 `anchor` 时直接渲染紧凑 Git 安全条的兜底分支；有摘要/主题时在末尾追加精简警告标签。
   - `RecapHistoryPanel` 顶部增加当前 Git 状态行；`/focus` 控制中心增加 `gitGuardEnabled` 开关项。
6. 更新 `plugins/ab-mode/server.ts`：
   - 在 `buildArchitectInstructions` Phase 3 PASS（~line 859）与 `buildInvestigatorInstructions` Phase 3 PASS（~line 933）各加精炼闭环指引，**明确先后顺序与轮数上限兜底**：(1) `autoSaveDocs` 开启时**先** `edit` 追加 `## Post-Review Supplement & Final Outcome`；(2) 若仍有未提交/未推送/未合流改动（且用户未要求留在分支），且剩余轮数 > 0，再派 `coder` 一并完成代码与方案文档的 Git 闭环（个人项目 merge 回 default 并 push；公司项目建 PR）；(3) 若本轮已耗尽轮数上限，不再触发被拒派发，直接附 `git status -sb` 状态并提示用户回复「继续」扩容或切 Build 收尾；最终汇报末尾附 1 行核实过的 Git 状态。
   - 在 `formatAuditSummary`（~line 2383）追加 1 行对应提醒（先补方案文档，再视剩余轮数派 `coder` 完成 Git 收尾）。
7. 补充 `tests/focus-recap.lib.test.ts` 单测并更新 `README.md`。

---

## 5. Edge Cases & Error Handling

1. **非 Git 目录 / 未安装 git / 权限异常**：`execFile("git", ...)` 捕获所有异常返回 `null`，TUI 优雅隐藏 Git 行，不刷报错也不拖慢 snapshot。
2. **新初始化仓库（Unborn HEAD / 无任何 commit）**：`# branch.oid (initial)` 时跳过 `rev-list`，按统一规则 `dirtyCount > 0 ? "alert" : "clean"` 分级（空仓库不误报，有未提交文件立即红灯）。
3. **Detached HEAD**：`# branch.head (detached)` 时 `isDefaultBranch = false`，干净标 `"warn"`、有改动标 `"alert"`。
4. **纯本地仓库 / Upstream Gone**：默认分支无 remote 或 `defaultBranch === ""` 时 `isDefaultBranch = true`，干净不误报黄灯；非默认分支无 upstream 或 upstream gone（有 `# branch.upstream` 但无 `# branch.ab`）按 `hasUpstream = false` 标 `"warn"` 提醒 push/merge。
5. **TUI 2.5s 轮询性能与重渲染**：`server.ts` 对 git 探测加 3s TTL 缓存 + in-flight 去重；`GitSafetyPayload` 不含时间戳字段，保证 `stateSignature` 稳定不闪屏。
6. **Worktree 多会话并发**：按 `meta?.directory || localDir` 分别探测并分目录缓存，互不串扰。
7. **`ab-mode` KV Cache 保护**：新增的 PASS Git 闭环指引为完全静态模板文本（不插动态值），零 KV Cache 失效。
8. **旧版 `focus-recap.json` 兼容**：未配置 `gitGuardEnabled` 时默认回退 `true`。

---

## 6. Test Plan

- `tests/focus-recap.lib.test.ts`：
  1. `parseGitStatusPorcelainV2`：覆盖常规分支（clean）、带 staged/unstaged/untracked/renamed 文件（dirtyCount 准确）、ahead/behind 解析、无 upstream 分支、upstream gone（有 `# branch.upstream` 无 `# branch.ab`）、detached HEAD、initial unborn HEAD。
  2. `computeIsDefaultBranch` & `classifyGitSafety`：覆盖全矩阵——dirty → `alert`；clean + ahead > 0 → `warn`；clean + 非默认分支有未合并提交 → `warn`；clean + 非默认分支无 upstream → `warn`；clean + 默认分支已同步 → `clean`；clean + 默认分支无 remote 或 `defaultBranch === ""`（如纯本地 `develop`）→ `clean`；clean unborn HEAD → `clean`；detached HEAD clean → `warn`。
  3. `formatGitSafetyBadge`：覆盖 `zh`/`en` 双语及 `compact` 模式的输出可读性与关键数字。
- 端到端语法与单测回归：运行 `npm test` 验证 `ab-mode` + `focus-recap` 全量测试通过，对所有改动的 `.ts` 文件逐一运行 `node --check` 校验语法（仓库无 `tsconfig`/`tsc`，`tui.tsx` 通过仔细检查 `git diff` 与 SolidJS/RPC 契约核对）；验证 3 份全局规则文件可读、精简且无丢失关键配置（检查 `wc -l -c` 及 `--brand=opencode|claude|codex` / `plaud-skills.md` 完整性）。

---

## 7. Verification Commands

```bash
npm test
for f in plugins/focus-recap/lib.ts plugins/focus-recap/rpc.ts plugins/focus-recap/server.ts plugins/ab-mode/server.ts; do node --check "$f" || exit 1; done
git status -sb
wc -l -c ~/.config/opencode/AGENTS.md ~/.claude/CLAUDE.md ~/.codex/AGENTS.md ~/.codex/docs/plaud-skills.md
```

Passing criteria:
- `npm test` 全部测试 PASS（exit 0，含新增 Git safety 全部用例），且所有改动的 `.ts` 文件 `node --check` 全部通过（exit 0）。
- `~/.codex/AGENTS.md` 体积明显缩小（< 4 KB），`~/.codex/docs/plaud-skills.md` 完整保留原 `plaud-*` 技能内容；3 份全局规则均保留各自正确的 `--brand` 标识、Linear Label 新规及新的通用代码与 Git 规范。

---

## 8. Self-Check Checklist for Model B

- [ ] Coder 1：3 份全局规则无遗漏原有硬约束（PR reviewer 列表、Slack channel ID、Linear 豁免路径、默认服务器 `10.160.4.114` & Apollo 端口、DeviceHub & `DEVELOPER_DIR`、各自 `--brand`）；`~/.codex/docs/plaud-skills.md` 内容完整无截断。
- [ ] Coder 2：`rpc.ts` Schema 与 TypeScript interface 字段一一对齐且 `additionalProperties: false` 无缺漏；`tui.tsx` 中 `showCompactStrip` 与 `showFullRecap` 在 `git === null` 时无空指针；`server.ts` git 子进程全带超时与异常兜底。
- [ ] 运行完第 7 节全部验证命令，并检查 `git diff` 确认无无关改动与临时文件残留。

---

## Post-Review Supplement & Final Outcome

### Review Summary & Iterations
- **Rounds Used**: Round 1/4（并行 2 个 Coder 1 轮实现即通过审查，零返工）。
- **Review Mode & Blind Verdict**: `hybrid`（`effort: medium`，因改动 8 文件 / 741 行且涉及 `rpc.ts` 契约，触发了零上下文 `architect-review` 盲审）→ **`PASS`**（Blocking Findings: `None`）。
- **Plan Blind-Review Adopted Before Coding**: 采纳了 `plan-review-arch` + `plan-review-impl` 的关键修复：`--no-optional-locks` 防止 `.git/index.lock` 并发竞态；PASS 明确「先补方案文档 → 有剩余轮数再派 `coder` 收尾」顺序；`showCompactStrip` 在无 Recap / 折叠态非 clean 时保持亮灯；子代理完成即刻清缓存；统一 `computeIsDefaultBranch` / `classifyGitSafety` 边界逻辑。

### Plan vs Final Implementation Delta
- **Implemented as planned**，并在实现阶段自检加固了 3 处细节：
  1. `plugins/focus-recap/server.ts` 增加 `gitProbeEpoch` 防并发竞态（避免缓存失效前已启动的旧探测覆盖新状态）。
  2. `plugins/focus-recap/lib.ts` 英文 compact 徽章使用 `ahead` 区别于 full 模式的 `unpushed`，detached HEAD 去掉多余的 `no upstream`/`unmerged` 噪声。
  3. 同步保留了 `~/.config/opencode/AGENTS.md` 中新增的 2026-12-17 Linear Issue Type / 角色 Label 规范。

### Final Changed Files & Verification Evidence
- **全局根目录规则（Workstream 1）**：
  - `/Users/sanato.zhang/.config/opencode/AGENTS.md`（76 行 / 8,363 B）
  - `/Users/sanato.zhang/.claude/CLAUDE.md`（68 行 / 6,879 B）
  - `/Users/sanato.zhang/.codex/AGENTS.md`（44 行 / 4,083 B，较原 17.1 KB 缩减 ~76%）
  - `/Users/sanato.zhang/.codex/docs/plaud-skills.md`（389 行 / 16,459 B，完整迁出 7 个 `plaud-*` skill）
- **`opencode_skill` 仓库（Workstream 2，分支 `feat/git-safety-guard` → 合入 `main`）**：
  - `plugins/focus-recap/rpc.ts`、`plugins/focus-recap/lib.ts`、`plugins/focus-recap/server.ts`、`plugins/focus-recap/tui.tsx`、`focus-recap.example.json`、`plugins/ab-mode/server.ts`、`tests/focus-recap.lib.test.ts`、`README.md`
  - `.opencode/docs/issues/2026-12-17-agent-git-delivery-spec.md`、`.opencode/docs/plans/2026-12-17-global-agent-rules-and-git-safety-guard.md`
- **Verification Evidence（Architect 独立复验 + Objective Coder Audit）**：
  - `npm test`：**55/55 passed**（exit 0，含 10 个新增 Git safety 单测）。
  - `for f in plugins/focus-recap/lib.ts plugins/focus-recap/rpc.ts plugins/focus-recap/server.ts plugins/ab-mode/server.ts; do node --check "$f" || exit 1; done`：全部通过（exit 0）。
  - `wc -l -c` & `grep -c '^name: plaud-' ~/.codex/docs/plaud-skills.md`（= `7`）核验通过。

### Non-Blocking Follow-Ups (Optional)
1. `plugins/focus-recap/tui.tsx:1005`：如觉得会话运行中折叠条过长，可将 `gitWarnCompact` 限制在 `!s().running`。
2. `plugins/focus-recap/tui.tsx:1215`：`RecapHistoryPanel` 可联动 `gitGuardEnabled()` 避免关闭开关后等待 2.5s 轮询才隐藏。
3. `plugins/focus-recap/server.ts:1975`：定时清理 `gitStatusCache` 时可顺带清理对应 `gitProbeEpoch` 键。

