# Execution Plan: A/B Mode Phase 2 — Blind-Review Preload Pack, Coder Latency Attribution & Reuse Gate, Lossless Prompt Dedup & Serial-Batch Tip

## 1. Context, Goals, Key Decisions & Non-Goals

- **Context**: Phase 1 (`f10538b`) landed acceptance-evidence correctness fixes, prefix cache stabilization, noisy-output/truncation guards, and RPC deblocking. From the 72-hour empirical audit (`.opencode/docs/issues/2026-12-18-ab-efficiency-plan-review.md`):
  1. Model A blind reviews (`plan-review-arch` 20 runs / $15.25 / avg 8.9 turns / 3.3m; `architect-review` 24 runs / $17.04 / avg 8.3 turns / 3.0m) cost **$32.29 (18.5% of total spend)** largely because cold-start reviewers spend 2–4 serial turns running `git status`, `git diff --stat`, and probing file existence before reading targets.
  2. `coder` is the #1 wall-clock bottleneck (79 sessions, avg **26.3m** / p90 **48.8m**, 58 individual calls >300s), yet `formatAuditSummary` does not separate tool wall-time vs model/wait time or flag slow tools (≥60s) or heavy-context coder reuse.
  3. Primary Architect (`20,412` chars) and Investigator (`19,822` chars) system prompts contain ~1.3k–1.8k chars of cross-section duplication (and Investigator inherits Architect-specific 4-section plan text in `buildEffortGuidance`).
  4. 487/985 primary tool turns are single-tool serial turns, with `shell` (187) + `execute` (88) making up 56.5% (concentrated in diagnostic/query sessions).
- **Goals**:
  1. **Zero-Truncation Blind-Review Preload Pack**: Automatically append a bounded, read-only navigation index (`[ab-mode Preloaded Review Context]`) in `execute.before` when dispatching `architect-review`, `coder-review`, `plan-review-arch`, or `plan-review-impl` — preserving 100% of full source-read and diff permissions while letting reviewers batch parallel reads in Turn 1.
  2. **Coder Wall-Clock Visibility, Reuse Context Gate & Section 7 Tiering**: Track per-tool wall duration and Top-3 slow tools (≥60s) in `CoderAudit` + `formatAuditSummary` (without altering existing regex-locked audit lines); add a non-blocking heavy-context reuse note when reusing a heavily loaded coder session; guide Section 7 plans to separate Fast Incremental Check vs Full Gate Check (keeping all final gate commands mandatory).
  3. **Lossless Architect / Investigator Prompt Deduplication**: Parameterize `buildEffortGuidance(role)` and deduplicate repeated threshold/docs/supplement prose across `server.ts:843-1053` (~7–9% reduction) with 0 dropped rules/thresholds/tokens, guarded by a new prompt-contract regression test.
  4. **Primary Consecutive Single `shell`/`execute` Parallelization Tip**: Add an independent, zero-prefix-mutation one-shot trailing tip when Model A runs consecutive single-tool read-only `shell`/`execute` turns (explicitly preserving dependent serial chains), without colliding with `primaryExploreState`, `primaryToolCallCount`, or other same-turn nudges.
- **Key Decisions**:
  - **Zero accuracy loss / zero information truncation**: Reviewers keep identical read-only permissions and full file/diff access; preload is purely additive navigation with safe line caps (40 status / 60 diff-stat lines) and 2s timeout fallback. Coder reuse gate is advisory only (never denies reuse).
  - **Preserve existing test contracts**: Keep every regex-asserted line in `formatAuditSummary` and the exact `primaryToolCallCount` cadence untouched (`tests/ab-mode.hooks.test.ts`).
  - **Testability of git preload**: Accept an optional or mockable/local `git` execution path cleanly (using real `execFileAsync("git", ...)` in production; in `tests/ab-mode.hooks.test.ts`, running against a real initialized temp git repo tests real `git status --short` + `git diff --stat` end-to-end with zero mocks!).
- **Estimated Effective Diff**: ~280–360 lines across `plugins/ab-mode/lib.ts`, `plugins/ab-mode/server.ts`, `tests/ab-mode.lib.test.ts`, and `tests/ab-mode.hooks.test.ts`.
- **Non-Goals / Do NOT Touch**:
  - Do NOT modify `plugins/focus-recap/*`, `plugins/ab-mode/rpc.ts`, `plugins/ab-mode/tui.tsx`, `package.json`, or unrelated `.opencode/docs/*`.
  - Do NOT change Model A/B/C routing, blind-review trigger thresholds, or `effort` presets (those belong to Phase 3 offline evaluation).

## 2. Design, Contracts & Reference Patterns

- **Reference Patterns**:
  - `plugins/ab-mode/lib.ts` (pure helpers, bilingual nudges, snapshot/audit formatters)
  - `plugins/ab-mode/server.ts:843-1180` (prompt builders), `2652-2765` (`formatAuditSummary`), `4060-4136` (`execute.before` reviewer/coder dispatch), `4168-4277` (`execute.after` primary nudges), `5132-5157` (`pruneStaleLiveStates`), `5409-5422` (`/ab` reset)
  - `tests/ab-mode.hooks.test.ts` (real `server.ts` hook replay harness)

### 2.1 Blind-Review Preload Pack (`plugins/ab-mode/lib.ts` & `server.ts`)
- Export in `plugins/ab-mode/lib.ts`:
  ```ts
  export const PRELOADED_REVIEW_MARKER = "[ab-mode Preloaded Review Context]"
  export interface CodeReviewPreloadInput {
    gitStatusShort: string
    gitDiffStat: string
    planPath?: string
    editedFiles?: string[]
    verifySummaryLine?: string
    maxStatusLines?: number // default 40
    maxDiffLines?: number   // default 60
  }
  export function buildCodeReviewPreloadBlock(input: CodeReviewPreloadInput): string
  export interface PlanReviewPreloadInput {
    planPath: string
    snapshot: PlanSnapshot
    fileExistence: Array<{ path: string; exists: boolean }>
  }
  export function buildPlanReviewPreloadBlock(input: PlanReviewPreloadInput): string
  ```
  - `buildCodeReviewPreloadBlock`: returns `""` if all fields are empty. Truncates `gitStatusShort` to `maxStatusLines` (default 40) and `gitDiffStat` to `maxDiffLines` (default 60) with `... (+N more lines)` marker. Includes `planPath`, up to 25 `editedFiles`, `verifySummaryLine`, and a 1-line Turn-1 parallel read guidance explicitly stating full source-read and diff access is unchanged.
  - `buildPlanReviewPreloadBlock`: summarizes `planPath`, `snapshot.parseStatus`, `Allowed Files (N)` with `[exists]`/`[new]` tags (up to 30 entries), `Verification Commands (M)` (up to 12), and a 1-line Turn-1 parallel read guidance.
- In `plugins/ab-mode/server.ts`:
  - Helper `readGitReviewPreload(cwd: string): Promise<{ gitStatusShort: string; gitDiffStat: string }>`: runs `execFileAsync("git", ["status", "--short"], { cwd, timeout: 2000, encoding: "utf8", maxBuffer: 512 * 1024 })` and `execFileAsync("git", ["diff", "--stat"], { cwd, timeout: 2000, encoding: "utf8", maxBuffer: 512 * 1024 })` in parallel via `Promise.allSettled`, extracting stdout with `extractExecFileStdout` and returning `""` on any error/timeout.
  - In `execute.before` (`READ_ONLY_REVIEW_AGENTS.has(targetAgent)` at `server.ts:4060-4080`, where the session metadata variable is `meta`):
    - **Order**: Delete `event.input.sessionID` first; then build & append preload to `event.input.prompt` (idempotent: skip if `!prompt` or `prompt.includes(PRELOADED_REVIEW_MARKER)`) **BEFORE** the `if (event.input.model) return` early exit so explicit-model review dispatches also get the preload!
    - For `architect-review` / `coder-review`: resolve target coder audit (`coder-review` -> `coderAudits.get(sessionID)`, `architect-review` -> `latestCoderByParent.get(meta.rootSessionID)` -> `coderAudits.get(...)`); call `readGitReviewPreload(ctx.location.directory)`; compute optional `verifySummaryLine` via `summarizeVerificationState(...)`; append `buildCodeReviewPreloadBlock(...)` when non-empty.
    - For `plan-review-arch` / `plan-review-impl`: load `state` via `await getSessionState(sessionID)` when needed (before `if (event.input.model) return`); resolve plan path from `extractPlanPathFromText(prompt, ctx.location.directory) ?? state.planPath`; if present, use `const statPath = statPathForWorkdir(ctx.location.directory)` and call `readPlanSnapshot(planPath, statPath)`; for concrete (non-glob, excluding `*`, `?`, `[`) `allowedFiles` up to 30 entries, check existence via `statPath(p) !== undefined` (which resolves relative paths against `ctx.location.directory`, never `process.cwd()`); append `buildPlanReviewPreloadBlock(...)`.

### 2.2 Coder Slow-Tool Wall-Time Attribution, Reuse Context Gate & Section 7 Tiering (`lib.ts` & `server.ts`)
- Export in `plugins/ab-mode/lib.ts`:
  ```ts
  export const SLOW_TOOL_THRESHOLD_MS = 60_000
  export interface SlowToolRecord {
    tool: string
    label: string
    durationMs: number
  }
  export function recordSlowToolRun(
    existing: readonly SlowToolRecord[],
    entry: SlowToolRecord,
    limit?: number, // default 3
    thresholdMs?: number, // default SLOW_TOOL_THRESHOLD_MS
  ): SlowToolRecord[]
  export function formatSlowToolsAuditLine(input: {
    elapsedMs: number
    totalToolWallMs: number
    slowTools: readonly SlowToolRecord[]
  }): string | undefined
  export function buildCoderReuseHeavyContextNote(input: {
    language: "zh" | "en"
    turns: number
    toolCalls: number
    totalTokens?: number
  }): string
  ```
  - `formatSlowToolsAuditLine`: returns `undefined` when `totalToolWallMs < 30_000 && slowTools.length === 0`; otherwise returns `- Tool wall-time breakdown: tools <dur> / model+wait <dur>` (using deduplicated wall-clock `totalToolWallMs`, clamped against `elapsedMs`) + `; slow (>=60s): <label> (<dur>), ...` when `slowTools.length > 0`.
- In `plugins/ab-mode/server.ts`:
  - Shared helper `toolTimerKey(toolName: string, input: any): string` used identically by BOTH `execute.before` and `execute.after` (`shell`/`bash` -> normalized command slice; other tools -> `input?.path ?? input?.filePath ?? input?.file ?? input?.agent ?? ""`).
  - Add fields to `CoderAudit`:
    - `totalToolWallMs: number` (init `0`) — deduplicated wall time computed via active-concurrency intervals (`activeToolCount` `0 -> 1` sets `activeToolIntervalStart = now`; `1 -> 0` adds `Math.max(0, now - activeToolIntervalStart)` to `totalToolWallMs` and clears `activeToolIntervalStart`), so parallel 3–6 tool batches NEVER double-count wall time or zero out `model+wait`.
    - `activeToolCount: number` (init `0`) & `activeToolIntervalStart: number` (init `0`)
    - `slowTools: SlowToolRecord[]` (init `[]`)
    - `activeToolStartedAt: Map<string, number[]>` (init `new Map()`, FIFO per `toolTimerKey` capped at 16; cleared along with `activeToolCount = 0`, `activeToolIntervalStart = 0` on coder reuse reset at `server.ts:4127-4135`).
  - In `execute.before` for `meta.agent === CODER_AGENT_ID`: push `Date.now()` into `audit.activeToolStartedAt` via `toolTimerKey(toolName, event?.input)` and increment `audit.activeToolCount` (`0 -> 1` starts `activeToolIntervalStart`).
  - In `execute.after`: settle coder tool timing **BEFORE** ALL early returns (including `subagent(coder-review)` at `server.ts:4481`, `read` at `4621-4625`, `edit/write` at `4627-4667`, and `toolFailed` paths!) via a single helper `settleCoderToolTiming(sessionID, toolName, input)` called right at the start of tracked coder post-processing: pops matching start timestamp, computes single-tool `durationMs = Math.max(0, now - startedAt)` for `recordSlowToolRun(...)`, and decrements `activeToolCount` (`1 -> 0` folds interval into `totalToolWallMs`).
  - In `formatAuditSummary`: append `formatSlowToolsAuditLine({ elapsedMs, totalToolWallMs: audit.totalToolWallMs, slowTools: audit.slowTools })` right after `- Execution telemetry: ...` when defined. Keep ALL existing regex-asserted lines (`Post-edit build/test/lint run:`, `Plan Section 7`, `Extra verification`, `Stale verification`, `blind-review run:`) byte-for-byte unchanged!
  - Heavy-context reuse check in `execute.before` (when `targetAgent === CODER_AGENT_ID` and `targetChildID` exists in `coderAudits`):
    - Store transient advisory note per dispatch via `reuseHeavyNoticeByInput = new WeakMap<object, string>()` (plus optional `reuseHeavyNoticeByCallID = new Map<string, string>()` capped at 500) — NEVER attach transiently to persistent `audit` so denied/failed dispatches can never leak stale notices to future rounds!
    - Only check when `existingAudit.turns.size >= 25 || existingAudit.toolCalls >= 60` (0 overhead for normal fresh/small coders).
    - If `existingAudit.turns.size >= 35 || existingAudit.toolCalls >= 90`: store `buildCoderReuseHeavyContextNote(...)` directly (0 RPC).
    - Else query `ctx.session.context({ sessionID: targetChildID })` in `try/catch` to read latest assistant `input + cache.read`; if `>= 120_000`, store `buildCoderReuseHeavyContextNote(...)`.
    - In `execute.after`: consume & delete from `reuseHeavyNoticeByInput` / `reuseHeavyNoticeByCallID` on BOTH `event.status !== "completed"` early return (`server.ts:4313-4329`) and completed coder dispatch (`server.ts:4410-4414`, where if present it is appended to `note`).
  - Update `buildArchitectInstructions` (Section 7 line) and `buildCoderInstructions` (1 concise clause) to note that when full builds/tests take >60s, Section 7 may distinguish **Fast Incremental Check** (used during iteration) from **Full Gate Check** (mandatory once before completion).

### 2.3 Lossless Prompt Deduplication (`plugins/ab-mode/server.ts`)
- Scope: `server.ts:843-1053` (`buildEffortGuidance`, `buildReviewModeGuidance`, `buildPlanReviewGuidance`, `buildDocsPersistenceSection`, `buildShellRuleSection`, `buildArchitectInstructions`, `buildInvestigatorInstructions`).
- Rules:
  1. Parameterize `buildEffortGuidance(role: "architect" | "investigator")`:
     - For `"architect"`: keep `<100 effective lines` compact 4-section vs full 8-section sizing, auto-escalation 3 hard triggers (`≥300 lines` / `≥8 files` / `≥3 subsystems`, critical boundaries, `Hypothesis`), and reference Phase 1 Step 4 (`buildPlanReviewGuidance`) & Phase 3 (`buildReviewModeGuidance`) instead of repeating their full prose verbatim.
     - For `"investigator"`: omit Architect's 4-section compact plan wording (Investigator uses the 8-section forensics template), retain auto-escalation hard triggers (`≥300 lines` / `≥8 files` / `≥3 subsystems`, critical boundaries, `Hypothesis`), and reference Investigator's own Phase 1 Step 5 (which keeps `[REVIEW_MODE: ROOT_CAUSE_FORENSICS]` & `Hypothesis` rules) & Phase 3 (`buildReviewModeGuidance`).
  2. Deduplicate repeated `.opencode/docs/` paths, `NEVER re-write`, and `## Post-Review Supplement & Final Outcome` instructions across `buildDocsPersistenceSection` vs Phase 1 / Phase 3 / Phase 4 (keep full definition once in `buildDocsPersistenceSection`, concise action reference in Phase 3/4).
  3. Update `buildShellRuleSection` line 886 wording from outdated `"escalates such shell commands to an explicit user confirmation"` to accurately state `"hard-denies such shell commands"` (matching `server.ts:3954-3970`), keeping every allowed path (`/tmp`, `${DOCS_REL_DIR}/`, `${PLAN_DIR}/`, `.opencode/plans/`) and prohibition intact.
  4. **Hard Preservation Contract (Shared vs Role-Specific)**:
     - **Shared (both Architect & Investigator)**: all agent IDs (`coder`, `explore`, `coder-review`, `architect-review`, `plan-review-arch`, `plan-review-impl`), `ab-mode-state` field names, `ab_update_config` / `ab_inspect_subagent` / `ab_interrupt_subagent`, `## Post-Review Supplement & Final Outcome`, `Allowed Files`, `Verification Commands`, `[ab-mode WATCHDOG]`, `[ab-mode Objective Coder Audit`, `[ab-mode] Coder Round N/M dispatched`, `Remaining optional rounds`, `"继续"` / `"再加 N 轮"`, `git status -sb`, and shared thresholds (`150`, `300`, `8`, `6`, `30`, `20`).
     - **Architect-specific**: `100` / `Compact 4-Section`, `Full 8-Section`.
     - **Investigator-specific**: `[REVIEW_MODE: ROOT_CAUSE_FORENSICS]`, `Root-Cause Confidence`, `Hypothesis`, `Reproduction & Verification Commands`.
     - **Reviewer/Coder prompts**: `Verdict`, `PASS`, `CHANGES_REQUESTED`, `CLEAN`, `FIX_NEEDED`, `[ab-mode STEP BUDGET]`, `[ab-mode STAGE A SELF-REFLECTION]`.
  5. Target net reduction: **≥ 1,200 chars** on both `buildArchitectInstructions("zh")` (`<= 19,200`) and `buildInvestigatorInstructions("zh")` (`<= 18,600`) vs current baselines (`20,412` / `19,822`), enforced by a new regression test in `tests/ab-mode.hooks.test.ts` (extending the harness's `agent.transform` stub to capture registered `agent.instructions`)!

### 2.4 Consecutive Single `shell`/`execute` Parallelization Tip (`lib.ts` & `server.ts`)
- Export in `plugins/ab-mode/lib.ts`:
  - `buildSerialBatchTip(language: "zh" | "en"): string`: concise 1-line trailing tip (`[ab-mode PARALLEL TIP]`) noting independent read-only `shell` calls can be batched in parallel and `execute` scripts can combine independent calls via `Promise.allSettled`, while explicitly keeping dependent serial steps unchanged.
- In `plugins/ab-mode/server.ts`:
  - Add independent map `primarySerialBatchState = new Map<string, { currentMsgID: string; startedCount: number; completedCount: number; currentMsgCandidate: boolean; consecutiveSingleTurns: number; nudged: boolean }>()` (strictly separate from `primaryExploreState` and `primaryToolCallCount`).
  - In `execute.before` (for primary AB agent with non-empty `msgID = event?.messageID ?? event?.context?.messageID`): track `startedCount` per `(sessionID, msgID)` — if the host launches 2+ tools in the same turn, `startedCount >= 2` immediately marks that turn as already parallelized so the first completing tool NEVER false-fires the tip!
  - In `execute.after`: thread a local boolean `let oneShotNudgeAppended = false` across `(0.4)` (`explore` tip), `(0.45)` (`noisyRead` / `hugeExecute`), `(0.5)` (`planSelfCheck`), and `(b.4)` (`architectContextNudged`), NEVER changing `primaryToolCallCount` increment order. Run the serial-batch evaluation **AFTER** all four one-shot nudge blocks:
    - Define `isSerialBatchCandidate = toolName === "execute" || ((toolName === "shell" || toolName === "bash") && isReadOnlyExploreShell(String(event?.input?.command ?? "")))`.
    - When `msgID !== st.currentMsgID`: finalize previous turn (`if (st.currentMsgID) { const wasSingle = Math.max(st.startedCount, st.completedCount) === 1; st.consecutiveSingleTurns = wasSingle && st.currentMsgCandidate ? st.consecutiveSingleTurns + 1 : 0 }`), then start the new turn (`currentMsgID = msgID`, `completedCount = 1`, `startedCount = Math.max(st.startedCountFor(msgID), 1)`, `currentMsgCandidate = isSerialBatchCandidate`).
    - When `msgID === st.currentMsgID`: increment `st.completedCount += 1`; if `!isSerialBatchCandidate`, set `st.currentMsgCandidate = false`.
    - Trigger: if `!st.nudged && !oneShotNudgeAppended && Math.max(st.startedCount, st.completedCount) === 1 && st.currentMsgCandidate && st.consecutiveSingleTurns >= 2`, set `st.nudged = true` and append `buildSerialBatchTip(config.language)`.
    - Clear/reset in `pruneStaleLiveStates` (`>500 clear()`), `/ab` same-session reset (`.delete(targetSessionID)`), and plan write / coder dispatch (reset `consecutiveSingleTurns = 0`, `currentMsgID = ""`).

## 3. Allowed Files (File-by-File Change Plan)

- `plugins/ab-mode/lib.ts` — Add `PRELOADED_REVIEW_MARKER`, `buildCodeReviewPreloadBlock`, `buildPlanReviewPreloadBlock`, `SLOW_TOOL_THRESHOLD_MS`, `SlowToolRecord`, `recordSlowToolRun`, `formatSlowToolsAuditLine`, `buildCoderReuseHeavyContextNote`, and `buildSerialBatchTip`.
- `plugins/ab-mode/server.ts` — Add `readGitReviewPreload` & blind-review preload injection in `execute.before`, coder tool wall-time & slow-tool tracking + `formatAuditSummary` breakdown line + heavy-context coder reuse advisory note, lossless prompt deduplication + Section 7 incremental/full tiering, and `primarySerialBatchState` parallelization tip + lifecycle cleanup.
- `tests/ab-mode.lib.test.ts` — Add unit tests for all new `lib.ts` helpers (`buildCodeReviewPreloadBlock` truncation/empty, `buildPlanReviewPreloadBlock`, `recordSlowToolRun` Top-3 sorting/threshold, `formatSlowToolsAuditLine`, `buildCoderReuseHeavyContextNote`, `buildSerialBatchTip`).
- `tests/ab-mode.hooks.test.ts` — Add hook-replay tests covering: (1) `architect-review` / `coder-review` / `plan-review-arch` preload injection (real temp git repo, explicit model preserved, idempotent marker); (2) coder slow-tool wall-time audit line + heavy-context reuse advisory note; (3) prompt-contract regression test verifying all mandatory tokens/thresholds remain present while Architect/Investigator prompt lengths drop by ≥1,200 chars; (4) consecutive single-tool `shell`/`execute` parallel tip firing on 3rd consecutive single turn, resetting on multi-tool turn, and clearing on `/ab` reset.

## 4. Atomic Step-by-Step Implementation Guide

1. **Step 1 — Pure Helpers & Unit Tests (`plugins/ab-mode/lib.ts`, `tests/ab-mode.lib.test.ts`)**
   - Add preload builders (`PRELOADED_REVIEW_MARKER`, `buildCodeReviewPreloadBlock`, `buildPlanReviewPreloadBlock`), slow-tool & reuse helpers (`SLOW_TOOL_THRESHOLD_MS`, `recordSlowToolRun`, `formatSlowToolsAuditLine`, `buildCoderReuseHeavyContextNote`), and `buildSerialBatchTip`.
   - Add unit tests in `tests/ab-mode.lib.test.ts` and run `npm test`.
2. **Step 2 — Server Integration (`plugins/ab-mode/server.ts`)**
   - Wire `readGitReviewPreload` and blind-review preload injection in `execute.before` (`READ_ONLY_REVIEW_AGENTS`, before `if (event.input.model) return`).
   - Wire `CoderAudit` tool timing (`activeToolStartedAt`, `totalToolDurationMs`, `slowTools`), `formatAuditSummary` breakdown line, and heavy-context reuse notice (`execute.before` + `execute.after` dispatch note).
   - Perform lossless prompt deduplication (`buildEffortGuidance(role)`, `buildDocsPersistenceSection`, `buildShellRuleSection`, Phase 1/3/4 references, Section 7 fast-incremental vs full-gate note).
   - Wire `primarySerialBatchState` with non-overlapping nudge guard + cleanup in `pruneStaleLiveStates`, `/ab` reset, plan write, and coder dispatch.
3. **Step 3 — Hook-Level Replay & Prompt-Contract Tests (`tests/ab-mode.hooks.test.ts`)**
   - Add the 4 new hook-replay test groups in `tests/ab-mode.hooks.test.ts` (including a real initialized temp git repo for `git status --short` / `git diff --stat` preload verification and prompt-contract length + token assertions).
   - Run full Section 7 verification commands.

## 5. Edge Cases & Error Handling

- **Non-git workspace or slow git repo**: `readGitReviewPreload` wraps both `git` commands in `Promise.allSettled` with `timeout: 2000` and `maxBuffer: 512KB`; on non-git dir or timeout it degrades silently to `""` without delaying or failing reviewer dispatch.
- **Preload idempotency & explicit model**: Check `prompt.includes(PRELOADED_REVIEW_MARKER)` before appending; run preload injection BEFORE `if (event.input.model) return` so explicit-model reviews still get the preload without overwriting `event.input.model`.
- **Plan review preload file existence**: Never call `fs.existsSync` on glob patterns (`src/**`, `*.ts`) — filter out entries containing `*`, `?`, `[` and cap checks at 30 concrete paths.
- **Active tool timer drift**: Cap `activeToolStartedAt` FIFO queues at 16 entries per key; clear on coder reuse reset; guard against negative durations (`Math.max(0, Date.now() - startedAt)`).
- **No nudge collisions or `primaryToolCallCount` shift**: Never move or alter `primaryToolCallCount` increment; suppress `buildSerialBatchTip` on a tool call if another one-shot nudge already appended on that same call, while keeping `st.nudged = false` so it can fire on the next eligible turn.
- **Prompt dedup safety**: Never delete or weaken any hard constraint, threshold, agent ID, verdict token, or section heading required by parsers or reviewers.

## 6. Test Plan

- `tests/ab-mode.lib.test.ts`:
  - `buildCodeReviewPreloadBlock`: empty input -> `""`; normal input -> contains `PRELOADED_REVIEW_MARKER`, status, diff stat, edited files, verify summary, Turn-1 parallel guidance; >40 status lines / >60 diff lines -> truncated with `+N more lines`.
  - `buildPlanReviewPreloadBlock`: shows `[exists]` / `[new]`, allowed files, verify commands, and Turn-1 parallel guidance.
  - `recordSlowToolRun` & `formatSlowToolsAuditLine`: ignores `<60s` entries in `slowTools`, keeps Top 3 sorted desc, returns `undefined` when `<30s` and no slow tools, formats tool vs model+wait breakdown cleanly.
  - `buildCoderReuseHeavyContextNote` & `buildSerialBatchTip`: zh/en formatting & required keywords.
- `tests/ab-mode.hooks.test.ts`:
  - Blind-review preload: `architect-review` and `coder-review` against a real temp git repo with modified files receive `git diff --stat` + audit summary; `plan-review-arch` receives `[exists]`/`[new]` file index; explicit `input.model` is preserved while still receiving preload; re-running with existing marker does not duplicate.
  - Coder wall-time & reuse gate: simulated ≥60s tool execution appears in `Tool wall-time breakdown: ... slow (>=60s): ...` while existing audit regexes still match; reusing a heavy coder (≥35 turns) appends the reuse advisory note on dispatch without denying.
  - Prompt contract regression: captures `architect` & `investigator` instructions via mock `agent.transform`; asserts all mandatory tokens/thresholds are present AND lengths are `<= 19,200` (architect zh) and `<= 18,600` (investigator zh) (≥1,200 chars saved each).
  - Serial batch tip: 3 consecutive single-tool `execute` / read-only `shell` turns trigger `[ab-mode PARALLEL TIP]` once; a 2-tool parallel turn resets the streak; `/ab` reset clears `nudged`.

## 7. Verification Commands

```bash
npm test
node --check plugins/ab-mode/lib.ts && node --check plugins/ab-mode/server.ts
```

Passing criteria:
- `npm test` exits 0 with all existing 96 tests + all new Phase 2 tests passing (0 failures, 0 skipped, clean process exit).
- `node --check` exits 0 on `plugins/ab-mode/lib.ts` and `plugins/ab-mode/server.ts`.

## 8. Self-Check Checklist for Model B

- [ ] No edits to `plugins/focus-recap/*`, `rpc.ts`, `tui.tsx`, `package.json`, or unrelated `.opencode/docs/*`.
- [ ] All 96 existing tests pass without weakening any assertion or altering `formatAuditSummary` regex-locked lines.
- [ ] Blind-review preload runs before `if (event.input.model) return`, is idempotent via `PRELOADED_REVIEW_MARKER`, and silently degrades on non-git/error.
- [ ] Prompt dedup keeps 100% of hard rules, thresholds, verdict tokens, and parser headings while cutting ≥1,200 chars on both Architect and Investigator prompts.
- [ ] `primarySerialBatchState` is cleaned in `pruneStaleLiveStates`, `/ab` reset, plan write, and coder dispatch, and never overlaps another one-shot nudge on the same tool result.
- [ ] Run `git status`, `git diff`, and all Section 7 verification commands AFTER the final edit; complete Stage B fresh `coder-review` before returning.

## Post-Review Supplement & Final Outcome

### Review Summary & Iterations
- **Verdict**: `PASS` after **1 Coder implementation round** (Round 5 of session, including Coder Stage B fresh `coder-review` fixes) + **1 fresh zero-context `architect-review` (`PASS`, 0 Blocking Findings)**.
- **Plan Blind Review (`A + B`: `plan-review-arch` + `plan-review-impl`)**: Adopted 4 blocking pre-coding refinements (`meta.rootSessionID` & `statPathForWorkdir` relative path resolution, deduplicated `activeToolCount` wall-clock intervals + pre-early-return timer settlement + `WeakMap` reuse-notice passing, role-separated prompt contract token lists & `agent.transform` instruction capture, and post-all-nudges serial-batch evaluation with `execute.before` `startedCount`).
- **Coder Stage B (`coder-review`)**: Caught and fixed 3 localized edge cases before handback (glob entries rendered as `[glob]` rather than `[new]`, unified `extractLatestAssistantUsage` for 25–35 turn reuse RPC, and failed/empty turns advancing serial-batch state to break streaks).
- **Architect Blind Review (`architect-review`)**: `PASS` (0 Blocking Findings; 2 minor non-blocking notes noted for future hygiene).

### Plan vs Final Implementation Delta
- Implemented strictly as planned with zero edits outside the 4 allowed files (`plugins/focus-recap/*`, `rpc.ts`, `tui.tsx`, `package.json`, and unrelated docs untouched). Added `[glob]` rendering clarity and `extractLatestAssistantUsage` sharing from Stage B self-review.

### Final Changed Files & Verification Evidence
- **Changed / Added Files**:
  - `plugins/ab-mode/lib.ts`
  - `plugins/ab-mode/server.ts`
  - `tests/ab-mode.lib.test.ts`
  - `tests/ab-mode.hooks.test.ts`
  - `.opencode/docs/plans/2026-12-18-ab-mode-phase2-review-preload-coder-latency-prompt-dedup.md` (new)
- **Post-Edit Verification (Objective Coder Audit + Architect independent re-run)**:
  - `npm test` → **exit 0** (`tests 106 / pass 106 / fail 0 / skipped 0`, 582ms, clean exit)
  - `node --check plugins/ab-mode/lib.ts && node --check plugins/ab-mode/server.ts` → **exit 0**
  - Prompt length check: Architect `"zh"` reduced from `20,412` → `~19,008` chars (`<= 19,200`, ≥1,200 saved); Investigator `"zh"` reduced from `19,822` → `~18,308` chars (`<= 18,600`, ≥1,200 saved) with 100% hard rules/thresholds verified preserved.

### Next Follow-Up (Phase 3 — Offline Controlled Evaluation)
- Phase 1 + Phase 2 deliver all zero-accuracy-loss correctness, cache stabilization, noise protection, RPC deblocking, blind-review preload, coder wall-time visibility, and lossless prompt deduplication gains. Any future strategy-boundary shifts (e.g., adjusting blind-review trigger thresholds or effort defaults) should use the offline paired evaluation protocol in `.opencode/docs/plans/2026-12-18-ab-efficiency.md`.
