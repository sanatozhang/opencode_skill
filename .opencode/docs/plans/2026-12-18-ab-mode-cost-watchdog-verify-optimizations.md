# Execution Plan: A/B Mode Verification Matching, Watchdog Pre-Check & Context/Review Optimizations

## 1. Context, Goals, Key Decisions & Non-Goals

- **Context**: Based on the 2026-12-17 A/B mode usage audit (`.opencode/docs/issues/2026-12-17-ab-mode-usage-review.md`):
  1. `matchPlanVerifyCommand` produced 44 `NOT RUN` false negatives (vs only 8 `ALL_PASSED`), breaking `SPEED GUARD` and causing redundant test runs.
  2. Watchdog triggered 13 false-alarm wakes ($1.46 / 21 high-context Gemini calls) during legitimate long `xcodebuild`/`gradlew` builds, including dual wakes in the same tick for parallel coders.
  3. Primary Model A spent 80% of total cost ($45.39), with 11/15 sessions never delegating `explore`, 41.6% of calls at `200k+` context, and `CONTEXT BUDGET` only checking after Coder completion.
  4. `plan-review-impl` (Model B, $0.008/run) hit `reviewStepBudget=6` in 6/8 runs (75%), while Model A blind reviewers ingested 1.97M uncached input tokens from unsliced full-file reads.
- **Goals**:
  1. Fix `matchPlanVerifyCommand` false negatives (absolute/relative `cd`, `workdir`, `set -o pipefail;`, trailing `| tail/head/grep`, multi-command `&&` chains, venv/binary paths) and make `SPEED GUARD` accurate for both single and parallel multi-coder waves.
  2. Upgrade Watchdog with long-build adaptive threshold (600s), local read-only `ps` process pre-check (TUI notice only when active build process is running, no Model A wake), and per-tick root-session wake deduplication.
  3. Add zero-cache-break trailing nudges for primary Model A: consecutive read-only exploration outsource tip, two-tier all-turn context watermark (150k / 220k), and sticky `effort=high` reminder on `resetRounds`.
  4. Preserve A+B parallel blind plan review quality while adding asymmetric step budget (`reviewStepBudgetB` for cheap Model B reviewers) and tightening unsliced `read` warning threshold for read-only reviewers from 30k to 15k chars.
- **Key Decisions**:
  - **Keep A + B parallel plan review intact** (proven by 8-pair audit: Model A uniquely caught 7/8 system/concurrency/production-incident bugs missed by Model B).
  - **Zero KV-cache invalidation**: All new nudges are appended strictly to trailing tool results; never mutate `event.system` or `ab-mode-state` per turn.
  - **No RPC schema changes**: Store active shell commands in an in-memory `Map<string, string>` in `server.ts` rather than altering `ABSubagentLiveState` in `rpc.ts`.
  - **Keep `EFFORT_PRESETS.*.reviewStepBudget` unchanged** (`5 / 6 / 9`) so existing tests and Model A behavior stay backward-compatible; add `reviewStepBudgetB` (`6 / 9 / 12`) for Model B reviewers.
- **Estimated Effective Diff**: ~200–250 lines across `lib.ts`, `server.ts`, and `tests/ab-mode.lib.test.ts`.
- **Non-Goals / Do NOT Touch**:
  - Do NOT modify `plugins/ab-mode/rpc.ts`, `plugins/ab-mode/tui.tsx`, or any `plugins/focus-recap/*` files.
  - Do NOT remove or skip `plan-review-arch` or alter `ab-mode.json` global config.
  - Do NOT touch unrelated untracked files under `.opencode/docs/`.

## 2. Design, Contracts & Reference Patterns

- **Reference Patterns**:
  - `plugins/ab-mode/lib.ts` (pure, host-independent helpers tested via `node --test`)
  - `plugins/ab-mode/server.ts` (`execute.before` / `execute.after` trailing `appendResultNote` nudges & `runWatchdogTick`)
  - `tests/ab-mode.lib.test.ts` (unit test style using `node:test` + `node:assert/strict`)

### 2.1 Verification Matching & Speed Guard (`plugins/ab-mode/lib.ts`)
- Export `MatchPlanVerifyOptions`:
  ```ts
  export interface MatchPlanVerifyOptions {
    workdir?: string
    repoRoot?: string
  }
  ```
- Export `matchPlanVerifyCommands(cmd: string, planCommands: string[], opts?: MatchPlanVerifyOptions): string[]`:
  - Helper `stripVerifyWrappers(raw: string): string`:
    - Strips leading `set -o pipefail;` / `set -euo pipefail;` (or chained with `&&`).
    - Strips trailing read-only output filter pipes (`| tail ...`, `| head ...`, `| grep ...`, `| tee ...`) and `2>&1` redirects outside quotes.
  - Helper `extractLeadingCd(raw: string): { dir?: string; rest: string }`:
    - Matches leading `cd <dir> && <rest>` (or `cd <dir>; <rest>`), unquoting `<dir>`.
  - Helper `dirsCompatible(execDir: string | undefined, planDir: string | undefined, repoRoot: string | undefined): boolean`:
    - If `!planDir`, returns `true`.
    - If `!execDir`, returns `false`.
    - Strip trailing `/` after normalization (`replace(/\/+$/, "")`) so `"frontend/"` never fails suffix checks.
    - Only call `path.resolve(repoRoot, dir)` when `repoRoot` is a non-empty string (never `path.resolve(undefined, ...)`). Otherwise normalize with `path.posix.normalize` and strip leading `./` & trailing `/`.
    - Matches when canonical/normalized paths are equal OR normalized `execDir` ends with `/${normalizedPlanDir}`.
  - For each `rawPlan` in `planCommands`:
    1. Fast path: existing boundary-aware containment on normalized `cmd` vs `rawPlan`.
    2. Wrapper-stripped comparison: compute `execDir` (from leading `cd` in `cmd`, falling back to `opts?.workdir`) and `planDir` (from leading `cd` in `rawPlan`). Require `dirsCompatible(execDir, planDir, opts?.repoRoot)`.
    3. Split `planCore` and `execCore` on `&&` / `;` into simple-command segments, normalize each segment with `normalizeVerifySegment` + collapse whitespace + drop trailing `2>&1` / read-only pipe filters + normalize leading `./gradlew` to `gradlew` for comparison.
    4. `rawPlan` matches if every non-trivial (`length >= 4`, non-`cd`, non-`set`) segment of `planCore` matches at least one segment of `execCore` via exact equality or boundary-aware containment (or `python3 -m pytest` / `pytest` / `.venv/bin/pytest` equivalence handled by `normalizeVerifySegment` + stripping optional `python[0-9.]* -m ` prefix when comparing verify segments).
  - Keep `matchPlanVerifyCommand(cmd, planCommands, opts?)` returning `matchPlanVerifyCommands(cmd, planCommands, opts)[0]`.
  - Update `isVerifyCommand(cmd: string, planCommands: string[] = [], opts?: MatchPlanVerifyOptions): boolean` to forward `opts` to `matchPlanVerifyCommand(cmd, planCommands, opts)` so custom Section 7 scripts executed via `workdir` pass the gate in `server.ts:4028`.
- Export `isCoderVerifiedCleanForSpeedGuard(input: { lastEditSeq: number; lastVerifySeq: number; lastVerifyStatus: VerifyOutcome | "none"; planVerifyCommands: string[]; planVerifyObserved: ReadonlyMap<string, VerifyOutcome>; isParallelWave?: boolean }): boolean`:
  - Base requirement: `lastEditSeq > 0 && lastVerifySeq >= lastEditSeq && lastVerifyStatus === "passed"`.
  - If `planVerifyCommands.length === 0`: return `true`.
  - If all `planVerifyCommands` observed `"passed"`: return `true`.
  - If `isParallelWave === true`: return `true` when at least 1 observed command in `planVerifyObserved` is `"passed"` AND no observed command is `"failed"` / `"unknown"` (because sibling parallel coders own the other modules' commands).

### 2.2 Watchdog Long-Build Adaptive Threshold & Process Pre-Check (`plugins/ab-mode/lib.ts` & `server.ts`)
- Export `isLongBuildCommand(cmd: string): boolean` in `lib.ts`:
  - Matches slow build/full-test tools in command segments: `xcodebuild`, `gradlew`/`gradle`, `cargo (build|test|clippy|nextest|check)`, `go (test|build)` with `-race` or `./...`, `swift (build|test)`, `docker (build|compose build)`, `bazel (build|test)`, `mvn`, `cmake --build`, `flutter (build|test)`, `pod install`, `(npm|pnpm|yarn|bun) (run )?build`.
- Export `computeWatchdogStallThresholdMs(input: { isShell: boolean; activeShellCmd?: string; activeToolTimeoutMs?: number | null; shellStallMs: number; longBuildStallMs: number; nonShellStallMs: number; timeoutGraceMs: number; maxStallMs: number }): number`:
  - If `!isShell`, returns `nonShellStallMs`.
  - `base = activeShellCmd && isLongBuildCommand(activeShellCmd) ? longBuildStallMs : shellStallMs`.
  - If `activeToolTimeoutMs && activeToolTimeoutMs > 0`, returns `Math.min(maxStallMs, Math.max(base, activeToolTimeoutMs + timeoutGraceMs))`.
  - Otherwise returns `Math.min(maxStallMs, base)`.
- Export `hasActiveBuildProcess(psOutput: string, activeShellCmd: string): boolean` in `lib.ts`:
  - Maps the detected build tool in `activeShellCmd` to strict active process signatures (never bare `node`!):
    - `xcodebuild` -> `xcodebuild|swift-frontend|swiftc|clang|ld|ibtool|actool`
    - `gradle` / `gradlew` -> `gradle|java|kotlin`
    - `cargo` -> `cargo|rustc`
    - `go` -> `\bgo\s+(?:test|build)\b|\/(?:compile|link)\b|\.test\b`
    - `swift` -> `swift-frontend|swiftc|\bswift\s+(?:build|test)\b|clang`
    - `docker` -> `docker|buildkit`
    - `npm`/`pnpm`/`yarn`/`bun` -> `\b(?:vite|webpack|esbuild|tsc|next|rollup|turbo|npm|pnpm|yarn|bun)\b`
    - `bazel` -> `bazel|java`
    - `mvn` -> `mvn|java`
    - `flutter` -> `flutter|dart`
    - `cmake` -> `cmake|ninja|make|clang|cc`
    - `pod` -> `pod|ruby`
  - Scans `ps -eo pid,pcpu,state,comm,args` lines; ignores header, lines whose `state` starts with `Z` (zombie) or `T` (stopped), ignores `ps` itself, and **parses `pcpu` requiring active CPU (`pcpu > 0`)** so idle Gradle daemons (`0.0%` CPU) or stuck stdin-waiting processes never falsely suppress Watchdog! Returns `true` only if a live, CPU-active (`pcpu > 0`) matching build process exists.
- In `plugins/ab-mode/server.ts`:
  - Constants: `WATCHDOG_LONG_BUILD_STALL_MS = 600_000`.
  - Maintain `activeShellCommands = new Map<string, string>()` (set in `execute.before` for `shell`/`bash` on tracked subagents; cleared in `execute.after`, terminal events, and `pruneStaleLiveStates`).
  - In `runWatchdogTick`:
    - Use `computeWatchdogStallThresholdMs(...)` with `activeShellCommands.get(childID)`.
    - **Ordering (critical)**: Keep `silentMs < stallThresholdMs`, `wMeta.notifyCount >= WATCHDOG_MAX_NOTIFIES_PER_CHILD`, and `wMeta.lastNotifiedAt` cooldown (`WATCHDOG_COOLDOWN_MS`) checks FIRST (`server.ts:4434-4437`), then run the `ps` pre-check AFTER cooldown gating and BEFORE waking Model A!
    - In the `ps` pre-check: if `isShell && activeShellCmd && isLongBuildCommand(activeShellCmd) && silentMs < WATCHDOG_SHELL_MAX_STALL_MS`, run read-only `execFile("ps", ["-eo", "pid,pcpu,state,comm,args"], { timeout: 2000 })`; if `hasActiveBuildProcess(stdout, activeShellCmd)` is `true`, set `wMeta.lastNotifiedAt = now`, **persist `watchdogMeta.set(childID, wMeta)`** (without incrementing `notifyCount`), emit a TUI event with schema-valid `kind: "warn"` (`Watchdog: 检测到活跃构建进程仍在编译，继续等待（未唤醒 Model A）`), and `continue` (no Model A wake; 300s cooldown prevents 15s spam!).
    - Track `wokenRootsThisTick = new Set<string>()` per `runWatchdogTick` so at most 1 synthetic wake is sent per `rootSessionID` per tick (prevents dual parallel-coder wakes in the same tick).

### 2.3 Primary Explore Outsource, Two-Tier Context Watermark, `resetRounds` Hint & Asymmetric Review Budget
- In `plugins/ab-mode/lib.ts`:
  - Extend `ABEffortPreset` with `reviewStepBudgetB: number`:
    - `low`: `reviewStepBudget: 5, reviewStepBudgetB: 6`
    - `medium`: `reviewStepBudget: 6, reviewStepBudgetB: 9`
    - `high`: `reviewStepBudget: 9, reviewStepBudgetB: 12`
  - Export `isReadOnlyExploreShell(cmd: string): boolean`: true for read-only inspection shell commands (not write commands, not `git diff`/`git status` review checks, not verify commands).
  - Export `buildPrimaryExploreOutsourceNudge(language: "zh" | "en"): string` (concise 1-line nudge to delegate broad read-only exploration to Model B `explore` and batch 3–6 parallel tool calls).
  - Export `buildContextWatermarkNudge(language: "zh" | "en", tier: 1 | 2, totalTokens: number): string`:
    - `tier 1` (≥150k): mild tip to delegate exploration to `explore` & slice outputs to stay <200k.
    - `tier 2` (≥220k): strong tip noting >5m idle risks full TTL cache miss (~$0.70+/step) and recommending `/compact` or `/ab --new <next task>` after current checkpoint.
- In `plugins/ab-mode/server.ts`:
  - Expose `reviewStepBudgetB` in `getEffectiveConfig`. Use `reviewStepBudgetB` for `PLAN_REVIEW_IMPL_AGENT_ID` and `CODER_REVIEW_AGENT_ID` (and `reviewStepBudget` for `PLAN_REVIEW_ARCH_AGENT_ID` and `ARCHITECT_REVIEW_AGENT_ID`) in both the soft nudge (`execute.after`) and hard brake (`permission.evaluate`).
  - Parameterize `hugeReadNudged` threshold & message label: `READ_ONLY_REVIEW_AGENTS` uses `15_000` / `"15k"` (both zh and en text updated dynamically), while `coder` keeps `30_000` / `"30k"`.
  - Track `primaryExploreState = new Map<string, { turns: Set<string>; fallbackTurns: number; usedExplore: boolean; nudged: boolean }>()` in `execute.after` (strictly for `!hookMeta.parentID && isPrimaryABAgent(hookMeta.agent)`):
    - Place BEFORE `(a)` early-return branches (and also reset `turns`/`fallbackTurns` inside `(0.5)` plan write and `(a)` coder dispatch):
      - When `toolName === "subagent" && event?.input?.agent === "explore"` (note: `explore` is NOT in `TRACKED_SUBAGENTS`, so detect explicitly!): set `usedExplore = true`, clear `turns`, `fallbackTurns = 0`.
      - When writing a plan doc in `(0.5)` or dispatching `coder` in `(a)`: clear `turns`, `fallbackTurns = 0`.
      - On successful primary `read`, `grep`, `glob`, or `isReadOnlyExploreShell(cmd)`: add `msgID` to `turns` (or increment `fallbackTurns` when `msgID` is absent); `const turnCount = st.turns.size || st.fallbackTurns`.
      - When `!st.usedExplore && !st.nudged && turnCount >= 3`: append `buildPrimaryExploreOutsourceNudge(config.language)` once per session (`st.nudged = true`).
  - Replace single-level `contextWatermarkNudged` with `contextWatermarkLevel = new Map<string, 0 | 1 | 2>()` and `primaryToolCallCount = new Map<string, number>()`:
    - Helper contract: `maybeBuildContextWatermarkNudge(rootSessionID: string): Promise<string | undefined>` — checks latest assistant message tokens (`input + cache.read`); returns AT MOST ONE nudge string:
      - If `total >= 220_000 && level < 2`: sets level = `2`, returns `buildContextWatermarkNudge(config.language, 2, total)`.
      - Else if `total >= 150_000 && level < 1`: sets level = `1`, returns `buildContextWatermarkNudge(config.language, 1, total)`.
      - Else returns `undefined`.
    - Call in `collectUndeliveredAudits` (pushing returned string to `blocks`) AND in `execute.after` (placed right after `(0)` and BEFORE `(a)` early-returns, strictly for `!hookMeta.parentID && isPrimaryABAgent(hookMeta.agent) && event?.status === "completed" && event?.result`): increment `primaryToolCallCount` and check every 6th call (`count % 6 === 0`), calling `appendResultNote(event.result, nudge)` if returned.
  - Parallel wave tracking on `CoderAudit`: add `isParallelWave: boolean` and `waveRound: number` (initialized `false` / `0`). On every `coder` dispatch (`server.ts:3753`):
    - Always set `audit.waveRound = state.roundsUsed` and `audit.isParallelWave = parallelSameWave`.
    - When `parallelSameWave === true`, backfill `other.isParallelWave = true` ONLY for entries in `coderAudits.values()` matching `other.parentSessionID === sessionID && other.waveRound === state.roundsUsed` (safe even when `waveKey` is undefined, and resets to `false` if a coder is later reused in a single-coder round!).
  - On `ab_update_config` ONLY (do NOT touch `updateSessionRounds` or `rpc.ts`): after computing `eff` (`server.ts:3135`), if `input?.resetRounds === true && !effInput && eff.effort === "high"`, append a 1-line reminder in `summaryLines` that `effort` is still `high` and can be lowered to `medium` for routine follow-up tasks.

## 3. Allowed Files (File-by-File Change Plan)

- `plugins/ab-mode/lib.ts` — Add `matchPlanVerifyCommands` (enhanced matching + `MatchPlanVerifyOptions`), `isCoderVerifiedCleanForSpeedGuard`, `isLongBuildCommand`, `computeWatchdogStallThresholdMs`, `hasActiveBuildProcess`, `isReadOnlyExploreShell`, `buildPrimaryExploreOutsourceNudge`, `buildContextWatermarkNudge`, and `reviewStepBudgetB` on `EFFORT_PRESETS`.
- `plugins/ab-mode/server.ts` — Wire enhanced verify command matching (with `workdir`/`repoRoot`) + parallel-wave Speed Guard, Watchdog long-build threshold + local `ps` pre-check + per-tick root deduplication, asymmetric reviewer step budgets (`reviewStepBudgetB`), 15k reviewer `read` tip, primary explore outsource tip, two-tier all-turn context watermark (150k/220k), and `resetRounds` sticky-high reminder.
- `tests/ab-mode.lib.test.ts` — Add comprehensive unit tests for every new/updated pure helper in `lib.ts` (happy paths, edge cases, regressions from 2026-12-17 logs).

## 4. Atomic Step-by-Step Implementation Guide

1. **Step 1 — Pure helpers in `plugins/ab-mode/lib.ts`**:
   - Enhance `matchPlanVerifyCommand` / add `matchPlanVerifyCommands` with wrapper stripping (`set -o pipefail;`, trailing `| tail/head/grep/tee`, `2>&1`), `cd` / `workdir` canonical directory matching, `&&`/`;` segment matching, and `python -m pytest` / `.venv/bin/pytest` equivalence.
   - Add `isCoderVerifiedCleanForSpeedGuard`.
   - Add `isLongBuildCommand`, `computeWatchdogStallThresholdMs`, `hasActiveBuildProcess`.
   - Add `reviewStepBudgetB` to `ABEffortPreset` & `EFFORT_PRESETS` (`low: 6, medium: 9, high: 12`).
   - Add `isReadOnlyExploreShell`, `buildPrimaryExploreOutsourceNudge`, `buildContextWatermarkNudge`.
2. **Step 2 — Unit tests in `tests/ab-mode.lib.test.ts`**:
   - Add tests reproducing exact 2026-12-17 failure cases (`cd /abs/frontend && pnpm build` vs `cd frontend && pnpm build`, `set -o pipefail; ... | tail -n 30`, `workdir` option, parallel-wave Speed Guard, `xcodebuild`/`gradlew`/`go test -race` long-build detection & threshold calculation, `ps` output parsing with active vs zombie/stopped vs empty processes, asymmetric `reviewStepBudgetB`, explore-shell detection, and bilingual nudges).
   - Run `npm test` to confirm all unit tests pass.
3. **Step 3 — Integration in `plugins/ab-mode/server.ts`**:
   - Import new helpers from `./lib.js` and `execFile` from `node:child_process` (`promisify`).
   - Add `WATCHDOG_LONG_BUILD_STALL_MS = 600_000`, `activeShellCommands`, `primaryExploreState`, `contextWatermarkLevel`, `primaryToolCallCount`, and `isParallelWave` on `CoderAudit`.
   - Update `getEffectiveConfig` to return `reviewStepBudgetB`; apply `MODEL_B_REVIEW_AGENTS` (`plan-review-impl`, `coder-review`) to use `reviewStepBudgetB` in both `permission.evaluate` (hard brake) and `execute.after` (soft wrap-up / step budget).
   - Update `execute.before` / `execute.after` / terminal event handlers / `pruneStaleLiveStates` for `activeShellCommands` lifecycle.
   - Update `execute.after` verify matching to use `matchPlanVerifyCommands(cmd, audit.planVerifyCommands, { workdir: event?.input?.workdir, repoRoot: workdir })` and mark `audit.isParallelWave` when `parallelSameWave` (and also backfill the first coder in the wave!).
   - Update `SPEED GUARD` in `permission.evaluate` to call `isCoderVerifiedCleanForSpeedGuard`.
   - Update `hugeReadNudged` threshold to `15_000` for `READ_ONLY_REVIEW_AGENTS`.
   - Add primary explore-outsource nudge + throttled two-tier `maybeBuildContextWatermarkNudge` (150k / 220k) in `execute.after` and `collectUndeliveredAudits`.
   - Update `runWatchdogTick` with `computeWatchdogStallThresholdMs`, async read-only `ps` pre-check (graceful fallback on error), and `wokenRootsThisTick` deduplication.
   - Add sticky `effort=high` hint in `ab_update_config` when `resetRounds === true && state.effortOverride === "high"`.
   - Run `npm test` + TypeScript syntax/import verification.

## 5. Edge Cases & Error Handling

- **Parallel wave first-coder backfill**: When Coder #1 starts in a wave, `parallelSameWave` is `false`; when Coder #2 starts in the same wave (`parallelSameWave === true`), mark BOTH Coder #2 AND earlier coders with `other.parentSessionID === sessionID && other.waveRound === state.roundsUsed` as `isParallelWave = true` (and always reset `audit.isParallelWave = parallelSameWave` on subsequent single-coder reuse).
- **`ps` failure / non-POSIX environment**: Wrap `execFile("ps", ...)` in `try/catch` with `timeout: 2000`; on error, treat as `false` (fall back to normal Watchdog wake — never crash tick).
- **Watchdog `hasActiveBuildProcess` false positive guard**: Ignore `ps` own line, zombie (`Z*`) and stopped (`T*`) processes, require `pcpu > 0` (so idle Gradle daemon / blocked stdin never suppress Watchdog), never match bare `node`, and only suppress wakes while `silentMs < WATCHDOG_SHELL_MAX_STALL_MS` (15 min hard cap still wakes Model A). Always run after cooldown gating and persist `watchdogMeta.set(childID, wMeta)` before `continue`.
- **Verify command matching false positive guard**: Never match bare directory changes (`cd frontend`), `set -o pipefail`, or fragments `< 4` chars; if `planDir` is specified (e.g. `cd frontend && pnpm test`), running `pnpm test` in `backend/` MUST NOT match. Strip trailing `/` on normalized paths and never call `path.resolve(undefined, ...)`.
- **Unbounded map growth**: Prune `activeShellCommands` in `pruneStaleLiveStates` and cap `primaryExploreState` / `contextWatermarkLevel` / `primaryToolCallCount` (>500 entries clear).
- **Zero KV-cache break**: All nudges appended ONLY to `event.result` via `appendResultNote`; never call `syncSessionInstruction` during tool hooks.

## 6. Test Plan

- `tests/ab-mode.lib.test.ts`:
  - `matchPlanVerifyCommands` & `isVerifyCommand(..., opts)`: relative vs absolute `cd`, trailing slash `"frontend/"`, `opts.workdir` (with and without `repoRoot`), custom script via `workdir` passing `isVerifyCommand`, `set -o pipefail;` prefix, `2>&1 | tail -n 30` suffix, multi-command `&&` chain hitting 2 plan commands at once, `./gradlew` vs `/abs/path/gradlew`, `.venv/bin/pytest` vs `python3 -m pytest` vs `pytest`, wrong-directory negative test (`backend` must NOT match `cd frontend && pnpm test`), bare fragment negative test.
  - `isCoderVerifiedCleanForSpeedGuard`: single coder missing a plan command -> `false`; single coder all passed -> `true`; parallel wave with 1 passed & 0 failed -> `true`; parallel wave with 0 observed -> `false`; parallel wave with 1 passed + 1 failed -> `false`.
  - `isLongBuildCommand` & `computeWatchdogStallThresholdMs`: `xcodebuild`, `./gradlew :app:testDebug`, `go test -race ./...`, `cargo build` -> `600_000`; `pytest -q`, `ls -la` -> `180_000`; explicit larger timeout (`900_000`) -> capped at `maxStallMs`; non-shell -> `nonShellStallMs`.
  - `hasActiveBuildProcess`: active `swift-frontend` (`pcpu=42.5`) for `xcodebuild` -> `true`; idle Gradle daemon `java` (`pcpu=0.0`) -> `false`; active Gradle `java` (`pcpu=120.0`) -> `true`; bare `node` (`pcpu=5.0`) for `npm run build` -> `false`; active `vite` (`pcpu=18.2`) for `pnpm build` -> `true`; zombie `Z` or stopped `T` -> `false`; `ps` self-line ignored -> `false`.
  - `EFFORT_PRESETS`: `reviewStepBudget` unchanged (`5/6/9`) AND `reviewStepBudgetB` (`6/9/12`).
  - `isReadOnlyExploreShell`: `rg`/`ls`/`cat`/`git log` -> `true`; `git diff`/`git status` -> `false`; `pytest`/`npm test` -> `false`; `rm -rf` -> `false`.
  - `buildPrimaryExploreOutsourceNudge` & `buildContextWatermarkNudge` (zh/en, tier 1 & tier 2).

## 7. Verification Commands

```bash
npm test
node --check plugins/ab-mode/lib.ts && node --check plugins/ab-mode/server.ts
node --experimental-strip-types -e "import('./plugins/ab-mode/lib.ts').then(() => console.log('lib.ts OK'))"
```

Passing criteria:
- `npm test` exits 0 with all existing 55 tests + all new unit tests passing (0 failures, 0 skipped).
- `node --check` exits 0 on both `plugins/ab-mode/lib.ts` and `plugins/ab-mode/server.ts`.

## 8. Self-Check Checklist for Model B

- [ ] No edits to `rpc.ts`, `tui.tsx`, `focus-recap/*`, or unrelated `.opencode/docs/*` files.
- [ ] Every existing test in `tests/ab-mode.lib.test.ts` and `tests/focus-recap.lib.test.ts` remains green without weakening any assertion.
- [ ] Parallel-wave `isParallelWave` backfill marks Coder #1 as well as Coder #2+.
- [ ] `hasActiveBuildProcess` ignores `Z`/`T` states and `ps` itself; `runWatchdogTick` never crashes if `ps` fails and wakes each `rootSessionID` at most once per tick.
- [ ] All new nudges use `appendResultNote` only (zero `event.system` / `instruction` mutations).
- [ ] Run `git status` and `git diff -- plugins/ab-mode/lib.ts plugins/ab-mode/server.ts tests/ab-mode.lib.test.ts` and confirm `npm test` passes after the final edit.

## Post-Review Supplement & Final Outcome

### Review Summary & Iterations
- **Verdict**: `PASS` after **2 Coder rounds** (Round 1 full implementation + Round 2 targeted fixes).
- **Plan Blind Review**: Parallel `A + B` (`plan-review-arch` + `plan-review-impl`) caught and fixed 10 concrete pre-coding gaps (RPC `kind: "warn"`, `watchdogMeta` persistence + cooldown order, `pcpu > 0` & no bare `node`, `isVerifyCommand` `opts` forwarding, `explore` detection outside `TRACKED_SUBAGENTS`, `waveRound` backfill, `rpc.ts` scope cut, `node --check` gate).
- **Code Review (Stateful, `hybrid` mode)** caught 2 blocking defects in Round 1, both fixed and verified in Round 2:
  - `[R2-1]` Fixed `readPsSnapshot()` in `plugins/ab-mode/server.ts` — Node's `promisify(execFile)` resolves to `{ stdout, stderr }` rather than a raw string (`String(res)` would have yielded `"[object Object]"` and silently disabled the Watchdog `ps` pre-check). Added `extractExecFileStdout` in `plugins/ab-mode/lib.ts`, switched to `ps -eo pid,pcpu,state,args` with `maxBuffer: 4MB`, and added real-`ps` unit tests.
  - `[R2-2]` Hardened `activeShellCommands` in `plugins/ab-mode/server.ts` so parallel short shell commands do not overwrite or delete an active long-build command.

### Plan vs Final Implementation Delta
- Minor refinement from Round 2 review: added pure helper `extractExecFileStdout` in `plugins/ab-mode/lib.ts` and simplified `ps` invocation from `pid,pcpu,state,comm,args` to `pid,pcpu,state,args` (while `hasActiveBuildProcess` remains compatible with both formats). All other items implemented strictly as planned; `rpc.ts`, `tui.tsx`, and `focus-recap/*` untouched.

### Final Changed Files & Verification Evidence
- **Changed Files**:
  - `plugins/ab-mode/lib.ts`
  - `plugins/ab-mode/server.ts`
  - `tests/ab-mode.lib.test.ts`
  - `.opencode/docs/issues/2026-12-17-ab-mode-usage-review.md`
  - `.opencode/docs/plans/2026-12-18-ab-mode-cost-watchdog-verify-optimizations.md`
- **Post-Edit Verification (Objective Coder Audit + Architect independent re-run)**:
  - `npm test` → **exit 0** (`tests 69 / pass 69 / fail 0 / skipped 0`, 172ms)
  - `node --check plugins/ab-mode/lib.ts && node --check plugins/ab-mode/server.ts` → **exit 0**
  - `node --experimental-strip-types -e "import('./plugins/ab-mode/lib.ts').then(() => console.log('lib.ts OK'))"` → **`lib.ts OK`, exit 0**

