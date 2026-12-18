# Execution Plan: A/B Mode Phase 1 — Acceptance Correctness, Prefix Cache Stabilization, Noise Guards & RPC Deblocking

## 1. Context, Goals, Key Decisions & Non-Goals

- **Context**: Based on the review of `.opencode/docs/plans/2026-12-18-ab-efficiency.md` and 72-hour empirical audit (`.opencode/docs/issues/2026-12-18-ab-efficiency-plan-review.md`, baseline `52dfe85`):
  1. Three acceptance-evidence correctness bugs + 6 closely related gaps exist in `plugins/ab-mode/server.ts` & `lib.ts` (plan snapshot mixing, dispatch-vs-completion confusion for `coder-review`, misleading `lastVerifyStatus` & late-arriving verification overwrite, fenced allowed-files omission, multi-plan path misbinding, parallel `coder-review` cap bypass).
  2. Prefix cache churn (`core/*` & `api/*` instruction rewrites) caused $19.05 of uncached input in 72h: `maxRounds` lives inside `ab-mode-state`, `syncSessionInstruction` writes unconditionally, `session.agent.selected` unconditionally calls `switchModel`, `agentDefinitionKey` includes raw `effort`, and `focus-recap`'s `decideAnchorUpdate` replaces `auto` anchors on cosmetic rewording (`pivot: false`).
  3. Unbounded non-code noise (8 `.jpg` files = 2.6M chars in one session; 30 `execute` calls ≥20k = 1.15M chars; 410k cache truncation 20x spike) inflates primary Model A context without any warning.
  4. High-frequency plugin RPCs (`session.context` polling even at max watermark without in-flight sharing; `collectUndeliveredAudits` awaiting `session.get` on every root tool completion; 15s root meta TTL) add unnecessary latency.
- **Goals**:
  1. **Acceptance Correctness (Zero-Regression Guard)**: Atomic `PlanSnapshot` binding per dispatch (with live active-coder sync, `read_error` strictScope block, fenced-block parsing, smart multi-plan selection), separate `coder-review` dispatch slots vs completion/verdict evidence tied to `targetEditSeq`, and launch-bound verification summarization (`startedEditSeq` queue + full-command aggregation so lint never masks test failure and stale late results never overwrite newer edits).
  2. **Prefix Cache Stabilization (Zero Accuracy Loss)**: Remove `maxRounds` from `ab-mode-state` entry, add serialization fingerprint dedup to `syncSessionInstruction`, guard `session.agent.selected` against redundant `switchModel`, compute `agentDefinitionKey` from resolved model refs, reset per-task nudge states on `/ab` reuse, and tighten `focus-recap`'s `decideAnchorUpdate` + per-session `syncAnchorToSession` serialization so cosmetic rewording never rewrites `api/focus-anchor`.
  3. **Noisy Output & Cache-Truncation Guards**: Trailing one-shot nudges for primary `read` of large binary/image/generated files and `execute` ≥20k results, plus a cache-truncation alert (`input >= 300k && cacheRead < input * 0.1`).
  4. **Plugin RPC Deblocking**: Short-circuit `session.context` at max tier (with in-flight Promise sharing and compaction/low-token reset), add 3s cooldown on `collectUndeliveredAudits` `session.get` fallback for running subagents, and raise `ROOT_META_TTL_MS` to 60s with live `session.agent.selected` cache refresh.
  5. **Hook-Level + Unit Tests**: Add real hook-replay tests (`tests/ab-mode.hooks.test.ts`) using Node 26 `node:module` `registerHooks` (zero external deps, isolated temp `HOME`) plus unit tests in `tests/ab-mode.lib.test.ts` and `tests/focus-recap.lib.test.ts`.
- **Key Decisions**:
  - **Zero accuracy loss**: Do NOT change Model A, reasoning effort presets, source-read permissions, blind review triggers, or diff coverage. All nudges stay strictly in trailing tool results.
  - **`maxRounds` moves out of `ab-mode-state`**: Round budget & counter are already delivered via `[ab-mode] Coder Round N/M dispatched`, prompt-hook budget notes, and `ab_update_config` results. Removing `maxRounds` from the instruction entry eliminates mid-session prefix invalidation on "继续 / add N rounds".
  - **Hook test isolation**: `tests/ab-mode.hooks.test.ts` uses `node:module` `registerHooks` to stub `@opencode/plugin` & `@opencode/plugin/rpc` and map relative `./lib.js` / `./rpc.js` to `.ts`, with `process.env.HOME` pointed to an `fs.mkdtempSync` dir BEFORE dynamically importing `plugins/ab-mode/server.ts`. No changes to `package.json` or host import specifiers.
  - **`focus-recap` auto-anchor stability**: For `!force && prev && prev.source === "auto" && parsed.pivot !== true`, only replace when normalized `constraints` or `outOfScope` genuinely add/change items — and preserve `prev.topic` on non-pivot constraint additions so cosmetic topic rewording never churns `api/focus-anchor`.
- **Estimated Effective Diff**: ~420–520 lines across `plugins/ab-mode/lib.ts`, `plugins/ab-mode/server.ts`, `plugins/focus-recap/lib.ts`, `plugins/focus-recap/server.ts`, and 3 test files.
- **Non-Goals / Do NOT Touch**:
  - Do NOT modify `plugins/ab-mode/rpc.ts`, `plugins/ab-mode/tui.tsx`, `plugins/focus-recap/rpc.ts`, `plugins/focus-recap/tui.tsx`, `package.json`, or `~/.config/opencode/ab-mode.json`.
  - Do NOT implement Phase 2 changes (blind-review context preloading, prompt dedup, parallel-coder heuristics) in this plan.
  - Do NOT edit `.opencode/docs/plans/2026-12-18-ab-efficiency.md` or unrelated docs.

## 2. Design, Contracts & Reference Patterns

- **Reference Patterns**:
  - `plugins/ab-mode/lib.ts` (pure helpers) and `plugins/ab-mode/server.ts` (hooks & in-memory state)
  - `plugins/focus-recap/server.ts:393-396, 756-785` (fingerprint dedup pattern) and `plugins/focus-recap/lib.ts:62-80` (`decideAnchorUpdate`)

### 2.1 Atomic Plan Snapshot & Parsing (`plugins/ab-mode/lib.ts` & `server.ts`)
- Export types & helpers in `plugins/ab-mode/lib.ts`:
  ```ts
  export type PlanParseStatus = "ok" | "missing_sections" | "read_error"
  export interface PlanSnapshot {
    planPath: string
    version: string // 12-char sha256 hex of raw content, or "read_error"
    parseStatus: PlanParseStatus
    allowedFiles: string[]
    allowedSectionFound: boolean
    verifyCommands: string[]
    verifySectionFound: boolean
  }
  export function parsePlanSnapshot(
    planPath: string,
    content: string | null | undefined,
    statPath?: (p: string) => PathKind,
  ): PlanSnapshot
  export function readPlanSnapshot(
    planPath: string,
    statPath?: (p: string) => PathKind,
  ): PlanSnapshot
  ```
  - `readPlanSnapshot`: reads `fs.readFileSync(planPath, "utf8")`; on error returns `{ planPath, version: "read_error", parseStatus: "read_error", allowedFiles: [], allowedSectionFound: false, verifyCommands: [], verifySectionFound: false }`.
  - `parseAllowedFilesFromPlanContent`: allow extracting path tokens inside fenced code blocks within an Allowed Files section (ignore blank lines, `#`/`//` comment lines, and fenced header lines like ` ```text `, extract first path-like token or backticked token per line through existing `acceptPlanPath`). Keep existing non-fenced behavior intact.
  - `extractPlanPathFromText`: if multiple existing plan paths appear, prefer one immediately preceded by an execution cue (`/\b(?:execute|follow|implement|plan\s*:|按照|执行)\b/i` within 40 chars); otherwise among `docs/plans/` matches pick the **last** existing path (and fallback to last existing match overall) so "Ref old plan P1; execute new plan P2" binds P2 while single-plan prompts stay identical.
- In `plugins/ab-mode/server.ts`:
  - Store `planSnapshot?: PlanSnapshot` on `ABSessionState` (keep `planPath`, `allowedFiles`, `verifyCommands` synced from snapshot for backward compat) and `planVersion?: string`, `planParseStatus?: PlanParseStatus` on `CoderAudit`.
  - Helper `applyPlanSnapshotToAudit(audit: CoderAudit, snap: PlanSnapshot)`:
    - Always replaces `audit.planPath`, `audit.allowedFiles`, `audit.planVerifyCommands`, `audit.planVersion`, `audit.planParseStatus` **atomically** (never "only if non-empty" — empty valid section clears old constraints!).
    - If `prevPlanPath !== snap.planPath || prevVersion !== snap.version`: clears `audit.planVerifyObserved`, resets `audit.lastVerifyStatus = "none"`, `audit.lastVerifySeq = 0`, `audit.lastVerifyExitCode = undefined`, `audit.verifyCommands = []`, `audit.extraVerifyByCmd.clear()`, `audit.staleVerifyDrops = 0`. Same `planPath + version` preserves valid verification records.
  - In `execute.before` (coder dispatch) and `execute.after` (coder creation / plan `write`/`edit`):
    - Do NOT share `dispatchSnap` by `waveKey` (parallel coders in the same turn share `messageID`). Instead pass per-call snapshots via a `WeakMap<object, PlanSnapshot>` keyed on `event.input` (plus optional `Map<string, PlanSnapshot>` keyed by `event.callID` if host provides it) — written in `execute.before`, consumed & deleted in `execute.after` (including non-completed early-return exit). If the host clones `event.input` between hooks, fall back in `execute.after` to parsing `extractPlanPathFromText(event.input.prompt, workdir)` directly into a fresh `PlanSnapshot` (never reading mutable parent `state` when `prompt` specifies a plan).
    - When primary A edits/writes a plan doc (`server.ts:3838-3856`), also sync `applyPlanSnapshotToAudit` to any existing `CoderAudit` whose `parentSessionID === sessionID && audit.planPath === absPlan`.
  - In `permission.evaluate` (`strictScope` check `server.ts:3442-3476`): if `effStrict && audit.planParseStatus === "read_error"`, **deny** edit with a clear message instructing to fix the unreadable plan file before writing.

### 2.2 Blind Review Dispatch Slots vs Completion/Verdict Evidence (`lib.ts` & `server.ts`)
- Export in `plugins/ab-mode/lib.ts`:
  ```ts
  export type ReviewVerdict = "PASS" | "CHANGES_REQUESTED" | "UNKNOWN"
  export interface ReviewRunRecord {
    childSessionID: string
    agent: string
    targetEditSeq: number
    status: "running" | "completed" | "failed" | "cancelled"
    verdict?: ReviewVerdict
    startedAt: number
    completedAt?: number
  }
  export function extractReviewVerdict(text: string): ReviewVerdict
  export function summarizeFreshCoderReviews(input: {
    enabled: boolean
    lastEditSeq: number
    runs: Iterable<ReviewRunRecord>
  }): {
    hasValidCompletedForLatestEdit: boolean
    hasActiveOrCompletedForLatestEdit: boolean
    summaryLine: string
  }
  ```
  - `extractReviewVerdict`: inspects final assistant text for explicit verdict markers (`CHANGES_REQUESTED` / `BLOCKING` / `NEEDS_FIX` -> `"CHANGES_REQUESTED"`, `PASS` / `APPROVED` / `NO_BLOCKING` without unnegated `CHANGES_REQUESTED` -> `"PASS"`, else `"UNKNOWN"`).
  - `summarizeFreshCoderReviews`: returns `hasValidCompletedForLatestEdit: true` ONLY when a run has `status === "completed"` AND `targetEditSeq === lastEditSeq` (with `lastEditSeq > 0`); `hasActiveOrCompletedForLatestEdit: true` when a run for `lastEditSeq` is `"running"` or `"completed"`. Otherwise explicitly reports `IN_PROGRESS`, `STALE (code edited after review)`, `INCOMPLETE (failed/cancelled)`, or `NO`.
- Update `shouldTriggerCoderSelfReflection` signature in `plugins/ab-mode/lib.ts`:
  - Add optional fields `aggregateVerifyStatus?: AggregateVerifyStatus` and `hasActiveOrCompletedReviewForLatestEdit?: boolean` (keeping existing callers backward-compatible: when `aggregateVerifyStatus` is provided, require `aggregateVerifyStatus === "passed"`; when `hasActiveOrCompletedReviewForLatestEdit` is provided, gate Stage B nudge on `!hasActiveOrCompletedReviewForLatestEdit` instead of `freshReviewsThisRound === 0`).
- In `plugins/ab-mode/server.ts`:
  - Replace naive `freshReviewsThisRound` meaning:
    - Track `freshReviewDispatchesThisRound: number` + `pendingFreshReviewSlots: number`. Reserve a pending slot in `permission.evaluate` (deduped per `event.source?.messageID` only when sequential, or better: track `pendingFreshReviewSlots` increment in `permission.evaluate` when allowing `coder-review`, and ALWAYS settle/decrement `pendingFreshReviewSlots = Math.max(0, pendingFreshReviewSlots - 1)` in `execute.after` on BOTH `event.status !== "completed"` early-return (`server.ts:3867-3882`) AND completed / missing-`childSessionID` paths; reset `pendingFreshReviewSlots = 0` on new round dispatch). Block in `permission.evaluate` when `freshReviewDispatchesThisRound + pendingFreshReviewSlots >= MAX_FRESH_CODER_REVIEWS_PER_ROUND`.
    - Track `freshReviewRuns: Map<string, ReviewRunRecord>` on `CoderAudit` and `reviewParentCoderByChild: Map<string, string>` (mapping `coder-review` `childSessionID` -> parent `coderSessionID`).
    - On `execute.after` (`coder-review` dispatch): create `ReviewRunRecord` with `status: "running"`, `targetEditSeq: audit.lastEditSeq`; increment `freshReviewDispatchesThisRound` (for cap only); do NOT mark verified or report `YES`.
    - On terminal events (`session.execution.succeeded` / `session.idle` vs `failed` / `interrupted` / `cancelled`) for a `coder-review` child (and lazily inside `collectUndeliveredAudits` if still `"running"`): resolve final status; on `"completed"`, fetch latest assistant text once via `ctx.session.context({ sessionID: childID })` and store `verdict = extractReviewVerdict(text)`.
    - Update `formatAuditSummary` to render `summarizeFreshCoderReviews(...)` and update the `shouldTriggerCoderSelfReflection` call at `server.ts:4247` to pass `aggregateVerifyStatus: verifySummary.status` and `hasActiveOrCompletedReviewForLatestEdit: reviewSummary.hasActiveOrCompletedForLatestEdit`.

### 2.3 Launch-Bound Verification & Full-Command Summarization (`lib.ts` & `server.ts`)
- Export in `plugins/ab-mode/lib.ts`:
  ```ts
  export type AggregateVerifyStatus = "none" | "passed" | "failed" | "incomplete" | "unknown"
  export interface VerificationSummary {
    status: AggregateVerifyStatus
    missingPlanCommands: string[]
    failedPlanCommands: Array<{ cmd: string; status: VerifyOutcome }>
    failedExtraCommands: Array<{ cmd: string; status: VerifyOutcome }>
    allPlanPassed: boolean
  }
  export function summarizeVerificationState(input: {
    lastEditSeq: number
    lastVerifySeq: number
    lastVerifyStatus: VerifyOutcome | "none"
    planVerifyCommands: string[]
    planVerifyObserved: ReadonlyMap<string, VerifyOutcome>
    extraVerifyByCmd: ReadonlyMap<string, VerifyOutcome>
  }): VerificationSummary
  ```
  - Rules:
    - If `lastEditSeq > 0 && lastVerifySeq < lastEditSeq` (or `lastVerifySeq === 0`): `status: "none"`.
    - Any `"failed"` in `planVerifyObserved` OR `extraVerifyByCmd` -> `status: "failed"` (a subsequent passing lint NEVER flips status back to `"passed"`!).
    - Else if any `"unknown"` in `planVerifyObserved` OR `extraVerifyByCmd` -> `status: "unknown"`.
    - Else if `planVerifyCommands.length > 0` and any plan command is missing -> `status: "incomplete"`.
    - Else if `lastVerifyStatus === "passed"` -> `status: "passed"`.
  - Update `isCoderVerifiedCleanForSpeedGuard`: accept optional `extraVerifyByCmd?: ReadonlyMap<string, VerifyOutcome>`; check `extraVerifyByCmd` FIRST (before the `planVerifyCommands.length === 0` early return and inside `isParallelWave`) and return `false` if any entry is `"failed"` or `"unknown"`.
- In `plugins/ab-mode/server.ts`:
  - Add `inFlightShellEditSeqs: Map<string, number[]>` (keyed by normalized command string), `extraVerifyByCmd: Map<string, VerifyOutcome>`, and `staleVerifyDrops: number` on `CoderAudit`.
  - In `execute.before` for coder `shell`/`bash`: push current `audit.lastEditSeq` into `inFlightShellEditSeqs.get(cmdKey)`.
  - In `execute.after` for coder `shell`/`bash`: shift `startedEditSeq` from `inFlightShellEditSeqs.get(cmdKey)` (default `audit.lastEditSeq`). If `startedEditSeq < audit.lastEditSeq`, increment `audit.staleVerifyDrops`, do NOT update `lastVerifySeq`/`lastVerifyStatus`/`planVerifyObserved`/`extraVerifyByCmd`, and append a brief stale-verify note!
  - For valid current-version verify runs: update `planVerifyObserved` for matched plan commands; if `matchedPlan.length === 0`, record normalized command key -> `status` in `extraVerifyByCmd` (rerunning the same command and passing clears its previous `"failed"`!). Clear `extraVerifyByCmd` on every successful edit alongside `planVerifyObserved`.
  - `formatAuditSummary` renders the headline from `summarizeVerificationState(...)` and lists `failedExtraCommands` + `staleVerifyDrops` when non-empty.

### 2.4 Prefix Cache Stabilization (`ab-mode` & `focus-recap`)
- **`plugins/ab-mode/server.ts`**:
  - Remove `maxRounds` from `syncSessionInstruction` payload (`server.ts:2497`) and update `LIVE_STATE_HEADER` + Phase 3 header text (`774, 890, 962`) to state round budget/counter comes from dispatch/prompt/tool notes.
  - Add `syncedInstructionHashBySession = new Map<string, string>()`: serialize `JSON.stringify(value)` before `entry.put`; if equal to cached hash, return immediately (0 host write); record hash **only after `entry.put` resolves**; delete hash on `entry.remove`, non-primary agent switch, and plugin reload.
  - Preserve `variant` in `resolveSessionMeta` (store `model` as `${providerID}/${id}${variant ? "#" + variant : ""}` and refresh `sessionMetaCache` whenever `ctx.session.switchModel` succeeds). In `session.agent.selected` (`4304-4329`): prefer `data?.model` or fresh `ctx.session.get({ sessionID })` to compare exact `providerID + id + (variant ?? "")` against `parseModelRef(eff.modelAEff)` — skip `ctx.session.switchModel` only on exact match, and refresh `sessionMetaCache`'s `agent`, `model`, and `fetchedAt`.
  - Move `agentDefinitionKey` and `appliedAgentDefinitionKey` **below** `withVariant` / `parseModelRef` (after `server.ts:1455` to avoid TDZ `ReferenceError`), and serialize resolved `[modelARef, modelBRef, reviewARef, reviewBRef, planReviewArchRef, c.language, c.primarySkills]` so config edits producing identical resolved model refs do NOT trigger `ctx.agent.reload()`.
  - On `/ab` same-session task reset (`4777-4788`): clear `contextWatermarkLevel`, `cacheTruncationWarned`, `primaryToolCallCount`, `primaryExploreState`, `hugeReadNudged`, `architectContextNudged`, `planSelfCheckNudged`, `noisyReadNudged`, `hugeExecuteNudged` for that `sessionID`.
- **`plugins/focus-recap/lib.ts` & `server.ts`**:
  - Tighten `decideAnchorUpdate(prev, parsed, force)`:
    - Normalize string arrays (`trim`, collapse spaces, lowercase for set comparison).
    - When `!force && prev && prev.source === "auto" && parsed.pivot !== true`:
      - Compare normalized `constraints` and `outOfScope` sets against `prev`.
      - If no new/changed rule exists (even if `parsed.topic` was reworded), return `{ action: "keep" }`.
      - If a genuinely new/changed rule exists, return `{ action: "replace", topic: prev.topic, constraints: parsed.constraints, outOfScope: parsed.outOfScope }` (preserving `prev.topic` so non-pivot rule additions don't churn the topic wording!).
  - In `plugins/focus-recap/server.ts`: serialize `syncAnchorToSession` per `sessionID` with an in-flight queue/map (`anchorSyncInFlight`) so simultaneous idle + prompt hooks never issue duplicate `entry.put` calls.

### 2.5 Noisy Output & Cache-Truncation Guards + RPC Deblocking (`ab-mode`)
- Export in `plugins/ab-mode/lib.ts`:
  - `isNoisyBinaryOrGeneratedReadPath(filePath: string): boolean` (matches `.png/.jpg/.jpeg/.gif/.webp/.bmp/.ico/.pdf/.zip/.tar/.gz/.wasm/.map`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `*.min.js`, `*.min.css`).
  - `detectCacheTruncation(inputTokens: number, cacheReadTokens: number): boolean` (`inputTokens >= 300_000 && cacheReadTokens < inputTokens * 0.1`).
  - `buildNoisyReadNudge(language, filePath)`, `buildHugeExecuteNudge(language, chars)`, `buildCacheTruncationNudge(language, inputTokens, cacheReadTokens)`.
- In `plugins/ab-mode/server.ts`:
  - In `execute.after` for primary AB agent:
    - On `read` hitting `isNoisyBinaryOrGeneratedReadPath(path)` with output `>= 20_000` chars (or 2nd+ binary/image read in same session): append one-shot `buildNoisyReadNudge` (tracked via `noisyReadNudged: Set<string>`).
    - On `execute` with output `>= 20_000` chars: append one-shot `buildHugeExecuteNudge` (tracked via `hugeExecuteNudged: Set<string>`).
  - Register `await ctx.session.hook("compaction", async (event: any) => ...)` (matching `plugins/focus-recap/server.ts:1748`, plus fallback listener on `session.compacted` event) to immediately clear `contextWatermarkLevel` and `cacheTruncationWarned` for `event.sessionID` — guaranteeing compaction ALWAYS re-arms watermark & truncation checks even after max-tier short-circuit.
  - In `maybeBuildContextWatermarkNudge(rootSessionID)`:
    - Short-circuit (`return undefined`, 0 RPC) if `(contextWatermarkLevel.get(rootSessionID) ?? 0) >= 2 && cacheTruncationWarned.has(rootSessionID)`.
    - Share concurrent calls per `rootSessionID` via `contextWatermarkInFlight: Map<string, Promise<string | undefined>>` with `try/finally` cleanup.
    - If `total < 80_000 && (level > 0 || cacheTruncationWarned.has(rootSessionID))`, also reset `contextWatermarkLevel` to `0` and clear `cacheTruncationWarned` as secondary recovery.
    - Check `detectCacheTruncation(input, cacheRead)` independently of tier 1/2 and emit `buildCacheTruncationNudge` once.
  - In `collectUndeliveredAudits(rootSessionID)`: track `lastAuditPollAt: Map<string, number>`; for a coder whose `live?.status === "running"`, skip `ctx.session.get` if polled `< 3000ms` ago (trusting terminal events to flip `live.status` immediately).
  - Increase `ROOT_META_TTL_MS` from `15_000` to `60_000` and update `sessionMetaCache` immediately on `session.agent.selected` and successful `switchModel`.

## 3. Allowed Files (File-by-File Change Plan)

- `plugins/ab-mode/lib.ts` — Add `PlanSnapshot`, `parsePlanSnapshot`, `readPlanSnapshot`, fenced allowed-files parsing, smarter `extractPlanPathFromText`, `ReviewRunRecord`, `extractReviewVerdict`, `summarizeFreshCoderReviews`, `summarizeVerificationState`, updated `isCoderVerifiedCleanForSpeedGuard`, `isNoisyBinaryOrGeneratedReadPath`, `detectCacheTruncation`, and bilingual nudge builders.
- `plugins/ab-mode/server.ts` — Wire atomic plan snapshots + active-coder sync + `strictScope` `read_error` block, separate `coder-review` dispatch slots vs completion/verdict tracking, launch-bound `inFlightShellEditSeqs` + `extraVerifyByCmd` + `summarizeVerificationState`, `maxRounds` removal from `ab-mode-state` + `syncSessionInstruction` fingerprint dedup + `session.agent.selected` model guard + resolved `agentDefinitionKey` + `/ab` state resets, noisy `read`/`execute` & cache-truncation nudges, and `session.context` / `collectUndeliveredAudits` / `ROOT_META_TTL_MS` RPC deblocking.
- `plugins/focus-recap/lib.ts` — Tighten `decideAnchorUpdate` for non-pivot `auto` anchors so cosmetic rewording returns `{ action: "keep" }` and rule additions preserve `prev.topic`.
- `plugins/focus-recap/server.ts` — Add per-session in-flight serialization (`anchorSyncInFlight`) to `syncAnchorToSession` so concurrent idle + prompt boundaries never duplicate `entry.put`.
- `tests/ab-mode.lib.test.ts` — Add unit tests for all new/updated `plugins/ab-mode/lib.ts` helpers.
- `tests/focus-recap.lib.test.ts` — Update and expand `decideAnchorUpdate` tests for non-pivot cosmetic keep vs material rule additions.
- `tests/ab-mode.hooks.test.ts` — New hook-level replay test suite loading real `plugins/ab-mode/server.ts` via Node 26 `module.registerHooks` + temp `HOME` and simulating host events across all Phase 1 scenarios.

## 4. Atomic Step-by-Step Implementation Guide

1. **Milestone 1 — Pure Helpers & Unit Tests (`plugins/ab-mode/lib.ts`, `plugins/focus-recap/lib.ts`, `tests/*.lib.test.ts`)**
   - Step 1.1: Implement `PlanSnapshot` / `parsePlanSnapshot` / `readPlanSnapshot`, fenced allowed-files extraction, improved `extractPlanPathFromText`, `extractReviewVerdict`, `summarizeFreshCoderReviews`, `summarizeVerificationState`, `extraVerifyByCmd` support on `isCoderVerifiedCleanForSpeedGuard`, `isNoisyBinaryOrGeneratedReadPath`, `detectCacheTruncation`, and bilingual nudge helpers in `plugins/ab-mode/lib.ts`.
   - Step 1.2: Tighten `decideAnchorUpdate` in `plugins/focus-recap/lib.ts` (preserving `plan` stickiness, `force`, `keep: true`, and `pivot: true`, while blocking cosmetic-only `auto` rewrites).
   - Step 1.3: Add comprehensive unit tests in `tests/ab-mode.lib.test.ts` and update/expand `tests/focus-recap.lib.test.ts`. Run `npm test`.
2. **Milestone 2 — Server Integration (`plugins/ab-mode/server.ts`, `plugins/focus-recap/server.ts`)**
   - Step 2.1: Integrate atomic `PlanSnapshot` binding, active-coder live sync, and `strictScope` `read_error` denial in `plugins/ab-mode/server.ts`.
   - Step 2.2: Integrate `pendingFreshReviewSlots`, `freshReviewRuns`, terminal-event/lazy verdict resolution, and `summarizeFreshCoderReviews` in `plugins/ab-mode/server.ts`.
   - Step 2.3: Integrate `inFlightShellEditSeqs` (launch-bound `startedEditSeq`), `extraVerifyByCmd`, `staleVerifyDrops`, and `summarizeVerificationState` in `plugins/ab-mode/server.ts`.
   - Step 2.4: Remove `maxRounds` from `ab-mode-state` (update prompt text + `syncSessionInstruction`), add `syncedInstructionHashBySession` dedup, guard `session.agent.selected`, refine `agentDefinitionKey`, reset task nudge states on `/ab`, add noisy `read`/`execute` + cache-truncation nudges, and wire RPC deblocking (`contextWatermarkInFlight`, max-tier short-circuit, compaction reset, 3s `collectUndeliveredAudits` cooldown, 60s `ROOT_META_TTL_MS`).
   - Step 2.5: Add per-session in-flight serialization to `syncAnchorToSession` in `plugins/focus-recap/server.ts`.
3. **Milestone 3 — Hook-Level Replay Test Suite (`tests/ab-mode.hooks.test.ts`)**
   - Step 3.1: Build a lightweight harness in `tests/ab-mode.hooks.test.ts`:
     - Create ONE file-scoped temp `HOME` (`fs.mkdtempSync`) BEFORE dynamically importing `plugins/ab-mode/server.ts` (because `CONFIG_DIR`/`PLAN_DIR` are module-level constants evaluated once at ESM import time); clean up `ab-mode.json` between tests and delete the shared temp `HOME` in file-level `after(...)`. Each test uses its own isolated temp `workdir`.
     - Register `node:module` `registerHooks` stubbing `@opencode/plugin` (`Plugin.define = (def) => def`) and `@opencode/plugin/rpc` (`Rpc` / `defineRpc` schema/contract pass-through) plus mapping relative `./lib.js` / `./rpc.js` to `.ts`.
     - Implement the full mock `ctx` surface required by `setup(ctx)`: `location.directory`, `storage.get/set`, `agent.transform/reload`, `tool.hook/transform`, `command.transform`, `permission.hook/list`, `session.{get,context,hook,prompt,create,synthetic,switchModel,switchAgent,interrupt,instructions:{entry:{put,remove}}}`, `event.subscribe({ signal })` (controllable async iterable that terminates cleanly on abort), and `rpc.register` (returning `{ events: { emit: async () => {} }, dispose: () => {} }`). Always invoke the returned plugin `dispose()` in `t.after(...)` so watchdog timers and `fs.watch` never hang `node --test`.
   - Step 3.2: Write end-to-end hook replay tests covering plan switching/deletion/read_error, parallel dual-coder isolation, `coder-review` dispatch/cancel/stale/parallel-cap, test-fail + lint-pass + late-verify + rerun-pass, `syncSessionInstruction` dedup & `maxRounds` omission, `session.context` short-circuit/in-flight/compaction hook reset, and noisy `read`/`execute` nudges.

## 5. Edge Cases & Error Handling

- **Parallel Coder Interleaving**: Never read `state.allowedFiles`/`state.verifyCommands` lazily from mutable parent `ABSessionState` after another coder may have overwritten it; pass `dispatchSnap` via `WeakMap<object, PlanSnapshot>` on `event.input` (or `event.callID`), with `execute.after` fallback parsing `event.input.prompt` directly — never share by `waveKey`.
- **Stale `pendingFreshReviewSlots` Leak**: Always decrement `pendingFreshReviewSlots` (floor 0) on `execute.after` for BOTH `event.status !== "completed"` early-return (`server.ts:3867-3882`) and completed/missing-`childSessionID` paths, and reset `pendingFreshReviewSlots = 0` on new round dispatch.
- **`inFlightShellEditSeqs` Queue Drift**: Cap per-command queue length (e.g., max 16), clear queues on coder reset/plan change, and gracefully default to `audit.lastEditSeq` if `execute.before` was missed.
- **Unreachable `ctx.session.context` on Verdict Fetch**: Wrap verdict fetch in `try/catch`; on error store `verdict: "UNKNOWN"` without throwing or blocking `collectUndeliveredAudits`.
- **Hook Test Timer & `HOME` Isolation**: `server.ts` evaluates `CONFIG_DIR`/`PLAN_DIR` once at module import and starts a 15s `setInterval` watchdog + `fs.watch`. Keep ONE file-scoped temp `HOME` cleaned in file-level `after(...)`, give each test its own temp `workdir`, and always call the plugin's `dispose()` in `t.after(...)`.
- **Map Memory Bounds**: Prune new maps (`syncedInstructionHashBySession`, `cacheTruncationWarned`, `noisyReadNudged`, `hugeExecuteNudged`, `lastAuditPollAt`, `reviewParentCoderByChild`, `contextWatermarkInFlight`) using the existing `> 500` cap / `pruneStaleLiveStates` pattern.

## 6. Test Plan

- `tests/ab-mode.lib.test.ts`:
  - `parsePlanSnapshot` & `readPlanSnapshot`: valid plan, fenced code block Allowed Files, missing sections (clears old), unreadable file (`parseStatus: "read_error"`), stable content hash.
  - `extractPlanPathFromText`: multi-plan prompt with old reference + new target plan, explicit `Execute:` cue, existing single-plan & `issues/` exclusion cases.
  - `extractReviewVerdict` & `summarizeFreshCoderReviews`: PASS, CHANGES_REQUESTED, UNKNOWN, running-only, failed/cancelled, stale after newer `lastEditSeq`.
  - `summarizeVerificationState` & `isCoderVerifiedCleanForSpeedGuard`: test fail + lint pass -> `failed`; missing plan cmd -> `incomplete`; extra cmd rerun pass clears failure -> `passed`; unknown output -> `unknown`.
  - `isNoisyBinaryOrGeneratedReadPath` & `detectCacheTruncation` & bilingual nudge builders.
- `tests/focus-recap.lib.test.ts`:
  - `decideAnchorUpdate`: auto anchor + `pivot: false` + reworded topic & same rules -> `keep`; auto anchor + `pivot: false` + newly added constraint -> `replace` preserving `prev.topic`; `pivot: true` -> `replace` with new topic; `plan` stickiness & `force: true` preserved.
- `tests/ab-mode.hooks.test.ts`:
  - Real `plugins/ab-mode/server.ts` hook replay for all 6 scenarios listed in Milestone 3 Step 3.2.

## 7. Verification Commands

```bash
npm test
node --check plugins/ab-mode/lib.ts && node --check plugins/ab-mode/server.ts && node --check plugins/focus-recap/lib.ts && node --check plugins/focus-recap/server.ts
```

Passing criteria:
- `npm test` exits 0 with all existing tests + all new unit & hook-replay tests passing (0 failures, 0 skipped, process exits cleanly without hanging timers).
- `node --check` exits 0 on all 4 modified plugin files.

## 8. Self-Check Checklist for Model B

- [ ] No edits to `rpc.ts`, `tui.tsx`, `package.json`, or unrelated `.opencode/docs/*` files.
- [ ] `maxRounds` is NOT in `ab-mode-state` entry; adding/resetting rounds produces 0 `instructions.entry.put` calls.
- [ ] `syncSessionInstruction` records fingerprint ONLY after `entry.put` resolves and clears it on `entry.remove` / reload / error.
- [ ] Plan snapshot replacement atomically clears old `allowedFiles`/`verifyCommands` when new plan has valid empty/missing sections, and blocks writes under `strictScope` on `read_error`.
- [ ] `coder-review` dispatch never reports `YES` until completion on the latest `lastEditSeq`, and parallel dispatches cannot bypass `MAX_FRESH_CODER_REVIEWS_PER_ROUND`.
- [ ] Test fail followed by lint pass never reports `PASSED`, and late-arriving verification started before a newer edit never overwrites newer state.
- [ ] `tests/ab-mode.hooks.test.ts` runs under plain `npm test`, uses an isolated temp `HOME`, cleans up all timers/watchers, and never touches the user's real `~/.config/opencode/`.
- [ ] Run `git status`, `git diff`, and all Section 7 verification commands AFTER the final edit; complete Stage B fresh `coder-review` before returning.

## Post-Review Supplement & Final Outcome

### Review Summary & Iterations
- **Verdict**: `PASS` after **3 Coder rounds** (Round 1 parallel full implementation across 2 disjoint workstreams + Round 2 targeted fixes from blind `architect-review` + Round 3 1-line `verdictValue` underscore fix).
- **Plan Blind Review (`A + B`: `plan-review-arch` + `plan-review-impl`)**: Adopted 7 blocking plan refinements before coding (`ctx.session.hook("compaction")` reset, `agentDefinitionKey` TDZ ordering below `withVariant`, `variant`-preserving model equality, `WeakMap(event.input)` + `prompt` fallback instead of `waveKey`, unified `summarizeVerificationState` in `shouldTriggerCoderSelfReflection` & Speed Guard, `pendingFreshReviewSlots` release on early-return failure paths, and file-scoped shared temp `HOME` + full mock `ctx` in hook tests).
- **Code Review (`hybrid` with fresh zero-context `architect-review` in `effort=high`)**:
  - `[R2-1]` Fixed `extractReviewVerdict` in `plugins/ab-mode/lib.ts` so standard `- **Verdict**: PASS` + `- **Blocking Findings**: None` reports are never misclassified as `CHANGES_REQUESTED`, and added `CLEAN` / `FIX_NEEDED` matching for `coder-review`.
  - `[R2-2]` Cleared `syncedInstructionHashBySession` in the `catch` path of `syncSessionInstruction` (`plugins/ab-mode/server.ts`) and added hook-level retry regression coverage.
  - `[R2-3]` Fixed `decideAnchorUpdate` (`plugins/focus-recap/lib.ts`) to resolve omitted `constraints`/`outOfScope` fallback arrays BEFORE `hasSubstantiveRuleChange`, eliminating false `replace` churn on partial helper responses.
  - `[R3-1]` Preserved intra-word underscores (`NO_BLOCKING`, `FIX_NEEDED`, `CHANGES_REQUESTED`) when stripping markdown formatting on explicit `Verdict:` lines in `extractReviewVerdict`.

### Plan vs Final Implementation Delta
- Implemented strictly as planned; added minor hardening discovered during blind reviews (`decideAnchorUpdate` symmetric removal check + omitted-field fallback before diffing, `extractReviewVerdict` `CLEAN`/`FIX_NEEDED` support, and `session.agent.selected` fallback `session.get` on missing payload fields). Zero edits to `rpc.ts`, `tui.tsx`, `package.json`, or unrelated docs.

### Final Changed Files & Verification Evidence
- **Changed / Added Files**:
  - `plugins/ab-mode/lib.ts`
  - `plugins/ab-mode/server.ts`
  - `plugins/focus-recap/lib.ts`
  - `plugins/focus-recap/server.ts`
  - `tests/ab-mode.lib.test.ts`
  - `tests/focus-recap.lib.test.ts`
  - `tests/ab-mode.hooks.test.ts` (new)
  - `.opencode/docs/issues/2026-12-18-ab-efficiency-plan-review.md` (new)
  - `.opencode/docs/plans/2026-12-18-ab-mode-phase1-correctness-cache-noise-rpc.md` (new)
- **Post-Edit Verification (Objective Coder Audit + Architect independent re-run)**:
  - `npm test` → **exit 0** (`tests 96 / pass 96 / fail 0 / skipped 0`, 576ms, clean exit with zero hanging timers)
  - `node --check plugins/ab-mode/lib.ts && node --check plugins/ab-mode/server.ts && node --check plugins/focus-recap/lib.ts && node --check plugins/focus-recap/server.ts` → **exit 0**

### Next Follow-Up (Phase 2)
- After verifying Phase 1 stability in daily sessions, proceed to Phase 2: blind-review cold-start navigation preloading (`git diff --stat` + file list + audit summary), `coder` wall-clock optimization (incremental vs full Section 7 verification + parallel wave heuristics + >60s latency attribution), and lossless Architect/Investigator prompt deduplication.
