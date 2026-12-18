# 《AB Mode 评审与分阶段优化方案》深度 Review 与提速降费建议

> 评审对象：`.opencode/docs/plans/2026-12-18-ab-efficiency.md`（基于基线 `52dfe85`，含 `8a4b431` → `ffff85a` 修订）
> 核查依据：`plugins/ab-mode/server.ts`、`plugins/ab-mode/lib.ts`、`plugins/focus-recap/server.ts` 源码逐行核查 + `~/.local/share/opencode/opencode.db` 同窗口 72 小时只读数据（2026-12-15 10:16:36 ~ 12-18 10:16:36 SGT）

---

## 1. 总体结论

**方向与质量底线非常扎实，但从「不降低准确度前提下同时优化速度与费用」的目标看，方案存在「守门有余、抓手不足、靶点偏离」三个问题：**

1. **值得直接采纳的部分**：
   - 在 `ffff85a` 果断撤回了前一版「固定 800 token 摘要」「默认缩小 diff 范围」等会伤害准确度的激进方案，明确以设计准确度和验收质量为第一约束。
   - 第一批指出的 **3 类验收依据正确性缺陷**（计划串用、派发与结果混用、验证摘要误导）经源码逐行核查**全部成立**，且存在 6 处同类漏网点可一并根治。
2. **主要短板**：
   - **短期降费与提速效果极微**：第一批是正确性补丁；第二批只做了 `session.context` 节流、`ab-mode-state` 写去重（实测 72h 仅造成 2 次 `cache.read=0` / **$0.52**，占总费用 $174.26 的 **0.3%**）和保守的只读并发——全部落完预计省钱 **<2%**、提速 **<2%**。
   - **关键数据缺口导致靶点偏移**：原方案未拆解 **Output + Reasoning 成本（$30.87）**、**A 盲审成本构成（$32.29）**、**53 次 >50k 未缓存输入的真实触发源**，且**几乎没有速度/耗时数据**。
   - **把零语义损失的工程优化一并拖入了重型离线盲评**：大量不改变 A 可见证据与判断权的高 ROI 降费/提速项完全不需要等到第三批离线对照。

---

## 2. 源码逐行核查：方案准确处、表述偏差与遗漏漏洞

### 2.1 方案准确成立的判断

| 方案条目 | 源码实证（`plugins/ab-mode/server.ts`） | 结论 |
|---|---|---|
| 第一批 #1 计划串用 | `3730–3738`、`3747–3755`、`3848–3853`、`3903–3922`：`planPath` 直接替换，`allowedFiles`/`verifyCommands` 仅非空覆盖，解析失败与合法空节都返回 `[]`（`lib.ts:1154–1211`） | **成立** |
| 第一批 #2 派发与结果混用 | `3995–4000` 在 `subagent` 工具 `execute.after`（后台启动返回即 `completed`）就递增 `freshReviewsThisRound`；`2431–2437` 据此报 `YES`；`4246–4257` 据此抑制自反思；全程无 verdict/版本证据字段 | **成立** |
| 第一批 #3 验证摘要误导 | `2377–2402` 首行仅看最后一条验证命令 `lastVerifyStatus`（`4211–4221` 每次覆盖），任意 lint 成功可覆盖前置测试失败；`audit.seq` 按完成顺序递增（`4134`），未绑定启动时编辑版本 | **成立** |
| 第二批 `session.context` 重复查 | `2237–2272` 先 `await ctx.session.context` 再读 `contextWatermarkLevel`，达最高档（level=2）仍每 6 次工具/每次交付审计继续查，且无并发 in-flight 共享 | **成立** |
| 第二批 `ab-mode-state` 无去重 | `2475–2509` `syncSessionInstruction` 每次无条件 `entry.put`；对照 `plugins/focus-recap/server.ts:393–396, 756–785` 已有序列化指纹去重（成功才记指纹） | **成立** |

### 2.2 方案表述需要修正之处

1. **行号指向**：`server.ts:3737`、`3941`、`4273` 是注释而非实现；真正负责写入 `ab-mode-state` 的是 `syncSessionInstruction`（`2475–2509`）。
2. **「轮次不进 system 或 settings」不准确**：`roundsUsed` 确实不进，但 **`maxRounds` 就在 `ab-mode-state` entry 里（`server.ts:2497`）**。用户每次说「继续 / 再加 N 轮」或调用 `ab_update_config({ addRounds })` / `updateSessionRounds` 时都会改 `maxRounds` 并重写前缀。
3. **`ctx.agent.reload()` 触发范围过大**：`agentDefinitionKey`（`server.ts:1390`）包含 `[effort, modelA, modelB, planReviewModel, language, primarySkills]`，修改 `effort` 也会触发全量 `ctx.agent.reload()`，导致 `core/agent` 指令重算并破坏缓存。

### 2.3 方案遗漏的同类漏洞（建议并入第一批/第二批一并修复）

1. **运行中 Coder 的 audit 不随计划编辑更新**：`3848–3853` 仅更新父 `state`，正在跑的 coder 仍沿用旧 `allowedFiles`/`planVerifyCommands`。
2. **换计划/复用 Coder 未清空旧验证态**：`planVerifyObserved`、`lastVerifyStatus`、`lastVerifySeq`、`verifyCommands` 只在成功 edit 时清空（`4156`）；换计划后若命令文本相同或尚未编辑，可能直接显示旧 `PASSED`。
3. **`parseAllowedFilesFromPlanContent` 跳过代码块**：`lib.ts:1171` 跳过 `inFence`，若计划把 Allowed Files 写在代码块内会被解析为 `[]`，触发旧白名单残留或 `strictScope` 失效（`3450`）。
4. **多计划路径取首项**：`extractPlanPathFromText`（`lib.ts:1269`）在 prompt 同时提及旧计划与新计划时固定取第一个命中，可能绑错计划。
5. **并行 `coder-review` 可绕过次数上限**：权限检查（`3389`）读的是已提交派发的计数，同一轮并行发起多个 `coder-review` 在 `execute.after` 递增前均可通过检查。
6. **高频隐形 RPC 与状态未重置**：
   - `collectUndeliveredAudits`（`3783–3786`）在**每次 root 工具完成**都 await 扫描 running 子会话并调 `ctx.session.get`（比每 6 次的 `session.context` 频率高 6 倍）；
   - `ROOT_META_TTL_MS = 15_000`（`1500`）使 root 会话每 15 秒重复 `session.get`；
   - `session.agent.selected`（`4315–4317`）每次都无条件 `switchModel` + `syncSessionInstruction`；
   - `/ab` 同会话切换新任务（`4777–4778`）或 compaction 后，不重置 `contextWatermarkLevel`、`primaryToolCallCount`、`primaryExploreState`、`hugeReadNudged`。

---

## 3. 72 小时数据深挖：真正的费用大头与速度瓶颈

### 3.1 费用真实结构（合计 $174.26）

#### A 主会话（architect + investigator）：$126.59（占总费用 72.6%）

| 构成 | Tokens | 单价/M | 费用 USD | 占比 |
|---|---:|---:|---:|---:|
| 未缓存 input | 17.71M | $3.00 | **$53.12** | 42.0% |
| cache.read | 284.04M | $0.15 | **$42.61** | 33.7% |
| output | 1.321M | $15.00 | **$19.81** | 15.6% |
| reasoning | 0.737M | $15.00 | **$11.06** | 8.7% |

#### A 两类独立审查：$32.29（占总费用 18.5%）

| 角色 | 会话数 | 调用数 | 平均步数 | 单会话均价 (p50/max) | 总费用 | 耗时 avg / p90 |
|---|---:|---:|---:|---|---:|---:|
| `plan-review-arch` | 20 | 178 | 8.9 | $0.76 ($0.71 / $1.64) | **$15.25** | 3.3m / 4.5m |
| `architect-review` | 24 | 199 | 8.3 | $0.71 ($0.67 / $1.37) | **$17.04** | 3.0m / 4.2m |

> 审查费用中，未缓存输入 **$19.31** + reasoning **$7.01** 占了 **81.5%**；原因是盲审冷启动后平均要走 **8–9 步串行探索**才产出结论。

#### 53 次 >50k 未缓存输入的真实元凶（合计 9.31M / $29.22）

| 触发原因 | 次数 | 未缓存输入 | 费用 USD |
|---|---:|---:|---:|
| **`core/*` 系统前缀变更**（`core/agent` 14、`core/codemode` 15、`date/env` 7） | **26** | 5.05M | **$15.64** |
| B 子代理完成（无指令变更；含 `ses_d7ddf28f8ffe` 3 次 410k 缓存截断 $3.75） | 7 | 1.66M | $5.03 |
| 仅 `api/focus-anchor` / `api/ab-mode-state` delta | 7 | 1.08M | $3.41 |
| 短间隔纯工具续跑 / 其他 synthetic / 长空闲 | 13 | 1.47M | $4.96 |

- **关键证伪**：**「等 B coder 超过 5 分钟导致 Gemini 缓存大面积过期」并不成立**。122 次耗时 >5 分钟的 coder 返回后，下一次 A 调用 `cache.read=0` 仅 5 次（扣除指令变更后纯长等待仅 **3 次 / $1.48**），117 次正常命中缓存（均值 242k），甚至等待 >60 分钟的 24 次也有 23 次命中。
- **对比插件写入影响**：全窗口 `api/focus-anchor` 更新 72 次引发 **8 次** `cr=0`，而 `api/ab-mode-state` 更新 27 次仅引发 **2 次** `cr=0`（$0.52）。
- **大工具结果极端放大点**：A 主会话 121 个 >20k 结果共 6.43M 字符，其中：
  - `read`（31 个 / 3.35M）：单会话 `ses_d86b03de3ffe` 连续 `read` 8 张 `.jpg` 就占 **2.6M**（全部 `read` 字符的 42%！）；
  - `shell`（39 个 / 1.40M）：大输出 `ps/git diff`/日志解析；
  - `execute`（30 个 / 1.15M）：未过滤原始 JSON 的 Code Mode 聚合返回（**当前插件没有任何提醒**）。

### 3.2 速度与端到端耗时瓶颈（原方案缺失维度）

| 瓶颈层级 | 实测指标 | 占比 / 特征 |
|---|---|---|
| **1. `coder` 子代理（头号墙钟瓶颈）** | 79 会话 avg **26.3m**（p50 7.6m / p90 **48.8m**），avg **35 步**（p90 77 / max 213） | 24 会话 >15m、13 会话 >30m；单次调用 >300s 达 **58 次**（max 2409s）；模型推理 17.1m + 构建/工具 ~9.2m |
| **2. A 主会话单步与串行** | 单次调用 avg **35.2s**（p50 19.3s / p90 60.9s，TTFT p50 14.2s）；单工具串行 **487/985 (49.4%)** | 串行中 `shell` (187) + `execute` (88) 占 **56.5%**（集中在排查/MCP 查询会话）；`read` 大多已并行 |
| **3. 盲审与探索冷启动** | `plan-review-arch` avg **3.3m**（p90 4.5m）；`architect-review` **3.0m**（p90 4.2m）；B `explore` avg 16.9 步 / 2.5m | B 侧盲审仅 1.4–1.5m，等待长板完全在 A 侧盲审的 8–9 步冷启动 |

---

## 4. 建议修订后的高 ROI 优化路线图（不降准确度）

### 阶段 1：正确性修复 + 确定性零风险降费/减阻（直接落地，单测 + 回放验证）

1. **原方案第一批 + 补齐 2.3 节 6 个漏洞**（守住验收与范围守卫准确度）。
2. **前缀抖动止血（直击 $19.05 缓存失血）**：
   - 将 `maxRounds` 移出 `ab-mode-state`（与 `roundsUsed` 一致，仅随派发/prompt 尾部传达）；
   - `syncSessionInstruction` 增加 `focus-recap` 同款指纹去重；`session.agent.selected` 比较当前值避免无条件 `switchModel`/`entry.put`；
   - `agentDefinitionKey` 移除 `effort`（避免切换档位触发全量 `ctx.agent.reload()` 改写 `core/agent`）；
   - 同步收紧 `focus-recap` 的 `focus-anchor` 写入频率（仅在主题/约束实质变更时更新，减少 72 次高频改写）。
3. **阻断无意义大噪声灌入主上下文（零代码信息损失）**：
   - `read` 遇到大体积图片/二进制/生成文件（`.jpg/.png/.pdf`/lockfile）时给出前置或即时提醒，避免 2.6M 级二进制膨胀；
   - 为 `execute`（Code Mode）补齐 ≥20k 结果尾部提示（提醒在脚本内做字段裁剪/聚合，返回结构化摘要而非全量原始 JSON）；
   - 增加**缓存截断异常监测**（输入 >300k 且 `cache.read < input * 0.1` 时尾部强告警，避免单步 20x 暴涨）。
4. **消除高频插件 RPC 阻塞**：
   - 原方案 `session.context` 最高档短路 + in-flight 共享 + 新任务/compaction 重置；
   - `collectUndeliveredAudits` 改为优先消费事件维护的 `liveStates`，避免 root 每次工具返回都 `await session.get`；放宽 `ROOT_META_TTL_MS` 并由事件刷新 agent。

### 阶段 2：零信息裁剪的高 ROI 提速与降费（轻量对照验证即可上线）

1. **A 侧盲审「冷启动预装导航包」（目标：盲审费用 −35%~45% / 速度 +35%~40%，72h 省 ~$11–$14）**：
   - 不削减盲审权限、不截断任何源码读取；派发 `architect-review` / `plan-review-arch` 时，在初始 prompt 预装 `git diff --stat` + 变更文件列表 + 计划路径 + 客观验证摘要，并引导第一轮并行批量 `read` 目标切片，将盲审从 8.5 步冷启动压到 4–5 步。
2. **直击 Coder 26.3 分钟头号墙钟瓶颈**：
   - 强化 ≥3 独立文件任务的并行多 Coder 拆分（严格文件互不重叠），缩短墙钟 30–50% 且减小单 coder 上下文；
   - 计划 Section 7 明确区分**迭代期快速增量验证**与**收尾全量构建/回归**，避免 coder 每小改一次就跑数分钟全量构建；
   - 记录 coder 单次调用 >60s 耗时分类（本地只读聚合），定位 58 次 >300s 卡顿是构建阻塞还是模型长尾；
   - 复用同任务 coder 增加上下文上限门禁（如 <100k 才复用），防止大上下文退化。
3. **Architect/Investigator 系统提示词无损去重**（当前 ~20k 字符，消除跨节重复规则，压减 20–30% 静态前缀，不删约束）。
4. **排查类会话并行化轻提示**：仅当 A 主会话连续 2 轮单发只读 `shell`/`execute` 时尾部轻提示合并并行或用 `Promise.allSettled`，不改任何工具权限。

### 阶段 3：真正改变决策边界的试验（保留原方案第三批严谨离线盲评）

- 仅对**会改变模型可见证据或审查触发边界**的改动（如调整盲审触发阈值、变更默认 `effort`、改动探索返回协议）保留原方案第三批的「冻结计划 + 双盲必达条件评审 + 收益复核」流程；避免让前两阶段的确定性工程收益被重型评测无限延期。
