import { test } from "node:test"
import assert from "node:assert/strict"
import {
  EFFORT_PRESETS,
  applyDefaultVariant,
  classifyExitCode,
  extractSessionIDFromText,
  formatDurationMs,
  isSessionIDLike,
  isVerifyCommand,
  isWriteShellCommand,
  matchPlanVerifyCommand,
  parseAllowedFilesFromPlanContent,
  parseEffort,
  parseRoundDirective,
  parseVerifyCommandsFromPlanContent,
  TEMP_WRITE_ROOTS,
} from "../plugins/ab-mode/lib.ts"

test("isWriteShellCommand: detects file/git/package mutations", () => {
  const writes = [
    "rm -rf build",
    "  mv a b",
    "cd src && cp a.ts b.ts",
    "echo hi > out.txt",
    "cat <<EOF > src/a.ts\nx\nEOF",
    "sed -i 's/a/b/' src/a.ts",
    "sed -e 's/a/b/' -i.bak f",
    "perl -pi -e 's/a/b/' f",
    `python3 -c "open('a.py','w').write('x')"`,
    `node -e "require('fs').writeFileSync('a','b')"`,
    "find . -name '*.log' | xargs rm",
    "find . -name '*.tmp' -delete",
    "git restore src/a.ts",
    "git stash",
    "git stash pop",
    "git branch -D feature",
    "git -C repo commit -m x",
    "npm install lodash",
    "pnpm add zod",
    "pip install requests",
    "awk '{print > \"out.txt\"}' f",
    "ls | tee notes.txt",
    "tar -xzf a.tgz",
  ]
  for (const c of writes) assert.equal(isWriteShellCommand(c), true, c)
})

test("isWriteShellCommand: read-only commands pass", () => {
  const reads = [
    "git status",
    "git diff -- src/a.ts",
    "git log --oneline -n 5",
    "git stash list",
    "git stash show -p",
    "git branch -a",
    "grep -rn 'a > b' src",
    "rg 'x' src 2>/dev/null",
    "npm test 2>&1 | tail -50",
    "pytest -q > /dev/null 2>&1",
    "sed -n '1,40p' src/a.ts",
    "cat package.json",
    "ls -la &>/dev/null",
    "awk '$1 > 5 {print $2}' f",
  ]
  for (const c of reads) assert.equal(isWriteShellCommand(c), false, c)
})

test("isWriteShellCommand: allowed roots permit scratch & plan writes", () => {
  const roots = [...TEMP_WRITE_ROOTS, "/Users/me/.opencode/plan/", ".opencode/plans/"]
  assert.equal(isWriteShellCommand("python repro.py > /tmp/out.txt 2>&1", { allowedWriteRoots: roots }), false)
  assert.equal(isWriteShellCommand("npm test | tee /tmp/test.log", { allowedWriteRoots: roots }), false)
  assert.equal(isWriteShellCommand("echo x > $TMPDIR/a", { allowedWriteRoots: roots }), false)
  assert.equal(isWriteShellCommand("echo x > src/a.ts", { allowedWriteRoots: roots }), true)
  assert.equal(isWriteShellCommand("npm test | tee src/log", { allowedWriteRoots: roots }), true)
})

test("session id extraction is strict", () => {
  assert.equal(extractSessionIDFromText("修复了 sessionStorage 的读取问题"), undefined)
  assert.equal(extractSessionIDFromText("working in the background (sessionID: ses_01ABCdef234567)"), "ses_01ABCdef234567")
  assert.equal(isSessionIDLike("ses_abc123XYZ"), true)
  assert.equal(isSessionIDLike("session"), false)
})

test("parseRoundDirective: requires 轮/rounds, ignores ordinary numbers", () => {
  for (const t of ["把请求超时调到 30 秒", "给接口增加 3 次重试", "字体大小改为 14", "失败后再加 2 次重试", "继续", "max retries = 5"]) {
    assert.equal(parseRoundDirective(t), null, t)
  }
  assert.deepEqual(parseRoundDirective("再加 2 轮"), { kind: "add", n: 2 })
  assert.deepEqual(parseRoundDirective("add 3 more rounds"), { kind: "add", n: 3 })
  assert.deepEqual(parseRoundDirective("轮数调到 8"), { kind: "set", n: 8 })
  assert.deepEqual(parseRoundDirective("最大轮数改为6"), { kind: "set", n: 6 })
  assert.deepEqual(parseRoundDirective("设为 5 轮"), { kind: "set", n: 5 })
  assert.deepEqual(parseRoundDirective("rounds=4"), { kind: "set", n: 4 })
  assert.deepEqual(parseRoundDirective("重置轮次"), { kind: "reset" })
  assert.deepEqual(parseRoundDirective("多跑几轮吧"), { kind: "expand" })
})

test("verification recognition: positive list + plan commands", () => {
  assert.equal(isVerifyCommand("mkdir -p build"), false)
  assert.equal(isVerifyCommand("npm install"), false)
  assert.equal(isVerifyCommand("python script.py"), false)
  assert.equal(isVerifyCommand("npm test"), true)
  assert.equal(isVerifyCommand("pnpm run typecheck"), true)
  assert.equal(isVerifyCommand("cargo test -p core"), true)
  assert.equal(isVerifyCommand("./gradlew :app:testDebugUnitTest"), true)
  assert.equal(isVerifyCommand("python scripts/repro_crash.py --case 3", ["python scripts/repro_crash.py"]), true)
  assert.equal(matchPlanVerifyCommand("cd app &&  make  verify", ["make verify"]), "make verify")
})

test("classifyExitCode: unknown exit code is NOT treated as pass", () => {
  assert.equal(classifyExitCode(0, false), "passed")
  assert.equal(classifyExitCode(1, false), "failed")
  assert.equal(classifyExitCode(undefined, false), "unknown")
  assert.equal(classifyExitCode(0, true), "failed")
})

const PLAN = `# Fix crash

## 3. Allowed Files
- \`src/a.ts\` (Modify) — logic
- \`tests/a.test.ts\` (Create)
- see https://example.com

## 7. Verification Commands
- \`npm test -- a.test.ts\`
- \`npx tsc --noEmit\`
\`\`\`bash
# repro
$ python scripts/repro.py --case 3
\`\`\`

## 8. Self-Check
- \`src/other.ts\`
`

test("plan parsing: allowed files & verification commands", () => {
  assert.deepEqual(parseAllowedFilesFromPlanContent(PLAN).sort(), ["src/a.ts", "tests/a.test.ts"])
  assert.deepEqual(parseVerifyCommandsFromPlanContent(PLAN), [
    "npm test -- a.test.ts",
    "npx tsc --noEmit",
    "python scripts/repro.py --case 3",
  ])
})

// ---- Regression cases from independent review ----

test("verify recognition is anchored to the command position", () => {
  for (const c of ["cat jest.config.js", "grep -rn pytest .", "cat eslint.config.js", "ls node_modules/.bin/tsc", "rg vitest src"]) {
    assert.equal(isVerifyCommand(c), false, c)
  }
  for (const c of ["cd app && npm test", "CI=1 npx vitest run", "uv run pytest -q", "python -m pytest tests", "time cargo test"]) {
    assert.equal(isVerifyCommand(c), true, c)
  }
})

test("plan command match is forward-only (fragments never count)", () => {
  assert.equal(matchPlanVerifyCommand("cd repo", ["cd repo && npm test"]), undefined)
  assert.equal(matchPlanVerifyCommand("npm run", ["npm run test:unit"]), undefined)
  assert.equal(matchPlanVerifyCommand("npm run test", ["npm run test:unit"]), undefined)
  assert.equal(matchPlanVerifyCommand("cd repo && npm test", ["npm test"]), "npm test")
  assert.equal(isVerifyCommand("cd repo", ["cd repo && npm test"]), false)
})

test("negated round requests never expand the budget", () => {
  for (const t of ["no more rounds please", "不要再加轮数了", "别再加 2 轮了", "don't add more rounds"]) {
    assert.equal(parseRoundDirective(t), null, t)
  }
})

test("temp-dir carve-out covers binaries; traversal and absolute rm paths caught", () => {
  const roots = TEMP_WRITE_ROOTS
  for (const c of ["mkdir -p /tmp/review", "rm /tmp/x", `echo hi > "/tmp/x"`, "touch /tmp/a /tmp/b"]) {
    assert.equal(isWriteShellCommand(c, { allowedWriteRoots: roots }), false, c)
  }
  for (const c of ["command rm -rf src", "/bin/rm -rf src", "echo x > /tmp/../Users/me/src/a.ts", "rm /tmp/x src/a.ts", "sudo rm -rf build"]) {
    assert.equal(isWriteShellCommand(c, { allowedWriteRoots: roots }), true, c)
  }
})

test("read-only commands previously misflagged", () => {
  for (const c of ["[[ a > b ]] && echo ok", `python -c "import sys; sys.stdout.write('x')"`, "git tag -l", "git tag", "git worktree list", "unzip -l a.zip", "git config --get user.name"]) {
    assert.equal(isWriteShellCommand(c), false, c)
  }
})

test("plan prose in backticks is not a verification command", () => {
  const plan = `## 7. Verification Commands
- Run \`npm test\` and expect \`all tests pass\` with \`exit code 0\`.
- Repro: \`./scripts/repro.sh\`
- Touch \`src/a.ts\` only
`
  assert.deepEqual(parseVerifyCommandsFromPlanContent(plan), ["npm test", "./scripts/repro.sh"])
})

test("effort parsing and preset guarantees", () => {
  assert.equal(parseEffort("low"), "low")
  assert.equal(parseEffort("fast"), "low")
  assert.equal(parseEffort("medium"), "medium")
  assert.equal(parseEffort("balanced"), "medium")
  assert.equal(parseEffort("high"), "high")
  assert.equal(parseEffort("thorough"), "high")
  assert.equal(parseEffort("invalid"), undefined)

  // Medium keeps Coder at medium accuracy (NOT low) while disabling redundant coder-review
  assert.equal(EFFORT_PRESETS.medium.modelBVariant, "medium")
  assert.equal(EFFORT_PRESETS.medium.freshCoderReview, false)
  assert.equal(EFFORT_PRESETS.medium.planReviewMode, "auto")
  // High enables full blind checks
  assert.equal(EFFORT_PRESETS.high.planReviewMode, "always")
  assert.equal(EFFORT_PRESETS.high.freshCoderReview, true)
  assert.equal(EFFORT_PRESETS.high.modelBVariant, "medium")
  // Low skips all blind checks
  assert.equal(EFFORT_PRESETS.low.planReviewMode, "off")
  assert.equal(EFFORT_PRESETS.low.freshCoderReview, false)
  assert.equal(EFFORT_PRESETS.low.reviewMode, "stateful")
})

test("applyDefaultVariant preserves user explicit #variant and appends default otherwise", () => {
  assert.equal(applyDefaultVariant("google/gemini-2.5-pro", "medium"), "google/gemini-2.5-pro#medium")
  assert.equal(applyDefaultVariant("google/gemini-2.5-pro#xhigh", "low"), "google/gemini-2.5-pro#xhigh")
  assert.equal(applyDefaultVariant("deepseek/deepseek-chat", undefined), "deepseek/deepseek-chat")
  assert.equal(applyDefaultVariant("", "low"), "")
  assert.equal(applyDefaultVariant("invalid-no-slash", "low"), "invalid-no-slash")
})

test("formatDurationMs formats seconds and minutes cleanly", () => {
  assert.equal(formatDurationMs(0), "0s")
  assert.equal(formatDurationMs(42_000), "42s")
  assert.equal(formatDurationMs(65_000), "1m05s")
  assert.equal(formatDurationMs(600_000), "10m00s")
})

// ---- Review-fix coverage (verify detection, masked pipes, plan paths, variants, budgets) ----
import {
  classifyVerifyRun,
  collectDeclaredVariants,
  looksLikeVerifyTool,
  normalizeVerifySegment,
  verifyExitMaskedByPipe,
} from "../plugins/ab-mode/lib.ts"

test("normalizeVerifySegment / looksLikeVerifyTool: venv paths, env vars and wrappers", () => {
  assert.equal(normalizeVerifySegment(".venv/bin/python -m pytest -q"), "python -m pytest -q")
  assert.equal(normalizeVerifySegment("CI=1 timeout 300 npx vitest run"), "npx vitest run")
  assert.ok(looksLikeVerifyTool(".venv/bin/python -m pytest tests/"))
  assert.ok(looksLikeVerifyTool(".venv/bin/pytest -x"))
  assert.ok(looksLikeVerifyTool("timeout 600 pytest -q"))
  assert.ok(looksLikeVerifyTool("cd app && ./gradlew test"))
  assert.ok(!looksLikeVerifyTool("ls -la .venv/bin"))
  assert.ok(!looksLikeVerifyTool("cat pytest.ini"))
})

test("verifyExitMaskedByPipe: only non-final verify stages without pipefail", () => {
  assert.ok(verifyExitMaskedByPipe("pytest -q | tail -20"))
  assert.ok(verifyExitMaskedByPipe("cd x && npm test 2>&1 | head -50"))
  assert.ok(!verifyExitMaskedByPipe("set -o pipefail; pytest -q | tail -20"))
  assert.ok(!verifyExitMaskedByPipe("pytest -q || echo failed"))
  assert.ok(!verifyExitMaskedByPipe("git diff | cat && pytest -q"))
})

test("classifyVerifyRun: output failure wins, masked pass needs a pass signature", () => {
  const run = (command: string, exitCode: number | undefined, output: string, toolFailed = false) =>
    classifyVerifyRun({ command, exitCode, toolFailed, output })
  assert.equal(run("pytest -q", 0, "12 passed in 1.2s"), "passed")
  assert.equal(run("pytest -q", 1, "1 failed"), "failed")
  assert.equal(run("pytest -q || true", 0, "FAILED tests/test_a.py::test_x - assert 1 == 2\n1 failed, 3 passed"), "failed")
  assert.equal(run("pytest -q | tail -5", 0, "3 passed in 0.4s"), "passed")
  assert.equal(run("pytest -q | tail -5", 0, "collected 0 items"), "unknown")
  assert.equal(run("npx tsc --noEmit | head", 0, "src/a.ts(3,1): error TS2304: Cannot find name 'x'."), "failed")
  assert.equal(run("pytest -q", undefined, "", true), "failed")
})

test("parseAllowedFilesFromPlanContent: drops symbols/prose, expands real dirs", () => {
  const plan = [
    "## Allowed Files",
    "- `src/app/main.ts`",
    "- `TemplateBriefComposer.Compose` (symbol)",
    "- `if/elif` branch",
    "- `foo(bar)`",
    "- `src/components` — directory",
    "- `docs/*.md`",
    "- `Makefile`",
    "- `.env.example`",
    "- `Foo::bar`",
  ].join("\n")
  const stat = (p: string) => (p === "src/components" ? "dir" : undefined) as "dir" | undefined
  const files = parseAllowedFilesFromPlanContent(plan, stat)
  assert.deepEqual(
    files.sort(),
    ["src/app/main.ts", "src/components/**", "docs/*.md", "Makefile", ".env.example"].sort(),
  )
})

test("collectDeclaredVariants + applyDefaultVariant gating: never invent an undeclared variant", () => {
  const declared = collectDeclaredVariants([
    { providers: { google: { models: { "gemini-4-neon": { variants: { high: {}, low: {} } } } } } },
    { provider: { "llm-v2": { models: { "deepseek-v4.1-flash-1017": {} } } } },
    null,
    "junk",
  ])
  assert.deepEqual([...(declared.get("google/gemini-4-neon") ?? [])].sort(), ["high", "low"])
  assert.equal(declared.has("llm-v2/deepseek-v4.1-flash-1017"), false)
  const supports = (spec: string, v: string) => declared.get(spec)?.has(v) ?? false
  assert.equal(applyDefaultVariant("google/gemini-4-neon", "high", supports), "google/gemini-4-neon#high")
  assert.equal(applyDefaultVariant("google/gemini-4-neon", "max", supports), "google/gemini-4-neon")
  assert.equal(applyDefaultVariant("llm-v2/deepseek-v4.1-flash-1017", "high", supports), "llm-v2/deepseek-v4.1-flash-1017")
  assert.equal(applyDefaultVariant("google/gemini-4-neon#low", "high", supports), "google/gemini-4-neon#low")
})

test("EFFORT_PRESETS: reviewer wall-clock budget grows with effort", () => {
  const { low, medium, high } = EFFORT_PRESETS
  assert.ok(low.reviewTimeBudgetMs > 0)
  assert.ok(low.reviewTimeBudgetMs < medium.reviewTimeBudgetMs)
  assert.ok(medium.reviewTimeBudgetMs < high.reviewTimeBudgetMs)
})

import {
  DOCS_ISSUES_REL_DIR,
  DOCS_PLANS_REL_DIR,
  DOCS_REL_DIR,
  collectMcpServerNames,
  extractPlanPathFromText,
  isPlanDocPath,
  mcpToolDenyRules,
} from "../plugins/ab-mode/lib.ts"

test("collectMcpServerNames + mcpToolDenyRules: V2/V1 shapes, sanitized prefixes, never deny execute", () => {
  const names = collectMcpServerNames([
    { mcp: { servers: { linear: {}, "voc-portal": {} } } },
    { mcp: { slack: { type: "local" } } },
    {},
  ])
  assert.deepEqual(names.sort(), ["linear", "slack", "voc-portal"])
  const actions = mcpToolDenyRules(names).map((r) => r.action)
  for (const a of ["linear_*", "voc-portal_*", "voc_portal_*", "slack.*", "opencode_*", "opencode.*"]) {
    assert.ok(actions.includes(a), a)
  }
  assert.ok(!actions.includes("execute"))
  assert.ok(!actions.some((a) => a === "*" || a === "*_*"))
})

test("isPlanDocPath & extractPlanPathFromText: supports .opencode/docs/plans and ignores issues/", () => {
  const workdir = "/Users/me/proj"
  const legacyDir = "/Users/me/.opencode/plan"

  assert.equal(isPlanDocPath(`${DOCS_PLANS_REL_DIR}/2026-12-15-auth.md`, workdir, legacyDir), true)
  assert.equal(isPlanDocPath(`${DOCS_REL_DIR}/flat-plan.md`, workdir, legacyDir), true)
  assert.equal(isPlanDocPath(".opencode/plans/legacy.md", workdir, legacyDir), true)
  assert.equal(isPlanDocPath("/Users/me/.opencode/plan/proj-auth.md", workdir, legacyDir), true)
  // Issue/Q&A docs and non-markdown or source files are NOT coding plans:
  assert.equal(isPlanDocPath(`${DOCS_ISSUES_REL_DIR}/2026-12-15-why-oom.md`, workdir, legacyDir), false)
  assert.equal(isPlanDocPath(`${DOCS_PLANS_REL_DIR}/notes.txt`, workdir, legacyDir), false)
  assert.equal(isPlanDocPath("src/index.ts", workdir, legacyDir), false)

  const existing = new Set([
    "/Users/me/proj/.opencode/docs/issues/2026-12-15-why-oom.md",
    "/Users/me/proj/.opencode/docs/plans/2026-12-15-fix-oom.md",
    "/Users/me/proj/.opencode/docs/overview.md",
    "/Users/me/.opencode/plan/proj-old.md",
  ])
  const exists = (p: string) => existing.has(p)

  // Skips issues/ and prefers docs/plans/ over flat docs/
  assert.equal(
    extractPlanPathFromText(
      "Context: .opencode/docs/issues/2026-12-15-why-oom.md, overview: .opencode/docs/overview.md, plan: .opencode/docs/plans/2026-12-15-fix-oom.md",
      workdir,
      exists,
    ),
    "/Users/me/proj/.opencode/docs/plans/2026-12-15-fix-oom.md",
  )
  // Issue doc alone does not match as an execution plan
  assert.equal(
    extractPlanPathFromText("See `.opencode/docs/issues/2026-12-15-why-oom.md`", workdir, exists),
    undefined,
  )
  // Legacy ~/.opencode/plan/ still works
  assert.equal(
    extractPlanPathFromText("Execute `/Users/me/.opencode/plan/proj-old.md`", workdir, exists),
    "/Users/me/.opencode/plan/proj-old.md",
  )
})

test("isWriteShellCommand: inline interpreter writes into allowed temp roots are not flagged", () => {
  const roots = [...TEMP_WRITE_ROOTS, ".opencode/plans/"]
  const tempCmd = [
    "POC=/private/var/folders/mj/abc/T/opencode/hindsight-poc",
    "$POC/.venv/bin/python - <<'PYEOF'",
    'from pathlib import Path',
    'POC = Path("/private/var/folders/mj/abc/T/opencode/hindsight-poc")',
    'mlx_log = open(POC / "mlx.log", "w")',
    "PYEOF",
  ].join("\n")
  assert.equal(isWriteShellCommand(tempCmd, { allowedWriteRoots: roots }), false)
  assert.equal(
    isWriteShellCommand(`python3 -c "open('/tmp/out.log','w').write('x')"`, { allowedWriteRoots: roots }),
    false,
  )
  const srcCmd = `python3 -c "open('src/a.py','w').write('x')"`
  assert.equal(isWriteShellCommand(srcCmd, { allowedWriteRoots: roots }), true)
  const unresolved = `python3 -c "open(unknown_var,'w')"`
  assert.equal(isWriteShellCommand(unresolved, { allowedWriteRoots: roots }), true)
})

test("isWriteShellCommand: allows writing into .opencode/docs/ when in allowedWriteRoots", () => {
  const roots = [...TEMP_WRITE_ROOTS, `${DOCS_REL_DIR}/`, ".opencode/plans/"]
  assert.equal(
    isWriteShellCommand("mkdir -p .opencode/docs/plans", { allowedWriteRoots: roots }),
    false,
  )
  assert.equal(
    isWriteShellCommand("echo hi > .opencode/docs/issues/2026-12-15-q.md", { allowedWriteRoots: roots }),
    false,
  )
  assert.equal(
    isWriteShellCommand("echo hi > src/app.ts", { allowedWriteRoots: roots }),
    true,
  )
})
