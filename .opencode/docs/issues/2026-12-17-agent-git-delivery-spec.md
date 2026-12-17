# 全局 Agent 工程交付与 Git 规范草案

## 1. 背景与目标

- 面向所有 Agent（OpenCode 普通模式、`ab-mode`、子代理等）提供一份**极简、高遵循率**的全局工作习惯规范，写入 `~/.config/opencode/AGENTS.md`。
- 核心痛点：
  1. 代码改完后 Agent 忘记 `commit` / `push`，导致改动丢失。
  2. 多项目、多 Session 并发时，Session 关闭后遗漏将个人项目分支 `merge` 回默认分支，或公司项目漏建 PR。
  3. 方案/问题分析文档未默认导出并纳入版本控制。
  4. 需要与 `~/.config/opencode/AGENTS.md` 现有规则（发版禁令、个人/公司仓库路径划分、PR/Slack/Linear 规则）无缝衔接、不互相冲突。

## 2. 与现有全局规则的衔接与冲突点

- **合并旧条目**：`~/.config/opencode/AGENTS.md:16` 已有「改动随做随 commit，不要攒未提交状态」，可直接合并升级为独立小节，避免重复占 token。
- **划清「代码保全」与「发版」边界**：`AGENTS.md:20` 原文写「默认动作只到『改完代码 + 编译通过 + 验证 + commit』为止」，会与「默认 push / merge / 建 PR」产生冲突；需明确：`commit / push / 个人项目 merge 回 default / 公司项目建 PR` 属于代码保全，默认执行；`tag / release 构建 / publish 脚本 / 发更新通知` 才属于发版，仍须当次明确指令。
- **统一个人 vs 公司仓库划分**：沿用 `AGENTS.md:40` 与 `~/.config/opencode/plugins/linear-task-on-push.ts:52-55` 的路径规则——`~/code/` 与 `~/Desktop/self/code/` 为个人项目，其余（如 `~/Desktop/code/`）为公司项目。
- **与 `ab-mode` 协同**：`ab-mode` 中 Model A（Architect / Investigator）被插件禁止执行 git 写命令；验收 PASS 收尾时的 `commit / push / merge / pr` 需由 Architect 明确派发给 `coder` 完成（或后续在插件层支持收尾步骤约束）。

## 3. 建议补充的关键习惯（多 Session 并发防坑）

1. **同仓库并发隔离（Worktree 优先）**：同一仓库多 Session 并行时，原地 `git checkout -b` 会互相冲掉工作区；若检测到工作区存在无关未提交改动或并发任务，优先用 `git worktree` 隔离；严禁 `git reset --hard` / `git checkout -- .` / `git clean -fd` 覆盖或清理陌生改动。
2. **明确「隐式验收即合流」**：
   - 可自动验证（构建 + 相关测试全通过且无待确认项）的独立任务，或用户给出正向确认（“可以/好了/继续下一个”），除非用户明说“留在分支/暂不合并”，否则立即收尾合流：个人项目 `merge` 回默认分支并 `push`（清理已合分支/worktree），公司项目 `push` 并建 PR。
   - 仍需人工/真机验收的改动：先 `commit + push` 保底，并在回复末尾显式标出「待验收后合回默认分支」。
3. **强制 1 行「Git 落点回执」**：每次涉及代码或文档改动的回复末尾，固定输出 1 行当前 Git 落地状态（分支、是否已 commit/push/merge 或 PR 链接），既倒逼 Agent 收尾自检，也方便多 Tab 切换时一眼确认。
4. **原子提交 & 最小改动风格**：只改任务相关代码，不顺手格式化无关文件（降低多 Session 合并冲突）；每完成一个可编译并通过相关验证的独立单元即 commit；临时脚本/日志放 `/tmp`，不入库。
5. **文档默认落盘并随代码入库**：方案、架构分析、问题/崩溃排查结论默认写入项目内 `.opencode/docs/`（`plans/` / `issues/`）并随分支一起 `commit + push`（注意确认未被 `.gitignore` 误忽略）；跨会话经验结论写入 `~/.config/opencode/memory/` 并 push。

## 4. 可直接写入 `~/.config/opencode/AGENTS.md` 的精简版草案

```markdown
## 工程交付与 Git 规范（所有 Agent 必守）

- **分支与并发隔离**：新建需求或修复 bug 先建独立分支（`feat/...`、`fix/...`），不直接在默认分支堆未验收大改动；**同仓库多 Session 并发或工作区已有他人/其他会话未提交改动时，优先用 `git worktree` 隔离**，严禁覆写或 `reset --hard`/`clean` 清理陌生改动。
- **小步原子 Commit + 及时 Push**：每完成一个独立功能/可编译且验证通过的单元就立即 `commit`（只含本任务改动，不混无关格式化，临时脚本放 `/tmp`）；每次里程碑或收尾都 `git push` 到远端，不留未提交/未推送状态（遵守仓库前置构建/lint 规则）。
- **默认收尾合流（防多 Session 遗忘丢代码）**：除非用户明确说「先别合并 / 留在分支」，否则验证通过（测试与构建全绿，或用户正向确认/切下一个任务）即主动闭环：
  - **个人项目**（`~/code/`、`~/Desktop/self/code/`）：自动 `merge` 回默认分支并 `push`，顺手删已合并分支/worktree。
  - **公司项目**（其余仓库）：`push` 后直接建 PR（自动带默认 reviewer 并按通知/Linear 规则收尾）。
  - 若仍待人工/真机验收：先 `commit + push` 保底，回复末尾显式标注待合并分支。
- **文档默认保留入库**：方案、架构设计、问题/崩溃排查结论默认保存到项目内 `.opencode/docs/`（`plans/`、`issues/`）并随代码 `commit + push`（确认未被 `.gitignore` 忽略）；跨会话复用经验按记忆库规则提交并 push。
- **收尾 1 行 Git 回执**：凡改过代码或文档，回复末尾必须附 1 行真实状态（跑 `git status -sb` 核实），例如：`Git: feat/xxx → 已合并 main 并 push (abc1234)` 或 `Git: feat/xxx 已 push，待验收后合回 main`。
```

配套微调 `AGENTS.md`「发版 / 发布」第 1 条末尾一句：
- 将 `默认动作只到「改完代码 + 编译通过 + 验证 + commit」为止。`
- 改为 `「commit / push / 个人项目 merge 回默认分支 / 公司项目建 PR」属于代码保全可默认执行；打 tag、发 release 包、跑发布脚本或发更新通知才算发版，仍须当次明确指令。`

## 5. 进阶硬兜底建议（可选，解决 Prompt 遗忘长尾）

- Prompt 规范能覆盖约 85%~90% 场景；若想在多 Session 并发下做到接近 100% 不遗漏，后续可在 `focus-recap` 底部状态卡片追加 1 段 **Git 安全指示灯**（`分支名 · dirty 数 · unpushed 数 · 未合并提示`），每次 `session.idle` 自动检测并标黄/标红，彻底摆脱纯靠模型记忆。
