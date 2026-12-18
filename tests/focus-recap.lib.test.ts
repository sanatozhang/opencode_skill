import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  classifyGitSafety,
  computeIsDefaultBranch,
  decideAnchorUpdate,
  formatGitSafetyBadge,
  parseGitStatusPorcelainV2,
  readSmallModelFromConfigs,
  strongerOutcome,
  type AnchorLike,
} from "../plugins/focus-recap/lib.ts"

test("strongerOutcome: failed > interrupted > succeeded, order independent", () => {
  assert.equal(strongerOutcome(undefined, "succeeded"), "succeeded")
  assert.equal(strongerOutcome("succeeded", "failed"), "failed")
  assert.equal(strongerOutcome("failed", "succeeded"), "failed")
  assert.equal(strongerOutcome("interrupted", "succeeded"), "interrupted")
  assert.equal(strongerOutcome("interrupted", "failed"), "failed")
})

test("readSmallModelFromConfigs: project config wins, malformed/missing skipped", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fr-"))
  const bad = path.join(dir, "bad.json")
  const proj = path.join(dir, "proj.json")
  const glob = path.join(dir, "global.json")
  fs.writeFileSync(bad, "{not json")
  fs.writeFileSync(proj, JSON.stringify({ small_model: "llm/flash-mini" }))
  fs.writeFileSync(glob, JSON.stringify({ small_model: "other/x" }))
  assert.deepEqual(readSmallModelFromConfigs([path.join(dir, "none.json"), bad, proj, glob]), {
    providerID: "llm",
    id: "flash-mini",
  })
  assert.equal(readSmallModelFromConfigs([bad]), undefined)
})

const auto: AnchorLike = { topic: "修复 ab-mode 轮数", constraints: [], outOfScope: [], locked: false, source: "auto" }
const plan: AnchorLike = { ...auto, source: "plan" }
const richAuto: AnchorLike = {
  topic: "修复 AB Mode 轮数",
  constraints: ["Fix AB Mode", "Keep Fast"],
  outOfScope: ["Do Not Touch RPC"],
  locked: false,
  source: "auto",
}

test("decideAnchorUpdate: keep is honored so the anchor entry stays byte-identical", () => {
  assert.deepEqual(decideAnchorUpdate(auto, { keep: true }, false), { action: "keep" })
  assert.deepEqual(decideAnchorUpdate(auto, null, false), { action: "keep" })
  assert.deepEqual(decideAnchorUpdate(auto, { pivot: false }, false), { action: "keep" })
})

test("decideAnchorUpdate: auto + non-pivot cosmetic rewording keeps the previous anchor", () => {
  assert.deepEqual(
    decideAnchorUpdate(
      richAuto,
      {
        pivot: false,
        topic: "完全不同的措辞",
        constraints: ["Fix AB Mode", "Keep Fast"],
        outOfScope: ["Do Not Touch RPC"],
      },
      false,
    ),
    { action: "keep" },
  )
  assert.deepEqual(
    decideAnchorUpdate(
      richAuto,
      {
        pivot: false,
        topic: "另一个标题",
        constraints: ["keep   fast", " fix ab mode "],
        outOfScope: ["do not touch rpc"],
      },
      false,
    ),
    { action: "keep" },
  )
})

test("decideAnchorUpdate: auto + non-pivot new constraint replaces but preserves prev.topic", () => {
  const decision = decideAnchorUpdate(
    richAuto,
    {
      pivot: false,
      topic: "润色后的标题",
      constraints: ["Fix AB Mode", "Keep Fast", "Cover New Case"],
      outOfScope: ["Do Not Touch RPC"],
    },
    false,
  )
  assert.deepEqual(decision, {
    action: "replace",
    topic: richAuto.topic,
    constraints: ["Fix AB Mode", "Keep Fast", "Cover New Case"],
    outOfScope: ["Do Not Touch RPC"],
  })
})

test("decideAnchorUpdate: auto + non-pivot new outOfScope replaces but preserves prev.topic", () => {
  const decision = decideAnchorUpdate(
    richAuto,
    {
      pivot: false,
      topic: "润色后的标题",
      constraints: ["Fix AB Mode", "Keep Fast"],
      outOfScope: ["Do Not Touch RPC", "No New Docs"],
    },
    false,
  )
  assert.deepEqual(decision, {
    action: "replace",
    topic: richAuto.topic,
    constraints: ["Fix AB Mode", "Keep Fast"],
    outOfScope: ["Do Not Touch RPC", "No New Docs"],
  })
})

test("decideAnchorUpdate: auto + non-pivot removed constraint counts as a change", () => {
  const decision = decideAnchorUpdate(
    richAuto,
    {
      pivot: false,
      topic: "润色后的标题",
      constraints: ["Fix AB Mode"],
      outOfScope: ["Do Not Touch RPC"],
    },
    false,
  )
  assert.deepEqual(decision, {
    action: "replace",
    topic: richAuto.topic,
    constraints: ["Fix AB Mode"],
    outOfScope: ["Do Not Touch RPC"],
  })
})

test("decideAnchorUpdate: auto + non-pivot omitted field falls back to previous rules", () => {
  const decision = decideAnchorUpdate(
    richAuto,
    {
      pivot: false,
      topic: "润色后的标题",
      constraints: ["Fix AB Mode", "Keep Fast", "Cover New Case"],
    },
    false,
  )
  assert.deepEqual(decision, {
    action: "replace",
    topic: richAuto.topic,
    constraints: ["Fix AB Mode", "Keep Fast", "Cover New Case"],
    outOfScope: richAuto.outOfScope,
  })
})

test("decideAnchorUpdate: auto + non-pivot omitted both arrays keeps the previous anchor", () => {
  assert.deepEqual(
    decideAnchorUpdate(richAuto, { pivot: false, topic: "润色标题" }, false),
    { action: "keep" },
  )
})

test("decideAnchorUpdate: auto + non-pivot omitted outOfScope with case-only constraint diff keeps", () => {
  assert.deepEqual(
    decideAnchorUpdate(
      richAuto,
      { pivot: false, topic: "润色标题", constraints: ["fix ab mode", "keep fast"] },
      false,
    ),
    { action: "keep" },
  )
})

test("decideAnchorUpdate: auto + pivot replaces with the new topic", () => {
  const decision = decideAnchorUpdate(
    richAuto,
    { pivot: true, topic: "全新任务", constraints: ["New Rule"], outOfScope: [] },
    false,
  )
  assert.deepEqual(decision, {
    action: "replace",
    topic: "全新任务",
    constraints: ["New Rule"],
    outOfScope: [],
  })
})

test("decideAnchorUpdate: plan anchors are sticky unless the user pivots", () => {
  assert.deepEqual(decideAnchorUpdate(plan, { pivot: false, topic: "改写措辞" }, false), { action: "keep" })
  assert.deepEqual(
    decideAnchorUpdate(
      { ...richAuto, source: "plan" },
      { pivot: false, topic: "改写措辞", constraints: ["Brand New Rule"], outOfScope: [] },
      false,
    ),
    { action: "keep" },
  )
  const decision = decideAnchorUpdate(plan, { pivot: true, topic: "新任务" }, false)
  assert.equal(decision.action, "replace")
  assert.equal((decision as { topic: string }).topic, "新任务")
})

test("decideAnchorUpdate: force refresh and first anchor always replace", () => {
  const forced = decideAnchorUpdate(richAuto, { keep: true, topic: "x" }, true)
  assert.equal(forced.action, "replace")
  assert.equal((forced as { topic: string }).topic, "x")
  assert.equal(decideAnchorUpdate(plan, { keep: true, topic: "x" }, true).action, "replace")
  assert.equal(decideAnchorUpdate(null, { topic: "首个主题" }, false).action, "replace")
  assert.deepEqual(decideAnchorUpdate(auto, { pivot: false, topic: "补充约束" }, false), {
    action: "keep",
  })
  const newRule = decideAnchorUpdate(
    auto,
    { pivot: false, topic: "补充约束", constraints: ["新增约束"], outOfScope: [] },
    false,
  )
  assert.deepEqual(newRule, {
    action: "replace",
    topic: auto.topic,
    constraints: ["新增约束"],
    outOfScope: [],
  })
})

import { classifyVerifyRun, cleanAnchorText, isVerifyShellCommand } from "../plugins/focus-recap/lib.ts"

test("focus-recap isVerifyShellCommand: venv / timeout wrappers count", () => {
  assert.ok(isVerifyShellCommand(".venv/bin/python -m pytest -q"))
  assert.ok(isVerifyShellCommand("timeout 300 npm test"))
  assert.ok(!isVerifyShellCommand("cat package.json"))
})

test("focus-recap classifyVerifyRun: masked pipes are not blind passes", () => {
  assert.equal(classifyVerifyRun("pytest -q", 0, true, "5 passed"), true)
  assert.equal(classifyVerifyRun("pytest -q", 2, true, ""), false)
  assert.equal(classifyVerifyRun("pytest -q | tail", 0, true, "1 failed, 4 passed"), false)
  assert.equal(classifyVerifyRun("pytest -q | tail", 0, true, "4 passed"), true)
  assert.equal(classifyVerifyRun("pytest -q | tail", 0, true, "no summary"), undefined)
  assert.equal(classifyVerifyRun("pytest -q", undefined, false, ""), false)
})

test("cleanAnchorText strips markdown emphasis and plan labels", () => {
  assert.equal(cleanAnchorText("**Execution Plan:** fix the   login flow"), "fix the login flow")
  assert.equal(cleanAnchorText("修复方案：__只改__ auth 模块"), "只改 auth 模块")
})

test("parseGitStatusPorcelainV2: clean tracked branch with upstream", () => {
  const out = [
    "# branch.oid 0123456789abcdef",
    "# branch.head main",
    "# branch.upstream origin/main",
    "# branch.ab +0 -0",
  ].join("\n")
  assert.deepEqual(parseGitStatusPorcelainV2(out), {
    branch: "main",
    hasUpstream: true,
    aheadCount: 0,
    dirtyCount: 0,
    isInitial: false,
  })
})

test("parseGitStatusPorcelainV2: counts staged/unstaged/renamed/unmerged/untracked, ignores ignored", () => {
  const out = [
    "# branch.oid abc123",
    "# branch.head feat/x",
    "# branch.upstream origin/feat/x",
    "# branch.ab +2 -1",
    "1 M. N... 100644 100644 100644 aaaaaaa bbbbbbb src/a.ts",
    "1 .M N... 100644 100644 100644 aaaaaaa bbbbbbb src/b.ts",
    "2 R. N... 100644 100644 100644 aaaaaaa bbbbbbb R100 src/new.ts\tsrc/old.ts",
    "u UU N... 100644 100644 100644 100644 aaaaaaa bbbbbbb ccccccc ddddddd conflict.ts",
    "? untracked.txt",
    "! ignored.log",
  ].join("\n")
  assert.deepEqual(parseGitStatusPorcelainV2(out), {
    branch: "feat/x",
    hasUpstream: true,
    aheadCount: 2,
    dirtyCount: 5,
    isInitial: false,
  })
})

test("parseGitStatusPorcelainV2: no upstream and upstream-gone (no branch.ab)", () => {
  const noUpstream = parseGitStatusPorcelainV2(
    ["# branch.oid abc", "# branch.head feat/no-up"].join("\n"),
  )
  assert.deepEqual(noUpstream, {
    branch: "feat/no-up",
    hasUpstream: false,
    aheadCount: 0,
    dirtyCount: 0,
    isInitial: false,
  })
  const gone = parseGitStatusPorcelainV2(
    ["# branch.oid abc", "# branch.head feat/gone", "# branch.upstream origin/feat/gone"].join(
      "\n",
    ),
  )
  assert.equal(gone.hasUpstream, false)
  assert.equal(gone.aheadCount, 0)
  assert.equal(gone.branch, "feat/gone")
})

test("parseGitStatusPorcelainV2: detached HEAD and unborn initial branch", () => {
  const detached = parseGitStatusPorcelainV2(
    ["# branch.oid deadbeef", "# branch.head (detached)"].join("\n"),
  )
  assert.equal(detached.branch, "(detached)")
  assert.equal(detached.isInitial, false)
  assert.equal(detached.hasUpstream, false)

  const initial = parseGitStatusPorcelainV2(
    ["# branch.oid (initial)", "# branch.head main", "? first.txt"].join("\n"),
  )
  assert.deepEqual(initial, {
    branch: "main",
    hasUpstream: false,
    aheadCount: 0,
    dirtyCount: 1,
    isInitial: true,
  })
})

test("computeIsDefaultBranch: detached, unknown default and named default", () => {
  assert.equal(computeIsDefaultBranch("main", "main"), true)
  assert.equal(computeIsDefaultBranch("master", "master"), true)
  assert.equal(computeIsDefaultBranch("feat/x", "main"), false)
  assert.equal(computeIsDefaultBranch("(detached)", "main"), false)
  assert.equal(computeIsDefaultBranch("(detached)", ""), false)
  assert.equal(computeIsDefaultBranch("develop", ""), true)
  assert.equal(computeIsDefaultBranch("main", ""), true)
})

test("classifyGitSafety: dirty is always alert", () => {
  const base = {
    branch: "main",
    isDefaultBranch: true,
    dirtyCount: 0,
    aheadCount: 0,
    hasUpstream: true,
    unmergedCount: 0,
  }
  assert.equal(classifyGitSafety({ ...base, dirtyCount: 2 }), "alert")
  assert.equal(
    classifyGitSafety({
      branch: "feat/x",
      isDefaultBranch: false,
      dirtyCount: 1,
      aheadCount: 0,
      hasUpstream: false,
      unmergedCount: 2,
    }),
    "alert",
  )
})

test("classifyGitSafety: warn for unpushed/no-upstream/unmerged/detached clean states", () => {
  const base = {
    branch: "main",
    isDefaultBranch: true,
    dirtyCount: 0,
    aheadCount: 0,
    hasUpstream: true,
    unmergedCount: 0,
  }
  assert.equal(classifyGitSafety({ ...base, aheadCount: 3 }), "warn")
  assert.equal(
    classifyGitSafety({
      ...base,
      branch: "feat/x",
      isDefaultBranch: false,
      hasUpstream: true,
      unmergedCount: 2,
    }),
    "warn",
  )
  assert.equal(
    classifyGitSafety({
      ...base,
      branch: "feat/x",
      isDefaultBranch: false,
      hasUpstream: false,
      unmergedCount: 0,
    }),
    "warn",
  )
  assert.equal(
    classifyGitSafety({
      ...base,
      branch: "(detached)",
      isDefaultBranch: false,
      hasUpstream: false,
    }),
    "warn",
  )
})

test("classifyGitSafety: clean for synced default, local-only default, synced feature and clean unborn", () => {
  const base = {
    branch: "main",
    isDefaultBranch: true,
    dirtyCount: 0,
    aheadCount: 0,
    hasUpstream: true,
    unmergedCount: 0,
  }
  assert.equal(classifyGitSafety(base), "clean")
  assert.equal(classifyGitSafety({ ...base, hasUpstream: false }), "clean")
  assert.equal(
    classifyGitSafety({
      ...base,
      branch: "develop",
      isDefaultBranch: true,
      hasUpstream: false,
    }),
    "clean",
  )
  assert.equal(
    classifyGitSafety({
      ...base,
      branch: "feat/merged",
      isDefaultBranch: false,
      hasUpstream: true,
      unmergedCount: 0,
    }),
    "clean",
  )
  assert.equal(
    classifyGitSafety({ ...base, branch: "main", hasUpstream: false, dirtyCount: 0 }),
    "clean",
  )
})

test("formatGitSafetyBadge: zh/en full and compact include key counts", () => {
  const dirtyFeature = {
    branch: "feat/x",
    defaultBranch: "main",
    isDefaultBranch: false,
    dirtyCount: 2,
    aheadCount: 1,
    hasUpstream: true,
    unmergedCount: 3,
    level: "alert" as const,
  }
  const zh = formatGitSafetyBadge(dirtyFeature, "zh")
  assert.match(zh, /feat\/x/)
  assert.match(zh, /→ main/)
  assert.match(zh, /未提交 2/)
  assert.match(zh, /未推送 1/)
  assert.match(zh, /未合流 3/)

  const en = formatGitSafetyBadge(dirtyFeature, "en")
  assert.match(en, /feat\/x/)
  assert.match(en, /→ main/)
  assert.match(en, /dirty 2/)
  assert.match(en, /unpushed 1/)
  assert.match(en, /unmerged 3/)

  const zhCompact = formatGitSafetyBadge(dirtyFeature, "zh", true)
  assert.match(zhCompact, /脏 2/)
  assert.match(zhCompact, /未推 1/)
  assert.match(zhCompact, /未合流 3/)
  assert.ok(!zhCompact.includes("未提交"))
  assert.ok(zhCompact.length < zh.length)

  const enCompact = formatGitSafetyBadge(dirtyFeature, "en", true)
  assert.match(enCompact, /dirty 2/)
  assert.match(enCompact, /ahead 1/)
  assert.match(enCompact, /unmerged 3/)
  assert.ok(enCompact.length < en.length)
})

test("formatGitSafetyBadge: no-upstream, clean default, detached", () => {
  const localFeature = {
    branch: "feat/local",
    defaultBranch: "main",
    isDefaultBranch: false,
    dirtyCount: 0,
    aheadCount: 0,
    hasUpstream: false,
    unmergedCount: 0,
    level: "warn" as const,
  }
  assert.match(formatGitSafetyBadge(localFeature, "zh"), /无上游/)
  assert.match(formatGitSafetyBadge(localFeature, "en", true), /no upstream/)

  const cleanMain = {
    branch: "main",
    defaultBranch: "main",
    isDefaultBranch: true,
    dirtyCount: 0,
    aheadCount: 0,
    hasUpstream: true,
    unmergedCount: 0,
    level: "clean" as const,
  }
  assert.match(formatGitSafetyBadge(cleanMain, "zh"), /^✓/)
  assert.match(formatGitSafetyBadge(cleanMain, "zh"), /\(默认\)/)
  assert.match(formatGitSafetyBadge(cleanMain, "en"), /\(default\)/)

  const detached = {
    branch: "(detached)",
    defaultBranch: "main",
    isDefaultBranch: false,
    dirtyCount: 0,
    aheadCount: 0,
    hasUpstream: false,
    unmergedCount: 0,
    level: "warn" as const,
  }
  assert.match(formatGitSafetyBadge(detached, "en"), /\(detached\)/)
})
