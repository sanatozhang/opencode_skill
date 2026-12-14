# `opencode_skill` — OpenCode V2 Plugin Suite

OpenCode V2 全局插件集合，目前包含两个协同工作的插件：

1. **`ab-mode`**：A/B 双模型协作插件（Architect + 并行 Multi-Coder + 零上下文盲审 + 实时 TUI Watchdog）
2. **`focus-recap`**：底部执行结果 Recap + 主题防跑偏锚点插件（默认全局开启，同时约束普通模式与 `ab-mode` 及其子代理）

---

## 插件一：`ab-mode`（A/B 双模型协作）

### 核心特性

- **双模型分工（4 Agent 架构）**
  - `architect`（主 Agent，Model A）：负责头脑风暴、方案设计与执行计划、拆模块派发、验收与迭代
  - `coder`（子 Agent，Model B）：全能力编码执行，支持大 Plan 按互斥文件归属**多 Coder 并发**（同波次只计 1 轮），交付前自测 + diff 检查 + 自我反思
  - `coder-review`（子 Agent，Model B 零上下文盲审）：只读独立复查改动与计划一致性
  - `architect-review`（子 Agent，Model A 零上下文盲审）：`hybrid` / `fresh` 模式下对关键代码改动做无偏盲审
- **可配轮数、绝不强凑**：默认最多 3 轮（硬上限 5 轮），Review 通过立刻停止
- **零 KV Cache 失效**：Server/TUI 动态状态不污染双端 System Prompt Prefix
- **主界面实时监控 + 自动 Watchdog**：输入框上方展示所有在跑子 Agent 的实时工具与健康度；15 秒巡检卡死/待授权子会话并自动唤醒 Architect 自愈
- **极简命令面（3 个命令）**
  - `/ab [flags] <任务>`：进入 A/B 协作（支持 `--new`/`-n` 新 Tab 开启下一个需求、`--rounds=1..5`、`--auto`/`--first-only`/`--confirm`、`--model-a=...`、`--model-b=...`），也支持自然语言自动触发
  - `/ab-config`：两级交互式 TUI 菜单（全程 0 token）
  - `/ab-watch`：开关实时子 Agent 日志分屏（快捷键 `j` 跳入、`k` 中断、`f` 全屏、`q` 关闭）

---

## 插件二：`focus-recap`（底部执行 Recap + 主题防跑偏）

默认全局开启，**同时覆盖普通工作模式（`build` / `plan` 等）与 `ab-mode`（`architect` + `coder` / `coder-review` / `architect-review` 等所有子代理）**。

### 核心特性

- **底部执行 Recap（`session.composer.top`）**
  - 每次主会话执行结束后，自动在输入框正上方展示简洁卡片：耗时、步数、改动文件数、验证状态、子代理汇总 + 独立轻量模型生成的 2–3 行结论/变动/下一步
  - 走 OpenCode 原生 out-of-band `generate.text`，**不写入主会话历史、不破坏主会话 KV Cache**
  - 执行中自动折叠成 1 行极简主题条，与 `ab-mode` 的实时子 Agent 监控互不遮挡
- **持久化主题锚点（Focus Anchor，抗 `/compact` 遗忘）**
  - 从对话中自动提炼（或通过 `/focus <主题>` 手动锁定）核心主题、约束条件与不做清单（Out of Scope）
  - 通过 `session.instructions.entry` 增量上下文块注入（**不改写 system prefix，保 KV Cache**），并在 `compaction` 钩子中声明完整保留
  - 自动传播给所有子代理（含 `ab-mode` 的 `coder` / `coder-review` / `architect-review`），从 Step 1 就受同一主题约束
- **执行中防跑偏守卫（Drift Guard）**
  - 每隔若干步工具调用（默认 8 步）后台异步比对工具轨迹/改动文件与主题锚点
  - 贴合主题时完全静音；仅在判定偏离时亮黄/红灯，并将纠偏提示附在下一条工具结果末尾（零 KV Cache 失效）
- **命令面（2 个零 token 命令）**
  - `/recap`：折叠/展开底部 Recap；`/recap history` 打开历史侧边栏；`/recap now` 立即刷新本轮总结
  - `/focus`：打开交互式控制中心（修改主题/约束/不做清单、开关各项能力）；`/focus <主题>` 一键锁定；`/focus unlock` 解锁；`/focus clear` 清除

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
| `modelA` | `google/gemini-2.5-pro` | Architect 与 Architect Blind Reviewer 模型 |
| `modelB` | `deepseek/deepseek-chat` | Coder 与 Coder Blind Reviewer 模型 |
| `defaultRounds` | `3` | 单任务默认最大迭代轮数（1–5） |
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
