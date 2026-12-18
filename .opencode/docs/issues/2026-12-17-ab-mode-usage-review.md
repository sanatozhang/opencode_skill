# A/B Mode 今日使用数据复盘与优化建议（2026-12-17）

> 统计范围：`~/.local/share/opencode/opencode.db` 中 `2026-12-17 00:00 ~ 18:50 (+08)` 产生的全部 A/B Mode 消息（严格按消息 `time_created >= 今日 0 点` 过滤，排除跨天历史累计和本次复盘会话自身）。

## 1. 总体盘面（核心指标）

- **活跃规模**：15 个 A/B Root Session（其中 5 个为 12-14/12-15 创建的跨天续聊老会话），合计 **2,035 次 LLM 调用**。
- **总花费**：**$56.90**
  - **Model A (`google/gemini-4-neon`)**：709 次调用（34.8%），花费 **$55.26（97.1%）**
  - **Model B (`llm-v2/deepseek-v4.1-flash-1214`)**：1,326 次调用（65.2%），花费 **$1.63（2.9%）**
- **实测单价（精确拟合，误差 0.000）**：
  - `gemini-4-neon`：Uncached Input **$3.00 / 1M**、Cache Read **$0.15 / 1M**（20× 折扣）、Output+Reasoning **$15.00 / 1M**。
  - `deepseek-v4.1-flash-1214`：综合单价约比 Model A 便宜 **45× ~ 150×**。
- **Gemini 账单三分结构**（共 $55.45 快照）：
  - **Uncached Input**：$22.42（**40.4%**，7.47M tokens）
  - **Cache Read**：$17.29（**31.2%**，115.28M tokens）
  - **Output + Reasoning**：$15.74（**28.4%**，599k out + 451k reasoning）

### 按 Role 细分

| Role | 模型 | 会话数 | 调用数 | Uncached In | Cache Read | Out + Reas | Cache Hit% | 成本 ($) | 占比 |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `architect` | `gemini-4-neon` | 10 | 384 | 3,462,541 | 75,246,224 | 461,829 | 95.6% | $28.60 | 50.3% |
| `architect` | `gemini-4-neon#high` | 4 | 100 | 1,064,707 | 11,780,277 | 258,761 | 91.7% | $8.84 | 15.5% |
| `investigator` | `gemini-4-neon` | 2 | 95 | 961,486 | 20,887,783 | 128,446 | 95.6% | $7.94 | 14.0% |
| `plan-review-arch` | `gemini-4-neon` | 8 | 67 | 1,008,053 | 3,076,242 | 107,381 | **75.3%** | $5.10 | 9.0% |
| `architect-review` | `gemini-4-neon` | 8 | 63 | 963,515 | 3,323,663 | 92,615 | **77.5%** | $4.78 | 8.4% |
| `coder` | `deepseek-v4.1-flash` | 27 | 854 | 3,595,500 | 99,731,712 | 972,945 | 96.5% | $1.09 | 1.9% |
| `explore` | `deepseek-v4.1-flash` | 9 | 171 | 1,642,819 | 19,981,440 | 203,437 | 92.4% | $0.26 | 0.5% |
| `coder-review` | `deepseek-v4.1-flash` | 15 | 122 | 927,942 | 4,548,096 | 196,601 | 83.1% | $0.13 | 0.2% |
| `build` (切回) | `deepseek-v4.1-flash#med` | 2 | 107 | 591,949 | 16,242,560 | 81,573 | 96.5% | $0.08 | 0.1% |
| `plan-review-impl` | `deepseek-v4.1-flash` | 8 | 72 | 591,538 | 2,711,424 | 98,470 | 82.1% | $0.07 | 0.1% |

---

## 2. 四大维度诊断与代码证据

### 维度一：A / B 分工（核心问题：Model A 干了太多粗活，占 97.1% 成本）

1. **Model A 主会话亲自下场做大量串行探索与采集**
   - 今日 Model A 主会话（`architect` + `investigator`）自己执行了 **478 次 `shell`**、**295 次 `read`**、**91 次 `execute`（MCP）**、**42 次 `grep`**、**24 次 `glob`**；而全天仅派发 **9 次 `explore`**（15 个会话中 11 个为 0 次）。
   - `architect` 平均每轮仅 **1.99 个工具调用**，**55.6%（194/349）是单工具串行（1-tool turn）**；`investigator` 在单个 `Power` 排查会话中自己跑了 **240 次 `shell`（其中 184 次是读/查类命令）**，把主上下文滚雪球到 **378k**，单会话消耗 **$9.42**。
   - **经济学放大效应**：在 250k~380k 上下文下，Model A 每多走一步 1-tool turn 都要支付 ~$0.06~$0.10；而同样探索交给 Model B `explore`（平均 4.12 tools/turn），总计 171 步才花 **$0.26**。

2. **Model A 盲审成本是 Model B 的 70 倍，且存在显著 ROI 分化**
   - `plan-review-arch`（8 次，$5.10）+ `architect-review`（8 次，$4.78）= **$9.87（17.4% 总成本）**。
   - 对比 `plan-review-impl`（8 次，$0.073）+ `coder-review`（15 次，$0.128）= **$0.20（0.35% 总成本）**。
   - **关键发现**：
     - `plan-review-impl`（DeepSeek）8/8 次全部抓出真实硬伤（缺 Allowed Files、符号名写错、逻辑自相矛盾、worktree 漏拷贝 gitignored 生成文件），但 **6/8 次（75%）被 `reviewStepBudget=6` 提前截停**。
     - `plan-review-arch`（Gemini）8/8 次也全部给出实质修订，但单次平均读入 **30 个文件 / 126k uncached tokens**（约 $0.64/次），其中相当一部分事实/符号检查本可由更便宜的 Model B 先跑完。
     - `architect-review`（Gemini）8 次中 **6 次直接 PASS（75%，花费 $3.46）**，但拦住的 **2 次 `CHANGES_REQUESTED` 都是高价值真 Bug**（`AND-5` Glide 5.0 字节码级别下采样覆盖与缓存破坏、`Power` `-race` 回归测试超时——且两次 `coder-review` 均误判为 `CLEAN`）。说明 `architect-review` 在高风险/并发/第三方库细节上不可替代，但在常规低风险改动上被过度触发。

3. **纯只读数据分析会话留在 `architect`（且用 `#high`），以及跨天老会话滚雪球**
   - 5 个零子代理的纯 Q&A/Datadog 分析会话消耗 **$8.93（15.7%）**，其中 2 个 Datadog 数据分析会话使用 `gemini-4-neon#high`（合计 **$7.38**），在 310k~320k 上下文里单步串行跑 `execute`。
   - 5 个跨天老会话（12-14/12-15 创建）今日继续使用消耗 **$20.88（36.7%）**，一开场就带着 200k~340k 历史上下文。

4. **Git Closure 额外消耗主会话高价回合**
   - 今日 7 次（2 次新建 + 5 次二轮复用）派发 `coder` 仅做 `git commit/push/merge/PR`。Model B 仅花 ~$0.005，但每次迫使 200k~350k 上下文的 Model A 多走 2~3 步（派发 → 复核 `git status` → 最终回复），隐性开销约 **$1.5~$2.0/天**。

---

### 维度二：准确率与返工率

1. **Coder (DeepSeek V4.1 Flash) 实测准确率远高于预期**
   - 27 个 `coder` 会话中：24 个真实写代码，2 个纯 Git closure，1 个 1 步空跑/重试（`Resolve merge conflict on Android PR #4960`）。
   - 24 个写代码会话中，排除 5 个 Turn 2 仅做 Git closure/stage，**真正被 Review 打回返工的仅 3 个（`AND-5`, `Power Batch 1`, `Power Wave 2`）** → **Round 1 一次通过率 87.5%（21/24），真实返工率 12.5%**。
   - **工具硬错误率极低**：2,122 次工具调用仅 **14 次报错（0.66%）**；707 次 `edit` 仅 9 次匹配失败（**1.27%**）。

2. **准确率/效率的三大真实短板**
   - **短板 A（插件代码 Bug）：`Plan Section 7` 命令匹配误报率极高（44 次 `NOT RUN` vs 仅 8 次 `ALL_PASSED`）**
     - 定位：`plugins/ab-mode/lib.ts:617-633` (`matchPlanVerifyCommand`) 仅做严格子串匹配。
     - 真实案例：Plan 写 `cd frontend && pnpm build`，Coder 执行 `cd /Users/.../frontend && pnpm build` 或带 `set -o pipefail; ... | tail -n 30` 或使用 `workdir` 参数，或者前后端并行 Coder 各自只跑本模块命令，均被判 `NOT RUN`。
     - 连锁危害：导致 `plugins/ab-mode/server.ts:3491-3498` 的 `SPEED GUARD` 失效（误以为验证未跑完而放行盲审重跑测试），同时误导 Model A 产生额外验证轮次。
   - **短板 B（方案事实错误率 100%）：Model A 首版 Plan 8/8 被盲审抓出硬伤**
     - 根因：Model A 写方案前探索不充分（11/15 会话 0 次 `explore`，容易凭记忆写文件路径/函数名，如 `features/develop/`、`createWatchlistItem`、`globalTelemetryAdapter`）。
   - **短板 C（墙钟耗时过长）：Model B 仍高频用 `shell` 替代专用只读工具且并行度不足**
     - `coder` 43.1% 为 1-tool turn，且 `shell` 中 **54.0%（377/698）是 `sed/cat/head/tail/grep` 类读文件命令**；`explore` 高达 **95.6%（259/271）**、`coder-review` 为 **57.4%（93/162）**。虽然 token 便宜，但把单个 coder 的墙钟时长拖到 15~48 分钟。

---

### 维度三：Token 消耗与插件内耗

1. **Watchdog 误报风暴（直接白烧 $1.46 + 18 次 `ab_inspect_subagent`）**
   - 定位：`plugins/ab-mode/server.ts:105-113, 4424-4455`。
   - 今日共发出 **13 次真实 `[ab-mode WATCHDOG]` 唤醒**（集中在下午 `plaud-native-app` 的 `xcodebuild`/`gradle` 长编译），直接消耗 Model A **21 次调用 / $1.46**（均发生在 289k~388k 高上下文会话中）。
   - 根因：
     1. Coder 跑慢构建（xcodebuild/gradle）未显式传 `timeout` 参数时，走默认 `WATCHDOG_SHELL_STALL_MS = 180s`（3 分钟就报警），而 iOS/Android 编译常态 5~15 分钟。
     2. 两次同时并行跑 iOS + Android Coder 时，Watchdog 在同一 tick 连续给主会话连发两条唤醒消息；并且某些 `running` 状态下 `notifyCount` 未能彻底封顶（出现 silent 3034s / 3339s 仍继续唤醒）。
     3. 每次唤醒都要花 $0.12~$0.20 叫醒 350k 上下文的 Gemini，只为了确认「编译进程还在跑」。

2. **高上下文区间占比过高**
   - Model A 今日 **295/709 次调用（41.6%）发生在 `200k+` 上下文**，吃掉 **$26.47（47.9% Model A 成本）**。
   - `CONTEXT BUDGET`（180k 水位提醒，`server.ts:2209-2239`）今日触发了 7 次，但**仅在 Coder 结束后的 Audit 附带提醒一次**，对纯分析/长排查会话或未结束前已飙到 300k+ 的会话完全不起作用。

3. **主会话 Cold Start 体积偏大（24.9k vs 子会话 8.4k~11.9k）**
   - 子会话已通过 `subagentDiet`（`server.ts:2527-2532`）剪掉了所有 MCP 工具与 Skills，首步仅 **8.4k~11.9k tokens**。
   - 主会话 `architect` 首步平均 **24,880 tokens**（差值 ~16k 来自 MCP 指令块 `<mcp_instructions>` + Code Mode catalog + 全局 `AGENTS.md` + `ab-mode` 主提示词）。

---

### 维度四：Prompt Cache 表现与 Cache Bust 根因

1. **正面结论**：整体缓存设计**非常健康**
   - 全局加权 Cache Hit 率 **94.6%**（`architect` 95.6%、`investigator` 95.6%、`coder` 96.5%）。
   - 验证了 `ab-mode` 的静态 prompt 策略生效：`ab-mode-state` 与 `focus-anchor` 均通过尾部 `<system-update>` delta 注入，实测即便间隔 38 分钟且中间插入 `focus-anchor` 更新，前序 235k cache 依然完整命中。

2. **三大 Cache 失血点（合计影响 ~$10+）**
   - **失血点 1：16 次 Model A Cache Bust，直接多烧 $5.22（1.62M uncached input）**
     - **长间隙/跨天续聊 TTL 过期（6 次，~$2.6）**：在 175k~303k 上下文停放 >5 分钟或跨小时续聊，单步全量 miss（单次最高 **$0.929** / 302k in，次高 **$0.778** / 254k in）。
     - **连续推理中 5~16 秒内的短间隔 `cr=0`（9 次，~$2.0）**：高频出现在 `plan-review-arch`（4 次）、`architect-review`（2 次）、`architect`（3 次），无 compaction/无 instruction 变化却突然 `cr=0`（推测与 Gemini 隐式缓存分片/路由抖动或单步大增量触发重哈希有关；每次直接吞掉 $0.14~$0.25）。
   - **失血点 2：Model A 盲审的「低命中、高吞吐」结构性缺陷（Hit 仅 75.3% / 77.5%）**
     - `plan-review-arch` + `architect-review` 16 次运行吃进 **1.97M uncached Gemini input（光新读入就花 $5.91，占两项总成本的 60%！）**。
     - 原因：盲审零上下文启动后，每轮并行 `read` 3~6 个整文件（默认 `limit=2000` 行！），几步内把窗口从 8k 拉到 100k~206k，新进文本必须付全价 $3/1M。
   - **失血点 3：`architect` 使用 `#high` 变体拉低命中且放大 Reasoning 成本**
     - 4 个 `#high` 会话 Hit% 降到 **91.7%**，且 Output+Reasoning 单价 $15/1M 占比显著抬升（单步 reasoning 动辄 4k~11k tokens）。

---

## 3. 优先级排序的可执行优化清单

### P0（立刻止血且**不降准确率**，预计日省 $15~$22）

1. **保留 A + B 并行方案双审（不砍质量防线），改做「不对称步数预算 + 读入瘦身」**
   - **8 对同台逐条比对实证**：Model B (`plan-review-impl`) 擅长工程落地点与符号/文件清单检查，但 **8 次中有 7 次的致命系统级/并发/线上事故级 Bug（如 macOS `Setrlimit EINVAL` 崩溃、`idleTimeoutConn` 误杀 SSE 长流、`git status` index.lock 竞态、PostHog `10.0` 默认回退静默丢弃 90% 日志、`official_only` 构建隔离破坏）均由 Model A (`plan-review-arch`) 独有捕获、Model B 完全漏检**。因此**不可为了省 9% 账单（$5.10/天）而跳过 `plan-review-arch`**。
   - **正确优化法（质量不变甚至更高，盲审费降 40%+）**：
     - 拆分 `reviewStepBudget`：极便宜的 Model B（`plan-review-impl` / `coder-review`）提高到 `medium=9 / high=12` 步（解决 B 75% 撞墙问题，增量 < $0.003/次）；Model A 保持 `medium=6 / high=8` 步聚焦深层风险。
     - 收紧 Model A 盲审读入体积：将只读盲审的未分片大文件 `read` 提醒阈值从 `30k` 降至 `15k` 字符，引导精确 `grep` + 分片 `read(offset, limit)`，将单次平均读入从 `126k` 压至 `50k~70k`（省 ~$2~$2.5/天）。
     - 若需进一步降本同时引入异构视角，可通过 `planReviewModel`（Model C）替换而非退化成仅 Model B 单审。

2. **修复 `Plan Section 7` 验证命令匹配 Bug（`plugins/ab-mode/lib.ts`）**
   - 修复 `matchPlanVerifyCommand`：规范化 `cd <abs_or_rel_dir> &&`、`set -o pipefail;`、`2>&1 | tail ...` 包装，并结合 `workdir` 字段匹配；并行多 Coder 模式下仅要求匹配该 Coder 负责模块的命令（或允许通过 prompt 声明 `Verify:` 子集）。
   - 预期收益：消除 44 次 `NOT RUN` 误报，恢复 `SPEED GUARD` 拦截重复测试的能力，并减少 Model A 事后补测开销。

3. **Watchdog 进程级预检 + 长构建命令自适应阈值（`plugins/ab-mode/server.ts`）**
   - 识别常见慢构建命令（`xcodebuild` / `gradlew` / `cargo build` / `go test -race` / `docker build`），默认静默阈值从 `180s` 提升到 `600s`（10 分钟）。
   - 触发唤醒 Model A 前，插件先用本地只读 `ps` 检查子进程 CPU/状态；若确有活跃编译进程，仅推送 TUI 轻量状态，**不唤醒高上下文 Model A**；同时修复并行双 Coder 同 tick 重复唤醒与 `notifyCount` 封顶逻辑。
   - 预期收益：直接省掉 90%+ Watchdog 唤醒成本（~$1.3/天）并消除打断噪音。

### P1（结构优化，预计再省 $8~$15 / 天，同步提速）

4. **强化 A/B 分工边界与「前置 `explore`」习惯**
   - 在 `architect` / `investigator` 中增加轻量化 guardrail：当主会话连续 3 步做 `read`/`grep`/`shell(只读)` 且未派发 `explore` 时，在尾部 tool result 附一行提示（零 cache 破坏），引导把广度探索外包给 Model B `explore`；并提示合并并行工具调用（把 55.6% 的 1-tool turn 压到 <25%）。
   - **纯数据分析/只读排查（如 Datadog 看板对比、账单核算）**：不要长期挂在 `architect#high`；使用默认 `medium` 或切到普通会话/轻量模型，预计此类场景可省 **$5~$7/天**。

5. **跨天 / 200k+ 长上下文自动止损与主动换新**
   - 将 `CONTEXT BUDGET` 水位检查扩展到主会话普通工具回合（而不只是 coder 结束后才检查一次），并区分两档：150k 温和提醒、220k 强提醒（尤其在长间隙 >5 分钟后即将触发 TTL Cache Bust 时，优先 `/compact` 或 `/ab --new`，避免一枪 $0.70~$0.93 的冷重算）。

6. **收敛 `architect-review` 触发门槛，保留高价值拦截**
   - 数据证明 `architect-review` 拦住的 2 次都是**并发/底层库语义/非确定性测试**，而简单配置升级/常规 UI 6/6 全 PASS。保持 `medium` 下仅对「高风险变更（并发/锁/迁移/外部库行为变更/≥6文件或≥300行/Audit异常）」触发，避免 `effort=high` 跨任务粘滞（在 `resetRounds` 或新任务开始时自动提示是否降回 `medium`）。

### P2（体验与墙钟速度优化）

7. **收敛 Model B（`coder`/`explore`/`coder-review`）滥用 `shell` 读文件**
   - 当前 `explore` 95.6%、`coder-review` 57.4%、`coder` 54.0% 的 `shell` 调用是 `sed/cat/head/tail/grep`，可在 `execute.after` 对高频只读 shell 给出一次性尾部提醒，引导批量并行 `read`/`grep`，明显缩短 15~48 分钟的墙钟等待时间。

8. **Git Closure 轻量化**
   - 保持 Model A 无 git 写权限（防止误操作），但在 Coder Round 1 的 prompt 或完成契约中，对 `planApproval=auto` 且个人项目/明确要求收尾的任务，评估在 Review PASS 后用一条简洁固定指令触发 Git closure，减少 Model A 额外 1~2 轮来回确认。
