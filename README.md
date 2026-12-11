# opencode-ab-mode (`opencode_skill`)

OpenCode V2 全局 **A/B 双模型协作插件**（Architect + 并行 Multi-Coder + 零上下文盲审 + 实时 TUI Watchdog）。

## 核心特性

- **双模型分工（4 Agent 架构）**
  - `architect`（主 Agent，Model A）：负责头脑风暴、方案设计与执行计划、拆模块派发、验收与迭代
  - `coder`（子 Agent，Model B）：全能力编码执行，支持大 Plan 按互斥文件归属**多 Coder 并发**（同波次只计 1 轮），交付前自测 + diff 检查 + 自我反思
  - `coder-review`（子 Agent，Model B 零上下文盲审）：只读独立复查改动与计划一致性
  - `architect-review`（子 Agent，Model A 零上下文盲审）：`hybrid` / `fresh` 模式下对关键代码改动做无偏盲审
- **可配轮数、绝不强凑**：默认最多 3 轮（硬上限 5 轮），Review 通过立刻停止，不为了凑轮数吹毛求疵
- **零 KV Cache 失效**：Server/TUI 动态状态不污染双端 System Prompt Prefix，长对话与多 Coder 并发保持高缓存命中
- **主界面实时监控 + 自动 Watchdog**：输入框上方多行同屏展示所有在跑子 Agent 的实时工具、耗时与健康度；15 秒巡检卡死/待授权子会话并自动唤醒 Architect 自愈
- **极简命令面（共 3 个命令）**
  - `/ab [flags] <任务>`：进入 A/B 协作（支持 `--new`/`-n` 新 Tab 开启下一个需求、`--rounds=1..5`、`--auto`/`--first-only`/`--confirm`、`--model-a=...`、`--model-b=...`），也支持自然语言自动触发（如「我们先讨论方案」）
  - `/ab-config`：两级交互式 TUI 菜单（切换 Model A/B、调整轮数/盲审/审批策略、重置轮次、新 Tab 开新任务，全程 0 token）
  - `/ab-watch`：开关实时子 Agent 日志分屏（快捷键 `j` 跳入、`k` 中断、`f` 全屏、`q` 关闭）

## 安装方式

### 方式一：OpenCode V2 直接从 Git 安装（推荐）

```bash
opencode plugin add github:sanatozhang/opencode_skill#main
```

### 方式二：本地 Clone + 软链（适合二次开发，改完自动热重载）

```bash
git clone git@github.com:sanatozhang/opencode_skill.git ~/code/opencode_skill
mkdir -p ~/.config/opencode/plugins
ln -s ~/code/opencode_skill/plugins/ab-mode ~/.config/opencode/plugins/ab-mode
```

### 个人配置文件

复制 `ab-mode.example.json` 到 `~/.config/opencode/ab-mode.json`（或直接在 TUI 里运行 `/ab-config` 自动生成与热修改）：

```bash
cp ab-mode.example.json ~/.config/opencode/ab-mode.json
```

配置项说明：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `modelA` | `google/gemini-2.5-pro` | Architect 与 Architect Blind Reviewer 模型 |
| `modelB` | `deepseek/deepseek-chat` | Coder 与 Coder Blind Reviewer 模型 |
| `defaultRounds` | `3` | 单任务默认最大迭代轮数（1–5） |
| `autoTrigger` | `true` | 自然语言提到「讨论方案/架构」时自动切入 A/B 模式 |
| `planApproval` | `"first-only"` | 计划审批策略：`first-only`（仅首版确认）/ `auto` / `confirm` |
| `reviewMode` | `"hybrid"` | Model A 复核模式：`hybrid` / `fresh` / `stateful` |
| `freshCoderReview` | `true` | Model B 交付前是否启用零上下文 `coder-review` |
| `strictScope` | `false` | 是否开启 Plan 文件白名单硬拦截 |
| `autoWatchdog` | `true` | 后台 Watchdog 自动巡检卡死/待授权子 Agent |

## 仓库结构

```text
.
├── package.json              # OpenCode V2 插件入口声明 (".", "./tui", "./rpc")
├── ab-mode.example.json      # 示例配置
├── README.md
└── plugins/
    └── ab-mode/
        ├── server.ts         # 服务端插件（Agent / /ab / Watchdog / RPC）
        ├── tui.tsx           # TUI 插件（实时状态栏 / /ab-watch / /ab-config）
        └── rpc.ts            # 共享 RPC 契约
```
