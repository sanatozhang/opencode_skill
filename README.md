# `opencode_skill` — OpenCode V2 Plugin Suite

OpenCode V2 全局插件集合，目前包含两个协同工作的插件：

1. **`ab-mode`**：A/B 双模型协作插件（Architect + 并行 Multi-Coder + 零上下文盲审 + 实时 TUI Watchdog）
2. **`focus-recap`**：底部执行结果 Recap + 主题防跑偏锚点插件（默认全局开启，同时约束普通模式与 `ab-mode` 及其子代理）

---

## 插件一：`ab-mode`（A/B 双模型协作）

### 核心特性

- **Model A 角色分离（专属 Prompt）+ 方案双盲审**
  - `architect`（主 Agent，Model A — **需求规划专属 Prompt**）：头脑风暴、架构权衡、编写结构化执行计划、拆模块派发与验收
  - `investigator`（主 Agent，Model A — **崩溃/Bug 根因排查专属 Prompt**）：只读取证、多假说排除、根因置信度标注（`Confirmed` / `High` / `Hypothesis`）、必要时先派 Model B 写最小复现探针、输出外科手术式最小修复方案，并对 Model B 的修复结果执行**怀疑式独立重验**（不盲信自测结论，验证不可靠立即打回）
  - `plan-review-arch`（子 Agent，默认 Model A，配置 Model C 后自动切为 Model C，零上下文只读盲审）：支持**设计方案审查**与**根因证伪模式**（逐帧核对堆栈/日志、挑战替代假说、拦截治标不治本的补丁），并强制执行防跑偏约束
  - `plan-review-impl`（子 Agent，Model B 零上下文只读盲审）：以实际执行者视角预检 `Allowed Files` 完整性、接口契约清晰度与测试可执行性，避免 Coder 编码时卡壳
  - `coder`（子 Agent，Model B）：全能力编码与 Bug 修复执行，支持大 Plan 按互斥文件归属**多 Coder 并发**（同波次只计 1 轮），交付前完成复现/回归验证 + diff 检查 + 自我反思
  - `coder-review`（子 Agent，Model B 零上下文盲审）：只读独立复查改动与计划一致性
  - `architect-review`（子 Agent，Model A 零上下文盲审）：`hybrid` / `fresh` 模式下对关键代码改动做无偏盲审与独立重验
- **方案双盲审默认 `A + B`，Model C 可选接入 & 阈值防打扰**
  - 默认 `planReviewMode: "auto"`：预估**有效代码改动（排除格式化、空行、注释、样板代码）< 100 行**且无高风险架构/数据变更时自动跳过，避免小改动频繁触发；≥ 100 行自动并发派发双盲审（1 轮封顶），Architect 过滤越界建议并修订后再交给人工终审
  - 默认 `planReviewModel: ""`（不启用第三模型，仅用 `A + B`）；在 `/ab-config` 配置 Model C 或在对话框直接指定（如「用某模型做 C 加强 review」）后自动切为 **`C + B`**（始终保持 2 份评审意见不混乱）
- **对话框实时配置覆盖（仅限当前 Session，不改全局配置）**
  - 通过内置 `ab_update_config` 工具，用户在聊天输入框直接说「用 `<model>` 做 C 模型加强 review」「恢复默认 A+B」「这次方案跑盲审 / 跳过方案盲审」「切到全自动」「开启严格白名单」「最大轮数调到 8」等，均**当轮实时生效且严格限定在当前 Session 内**，绝不修改全局 `~/.config/opencode/ab-mode.json` 或影响其他 Tab（修改全局默认请走 `/ab-config`）
- **可配轮数、用户指令优先**：默认最多 3 轮（仅作无人值守软上限，Review 通过即止）；触顶后用户无需退出 A/B 模式，直接在对话中回复「继续」或「再加 N 轮」即可自动扩容继续执行（最高 20 轮），在 `/ab-config` 调高默认轮数也会立刻同步生效到当前会话
- **零 KV Cache 失效**：Server/TUI 动态状态不污染双端 System Prompt Prefix
- **并行多 Coder 防撞护栏**：同波次并发运行多个 `coder` 时，自动检测并拦截对同一文件的并发覆写，防止多分支改动互相覆盖
- **主界面实时监控 + 自动 Watchdog**：输入框上方展示所有在跑子 Agent 的实时工具与健康度；15 秒巡检卡死/待授权子会话并自动唤醒 Architect 自愈
- **推荐开启嵌套子代理深度**：如需启用 `coder` 交付前自动派发 `coder-review` 零上下文盲审，建议在 `~/.config/opencode/opencode.json` 中配置：
  ```json
  { "experimental": { "subagent_depth": 2 } }
  ```
  （未配置时插件会自动优雅降级为 Coder 本地 `git diff` 自检，不反复报错）
- **极简命令面（3 个命令）**
  - `/ab [flags] <任务>`：进入 A/B 协作（支持 `--debug`/`-d` 进入崩溃/Bug 根因排查 `Investigator`、`--plan` 强制进入 `Architect`、`--new`/`-n` 新 Tab、`--rounds=1..20`、`--auto`/`--first-only`/`--confirm`、`--plan-review=auto|always|off`、`--model-c=...`、`--model-a=...`、`--model-b=...`），也支持自然语言自动识别角色触发
  - `/ab-config`：两级交互式 TUI 菜单（全程 0 token）
  - `/ab-watch`：开关实时子 Agent 日志分屏（快捷键 `j` 跳入、`k` 中断、`f` 全屏、`q` 关闭）

---

## 插件二：`focus-recap`（底部执行 Recap + 主题防跑偏）

默认全局开启，**同时覆盖普通工作模式（`build` / `plan` 等）与 `ab-mode`（`architect` + `coder` / `coder-review` / `architect-review` 等所有子代理）**。

### 核心特性

- **底部执行 Recap（`session.composer.top`）**
  - 每次主会话执行结束后，自动在输入框正上方展示简洁卡片：耗时、步数、改动文件数（自动过滤 `/tmp` 临时脚本）、验证状态、子代理汇总 + 独立轻量模型生成的 **结论 / 变动 / 下一步**（不进入主对话历史、不破 KV Cache）
  - 自动识别「待你确认 / 需做选择」状态并高亮 **`❓ 待你确认`**（青色边框），切回多个 Tab 时一眼分辨哪个会话需要你拍板
  - 执行中自动折叠成 1 行极简主题条（带实时步数/改动文件数），与 `ab-mode` 实时子 Agent 面板互不遮挡
- **上下文感知主题锚点（Focus Anchor，抗 `/compact` 遗忘）**
  - 结合会话标题、最近 Recap 与近期对话上下文自动提炼具体主题（杜绝空泛的「继续修复/做得更好」），并在 `ab-mode` 写完 Plan 文件时自动同步目标与不做清单
  - 通过 `session.instructions.entry` 增量上下文块注入（**不改写 system prefix，保 KV Cache**），并在 `compaction` 钩子中声明完整保留
  - 自动传播给所有子代理（含 `ab-mode` 的 `coder` / `coder-review` / `architect-review`），从 Step 1 就受同一主题约束
- **执行中防跑偏守卫（Drift Guard）**
  - 每隔若干步工具调用（默认 8 步）后台异步比对工具轨迹/改动文件与主题锚点
  - 贴合主题时完全静音；仅在判定偏离时亮黄/红灯，并将纠偏提示附在下一条工具结果末尾（零 KV Cache 失效）
- **多工作区严格隔离**
  - 每个插件实例仅处理所属 `location.directory` 下的会话，消除多 Tab / 多项目并开时的重复调用与状态竞态
- **命令面（2 个零 token 命令）**
  - `/recap`：折叠/展开底部 Recap；`/recap history` 打开历史侧边栏；`/recap now` 立即刷新本轮总结
  - `/focus`：打开交互式控制中心；`/focus <主题>` 一键锁定；`/focus + <约束>` 追加约束；`/focus ! <不做>` 追加不做项；`/focus refresh` 从近期对话重新提炼主题；`/focus unlock` / `/focus clear` 解锁或清除

---

## 安装方式

### 方式一：本地 Clone + 软链同时安装全部插件（推荐，改完自动热重载）

```bash
git clone git@github.com:sanatozhang/opencode_skill.git ~/code/opencode_skill
mkdir -p ~/.config/opencode/plugins
ln -s ~/code/opencode_skill/plugins/ab-mode ~/.config/opencode/plugins/ab-mode
ln -s ~/code/opencode_skill/plugins/focus-recap ~/.config/opencode/plugins/focus-recap
```

### 方式二：通过 OpenCode CLI 安装 `ab-mode`

```bash
opencode plugin add github:sanatozhang/opencode_skill#main
```

---

## 个人配置文件

### `ab-mode` (`~/.config/opencode/ab-mode.json`)

```bash
cp ab-mode.example.json ~/.config/opencode/ab-mode.json
```

| 字段 | 默认值 | 说明 |
|---|---|---|
| `language` | `"zh"` | 插件界面、提示与 Architect 默认输出语言（`"zh"` 中文 / `"en"` 英文） |
| `modelA` | `google/gemini-2.5-pro` | Architect 与 Architect Blind Reviewer 模型 |
| `modelB` | `deepseek/deepseek-chat` | Coder、Coder Blind Reviewer 与 Plan Impl Reviewer 模型 |
| `planReviewModel` | `""` | 可选第三模型（Model C）；留空默认 `A + B` 盲审，设置后自动切换为 `C + B` |
| `planReviewMode` | `"auto"` | 方案盲审触发时机：`auto`（有效代码改动 ≥100 行自动盲审）/ `always` / `off` |
| `defaultRounds` | `3` | 单任务默认最大迭代轮数（1–20，软上限，用户回复继续自动扩容） |
| `autoTrigger` | `true` | 自然语言提到「讨论方案/架构」时自动切入 A/B 模式 |
| `planApproval` | `"first-only"` | 计划审批策略：`first-only` / `auto` / `confirm` |
| `reviewMode` | `"hybrid"` | Model A 复核模式：`hybrid` / `fresh` / `stateful` |
| `freshCoderReview` | `true` | Model B 交付前是否启用零上下文 `coder-review` |
| `strictScope` | `false` | 是否开启 Plan 文件白名单硬拦截 |
| `autoWatchdog` | `true` | 后台 Watchdog 自动巡检卡死/待授权子 Agent |

### `focus-recap` (`~/.config/opencode/focus-recap.json`，可选，默认全开)

```bash
cp focus-recap.example.json ~/.config/opencode/focus-recap.json
```

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 插件总开关 |
| `language` | `"zh"` | Recap 总结、主题锚点与界面语言（`"zh"` 中文 / `"en"` 英文） |
| `recapEnabled` | `true` | 底部执行结果 Recap 开关 |
| `recapShowByDefault` | `true` | 默认展开底部 Recap 卡片 |
| `focusEnabled` | `true` | 主题锚点注入（`focus-anchor`）开关 |
| `driftGuardEnabled` | `true` | 执行中偏离守卫开关 |
| `autoSteerOnDrift` | `true` | 判定偏离时自动注入 KV-Cache 安全纠偏提醒 |
| `propagateToSubagents` | `true` | 自动约束 `ab-mode` 与所有子代理 |
| `driftCheckInterval` | `8` | 触发后台偏离检查的工具步数间隔 |
| `helperModel` | `""` | 可选辅助模型（`provider/model`），留空自动使用默认模型 |

---

## 仓库结构

```text
.
├── package.json              # OpenCode V2 插件入口声明
├── ab-mode.example.json      # ab-mode 示例配置
├── focus-recap.example.json  # focus-recap 示例配置
├── README.md
└── plugins/
    ├── ab-mode/
    │   ├── server.ts         # 服务端插件（Agent / /ab / Watchdog / RPC）
    │   ├── tui.tsx           # TUI 插件（实时状态栏 / /ab-watch / /ab-config）
    │   └── rpc.ts            # 共享 RPC 契约
    └── focus-recap/
        ├── server.ts         # 服务端插件（Focus Anchor / Drift Guard / Recap / RPC）
        ├── tui.tsx           # TUI 插件（底部 Recap 卡片 / 历史面板 / /recap / /focus）
        └── rpc.ts            # 共享 RPC 契约
```
