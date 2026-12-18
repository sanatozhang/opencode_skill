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

// ---- Heredoc stripping, session done detection, live reconcile, explore model, presets ----
import {
  isSessionDoneFromInfo,
  parseExploreModelSpec,
  reconcileRootLiveItems,
  stripHeredocBodies,
} from "../plugins/ab-mode/lib.ts"

test("stripHeredocBodies: strips non-interpreter bodies, preserves header and shell-interpreter bodies", () => {
  const py = "python3 - <<'EOF'\nif x > 0:\n    print(x)\nEOF"
  assert.equal(stripHeredocBodies(py), "python3 - <<'EOF'\nEOF")

  const cat = "cat <<EOF > src/a.ts\nhello > world\nEOF\necho done"
  assert.equal(stripHeredocBodies(cat), "cat <<EOF > src/a.ts\nEOF\necho done")

  // Tab-indented closing delimiter with <<-EOF
  const dashed = "cat <<-EOF > src/a.ts\n\tbody > x\n\tEOF\necho after"
  assert.equal(stripHeredocBodies(dashed), "cat <<-EOF > src/a.ts\n\tEOF\necho after")

  // Shell-interpreter heredoc body stays intact
  const bash = "bash <<'EOF'\nrm -rf src/\nEOF"
  assert.equal(stripHeredocBodies(bash), bash)
  const sh = "cat foo | sh <<-END\n\techo hi > src/a\nEND"
  assert.equal(stripHeredocBodies(sh), sh)
  // Shell interpreter to the RIGHT of the heredoc in the same pipeline also keeps the body
  const pipedBash = "cat <<'EOF' | bash\nrm -rf src/\nEOF"
  assert.equal(stripHeredocBodies(pipedBash), pipedBash)
  const pipedSh = "cat <<'EOF' | sh\necho hi > src/a.ts\nEOF"
  assert.equal(stripHeredocBodies(pipedSh), pipedSh)

  // Non-interpreter pipeline still strips its heredoc body
  const pipedGrep = "cat <<'EOF' | grep foo\na > b\nEOF"
  assert.equal(stripHeredocBodies(pipedGrep), "cat <<'EOF' | grep foo\nEOF")

  // `<<` inside quotes is not treated as a heredoc opener
  const quoted = 'echo "a << b"\nnext line'
  assert.equal(stripHeredocBodies(quoted), quoted)
})

test("isWriteShellCommand: heredoc payload comparisons do not false-positive, interpreter payloads still caught", () => {
  const reads = [
    "python3 - <<'EOF'\nif x > 0:\n    print('ok >= 1')\nEOF",
    "node - <<'EOF'\nconst ok = a > b\nconsole.log(ok)\nEOF",
    "psql - <<'SQL'\nSELECT * FROM users WHERE id > 5;\nSQL",
    "cat <<-EOF\n\tvalue > 3\n\tEOF",
    "cat <<'EOF' | grep foo\na > b\nEOF",
  ]
  for (const c of reads) assert.equal(isWriteShellCommand(c), false, c)

  const writes = [
    "bash <<'EOF'\nrm -rf src/\nEOF",
    "sh <<EOF\necho hi > src/a.ts\nEOF",
    "zsh <<'EOF'\ncat <<INNER > src/a.ts\nx\nINNER\nEOF",
    "cat <<EOF > src/a.ts\nbody > text\nEOF",
    "cat <<'EOF' | bash\nrm -rf src/\nEOF",
    "cat <<'EOF' | sh\necho hi > src/a.ts\nEOF",
    "cat <<'EOF' | bash && echo done\nrm -rf src/\nEOF",
    "python3 - <<'EOF'\nopen('src/a.py', 'w').write('x')\nEOF",
    "python3 - <<'EOF'\nopen('src/a.py','w')\nEOF",
  ]
  for (const c of writes) assert.equal(isWriteShellCommand(c), true, c)

  // Python heredoc explicitly writing inside an allowed temp root is still not flagged.
  const roots = [...TEMP_WRITE_ROOTS]
  assert.equal(
    isWriteShellCommand("python3 - <<'EOF'\nopen('/tmp/out.log', 'w').write('x')\nEOF", { allowedWriteRoots: roots }),
    false,
  )
  assert.equal(
    isWriteShellCommand("python3 - <<'EOF'\nopen('src/a.py', 'w').write('x')\nEOF", { allowedWriteRoots: roots }),
    true,
  )
})

test("isSessionDoneFromInfo: active running state wins over stale outcome", () => {
  // Busy time ahead of idle time with stale prior-round outcome => still running
  assert.deepEqual(isSessionDoneFromInfo({ outcome: "succeeded", time: { busy: 200, idle: 100 } }), { done: false })
  // Active status wins even with prior outcome and busy === idle
  assert.deepEqual(isSessionDoneFromInfo({ status: "running", outcome: "succeeded" }), { done: false })
  assert.deepEqual(isSessionDoneFromInfo({ status: "busy", outcome: "succeeded", time: { busy: 1, idle: 2 } }), {
    done: false,
  })
  // No idle timestamp yet while busy is present => still running
  assert.deepEqual(isSessionDoneFromInfo({ time: { busy: 200 } }), { done: false })
  // Completed by idle >= busy with outcome
  assert.deepEqual(isSessionDoneFromInfo({ outcome: "succeeded", time: { busy: 100, idle: 200 } }), {
    done: true,
    outcome: "succeeded",
  })
  // Completed with idle === busy and snake/camel fallback outcomes
  assert.deepEqual(isSessionDoneFromInfo({ idleOutcome: "failed", time: { busy: 100, idle: 100 } }), {
    done: true,
    outcome: "failed",
  })
  assert.deepEqual(isSessionDoneFromInfo({ idle_outcome: "interrupted", time: { busy: 100, idle: 120 } }), {
    done: true,
    outcome: "interrupted",
  })
  assert.deepEqual(isSessionDoneFromInfo({ status: "idle" }), { done: true, outcome: "idle" })
  assert.deepEqual(isSessionDoneFromInfo({ time: { busy: 100, idle: 150 } }), { done: true, outcome: "idle" })
  assert.deepEqual(isSessionDoneFromInfo({ time: { idle: 150 } }), { done: true, outcome: "idle" })
  // Empty / malformed input is not done
  assert.deepEqual(isSessionDoneFromInfo(null), { done: false })
  assert.deepEqual(isSessionDoneFromInfo({}), { done: false })
})

test("reconcileRootLiveItems: prunes confirmed ghosts, preserves transient ones and other roots", () => {
  type Item = { rootSessionID: string; childSessionID: string; status: string; agent?: string }
  const prev: Record<string, Item> = {
    c1: { rootSessionID: "r1", childSessionID: "c1", status: "running", agent: "coder" }, // confirmed ghost
    c2: { rootSessionID: "r1", childSessionID: "c2", status: "running", agent: "coder" }, // transient error -> preserve
    c3: { rootSessionID: "r1", childSessionID: "c3", status: "idle", agent: "coder" }, // non-running, not on server -> preserve
    c4: { rootSessionID: "r1", childSessionID: "c4", status: "running", agent: "coder" }, // updated by server
    x1: { rootSessionID: "r2", childSessionID: "x1", status: "running", agent: "coder" }, // other root
  }
  const server: Item[] = [
    { rootSessionID: "r1", childSessionID: "c4", status: "idle", agent: "coder" },
    { rootSessionID: "r1", childSessionID: "c5", status: "running", agent: "explore" },
  ]
  const out = reconcileRootLiveItems(prev, "r1", server, ["c1", "c4"])
  assert.deepEqual(Object.keys(out).sort(), ["c2", "c3", "c4", "c5", "x1"])
  assert.equal(out.c1, undefined)
  assert.equal(out.c2?.status, "running")
  assert.equal(out.c3?.status, "idle")
  assert.equal(out.c4?.status, "idle")
  assert.equal(out.c5?.agent, "explore")
  assert.equal(out.x1?.rootSessionID, "r2")
  // prev not mutated
  assert.ok(prev.c1)
  assert.equal(prev.c4?.status, "running")

  // When checkedChildSessionIDs is omitted, all missing running ghosts are pruned
  const outNoChecked = reconcileRootLiveItems(
    {
      g1: { rootSessionID: "r1", childSessionID: "g1", status: "running" },
      g2: { rootSessionID: "r1", childSessionID: "g2", status: "error" },
    },
    "r1",
    [],
  )
  assert.deepEqual(Object.keys(outNoChecked), ["g2"])
  // Explicit empty checked list = nothing was confirmed checked, so running entries are preserved
  const outEmptyChecked = reconcileRootLiveItems(
    {
      g1: { rootSessionID: "r1", childSessionID: "g1", status: "running" },
      g2: { rootSessionID: "r2", childSessionID: "g2", status: "running" },
    },
    "r1",
    [],
    [],
  )
  assert.deepEqual(Object.keys(outEmptyChecked).sort(), ["g1", "g2"])
  // Checked list not containing ghost -> preserved
  const outPreserved = reconcileRootLiveItems(
    { g1: { rootSessionID: "r1", childSessionID: "g1", status: "running" } },
    "r1",
    [],
    ["other"],
  )
  assert.equal(outPreserved.g1?.status, "running")
})

test("parseExploreModelSpec: accepts defaults, inherit/modelA aliases and provider/model[#variant]", () => {
  assert.equal(parseExploreModelSpec(""), "")
  assert.equal(parseExploreModelSpec("   "), "")
  assert.equal(parseExploreModelSpec("inherit"), "inherit")
  assert.equal(parseExploreModelSpec("INHERIT"), "inherit")
  assert.equal(parseExploreModelSpec("modelA"), "inherit")
  assert.equal(parseExploreModelSpec("MODELA"), "inherit")
  assert.equal(parseExploreModelSpec("  ModelA  "), "inherit")
  assert.equal(parseExploreModelSpec("llm-v2/deepseek-v4.1-flash-1214#low"), "llm-v2/deepseek-v4.1-flash-1214#low")
  assert.equal(parseExploreModelSpec("llm-v2/deepseek-v4.1-flash-1214"), "llm-v2/deepseek-v4.1-flash-1214")
  assert.equal(parseExploreModelSpec("google/gemini-2.5-pro#xhigh"), "google/gemini-2.5-pro#xhigh")
  // Invalid specs normalize to ""
  for (const bad of [
    "not-a-model",
    "/missing-provider",
    "provider/",
    "provider/model#",
    "provider/model#a#b",
    "pro vider/model",
    "provider/model with space",
    "#variant",
    123,
    null,
    undefined,
    {},
  ]) {
    assert.equal(parseExploreModelSpec(bad), "", String(bad))
  }
})

test("EFFORT_PRESETS: exploreVariant and tightened reviewStepBudget", () => {
  assert.equal(EFFORT_PRESETS.low.exploreVariant, "low")
  assert.equal(EFFORT_PRESETS.medium.exploreVariant, "low")
  assert.equal(EFFORT_PRESETS.high.exploreVariant, "medium")
  assert.equal(EFFORT_PRESETS.low.reviewStepBudget, 5)
  assert.equal(EFFORT_PRESETS.medium.reviewStepBudget, 6)
  assert.equal(EFFORT_PRESETS.high.reviewStepBudget, 9)
})

import {
  buildCoderSelfReflectionNudge,
  buildPlanSelfCheckNudge,
  buildPostCoderReviewNudge,
  shouldTriggerCoderSelfReflection,
} from "../plugins/ab-mode/lib.ts"

test("buildPlanSelfCheckNudge: bilingual output with anti-scope-creep constraints", () => {
  const zh = buildPlanSelfCheckNudge("zh")
  assert.ok(zh.includes("[ab-mode PLAN SELF-CHECK]"))
  assert.ok(zh.includes("不扩大目标范围"))
  assert.ok(zh.includes("不做无关重构"))
  assert.ok(zh.includes("edit"))

  const en = buildPlanSelfCheckNudge("en")
  assert.ok(en.includes("[ab-mode PLAN SELF-CHECK]"))
  assert.ok(en.includes("no scope creep"))
  assert.ok(en.includes("unrelated refactors"))
  assert.ok(en.includes("edit"))
})

test("buildPostCoderReviewNudge: bilingual output with anti-nitpick constraints", () => {
  const zh = buildPostCoderReviewNudge("zh")
  assert.ok(zh.includes("[ab-mode POST-CODER CHECK]"))
  assert.ok(zh.includes("在当前目标范围内"))
  assert.ok(zh.includes("不为纯风格吹毛求疵"))

  const en = buildPostCoderReviewNudge("en")
  assert.ok(en.includes("[ab-mode POST-CODER CHECK]"))
  assert.ok(en.includes("within the current goal"))
  assert.ok(en.includes("not style nitpicks"))
})

test("buildCoderSelfReflectionNudge: freshCoderReview toggles Stage B coder-review launch", () => {
  for (const lang of ["zh", "en"] as const) {
    const noBlind = buildCoderSelfReflectionNudge(lang, false)
    assert.ok(!noBlind.includes("coder-review"))
    assert.ok(noBlind.includes("[ab-mode SELF-REFLECTION]"))
    assert.ok(!noBlind.includes("STAGE A SELF-REFLECTION"))

    const blind = buildCoderSelfReflectionNudge(lang, true, "coder-review")
    assert.ok(blind.includes("coder-review"))
    assert.ok(blind.includes("[ab-mode STAGE A SELF-REFLECTION]"))
  }
  assert.ok(buildCoderSelfReflectionNudge("en", true, "custom-reviewer").includes("custom-reviewer"))
  assert.ok(buildCoderSelfReflectionNudge("zh", true, "custom-reviewer").includes("custom-reviewer"))
})

test("shouldTriggerCoderSelfReflection: boundary matrix", () => {
  const base = {
    editedCount: 1,
    lastEditSeq: 3,
    lastVerifySeq: 4,
    lastVerifyStatus: "passed" as const,
    lastDiffSeq: 5,
    stageBNudgedEditSeq: -1,
    freshCoderReview: false,
    freshReviewsThisRound: 0,
    selfReflectionNudgesThisRound: 0,
  }
  // Happy path (default medium, freshCoderReview=false)
  assert.equal(shouldTriggerCoderSelfReflection(base), true)

  // Not edited / not verified / failed / unknown / not diffed / same edit generation nudged
  assert.equal(shouldTriggerCoderSelfReflection({ ...base, editedCount: 0 }), false)
  assert.equal(shouldTriggerCoderSelfReflection({ ...base, lastVerifySeq: 2 }), false)
  assert.equal(shouldTriggerCoderSelfReflection({ ...base, lastVerifyStatus: "failed" }), false)
  assert.equal(shouldTriggerCoderSelfReflection({ ...base, lastVerifyStatus: "unknown" }), false)
  assert.equal(shouldTriggerCoderSelfReflection({ ...base, lastVerifyStatus: "none" }), false)
  assert.equal(shouldTriggerCoderSelfReflection({ ...base, lastDiffSeq: 2 }), false)
  assert.equal(shouldTriggerCoderSelfReflection({ ...base, stageBNudgedEditSeq: 3 }), false)

  // freshCoderReview=false: once per round
  assert.equal(shouldTriggerCoderSelfReflection({ ...base, selfReflectionNudgesThisRound: 1 }), false)
  assert.equal(
    shouldTriggerCoderSelfReflection({ ...base, lastEditSeq: 6, lastVerifySeq: 7, lastDiffSeq: 8 }),
    true,
  )

  // freshCoderReview=true: triggers while freshReviewsThisRound=0 on a new edit generation
  assert.equal(shouldTriggerCoderSelfReflection({ ...base, freshCoderReview: true }), true)
  assert.equal(
    shouldTriggerCoderSelfReflection({
      ...base,
      freshCoderReview: true,
      lastEditSeq: 6,
      lastVerifySeq: 7,
      lastDiffSeq: 8,
      stageBNudgedEditSeq: 3,
    }),
    true,
  )
  // Blind review already ran this round -> no more triggers
  assert.equal(
    shouldTriggerCoderSelfReflection({ ...base, freshCoderReview: true, freshReviewsThisRound: 1 }),
    false,
  )
})

// ---- Verification matching v2, watchdog long-build/process pre-check, explore & watermark nudges ----
import {
  buildContextWatermarkNudge,
  buildPrimaryExploreOutsourceNudge,
  computeWatchdogStallThresholdMs,
  extractExecFileStdout,
  hasActiveBuildProcess,
  isCoderVerifiedCleanForSpeedGuard,
  isLongBuildCommand,
  isReadOnlyExploreShell,
  matchPlanVerifyCommands,
} from "../plugins/ab-mode/lib.ts"

test("matchPlanVerifyCommands: cd absolute vs relative, trailing slash, and workdir options", () => {
  // 2026-12-17 regression: absolute cd vs relative plan cd
  assert.equal(
    matchPlanVerifyCommand("cd /abs/frontend && pnpm build", ["cd frontend && pnpm build"]),
    "cd frontend && pnpm build",
  )
  assert.equal(
    matchPlanVerifyCommand("cd /repo/frontend/ && pnpm build", ["cd frontend && pnpm build"], {
      repoRoot: "/repo",
    }),
    "cd frontend && pnpm build",
  )
  // Trailing slash in plan dir must not break suffix matching
  assert.equal(
    matchPlanVerifyCommand("cd /repo/frontend && pnpm test", ["cd frontend/ && pnpm test"], {
      repoRoot: "/repo",
    }),
    "cd frontend/ && pnpm test",
  )
  // workdir fallback without a leading `cd`, with and without repoRoot
  assert.equal(
    matchPlanVerifyCommand("pnpm build", ["cd frontend && pnpm build"], {
      workdir: "/repo/frontend",
      repoRoot: "/repo",
    }),
    "cd frontend && pnpm build",
  )
  assert.equal(
    matchPlanVerifyCommand("pnpm build", ["cd frontend && pnpm build"], { workdir: "/repo/frontend" }),
    "cd frontend && pnpm build",
  )
  assert.equal(
    matchPlanVerifyCommand("pnpm build", ["cd frontend && pnpm build"], {
      workdir: "frontend",
      repoRoot: "/repo",
    }),
    "cd frontend && pnpm build",
  )
  // No repoRoot must never crash (no path.resolve(undefined, ...))
  assert.equal(matchPlanVerifyCommand("pnpm build", ["cd frontend && pnpm build"], {}), undefined)
})

test("matchPlanVerifyCommands: custom Section 7 script passes isVerifyCommand through workdir", () => {
  const plan = ["cd frontend && ./scripts/verify.sh --fast"]
  assert.equal(
    isVerifyCommand("./scripts/verify.sh --fast", plan, { workdir: "/repo/frontend", repoRoot: "/repo" }),
    true,
  )
  assert.equal(
    isVerifyCommand("./scripts/verify.sh --fast", plan, { workdir: "/repo/backend", repoRoot: "/repo" }),
    false,
  )
  assert.equal(isVerifyCommand("./scripts/verify.sh --fast", plan), false)
})

test("matchPlanVerifyCommands: wrapper stripping (pipefail, 2>&1, tail/head/grep/tee)", () => {
  assert.equal(
    matchPlanVerifyCommand("set -o pipefail; npm test 2>&1 | tail -n 30", ["npm test"]),
    "npm test",
  )
  assert.equal(
    matchPlanVerifyCommand("set -euo pipefail && pnpm test 2>&1 | head -20", ["pnpm test"]),
    "pnpm test",
  )
  assert.equal(
    matchPlanVerifyCommand("cd /repo/frontend && set -o pipefail; pnpm test 2>&1 | tail -n 30", [
      "cd frontend && pnpm test",
    ], { repoRoot: "/repo" }),
    "cd frontend && pnpm test",
  )
  assert.equal(
    matchPlanVerifyCommand("cd /repo/frontend && pnpm test 2>&1 | grep -E 'passed|failed'", [
      "cd frontend && pnpm test",
    ], { repoRoot: "/repo" }),
    "cd frontend && pnpm test",
  )
  assert.equal(
    matchPlanVerifyCommand("cd /repo/frontend && pnpm test | tee /tmp/test.log", [
      "cd frontend && pnpm test",
    ], { repoRoot: "/repo" }),
    "cd frontend && pnpm test",
  )
})

test("matchPlanVerifyCommands: multi-command chains return all matched plan commands", () => {
  const plan = ["cd frontend && npm test", "cd frontend && npx tsc --noEmit"]
  assert.deepEqual(
    matchPlanVerifyCommands("cd /repo/frontend && npm test && npx tsc --noEmit", plan, {
      repoRoot: "/repo",
    }),
    plan,
  )
  // Order-independent segments when exec uses workdir instead of cd
  assert.deepEqual(
    matchPlanVerifyCommands("npx tsc --noEmit && npm test", plan, {
      workdir: "/repo/frontend",
      repoRoot: "/repo",
    }),
    plan,
  )
  // Only one of the two plan commands ran
  assert.deepEqual(
    matchPlanVerifyCommands("cd /repo/frontend && npm test", plan, { repoRoot: "/repo" }),
    [plan[0]],
  )
})

test("matchPlanVerifyCommands: gradlew / pytest binary equivalences", () => {
  assert.equal(
    matchPlanVerifyCommand("/opt/android/gradlew :app:testDebugUnitTest", ["./gradlew :app:testDebugUnitTest"]),
    "./gradlew :app:testDebugUnitTest",
  )
  assert.equal(
    matchPlanVerifyCommand("cd /repo/android && /opt/android/gradlew :app:testDebugUnitTest", [
      "cd android && ./gradlew :app:testDebugUnitTest",
    ], { repoRoot: "/repo" }),
    "cd android && ./gradlew :app:testDebugUnitTest",
  )
  assert.equal(
    matchPlanVerifyCommand(".venv/bin/pytest tests/", ["python3 -m pytest tests/"]),
    "python3 -m pytest tests/",
  )
  assert.equal(
    matchPlanVerifyCommand(".venv/bin/python -m pytest tests/", ["pytest tests/"]),
    "pytest tests/",
  )
  assert.equal(
    matchPlanVerifyCommand("python -m pytest -q", [".venv/bin/pytest -q"]),
    ".venv/bin/pytest -q",
  )
})

test("matchPlanVerifyCommands: wrong-directory and bare-fragment negatives", () => {
  assert.equal(
    matchPlanVerifyCommand("pnpm test", ["cd frontend && pnpm test"], {
      workdir: "/repo/backend",
      repoRoot: "/repo",
    }),
    undefined,
  )
  assert.equal(
    matchPlanVerifyCommand("cd backend && pnpm test", ["cd frontend && pnpm test"], { repoRoot: "/repo" }),
    undefined,
  )
  assert.equal(
    isVerifyCommand("pnpm test", ["cd frontend && pnpm test"], {
      workdir: "/repo/backend",
      repoRoot: "/repo",
    }),
    true, // `pnpm test` is still a known verify tool; only plan-command matching is negative
  )
  assert.equal(matchPlanVerifyCommand("cd repo", ["cd repo && npm test"]), undefined)
  assert.equal(matchPlanVerifyCommand("cd frontend && pnpm", ["cd frontend && pnpm test"]), undefined)
  assert.equal(matchPlanVerifyCommand("npm run test", ["npm run test:unit"]), undefined)
  assert.deepEqual(matchPlanVerifyCommands("", ["npm test"]), [])
})

test("isCoderVerifiedCleanForSpeedGuard: single vs parallel wave matrix", () => {
  const passed = new Map<string, "passed" | "failed" | "unknown">([["npm test", "passed"]])

  // Single coder missing one plan command -> false
  assert.equal(
    isCoderVerifiedCleanForSpeedGuard({
      lastEditSeq: 2,
      lastVerifySeq: 3,
      lastVerifyStatus: "passed",
      planVerifyCommands: ["npm test", "npx tsc --noEmit"],
      planVerifyObserved: passed,
    }),
    false,
  )
  // Single coder all passed -> true
  assert.equal(
    isCoderVerifiedCleanForSpeedGuard({
      lastEditSeq: 2,
      lastVerifySeq: 3,
      lastVerifyStatus: "passed",
      planVerifyCommands: ["npm test"],
      planVerifyObserved: passed,
    }),
    true,
  )
  // Parallel wave with 1 pass and 0 failed/unknown -> true
  assert.equal(
    isCoderVerifiedCleanForSpeedGuard({
      lastEditSeq: 2,
      lastVerifySeq: 3,
      lastVerifyStatus: "passed",
      planVerifyCommands: ["npm test", "npx tsc --noEmit"],
      planVerifyObserved: passed,
      isParallelWave: true,
    }),
    true,
  )
  // Parallel wave with 0 observed -> false
  assert.equal(
    isCoderVerifiedCleanForSpeedGuard({
      lastEditSeq: 2,
      lastVerifySeq: 3,
      lastVerifyStatus: "passed",
      planVerifyCommands: ["npm test", "npx tsc --noEmit"],
      planVerifyObserved: new Map(),
      isParallelWave: true,
    }),
    false,
  )
  // Parallel wave with 1 passed + 1 failed -> false
  assert.equal(
    isCoderVerifiedCleanForSpeedGuard({
      lastEditSeq: 2,
      lastVerifySeq: 3,
      lastVerifyStatus: "passed",
      planVerifyCommands: ["npm test", "npx tsc --noEmit"],
      planVerifyObserved: new Map<string, "passed" | "failed">([
        ["npm test", "passed"],
        ["npx tsc --noEmit", "failed"],
      ]),
      isParallelWave: true,
    }),
    false,
  )
  // Parallel wave with unknown observation -> false
  assert.equal(
    isCoderVerifiedCleanForSpeedGuard({
      lastEditSeq: 2,
      lastVerifySeq: 3,
      lastVerifyStatus: "passed",
      planVerifyCommands: ["npm test", "npx tsc --noEmit"],
      planVerifyObserved: new Map<string, "passed" | "unknown">([
        ["npm test", "passed"],
        ["npx tsc --noEmit", "unknown"],
      ]),
      isParallelWave: true,
    }),
    false,
  )
  // Base requirement still applies: no edit / stale verify / non-passed status -> false
  assert.equal(
    isCoderVerifiedCleanForSpeedGuard({
      lastEditSeq: 0,
      lastVerifySeq: 3,
      lastVerifyStatus: "passed",
      planVerifyCommands: [],
      planVerifyObserved: new Map(),
    }),
    false,
  )
  assert.equal(
    isCoderVerifiedCleanForSpeedGuard({
      lastEditSeq: 5,
      lastVerifySeq: 3,
      lastVerifyStatus: "passed",
      planVerifyCommands: [],
      planVerifyObserved: new Map(),
    }),
    false,
  )
  // No plan commands + post-edit passed -> true
  assert.equal(
    isCoderVerifiedCleanForSpeedGuard({
      lastEditSeq: 5,
      lastVerifySeq: 6,
      lastVerifyStatus: "passed",
      planVerifyCommands: [],
      planVerifyObserved: new Map(),
    }),
    true,
  )
})

test("isLongBuildCommand & computeWatchdogStallThresholdMs", () => {
  for (const cmd of [
    "xcodebuild -scheme App test",
    "cd ios && xcodebuild -workspace App.xcworkspace build",
    "./gradlew :app:testDebug",
    "gradle test",
    "go test -race ./...",
    "go build ./...",
    "cargo build",
    "cargo test --workspace",
    "swift build",
    "docker compose build",
    "docker build -t app .",
    "bazel test //...",
    "mvn verify",
    "cmake --build build",
    "flutter test",
    "pod install",
    "npm run build",
    "pnpm build",
    "yarn build",
  ]) {
    assert.equal(isLongBuildCommand(cmd), true, cmd)
  }
  for (const cmd of ["pytest -q", "ls -la", "go test ./pkg", "npm test", "git status", ""]) {
    assert.equal(isLongBuildCommand(cmd), false, cmd)
  }

  const base = {
    isShell: true,
    shellStallMs: 180_000,
    longBuildStallMs: 600_000,
    nonShellStallMs: 180_000,
    timeoutGraceMs: 30_000,
    maxStallMs: 900_000,
  }
  assert.equal(
    computeWatchdogStallThresholdMs({ ...base, activeShellCmd: "xcodebuild -scheme App test" }),
    600_000,
  )
  assert.equal(
    computeWatchdogStallThresholdMs({ ...base, activeShellCmd: "./gradlew :app:testDebug" }),
    600_000,
  )
  assert.equal(computeWatchdogStallThresholdMs({ ...base, activeShellCmd: "go test -race ./..." }), 600_000)
  assert.equal(computeWatchdogStallThresholdMs({ ...base, activeShellCmd: "cargo build" }), 600_000)
  assert.equal(computeWatchdogStallThresholdMs({ ...base, activeShellCmd: "pytest -q" }), 180_000)
  assert.equal(computeWatchdogStallThresholdMs({ ...base, activeShellCmd: "ls -la" }), 180_000)
  assert.equal(
    computeWatchdogStallThresholdMs({
      ...base,
      activeShellCmd: "xcodebuild -scheme App test",
      activeToolTimeoutMs: 900_000,
    }),
    900_000,
  )
  assert.equal(
    computeWatchdogStallThresholdMs({
      ...base,
      activeShellCmd: "pnpm test",
      activeToolTimeoutMs: 200_000,
    }),
    230_000,
  )
  assert.equal(
    computeWatchdogStallThresholdMs({
      ...base,
      activeShellCmd: "pnpm test",
      activeToolTimeoutMs: 100_000,
    }),
    180_000,
  )
  assert.equal(
    computeWatchdogStallThresholdMs({
      ...base,
      activeShellCmd: "xcodebuild -scheme App test",
      activeToolTimeoutMs: 100_000,
    }),
    600_000,
  )
  assert.equal(
    computeWatchdogStallThresholdMs({
      ...base,
      isShell: false,
      nonShellStallMs: 123_000,
      activeShellCmd: "xcodebuild",
    }),
    123_000,
  )
})

test("hasActiveBuildProcess: CPU-active build processes only (zombies/idle/ps/bare node ignored)", () => {
  const psHeader = "  PID  %CPU STAT COMM ARGS"
  const line = (pid: number, pcpu: number, state: string, command: string) =>
    `${pid} ${pcpu.toFixed(1)} ${state} ${command}`

  // Active swift-frontend during xcodebuild -> true
  assert.equal(
    hasActiveBuildProcess(
      [
        psHeader,
        line(12345, 42.5, "S+", "/Applications/Xcode.app/Contents/Developer/usr/bin/swift-frontend swift-frontend -frontend -c file.swift"),
      ].join("\n"),
      "xcodebuild -scheme App test",
    ),
    true,
  )
  // Idle Gradle daemon (0.0% CPU) -> false
  assert.equal(
    hasActiveBuildProcess(
      [psHeader, line(2200, 0.0, "S", "/usr/bin/java org.gradle.launcher.daemon.bootstrap.GradleDaemon")].join("\n"),
      "./gradlew :app:testDebug",
    ),
    false,
  )
  // Active Gradle java process -> true
  assert.equal(
    hasActiveBuildProcess(
      [psHeader, line(2201, 120.0, "S+", "/usr/bin/java org.gradle.launcher.daemon.bootstrap.GradleDaemon")].join("\n"),
      "./gradlew :app:testDebug",
    ),
    true,
  )
  // Bare node for `npm run build` -> false (never match bare node)
  assert.equal(
    hasActiveBuildProcess(
      [psHeader, line(3300, 5.0, "S+", "node /Users/me/app/server.js")].join("\n"),
      "npm run build",
    ),
    false,
  )
  // Active vite for `pnpm build` -> true
  assert.equal(
    hasActiveBuildProcess(
      [psHeader, line(3301, 18.2, "S+", "node /Users/me/app/node_modules/.bin/vite build")].join("\n"),
      "pnpm build",
    ),
    true,
  )
  // Zombie (Z) and stopped (T) states -> false
  assert.equal(
    hasActiveBuildProcess(
      [psHeader, line(4400, 55.0, "Z+", "swift-frontend -frontend")].join("\n"),
      "xcodebuild -scheme App test",
    ),
    false,
  )
  assert.equal(
    hasActiveBuildProcess(
      [psHeader, line(4401, 55.0, "T", "swift-frontend -frontend")].join("\n"),
      "xcodebuild -scheme App test",
    ),
    false,
  )
  // `ps` self line ignored -> false
  assert.equal(
    hasActiveBuildProcess(
      [psHeader, line(5000, 12.0, "S+", "/bin/ps -eo pid,pcpu,state,comm,args")].join("\n"),
      "xcodebuild -scheme App test",
    ),
    false,
  )
  // Go test binary active -> true
  assert.equal(
    hasActiveBuildProcess(
      [psHeader, line(6000, 25.0, "S+", "/var/folders/x/go-build123/b001/app.test -test.v")].join("\n"),
      "go test -race ./...",
    ),
    true,
  )
  assert.equal(hasActiveBuildProcess("", "xcodebuild"), false)
  assert.equal(hasActiveBuildProcess(psHeader, "ls -la"), false)
})

test("hasActiveBuildProcess: real macOS `ps -eo pid,pcpu,state,args` 4-column format", () => {
  const psHeader = "  PID  %CPU STAT ARGS"
  const line = (pid: number, pcpu: number, state: string, args: string) =>
    `  ${pid} ${pcpu.toFixed(1)}  ${state} ${args}`

  assert.equal(
    hasActiveBuildProcess(
      [
        psHeader,
        line(
          12345,
          48.3,
          "S+",
          "/Applications/Xcode.app/Contents/Developer/usr/bin/swift-frontend -frontend -c File.swift",
        ),
      ].join("\n"),
      "xcodebuild -scheme App test",
    ),
    true,
  )
  assert.equal(
    hasActiveBuildProcess(
      [psHeader, line(2200, 0.0, "S", "/usr/bin/java org.gradle.launcher.daemon.GradleDaemon")].join("\n"),
      "./gradlew :app:testDebug",
    ),
    false,
  )
  assert.equal(
    hasActiveBuildProcess(
      [psHeader, line(5000, 9.0, "S+", "/bin/ps -eo pid,pcpu,state,args")].join("\n"),
      "xcodebuild -scheme App test",
    ),
    false,
  )
  // 4-column node server process still never matches bare node for npm build
  assert.equal(
    hasActiveBuildProcess(
      [psHeader, line(3300, 5.0, "S+", "node /Users/me/app/server.js")].join("\n"),
      "npm run build",
    ),
    false,
  )
})

test("extractExecFileStdout: promisified execFile `{stdout,stderr}` object + real ps output (R2-1)", async () => {
  assert.equal(extractExecFileStdout("plain"), "plain")
  assert.equal(
    extractExecFileStdout({ stdout: "  PID  %CPU STAT ARGS\n  1 0.1 Ss /sbin/launchd", stderr: "" }),
    "  PID  %CPU STAT ARGS\n  1 0.1 Ss /sbin/launchd",
  )
  assert.equal(extractExecFileStdout({ stdout: Buffer.from("x") }), "")
  assert.equal(extractExecFileStdout({}), "")
  assert.equal(extractExecFileStdout(null), "")
  assert.equal(extractExecFileStdout(undefined), "")
  assert.equal(extractExecFileStdout(42), "")

  // Real `ps -eo pid,pcpu,state,args` with the same options as server.readPsSnapshot:
  // promisify(execFile) resolves to an object (not a string), maxBuffer is accepted, and stdout parses.
  const { execFile } = await import("node:child_process")
  const { promisify } = await import("node:util")
  const res = await promisify(execFile)("ps", ["-eo", "pid,pcpu,state,args"], {
    timeout: 2000,
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  })
  assert.equal(typeof res, "object")
  const stdout = extractExecFileStdout(res)
  assert.ok(stdout.includes("PID"))
  assert.ok(stdout.includes("ARGS"))
  assert.equal(hasActiveBuildProcess(stdout, "ls -la"), false)
})

test("EFFORT_PRESETS: asymmetric reviewStepBudgetB keeps reviewStepBudget backward-compatible", () => {
  assert.equal(EFFORT_PRESETS.low.reviewStepBudget, 5)
  assert.equal(EFFORT_PRESETS.medium.reviewStepBudget, 6)
  assert.equal(EFFORT_PRESETS.high.reviewStepBudget, 9)
  assert.equal(EFFORT_PRESETS.low.reviewStepBudgetB, 6)
  assert.equal(EFFORT_PRESETS.medium.reviewStepBudgetB, 9)
  assert.equal(EFFORT_PRESETS.high.reviewStepBudgetB, 12)
})

test("isReadOnlyExploreShell: read-only inspection true; diff/status/verify/writes false", () => {
  for (const cmd of [
    'rg "foo" src',
    "ls -la",
    "cat package.json",
    "head -n 40 src/a.ts",
    "sed -n '1,40p' src/a.ts",
    "find src -name '*.ts'",
    "git log --oneline -5",
    "git show HEAD --stat",
    "git grep foo",
    "cd app && rg foo",
    "rg foo src | head -20",
  ]) {
    assert.equal(isReadOnlyExploreShell(cmd), true, cmd)
  }
  for (const cmd of [
    "git diff -- src/a.ts",
    "git status",
    "pytest -q",
    "npm test",
    "rm -rf build",
    "git branch -D feature",
    "echo hi > src/a.ts",
    "",
  ]) {
    assert.equal(isReadOnlyExploreShell(cmd), false, cmd)
  }
})

test("buildPrimaryExploreOutsourceNudge & buildContextWatermarkNudge: bilingual tiers", () => {
  const exploreZh = buildPrimaryExploreOutsourceNudge("zh")
  const exploreEn = buildPrimaryExploreOutsourceNudge("en")
  for (const text of [exploreZh, exploreEn]) {
    assert.ok(text.includes("[ab-mode EXPLORE TIP]"))
    assert.ok(text.includes("explore"))
    assert.ok(text.includes("3-6"))
  }
  assert.ok(exploreZh.includes("主上下文"))
  assert.ok(exploreEn.includes("parallel tool calls"))

  const t1Zh = buildContextWatermarkNudge("zh", 1, 155_000)
  const t1En = buildContextWatermarkNudge("en", 1, 155_000)
  assert.ok(t1Zh.includes("≥150k") || t1Zh.includes("150k"))
  assert.ok(t1Zh.includes("explore"))
  assert.ok(t1Zh.includes("155k"))
  assert.ok(t1En.includes(">=150k") || t1En.includes("150k"))
  assert.ok(t1En.includes("explore"))
  assert.ok(t1En.includes("200k"))

  const t2Zh = buildContextWatermarkNudge("zh", 2, 230_000)
  const t2En = buildContextWatermarkNudge("en", 2, 230_000)
  assert.ok(t2Zh.includes("220k"))
  assert.ok(t2Zh.includes("TTL 缓存"))
  assert.ok(t2Zh.includes("$0.70+"))
  assert.ok(t2Zh.includes("/compact"))
  assert.ok(t2Zh.includes("/ab --new"))
  assert.ok(t2En.includes("220k"))
  assert.ok(t2En.includes("TTL cache"))
  assert.ok(t2En.includes("$0.70+"))
  assert.ok(t2En.includes("/compact"))
  assert.ok(t2En.includes("/ab --new"))
  assert.notEqual(t1En, t2En)
})

// ---- Phase 1: Plan snapshots, review runs, verification summary, noise guards ----
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  detectCacheTruncation,
  extractReviewVerdict,
  isNoisyBinaryOrGeneratedReadPath,
  parsePlanSnapshot,
  readPlanSnapshot,
  shouldTriggerCoderSelfReflection as shouldTriggerReflection,
  summarizeFreshCoderReviews,
  summarizeVerificationState,
  buildNoisyReadNudge,
  buildHugeExecuteNudge,
  buildCacheTruncationNudge,
  type ReviewRunRecord,
} from "../plugins/ab-mode/lib.ts"

const SNAPSHOT_PLAN = `# Phase 1 Plan

## 3. Allowed Files
- \`src/a.ts\` (Modify) — logic
- \`tests/a.test.ts\` (Create)

## 7. Verification Commands
- \`npm test -- a.test.ts\`
- \`npx tsc --noEmit\`
`

test("parsePlanSnapshot: valid plan, stable content hash, missing sections, read_error", () => {
  const a = parsePlanSnapshot(".opencode/docs/plans/p1.md", SNAPSHOT_PLAN)
  const b = parsePlanSnapshot(".opencode/docs/plans/p1.md", SNAPSHOT_PLAN)
  assert.equal(a.parseStatus, "ok")
  assert.equal(a.version.length, 12)
  assert.match(a.version, /^[0-9a-f]{12}$/)
  assert.equal(a.version, b.version)
  assert.equal(a.allowedSectionFound, true)
  assert.equal(a.verifySectionFound, true)
  assert.deepEqual(a.allowedFiles.sort(), ["src/a.ts", "tests/a.test.ts"])
  assert.deepEqual(a.verifyCommands, ["npm test -- a.test.ts", "npx tsc --noEmit"])
  assert.notEqual(parsePlanSnapshot(".opencode/docs/plans/p1.md", `${SNAPSHOT_PLAN}\n`).version, a.version)

  const missing = parsePlanSnapshot(".opencode/docs/plans/p1.md", "# Empty plan\n\n## Notes\n- no sections\n")
  assert.equal(missing.parseStatus, "missing_sections")
  assert.equal(missing.allowedSectionFound, false)
  assert.equal(missing.verifySectionFound, false)
  assert.deepEqual(missing.allowedFiles, [])
  assert.deepEqual(missing.verifyCommands, [])

  const readErr = parsePlanSnapshot(".opencode/docs/plans/p1.md", null)
  assert.equal(readErr.parseStatus, "read_error")
  assert.equal(readErr.version, "read_error")
  assert.deepEqual(readErr.allowedFiles, [])
  assert.deepEqual(readErr.verifyCommands, [])
})

test("parseAllowedFilesFromPlanContent: fenced code block tokens accepted, comments/fences skipped", () => {
  const plan = `# Plan
## Allowed Files (File-by-File Change Plan)
- \`src/outside.ts\`
\`\`\`text
# files to touch
// comment line
src/fenced.ts
- \`tests/fenced.test.ts\` (Create)
package.json
https://example.com
\`\`\`
## 7. Verification Commands
- \`npm test\`
`
  const snap = parsePlanSnapshot("plan.md", plan)
  assert.deepEqual(
    snap.allowedFiles.sort(),
    ["package.json", "src/fenced.ts", "src/outside.ts", "tests/fenced.test.ts"].sort(),
  )
})

test("readPlanSnapshot: existing file ok, deleted/missing file read_error", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ab-mode-snap-"))
  try {
    const planPath = path.join(dir, "plan.md")
    fs.writeFileSync(planPath, SNAPSHOT_PLAN, "utf8")
    const ok = readPlanSnapshot(planPath)
    assert.equal(ok.parseStatus, "ok")
    assert.equal(ok.planPath, planPath)
    assert.ok(ok.allowedFiles.includes("src/a.ts"))
    fs.rmSync(planPath)
    const err = readPlanSnapshot(planPath)
    assert.equal(err.parseStatus, "read_error")
    assert.equal(err.version, "read_error")
    assert.deepEqual(err.allowedFiles, [])
    assert.deepEqual(err.verifyCommands, [])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("extractPlanPathFromText: multi-plan prefers execution cue / last docs/plans / last match", () => {
  const workdir = "/Users/me/proj"
  const p1 = "/Users/me/proj/.opencode/docs/plans/old.md"
  const p2 = "/Users/me/proj/.opencode/docs/plans/new.md"
  const p3 = "/Users/me/.opencode/plan/legacy.md"
  const exists = (p: string) => [p1, p2, p3].includes(p)

  // Explicit execution cue wins even if the old plan appears first.
  assert.equal(
    extractPlanPathFromText(
      `Ref old plan .opencode/docs/plans/old.md; execute .opencode/docs/plans/new.md`,
      workdir,
      exists,
    ),
    p2,
  )
  // No cue: last docs/plans match wins over earlier docs/plans and legacy.
  assert.equal(
    extractPlanPathFromText(
      `Look at .opencode/docs/plans/old.md and .opencode/docs/plans/new.md (legacy ~/.opencode/plan/legacy.md)`,
      workdir,
      exists,
    ),
    p2,
  )
  // Chinese cue also binds the target plan.
  assert.equal(
    extractPlanPathFromText(
      `参考 .opencode/docs/plans/old.md，按照 .opencode/docs/plans/new.md 执行`,
      workdir,
      exists,
    ),
    p2,
  )
  // Only legacy matches -> last existing overall.
  assert.equal(
    extractPlanPathFromText("See /Users/me/.opencode/plan/legacy.md", workdir, exists),
    p3,
  )
  // Issue docs still excluded.
  assert.equal(
    extractPlanPathFromText(
      "See .opencode/docs/issues/2026-12-15-why-oom.md and .opencode/docs/plans/old.md",
      workdir,
      exists,
    ),
    p1,
  )
})

test("extractReviewVerdict: explicit PASS / CHANGES_REQUESTED / UNKNOWN markers", () => {
  assert.equal(extractReviewVerdict("Verdict: PASS — no blocking issues."), "PASS")
  assert.equal(extractReviewVerdict("APPROVED. Looks good."), "PASS")
  assert.equal(extractReviewVerdict("NO_BLOCKING issues found"), "PASS")
  assert.equal(extractReviewVerdict("Verdict: CHANGES_REQUESTED\n- bug at line 3"), "CHANGES_REQUESTED")
  assert.equal(extractReviewVerdict("Changes requested: fix the null check"), "CHANGES_REQUESTED")
  assert.equal(extractReviewVerdict("NEEDS_FIX: missing regression test"), "CHANGES_REQUESTED")
  assert.equal(extractReviewVerdict("BLOCKING: data race in cache"), "CHANGES_REQUESTED")
  assert.equal(extractReviewVerdict("There is no blocking issue; PASS"), "PASS")
  assert.equal(
    extractReviewVerdict("Verdict: PASS — no remaining blocking issues."),
    "PASS",
  )
  assert.equal(
    extractReviewVerdict("Verdict: PASS\nThis is not a blocking issue and nothing blocking remains."),
    "PASS",
  )
  assert.equal(extractReviewVerdict("**BLOCKING**: data race in cache"), "CHANGES_REQUESTED")
  assert.equal(extractReviewVerdict("Found a blocking issue in the cache path."), "CHANGES_REQUESTED")
  assert.equal(
    extractReviewVerdict("- **Verdict**: `PASS`\n- **Blocking Findings**: None"),
    "PASS",
  )
  assert.equal(
    extractReviewVerdict("- **Verdict**: `CLEAN`\n- **Issues to Fix**: None"),
    "PASS",
  )
  assert.equal(
    extractReviewVerdict("- **Verdict**: `FIX_NEEDED`\n- **Issues to Fix**:\n  1. bug"),
    "CHANGES_REQUESTED",
  )
  assert.equal(
    extractReviewVerdict(
      "- **Verdict**: `NO_BLOCKING`\n\nPreviously had `FIX_NEEDED`, now resolved.",
    ),
    "PASS",
  )
  assert.equal(extractReviewVerdict("- **Blocking Findings**: None"), "UNKNOWN")
  assert.equal(extractReviewVerdict("Blocking Issues: None\nLooks fine."), "UNKNOWN")
  assert.equal(extractReviewVerdict("I have some thoughts about the design"), "UNKNOWN")
  assert.equal(extractReviewVerdict(""), "UNKNOWN")
})

test("summarizeFreshCoderReviews: dispatch/running/stale/incomplete never report YES", () => {
  const mk = (partial: Partial<ReviewRunRecord> & { childSessionID: string }): ReviewRunRecord => ({
    agent: "coder-review",
    targetEditSeq: 5,
    status: "running",
    startedAt: 1,
    ...partial,
  })
  const runEnabled = (runs: ReviewRunRecord[], lastEditSeq = 5, enabled = true) =>
    summarizeFreshCoderReviews({ enabled, lastEditSeq, runs })

  // Not enabled
  const disabled = runEnabled([mk({ childSessionID: "r1", status: "completed", verdict: "PASS" })], 5, false)
  assert.equal(disabled.hasValidCompletedForLatestEdit, false)
  assert.equal(disabled.hasActiveOrCompletedForLatestEdit, false)
  assert.equal(disabled.summaryLine, "DISABLED")

  // Running only -> IN_PROGRESS, not verification evidence
  const running = runEnabled([mk({ childSessionID: "r1", status: "running" })])
  assert.equal(running.hasValidCompletedForLatestEdit, false)
  assert.equal(running.hasActiveOrCompletedForLatestEdit, true)
  assert.match(running.summaryLine, /^IN_PROGRESS/)

  // Completed on latest edit -> YES with verdict
  const passed = runEnabled([mk({ childSessionID: "r1", status: "completed", verdict: "PASS" })])
  assert.equal(passed.hasValidCompletedForLatestEdit, true)
  assert.equal(passed.hasActiveOrCompletedForLatestEdit, true)
  assert.match(passed.summaryLine, /^YES/)
  assert.ok(passed.summaryLine.includes("PASS"))

  // Completed on older edit after newer edit -> STALE
  const stale = runEnabled([
    mk({ childSessionID: "r1", status: "completed", verdict: "PASS", targetEditSeq: 4 }),
  ])
  assert.equal(stale.hasValidCompletedForLatestEdit, false)
  assert.equal(stale.hasActiveOrCompletedForLatestEdit, false)
  assert.match(stale.summaryLine, /^STALE/)

  // Failed / cancelled -> INCOMPLETE
  const failed = runEnabled([mk({ childSessionID: "r1", status: "failed" })])
  assert.equal(failed.hasValidCompletedForLatestEdit, false)
  assert.equal(failed.hasActiveOrCompletedForLatestEdit, false)
  assert.match(failed.summaryLine, /^INCOMPLETE/)

  const cancelled = runEnabled([mk({ childSessionID: "r1", status: "cancelled" })])
  assert.match(cancelled.summaryLine, /^INCOMPLETE/)

  // Zero edits -> NO
  const noEdits = runEnabled([mk({ childSessionID: "r1", status: "completed", verdict: "PASS" })], 0)
  assert.equal(noEdits.hasValidCompletedForLatestEdit, false)
  assert.match(noEdits.summaryLine, /^NO/)

  // No runs at all -> NO
  assert.match(runEnabled([]).summaryLine, /^NO/)
})

test("summarizeVerificationState: test failure sticks after later passing lint; missing/unknown/rerun", () => {
  const base = {
    lastEditSeq: 3,
    lastVerifySeq: 7,
    lastVerifyStatus: "passed" as const,
    planVerifyCommands: ["npm test", "npm run lint"],
    planVerifyObserved: new Map<string, "passed" | "failed" | "unknown">([
      ["npm test", "failed"],
      ["npm run lint", "passed"],
    ]),
    extraVerifyByCmd: new Map<string, "passed" | "failed" | "unknown">(),
  }
  const failedSummary = summarizeVerificationState(base)
  assert.equal(failedSummary.status, "failed")
  assert.equal(failedSummary.allPlanPassed, false)
  assert.deepEqual(failedSummary.failedPlanCommands, [{ cmd: "npm test", status: "failed" }])
  assert.deepEqual(failedSummary.missingPlanCommands, [])
  // Speed guard must also refuse with a failed extra/plan observation.
  assert.equal(isCoderVerifiedCleanForSpeedGuard({ ...base, isParallelWave: true }), false)

  // Later passing lint NEVER flips the failed test back to passed.
  const lintPassAgain = summarizeVerificationState({
    ...base,
    planVerifyObserved: new Map([
      ["npm test", "failed"],
      ["npm run lint", "passed"],
    ]),
  })
  assert.equal(lintPassAgain.status, "failed")

  // Missing plan command -> incomplete
  const missing = summarizeVerificationState({
    lastEditSeq: 3,
    lastVerifySeq: 7,
    lastVerifyStatus: "passed",
    planVerifyCommands: ["npm test", "npm run lint"],
    planVerifyObserved: new Map([["npm test", "passed"]]),
    extraVerifyByCmd: new Map(),
  })
  assert.equal(missing.status, "incomplete")
  assert.deepEqual(missing.missingPlanCommands, ["npm run lint"])

  // Unknown output -> unknown, extra commands included; parallel wave rejected
  const unknown = summarizeVerificationState({
    lastEditSeq: 3,
    lastVerifySeq: 7,
    lastVerifyStatus: "passed",
    planVerifyCommands: [],
    planVerifyObserved: new Map(),
    extraVerifyByCmd: new Map([["npm test", "unknown"]]),
  })
  assert.equal(unknown.status, "unknown")
  assert.deepEqual(unknown.failedExtraCommands, [{ cmd: "npm test", status: "unknown" }])
  assert.equal(
    isCoderVerifiedCleanForSpeedGuard({
      lastEditSeq: 3,
      lastVerifySeq: 7,
      lastVerifyStatus: "passed",
      planVerifyCommands: [],
      planVerifyObserved: new Map(),
      extraVerifyByCmd: new Map([["npm test", "unknown"]]),
    }),
    false,
  )

  // Extra command failure blocked even when no plan commands exist.
  assert.equal(
    isCoderVerifiedCleanForSpeedGuard({
      lastEditSeq: 3,
      lastVerifySeq: 7,
      lastVerifyStatus: "passed",
      planVerifyCommands: [],
      planVerifyObserved: new Map(),
      extraVerifyByCmd: new Map([["npm test", "failed"]]),
    }),
    false,
  )

  // Rerunning the same extra command and passing clears its previous failure -> passed.
  const rerunPassed = summarizeVerificationState({
    lastEditSeq: 3,
    lastVerifySeq: 9,
    lastVerifyStatus: "passed",
    planVerifyCommands: ["npm test"],
    planVerifyObserved: new Map([["npm test", "passed"]]),
    extraVerifyByCmd: new Map([["npm run lint", "passed"]]),
  })
  assert.equal(rerunPassed.status, "passed")
  assert.equal(rerunPassed.allPlanPassed, true)
  assert.equal(
    isCoderVerifiedCleanForSpeedGuard({
      lastEditSeq: 3,
      lastVerifySeq: 9,
      lastVerifyStatus: "passed",
      planVerifyCommands: ["npm test"],
      planVerifyObserved: new Map([["npm test", "passed"]]),
      extraVerifyByCmd: new Map([["npm run lint", "passed"]]),
    }),
    true,
  )

  // No verification after the last edit -> none
  const none = summarizeVerificationState({
    lastEditSeq: 10,
    lastVerifySeq: 7,
    lastVerifyStatus: "passed",
    planVerifyCommands: [],
    planVerifyObserved: new Map(),
    extraVerifyByCmd: new Map(),
  })
  assert.equal(none.status, "none")
  const zeroSeq = summarizeVerificationState({
    lastEditSeq: 0,
    lastVerifySeq: 0,
    lastVerifyStatus: "none",
    planVerifyCommands: [],
    planVerifyObserved: new Map(),
    extraVerifyByCmd: new Map(),
  })
  assert.equal(zeroSeq.status, "none")
})

test("shouldTriggerCoderSelfReflection: aggregate verify status & active review gate", () => {
  const base = {
    editedCount: 1,
    lastEditSeq: 5,
    lastVerifySeq: 5,
    lastVerifyStatus: "passed" as const,
    lastDiffSeq: 5,
    stageBNudgedEditSeq: -1,
    freshCoderReview: true,
    freshReviewsThisRound: 0,
    selfReflectionNudgesThisRound: 0,
  }
  assert.equal(shouldTriggerReflection(base), true)
  assert.equal(shouldTriggerReflection({ ...base, aggregateVerifyStatus: "failed" }), false)
  assert.equal(shouldTriggerReflection({ ...base, aggregateVerifyStatus: "incomplete" }), false)
  assert.equal(shouldTriggerReflection({ ...base, aggregateVerifyStatus: "passed" }), true)
  assert.equal(
    shouldTriggerReflection({ ...base, hasActiveOrCompletedReviewForLatestEdit: true }),
    false,
  )
  assert.equal(
    shouldTriggerReflection({ ...base, hasActiveOrCompletedReviewForLatestEdit: false }),
    true,
  )
  // Backward compat with freshReviewsThisRound still works when new gate field omitted.
  assert.equal(shouldTriggerReflection({ ...base, freshReviewsThisRound: 1 }), false)
})

test("noise helpers: binary/generated path detection, cache truncation, bilingual nudges", () => {
  for (const p of [
    "assets/logo.PNG",
    "src/photo.jpeg",
    "src/photo.jpg",
    "docs/readme.pdf",
    "bundle.zip",
    "dist/app.min.js",
    "dist/app.min.css",
    "app.js.map",
    "wasm/core.wasm",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "/Users/me/repo/pkg/package-lock.json",
  ]) {
    assert.equal(isNoisyBinaryOrGeneratedReadPath(p), true, p)
  }
  for (const p of [
    "src/a.ts",
    "src/app.json",
    "package.json",
    "dist/app.js",
    "README.md",
    "src/map.ts",
    "",
  ]) {
    assert.equal(isNoisyBinaryOrGeneratedReadPath(p), false, p)
  }

  assert.equal(detectCacheTruncation(300_000, 29_999), true)
  assert.equal(detectCacheTruncation(300_000, 30_000), false)
  assert.equal(detectCacheTruncation(299_999, 0), false)
  assert.equal(detectCacheTruncation(410_000, 10_000), true)
  assert.equal(detectCacheTruncation(410_000, 200_000), false)

  const noisyZh = buildNoisyReadNudge("zh", "assets/logo.png")
  const noisyEn = buildNoisyReadNudge("en", "assets/logo.png")
  assert.ok(noisyZh.includes("[ab-mode NOISY READ]") && noisyZh.includes("logo.png") && noisyZh.includes("explore"))
  assert.ok(noisyEn.includes("[ab-mode NOISY READ]") && noisyEn.includes("logo.png") && noisyEn.includes("explore"))

  const execZh = buildHugeExecuteNudge("zh", 45_000)
  const execEn = buildHugeExecuteNudge("en", 45_000)
  assert.ok(execZh.includes("[ab-mode HUGE OUTPUT]") && execZh.includes("45k"))
  assert.ok(execEn.includes("[ab-mode HUGE OUTPUT]") && execEn.includes("45k"))

  const truncZh = buildCacheTruncationNudge("zh", 410_000, 5_000)
  const truncEn = buildCacheTruncationNudge("en", 410_000, 5_000)
  assert.ok(truncZh.includes("[ab-mode CACHE TRUNCATION]") && truncZh.includes("410k"))
  assert.ok(truncEn.includes("[ab-mode CACHE TRUNCATION]") && truncEn.includes("410k"))
  assert.ok(truncEn.includes("/compact") && truncZh.includes("/compact"))
})

// ---- Phase 2: preload pack, slow-tool attribution, heavy-context reuse, serial-batch tip ----
import {
  PRELOADED_REVIEW_MARKER,
  SLOW_TOOL_THRESHOLD_MS,
  buildCodeReviewPreloadBlock,
  buildCoderReuseHeavyContextNote,
  buildPlanReviewPreloadBlock,
  buildSerialBatchTip,
  formatSlowToolsAuditLine,
  recordSlowToolRun,
} from "../plugins/ab-mode/lib.ts"

test("buildCodeReviewPreloadBlock: empty -> '', normal fields, Turn-1 guidance, truncation", () => {
  assert.equal(buildCodeReviewPreloadBlock({ gitStatusShort: "", gitDiffStat: "" }), "")
  assert.equal(buildCodeReviewPreloadBlock({ gitStatusShort: "  \n", gitDiffStat: "\n", editedFiles: [] }), "")

  const normal = buildCodeReviewPreloadBlock({
    gitStatusShort: " M src/a.ts\n?? src/new.ts",
    gitDiffStat: " src/a.ts | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)",
    planPath: ".opencode/docs/plans/p.md",
    editedFiles: ["src/a.ts", "src/b.ts"],
    verifySummaryLine: "Post-edit verification: PASSED",
  })
  assert.ok(normal.includes(PRELOADED_REVIEW_MARKER))
  assert.ok(normal.includes("Read-only navigation index"))
  assert.ok(normal.includes("full source-read and diff access is unchanged"))
  assert.ok(normal.includes("Turn 1"))
  assert.ok(normal.includes("Plan: .opencode/docs/plans/p.md"))
  assert.ok(normal.includes("Edited files (2): src/a.ts, src/b.ts"))
  assert.ok(normal.includes("Verification: Post-edit verification: PASSED"))
  assert.ok(normal.includes("git status --short:"))
  assert.ok(normal.includes(" M src/a.ts"))
  assert.ok(normal.includes("git diff --stat:"))
  assert.ok(normal.includes("1 file changed"))

  // >25 edited files capped
  const manyFiles = buildCodeReviewPreloadBlock({
    gitStatusShort: "",
    gitDiffStat: "",
    editedFiles: Array.from({ length: 28 }, (_, i) => `src/f${i}.ts`),
  })
  assert.ok(manyFiles.includes("Edited files (28):"))
  assert.ok(manyFiles.includes("... (+3 more files)"))

  // >40 status lines / >60 diff lines truncated with markers
  const statusLines = Array.from({ length: 50 }, (_, i) => ` M src/f${i}.ts`).join("\n")
  const diffLines = Array.from({ length: 65 }, (_, i) => ` src/f${i}.ts | 2 +-`).join("\n")
  const truncated = buildCodeReviewPreloadBlock({
    gitStatusShort: statusLines,
    gitDiffStat: diffLines,
  })
  assert.ok(truncated.includes("... (+10 more lines)"))
  assert.ok(truncated.includes("... (+5 more lines)"))
  assert.ok(truncated.includes(" M src/f39.ts"))
  assert.ok(!truncated.includes(" M src/f40.ts"))
  assert.ok(truncated.includes(" src/f59.ts | 2 +-"))
  assert.ok(!truncated.includes(" src/f60.ts | 2 +-"))

  // Custom caps respected
  const custom = buildCodeReviewPreloadBlock({
    gitStatusShort: "a\nb\nc",
    gitDiffStat: "d\ne",
    maxStatusLines: 2,
    maxDiffLines: 1,
  })
  assert.ok(custom.includes("... (+1 more lines)"))
})

test("buildPlanReviewPreloadBlock: parse status, [exists]/[new], allowed/verify caps, guidance", () => {
  const snap = parsePlanSnapshot(".opencode/docs/plans/p.md", SNAPSHOT_PLAN)
  const block = buildPlanReviewPreloadBlock({
    planPath: ".opencode/docs/plans/p.md",
    snapshot: snap,
    fileExistence: [
      { path: "src/a.ts", exists: true },
      { path: "src/new.ts", exists: false },
    ],
  })
  assert.ok(block.includes(PRELOADED_REVIEW_MARKER))
  assert.ok(block.includes("Plan: .opencode/docs/plans/p.md (parse: ok)"))
  assert.ok(block.includes("Allowed Files (2):"))
  assert.ok(block.includes("  - [exists] src/a.ts"))
  assert.ok(block.includes("  - [new] src/new.ts"))
  assert.ok(block.includes("Verification Commands (2):"))
  assert.ok(block.includes("  - npm test -- a.test.ts"))
  assert.ok(block.includes("  - npx tsc --noEmit"))
  assert.ok(block.includes("Read-only navigation index"))
  assert.ok(block.includes("full source-read and diff access is unchanged"))

  // Caps: max 30 file entries / 12 verify commands with overflow markers.
  const bigSnapshot = {
    ...snap,
    allowedFiles: Array.from({ length: 35 }, (_, i) => `src/f${i}.ts`),
    verifyCommands: Array.from({ length: 15 }, (_, i) => `cmd-${i}`),
  }
  const bigBlock = buildPlanReviewPreloadBlock({
    planPath: "p.md",
    snapshot: bigSnapshot,
    fileExistence: bigSnapshot.allowedFiles.map((p, i) => ({ path: p, exists: i % 2 === 0 })),
  })
  assert.ok(bigBlock.includes("Allowed Files (35):"))
  assert.ok(bigBlock.includes("... (+5 more files)"))
  assert.ok(bigBlock.includes("Verification Commands (15):"))
  assert.ok(bigBlock.includes("... (+3 more commands)"))
  assert.ok(bigBlock.includes("  - [exists] src/f0.ts"))
  assert.ok(bigBlock.includes("  - [new] src/f29.ts"))
  assert.ok(!bigBlock.includes("src/f30.ts"))
  assert.ok(!bigBlock.includes("cmd-12"))

  // All-glob plan: globs are tagged [glob], never misreported as [new] files (R2-1).
  const globOnly = buildPlanReviewPreloadBlock({
    planPath: "p.md",
    snapshot: { ...snap, allowedFiles: ["src/**/*.ts", "tests/?.test.ts"] },
    fileExistence: [],
  })
  assert.ok(globOnly.includes("Allowed Files (2):"))
  assert.ok(globOnly.includes("  - [glob] src/**/*.ts"))
  assert.ok(globOnly.includes("  - [glob] tests/?.test.ts"))
  assert.ok(!globOnly.includes("[new] src/**/*.ts"))
  assert.ok(!globOnly.includes("[new] tests/?.test.ts"))
  // Glob entries mistakenly passed in fileExistence are also never rendered as [new].
  const globPassed = buildPlanReviewPreloadBlock({
    planPath: "p.md",
    snapshot: { ...snap, allowedFiles: ["src/**/*.ts"] },
    fileExistence: [{ path: "src/**/*.ts", exists: false }],
  })
  assert.ok(globPassed.includes("  - [glob] src/**/*.ts"))
  assert.ok(!globPassed.includes("[new] src/**/*.ts"))
})

test("recordSlowToolRun & formatSlowToolsAuditLine: threshold, Top-3 desc, undefined below 30s", () => {
  assert.equal(SLOW_TOOL_THRESHOLD_MS, 60_000)
  type SlowToolRecord = Parameters<typeof recordSlowToolRun>[1]
  const entry = (label: string, durationMs: number): SlowToolRecord => ({
    tool: label.split(" ")[0]!,
    label,
    durationMs,
  })

  // Sub-threshold entries ignored; boundary 60s accepted.
  assert.deepEqual(recordSlowToolRun([], entry("shell a", 59_999)), [])
  assert.deepEqual(recordSlowToolRun([], entry("shell a", 60_000)), [entry("shell a", 60_000)])
  assert.deepEqual(recordSlowToolRun([], entry("shell a", 100_000), 3, 120_000), [])

  // Top-3 sorted descending.
  let recs = recordSlowToolRun([], entry("shell a", 65_000))
  recs = recordSlowToolRun(recs, entry("shell b", 90_000))
  recs = recordSlowToolRun(recs, entry("edit c", 70_000))
  recs = recordSlowToolRun(recs, entry("read d", 120_000))
  assert.deepEqual(
    recs.map((r) => `${r.label}:${r.durationMs}`),
    ["read d:120000", "shell b:90000", "edit c:70000"],
  )
  // Input array not mutated.
  const orig = [entry("shell a", 61_000)]
  recordSlowToolRun(orig, entry("shell b", 62_000))
  assert.equal(orig.length, 1)

  // formatSlowToolsAuditLine
  assert.equal(formatSlowToolsAuditLine({ elapsedMs: 120_000, totalToolWallMs: 29_999, slowTools: [] }), undefined)
  assert.equal(
    formatSlowToolsAuditLine({ elapsedMs: 65_000, totalToolWallMs: 50_000, slowTools: [] }),
    "- Tool wall-time breakdown: tools 50s / model+wait 15s",
  )
  assert.equal(
    formatSlowToolsAuditLine({
      elapsedMs: 125_000,
      totalToolWallMs: 92_000,
      slowTools: [entry("shell test", 65_000), entry("edit a.ts", 61_000)],
    }),
    "- Tool wall-time breakdown: tools 1m32s / model+wait 33s; slow (>=60s): shell test (1m05s), edit a.ts (1m01s)",
  )
  // Clamped against elapsedMs.
  assert.equal(
    formatSlowToolsAuditLine({ elapsedMs: 40_000, totalToolWallMs: 50_000, slowTools: [] }),
    "- Tool wall-time breakdown: tools 40s / model+wait 0s",
  )
  // Slow tools present even when wall total < 30s still returns a line.
  const line = formatSlowToolsAuditLine({
    elapsedMs: 20_000,
    totalToolWallMs: 10_000,
    slowTools: [entry("shell x", 80_000)],
  })
  assert.ok(line?.startsWith("- Tool wall-time breakdown: tools 10s / model+wait 10s; slow (>=60s): "))
})

test("buildCoderReuseHeavyContextNote & buildSerialBatchTip: bilingual output + keywords", () => {
  const zh = buildCoderReuseHeavyContextNote({ language: "zh", turns: 35, toolCalls: 90 })
  const en = buildCoderReuseHeavyContextNote({ language: "en", turns: 35, toolCalls: 90 })
  for (const text of [zh, en]) {
    assert.ok(text.includes("[ab-mode REUSE NOTE]"))
    assert.ok(text.includes("35"))
    assert.ok(text.includes("90"))
  }
  assert.ok(zh.includes("仍允许") && zh.includes("新开 coder"))
  assert.ok(en.includes("Reuse is still allowed") && en.includes("fresh coder"))
  const withTokens = buildCoderReuseHeavyContextNote({
    language: "en",
    turns: 28,
    toolCalls: 70,
    totalTokens: 145_000,
  })
  assert.ok(withTokens.includes("145k"))

  for (const lang of ["zh", "en"] as const) {
    const tip = buildSerialBatchTip(lang)
    assert.ok(tip.includes("[ab-mode PARALLEL TIP]"))
    assert.ok(tip.includes("Promise.allSettled"))
    assert.ok(tip.includes("shell"))
    assert.ok(tip.includes("execute"))
  }
  assert.ok(buildSerialBatchTip("en").includes("dependent serial steps unchanged"))
  assert.ok(buildSerialBatchTip("zh").includes("有依赖的串行步骤保持不变"))
})
