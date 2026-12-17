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
- **分级验证强度（`effort`: `low` / `medium` / `high`）+ 硬加速护栏**
  - **`medium`（默认 · 日常一般任务）**：小改动写精简 4 节方案，跳过多余方案盲审（≥ 150 行有效代码或跨模块契约才触发）、关闭嵌套 `coder-review`、Model A 直接看 `git diff` + 客观审计验收（仅 ≥ 6 文件 / ≥ 300 行 / 并发安全迁移 / 审计异常才拉 `architect-review`），同时 **Model B `coder` 保持 `#medium` 思考精度不降智**；重大设计（≥ 300 行 / ≥ 8 文件 / 不可逆迁移安全边界 / 未复现 `Hypothesis` 崩溃）自动升档 `high` 并 1 行告知
  - **`low`（极速模式）**：`/ab --low`（别名 `--fast`），跳过全部盲审，纯 A→B→A 闭环
  - **`high`（全量严检）**：`/ab --high` 或对话说「开 high 全面检查」，开启方案双盲审 + `coder-review` + 终审 `architect-review`；Round 2+ 局部小修自动定向降档不重跑大体检
  - **插件级硬加速护栏**：只读盲审按 distinct LLM turns 执行**步数预算刹车**（`low`=6 / `medium`=7 / `high`=11 轮，尾部追加零 KV Cache 破坏）+ **防重复全量测试拦截**（Coder 客观审计已证实最后编辑后全部测试 PASS 时，禁止盲审重复跑测试循环）；Coder 审计附带真实耗时、LLM 轮次与工具并行度遥测
  - 默认 `planReviewModel: ""`（不启用第三模型，仅用 `A + B`）；在 `/ab-config` 配置 Model C 或在对话框直接指定（如「用某模型做 C 加强 review」）后自动切为 **`C + B`**（始终保持 2 份评审意见不混乱）
- **对话框实时配置覆盖（仅限当前 Session，不改全局配置）**
  - 通过内置 `ab_update_config` 工具，用户在聊天输入框直接说「用 `<model>` 做 C 模型加强 review」「恢复默认 A+B」「这次方案跑盲审 / 跳过方案盲审」「切到全自动」「开启严格白名单」「最大轮数调到 8」等，均**当轮实时生效且严格限定在当前 Session 内**，绝不修改全局 `~/.config/opencode/ab-mode.json` 或影响其他 Tab（修改全局默认请走 `/ab-config`）
- **可配轮数、用户指令优先**：默认最多 3 轮（仅作无人值守软上限，Review 通过即止）；触顶后用户无需退出 A/B 模式，直接在对话中回复「继续」或「再加 N 轮」即可自动扩容继续执行（最高 20 轮）。对话中的轮数指令必须带「轮 / rounds」字样（如「再加 2 轮」「轮数调到 8」），「把超时调到 30 秒」「增加 3 次重试」这类普通需求不会误改轮数；`/ab --rounds=1` 等**低于默认值的会话级轮数会被保留**，不会被自动抬回默认值
- **客观审计直达 Model A（准确率护栏）**：Coder 结束后，插件把基于真实工具遥测的审计（实际改动文件、最后一次编辑后是否跑过 build/test/lint 及真实退出码 `PASSED/FAILED/UNKNOWN`、计划第 7 节哪些验证命令没跑、diff 自检、盲自审、越界拦截）**追加到 Architect 下一次工具结果末尾**（也可用 `ab_inspect_subagent` 获取），Model A 以此为准而非 Coder 的自述。只有真实的构建/测试/lint 命令或计划第 7 节命令才算"验证"，拿不到退出码按 `UNKNOWN` 处理
- **Model A 不写代码（成本护栏，无弹窗）**：Architect / Investigator 通过 shell 修改文件、git 状态或安装依赖时（`sed -i`、重定向写源码、`python -c` 写文件、`git commit` 等）会被**插件直接拒绝**并提示改派 `coder` 子代理，不会弹出授权框卡住自动化流程；写入 `/tmp` 等临时目录与计划目录不受影响
- **零 KV Cache 失效**：Agent 的 instructions / description 对同一语言完全静态（不再插入模型名、模式、轮数等动态值），实时配置只放在会话级 `ab-mode-state` 条目；修改轮数/评审模式等不会重建 Agent prompt，只有模型或语言变化才会 reload Agent；所有插件提示均追加在工具结果末尾
- **并行多 Coder 防撞护栏**：同波次并发运行多个 `coder` 时，自动检测并拦截对同一文件的并发覆写，防止多分支改动互相覆盖
- **主界面实时监控 + 自动 Watchdog**：输入框上方展示所有在跑子 Agent 的实时工具与健康度（监控更新按子会话串行、异步执行，不阻塞 Agent 的工具调用）；15 秒巡检一次：子 Agent 静默超过 180 秒（带 timeout 的 shell 命令按其 timeout + 30 秒）且主会话空闲时才唤醒 Architect 自愈；**等待权限审批只在 TUI 提示你，不再唤醒 Model A**（Model A 无法替你审批，唤醒只会浪费 token）
- **推荐开启嵌套子代理深度**：如需启用 `coder` 交付前自动派发 `coder-review` 零上下文盲审，建议在 `~/.config/opencode/opencode.json` 中配置：
  ```json
  { "experimental": { "subagent_depth": 2 } }
  ```
  （未配置时插件会自动优雅降级为 Coder 本地 `git diff` 自检，不反复报错）
- **项目内文档默认持久化（`.opencode/docs/`，`autoSaveDocs` 默认开启）**
  - **项目相关问题与排查**：在 `ab-mode`（`Architect` / `Investigator`）中分析项目架构、代码原理或独立排查问题时，默认保存至项目内 `.opencode/docs/issues/<YYYY-MM-DD>-<slug>.md`
  - **A/B 运行时方案**：`Architect` 执行计划与 `Investigator` 根因修复方案默认保存至 `.opencode/docs/plans/<YYYY-MM-DD>-<slug>.md`（或 `<YYYY-MM-DD>-fix-<slug>.md`），同时兼容历史 `~/.opencode/plan/` 与 `.opencode/plans/`
  - **Review Code 后的方案补充**：Code Review 通过（或达到轮数上限暂停）时，自动用 `edit` 将 `## Post-Review Supplement & Final Outcome`（Review 结论与迭代修复项、原方案与最终实现差异、实际改动文件与客观验证证据）**直接追加到原方案文档末尾**，一份文档沉淀完整生命周期；并在 `Objective Coder Audit` 中附带提醒
  - **PASS 收尾 Git 闭环**：Model A 没有 git 写权限。Phase 3 PASS 时先用 `edit` 补方案文档；若仍有未提交 / 未推送 / 未合流改动且剩余轮数 > 0，再派 `coder` 完成 Git 收尾（个人项目 commit + push 并 merge 回默认分支；公司项目 push 并建 PR）；若轮数已耗尽则不再触发被拒派发，直接附 `git status -sb` 并提示用户回复「继续」或切 Build 收尾。最终回复末尾附 1 行核实过的 Git 状态
- **极简命令面（3 个命令）**
  - `/ab [flags] <任务>`：进入 A/B 协作（支持 `--low`/`--fast`/`--medium`/`--high` 验证强度、`--debug`/`-d` 进入崩溃/Bug 根因排查 `Investigator`、`--plan` 强制进入 `Architect`、`--new`/`-n` 新 Tab、`--rounds=1..20`、`--auto`/`--first-only`/`--confirm`、`--plan-review=auto|always|off`、`--save-docs`/`--no-save-docs`、`--model-c=...`、`--model-a=...`、`--model-b=...`），也支持自然语言自动识别角色触发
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
  - 通过 `session.instructions.entry` 注入，并在 `compaction` 钩子中声明完整保留
  - **KV Cache 友好**：锚点只在真正变化时改写（辅助模型对仍然适用的锚点返回 `keep`，不再每条消息改一次措辞；来自已批准 Plan 的锚点除非用户明确转向新任务否则保持不变），且只在轮次边界（用户发消息 / 主会话空闲）写入，绝不在工具循环中途改动
  - 自动传播给所有子代理（含 `ab-mode` 的 `coder` / `coder-review` / `architect-review`）：只通过子代理的 prompt 传递（不在子会话运行中写条目），续派同一子代理时仅在锚点变化后才重复附带
- **执行中防跑偏守卫（Drift Guard）**
  - 每隔若干步工具调用（默认 8 步）后台异步比对工具轨迹/改动文件与主题锚点
  - 贴合主题时完全静音；仅在判定偏离时亮黄/红灯，并将纠偏提示附在**偏离的那个会话（或主会话）**下一条工具结果末尾（零 KV Cache 失效），不会误投给并行的其他 Coder
  - 每个执行片段独立计数：子代理结果唤醒主会话后会开启新的追踪片段，偏离检查次数上限不会在 A/B 长流程中被提前耗尽
- **Git 安全指示灯（零 token、本地探测）**
  - 自动检测当前会话目录的 Git 状态（当前分支、是否默认分支、未提交改动数、未推送 commit 数、非默认分支未合流回默认分支的 commit 数），在展开 Recap 卡片、折叠条（空闲且非绿时）与历史侧边栏展示绿/黄/红分级提示
  - 纯本地执行 `git --no-optional-locks status --porcelain=v2 --branch`（2s 超时、3s 成功缓存、10s 失败缓存、60s 默认分支缓存与 in-flight 去重）；非 Git 目录静默隐藏，不触发锁竞态，也不因壁钟字段导致 TUI 抖动
  - 多 worktree 兼容：优先按会话自身 `directory` 探测；主/子会话空闲或 `/recap now` 时强制刷新，子代理完成 `commit/push` 后父会话立即更新
  - 可在 `/focus` 控制中心开关 `gitGuardEnabled`（默认开启）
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
| `planReviewMode` | `"auto"` | 方案盲审触发时机：`auto`（有效代码改动 ≥150 行自动盲审）/ `always` / `off` |
| `defaultRounds` | `3` | 单任务默认最大迭代轮数（1–20，软上限，用户回复继续自动扩容） |
| `autoTrigger` | `true` | 自然语言提到「讨论方案/架构」时自动切入 A/B 模式 |
| `planApproval` | `"first-only"` | 计划审批策略：`first-only` / `auto` / `confirm` |
| `reviewMode` | `"hybrid"` | Model A 复核模式：`hybrid` / `fresh` / `stateful` |
| `freshCoderReview` | `false` | Model B 交付前是否启用零上下文 `coder-review` |
| `strictScope` | `false` | 是否开启 Plan 文件白名单硬拦截 |
| `autoWatchdog` | `true` | 后台 Watchdog 自动巡检卡死/待授权子 Agent |
| `autoSaveDocs` | `true` | 默认保存项目问题分析、A/B 方案与 Review 后补充到项目内 `.opencode/docs/` |
| `primarySkills` | `[]` | A/B 模式下 Architect / Investigator 仍可加载的 skill id 白名单（默认全部隐藏） |

> **Context 瘦身**：A/B 模式的所有 agent 默认 `deny` 全部 skill（不再注入 74 个 skill 的目录，约 3 万字符）；`coder` 与 4 个盲审子 Agent 额外按 `<server>_*` 禁掉全部 MCP 工具，以及 `ab_*` 控制工具。实测 coder 首轮输入约 7k token。**注意不要直接 deny `execute`**：关掉 codemode 后 host 会把所有 MCP 工具平铺成独立工具，实测 coder 输入会涨到 77k token。确实需要某个 skill 时，把它的 id 加进 `primarySkills`。
> 模型 `#variant` 只会追加到 `opencode.json` 里 `models.<id>.variants` 声明过的模型上，避免对不支持 reasoning variant 的模型拼出无效 model id。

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
| `gitGuardEnabled` | `true` | Git 安全指示灯开关（当前分支 / 未提交 / 未推送 / 未合流分级提示） |
| `autoSteerOnDrift` | `true` | 判定偏离时自动注入 KV-Cache 安全纠偏提醒 |
| `propagateToSubagents` | `true` | 自动约束 `ab-mode` 与所有子代理 |
| `driftCheckInterval` | `8` | 触发后台偏离检查的工具步数间隔 |
| `helperModel` | `""` | 可选辅助模型（`provider/model`）；留空时依次使用 `opencode.json` 的 `small_model`（项目级优先）→ 默认模型 |
| `enabled` 关闭时 | — | 已注入会话的主题锚点会被一并撤回 |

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
    │   ├── lib.ts            # 纯函数（shell 写操作识别 / 轮数指令 / 验证命令 / Plan 解析）
    │   └── rpc.ts            # 共享 RPC 契约
    └── focus-recap/
        ├── server.ts         # 服务端插件（Focus Anchor / Drift Guard / Recap / RPC）
        ├── tui.tsx           # TUI 插件（底部 Recap 卡片 / 历史面板 / /recap / /focus）
        ├── lib.ts            # 纯函数（锚点更新决策 / Recap 结果合并 / small_model 解析）
        └── rpc.ts            # 共享 RPC 契约
└── tests/                    # `npm test`（node --test，无需安装依赖）
```
