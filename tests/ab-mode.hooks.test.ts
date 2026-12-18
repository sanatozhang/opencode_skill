import { after, test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { registerHooks } from "node:module"
import { pathToFileURL } from "node:url"

// ---------------------------------------------------------------------------
// Isolated temp HOME + module stubs (must run BEFORE dynamically importing server.ts)
// ---------------------------------------------------------------------------

const originalHome = process.env.HOME
const sharedHome = fs.mkdtempSync(path.join(os.tmpdir(), "ab-mode-hooks-home-"))
process.env.HOME = sharedHome
const configDir = path.join(sharedHome, ".config", "opencode")
const configFile = path.join(configDir, "ab-mode.json")

const PLUGIN_STUB_URL = `data:text/javascript,${encodeURIComponent(
  "export const Plugin = { define: (def) => def };",
)}`
const RPC_STUB_URL = `data:text/javascript,${encodeURIComponent(
  "export const Rpc = { define: (def) => def }; export const defineRpc = (def) => def;",
)}`

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@opencode/plugin") {
      return { url: PLUGIN_STUB_URL, shortCircuit: true }
    }
    if (specifier === "@opencode/plugin/rpc") {
      return { url: RPC_STUB_URL, shortCircuit: true }
    }
    if (
      (specifier === "./lib.js" || specifier === "./rpc.js") &&
      context.parentURL &&
      /\/plugins\/ab-mode\/[^/]+\.ts$/.test(context.parentURL)
    ) {
      return {
        url: new URL(specifier.replace(/\.js$/, ".ts"), context.parentURL).href,
        shortCircuit: true,
      }
    }
    return nextResolve(specifier, context)
  },
})

const serverModuleUrl = pathToFileURL(
  path.resolve(process.cwd(), "plugins/ab-mode/server.ts"),
).href
const abModePlugin = (await import(serverModuleUrl)).default as {
  setup(ctx: any): Promise<() => void>
}

after(() => {
  try {
    fs.rmSync(sharedHome, { recursive: true, force: true })
  } catch {
    // Ignore.
  }
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
})

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

const flush = (ms = 15) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout")
    await new Promise<void>((resolve) => setTimeout(resolve, 5))
  }
}

interface Harness {
  workdir: string
  hooks: Record<string, Array<(event: any) => Promise<void> | void>>
  storageData: Map<string, any>
  entries: Map<string, any>
  putCalls: Array<{ sessionID: string; key: string; value: any }>
  removeCalls: Array<{ sessionID: string; key: string }>
  failNextPut: boolean
  sessionStore: Map<string, any>
  contextCalls: Array<{ sessionID: string }>
  contextBySession: Map<string, any[]>
  contextHandler?: (args: { sessionID: string }) => any
  switchModelCalls: any[]
  switchAgentCalls: any[]
  syntheticCalls: any[]
  promptCalls: any[]
  rpcHandlers: Record<string, (input: any) => Promise<any>>
  rpcEmits: Array<{ name: string; payload: any }>
  reloadCount: number
  commandDefs: Map<string, any>
  agentInstructions: Map<string, any>
  setSession(id: string, patch?: Record<string, any>): any
  setContext(sessionID: string, msgs: any[]): void
  emitEvent(event: any): void
  invoke(name: string, event: any): Promise<void>
  invokePrompt(sessionID: string, text: string): Promise<any>
  invokeCompaction(sessionID: string): Promise<void>
  activateAB(sessionID: string): Promise<void>
  dispose(): void
}

function createHarness(workdir: string): Harness {
  const hooks: Harness["hooks"] = {}
  const storageData = new Map<string, any>()
  const entries = new Map<string, any>()
  const putCalls: Harness["putCalls"] = []
  const removeCalls: Harness["removeCalls"] = []
  const sessionStore = new Map<string, any>()
  const contextCalls: Harness["contextCalls"] = []
  const contextBySession = new Map<string, any[]>()
  const switchModelCalls: any[] = []
  const switchAgentCalls: any[] = []
  const syntheticCalls: any[] = []
  const promptCalls: any[] = []
  const rpcHandlers: Harness["rpcHandlers"] = {}
  const rpcEmits: Harness["rpcEmits"] = []
  const commandDefs = new Map<string, any>()
  const agentInstructions = new Map<string, any>()
  const toolDefs = new Map<string, any>()
  const eventQueue: any[] = []
  let eventWaiter: ((r: IteratorResult<any>) => void) | null = null
  let eventDone = false

  const h: Harness = {
    workdir,
    hooks,
    storageData,
    entries,
    putCalls,
    removeCalls,
    failNextPut: false,
    sessionStore,
    contextCalls,
    contextBySession,
    contextHandler: undefined,
    switchModelCalls,
    switchAgentCalls,
    syntheticCalls,
    promptCalls,
    rpcHandlers,
    rpcEmits,
    reloadCount: 0,
    commandDefs,
    agentInstructions,
    setSession(id: string, patch: Record<string, any> = {}) {
      const prev = sessionStore.get(id) ?? { id, directory: workdir }
      const next = { ...prev, ...patch, id, directory: patch.directory ?? prev.directory ?? workdir }
      sessionStore.set(id, next)
      return next
    },
    setContext(sessionID: string, msgs: any[]) {
      contextBySession.set(sessionID, msgs)
    },
    emitEvent(event: any) {
      if (eventWaiter) {
        const waiter = eventWaiter
        eventWaiter = null
        waiter({ value: event, done: false })
      } else {
        eventQueue.push(event)
      }
    },
    async invoke(name: string, event: any) {
      for (const fn of hooks[name] ?? []) {
        await fn(event)
      }
    },
    async invokePrompt(sessionID: string, text: string) {
      const event: any = { sessionID, prompt: { text } }
      await h.invoke("session.prompt", event)
      return event
    },
    async invokeCompaction(sessionID: string) {
      await h.invoke("session.compaction", { sessionID })
    },
    async activateAB(sessionID: string) {
      h.setSession(sessionID, { agent: undefined, parentID: undefined })
      await h.invokePrompt(sessionID, "开启 ab 模式，帮我设计这个功能方案")
      // Prompt auto-trigger switches agent synchronously inside the hook; confirm state landed.
      if (!h.entries.has(`${sessionID}:ab-mode-state`)) {
        throw new Error("AB mode did not activate")
      }
    },
    dispose() {
      // Replaced by setupHarness.
    },
  }

  const ctx = {
    location: { directory: workdir },
    storage: {
      async get(key: string) {
        return storageData.get(key)
      },
      async set(key: string, value: any) {
        storageData.set(key, JSON.parse(JSON.stringify(value)))
      },
    },
    agent: {
      async transform(cb: (editor: any) => void) {
        cb({
          update(id: string, fn: (agent: any) => void) {
            const agent: any = {}
            fn(agent)
            agentInstructions.set(id, agent.instructions)
          },
        })
      },
      async reload() {
        h.reloadCount += 1
      },
    },
    tool: {
      async hook(name: string, fn: (event: any) => Promise<void> | void) {
        ;(hooks[name] ||= []).push(fn)
      },
      async transform(cb: (editor: any) => void) {
        cb({
          add(def: any) {
            toolDefs.set(def.name, def)
          },
        })
      },
    },
    command: {
      async transform(cb: (editor: any) => void) {
        cb({
          add(def: any) {
            commandDefs.set(def.name, def)
          },
        })
      },
    },
    permission: {
      async hook(name: string, fn: (event: any) => Promise<void> | void) {
        ;(hooks[`permission.${name}`] ||= []).push(fn)
      },
      async list() {
        return { data: [] }
      },
    },
    session: {
      async get(args: { sessionID: string }) {
        const info = sessionStore.get(args.sessionID) ?? {
          id: args.sessionID,
          directory: workdir,
        }
        return { data: { ...info } }
      },
      async context(args: { sessionID: string }) {
        contextCalls.push({ sessionID: args.sessionID })
        if (h.contextHandler) return await h.contextHandler(args)
        return contextBySession.get(args.sessionID) ?? []
      },
      async hook(name: string, fn: (event: any) => Promise<void> | void) {
        ;(hooks[`session.${name}`] ||= []).push(fn)
      },
      instructions: {
        entry: {
          async put(payload: { sessionID: string; key: string; value: any }) {
            putCalls.push({
              sessionID: payload.sessionID,
              key: payload.key,
              value: JSON.parse(JSON.stringify(payload.value)),
            })
            if (h.failNextPut) {
              h.failNextPut = false
              throw new Error("injected put failure")
            }
            entries.set(`${payload.sessionID}:${payload.key}`, payload.value)
          },
          async remove(payload: { sessionID: string; key: string }) {
            removeCalls.push({ sessionID: payload.sessionID, key: payload.key })
            entries.delete(`${payload.sessionID}:${payload.key}`)
          },
        },
      },
      async prompt(args: any) {
        promptCalls.push(args)
        return {}
      },
      async synthetic(args: any) {
        syntheticCalls.push(args)
        return {}
      },
      async create(args: any) {
        const id = `ses_new${String(1000 + sessionStore.size).padStart(6, "0")}`
        sessionStore.set(id, {
          id,
          agent: args?.agent,
          parentID: undefined,
          directory: args?.location?.directory ?? workdir,
          model: args?.model,
        })
        return { data: { id } }
      },
      async switchModel(args: { sessionID: string; model: any }) {
        switchModelCalls.push(args)
        const prev = sessionStore.get(args.sessionID) ?? {
          id: args.sessionID,
          directory: workdir,
        }
        sessionStore.set(args.sessionID, {
          ...prev,
          model: {
            providerID: args.model.providerID,
            id: args.model.id,
            variant: args.model.variant,
          },
        })
        return {}
      },
      async switchAgent(args: { sessionID: string; agent: string }) {
        switchAgentCalls.push(args)
        const prev = sessionStore.get(args.sessionID) ?? {
          id: args.sessionID,
          directory: workdir,
        }
        sessionStore.set(args.sessionID, { ...prev, agent: args.agent })
        return {}
      },
      async interrupt(args: any) {
        return { args }
      },
    },
    event: {
      subscribe({ signal }: { signal: AbortSignal }) {
        const onAbort = () => {
          eventDone = true
          if (eventWaiter) {
            const waiter = eventWaiter
            eventWaiter = null
            waiter({ value: undefined, done: true })
          }
        }
        if (signal.aborted) onAbort()
        else signal.addEventListener("abort", onAbort, { once: true })
        return {
          [Symbol.asyncIterator]() {
            return this
          },
          next(): Promise<IteratorResult<any>> {
            if (eventQueue.length > 0) {
              return Promise.resolve({ value: eventQueue.shift(), done: false })
            }
            if (eventDone) return Promise.resolve({ value: undefined, done: true })
            return new Promise((resolve) => {
              eventWaiter = resolve
            })
          },
          return(): Promise<IteratorResult<any>> {
            eventDone = true
            return Promise.resolve({ value: undefined, done: true })
          },
        }
      },
    },
    rpc: {
      async register(_def: any, handlers: Record<string, (input: any) => Promise<any>>) {
        Object.assign(rpcHandlers, handlers)
        return {
          events: {
            async emit(name: string, payload: any) {
              rpcEmits.push({ name, payload })
            },
          },
          dispose() {},
        }
      },
    },
  }

  ;(h as any).__ctx = ctx
  return h
}

async function setupHarness(
  t: { after(fn: () => void): void },
  options: { config?: Record<string, any> } = {},
): Promise<Harness> {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "ab-mode-hooks-work-"))
  fs.mkdirSync(path.join(workdir, ".opencode", "docs", "plans"), { recursive: true })
  try {
    fs.rmSync(configFile, { force: true })
  } catch {
    // Ignore.
  }
  if (options.config) {
    fs.mkdirSync(configDir, { recursive: true })
    fs.writeFileSync(configFile, JSON.stringify(options.config, null, 2), "utf8")
  }
  const h = createHarness(workdir)
  const dispose = await abModePlugin.setup((h as any).__ctx)
  h.dispose = () => {
    try {
      dispose()
    } catch {
      // Ignore.
    }
  }
  t.after(async () => {
    h.dispose()
    await flush(5)
    try {
      fs.rmSync(workdir, { recursive: true, force: true })
    } catch {
      // Ignore.
    }
    try {
      fs.rmSync(configFile, { force: true })
    } catch {
      // Ignore.
    }
  })
  return h
}

// ---------------------------------------------------------------------------
// Domain helpers
// ---------------------------------------------------------------------------

const ROOT_ID = "ses_root000001"
const CODER_ID = "ses_coder00001"

function writePlan(
  h: Harness,
  name: string,
  allowed: string[],
  verify: string[],
): { rel: string; abs: string } {
  const rel = `.opencode/docs/plans/${name}`
  const abs = path.join(h.workdir, rel)
  const content = [
    `# ${name}`,
    "",
    "## 3. Allowed Files",
    ...allowed.map((f) => `- \`${f}\``),
    "",
    "## 7. Verification Commands",
    ...verify.map((c) => `- \`${c}\``),
    "",
  ].join("\n")
  fs.writeFileSync(abs, content, "utf8")
  return { rel, abs }
}

function makeRoot(h: Harness, sessionID = ROOT_ID): string {
  h.setSession(sessionID, { agent: undefined, parentID: undefined })
  return sessionID
}

async function dispatchCoder(
  h: Harness,
  args: {
    rootID?: string
    childID: string
    prompt: string
    callID?: string
    messageID?: string
    input?: Record<string, any>
  },
): Promise<{ beforeEvent: any; afterEvent: any; childID: string }> {
  const rootID = args.rootID ?? ROOT_ID
  h.setSession(args.childID, {
    parentID: rootID,
    agent: "coder",
    directory: h.workdir,
  })
  const input = args.input ?? {
    agent: "coder",
    prompt: args.prompt,
    description: "workstream",
  }
  const beforeEvent = {
    sessionID: rootID,
    tool: "subagent",
    input,
    callID: args.callID,
    messageID: args.messageID,
  }
  await h.invoke("execute.before", beforeEvent)
  const afterEvent = {
    sessionID: rootID,
    tool: "subagent",
    input,
    callID: args.callID,
    messageID: args.messageID,
    status: "completed",
    result: { output: `dispatched (sessionID: ${args.childID})` },
  }
  await h.invoke("execute.after", afterEvent)
  return { beforeEvent, afterEvent, childID: args.childID }
}

async function coderTool(
  h: Harness,
  coderID: string,
  tool: string,
  input: Record<string, any>,
  result: any = { output: "ok" },
  status = "completed",
): Promise<any> {
  const beforeEvent = { sessionID: coderID, tool, input }
  await h.invoke("execute.before", beforeEvent)
  const afterEvent = {
    sessionID: coderID,
    tool,
    input,
    status,
    result,
    messageID: `msg_${tool}_${Math.random().toString(36).slice(2)}`,
  }
  await h.invoke("execute.after", afterEvent)
  return afterEvent
}

async function evaluateEdit(
  h: Harness,
  sessionID: string,
  resource: string,
  agent = "coder",
): Promise<any> {
  const event: any = {
    sessionID,
    agent,
    action: "edit",
    resources: [resource],
    source: {},
  }
  await h.invoke("permission.evaluate", event)
  return event
}

async function evaluateReviewPermission(h: Harness, coderID: string): Promise<any> {
  const event: any = {
    sessionID: coderID,
    agent: "coder",
    action: "subagent",
    resources: ["coder-review"],
    source: {},
  }
  await h.invoke("permission.evaluate", event)
  return event
}

async function dispatchReview(
  h: Harness,
  coderID: string,
  reviewChildID: string | undefined,
): Promise<any> {
  const input: Record<string, any> = { agent: "coder-review", prompt: "review the code" }
  const status = "completed"
  if (reviewChildID) {
    h.setSession(reviewChildID, {
      parentID: coderID,
      agent: "coder-review",
      directory: h.workdir,
    })
  }
  const event: any = {
    sessionID: coderID,
    tool: "subagent",
    input,
    status,
    result: {
      output: reviewChildID ? `review done (sessionID: ${reviewChildID})` : "review done",
    },
  }
  await h.invoke("execute.after", event)
  return event
}

async function auditText(h: Harness, rootID = ROOT_ID): Promise<string> {
  const res = await h.rpcHandlers.getConfig({ sessionID: rootID })
  return (res.session?.auditLines ?? []).join("\n")
}

async function waitForAuditText(
  h: Harness,
  regex: RegExp,
  rootID = ROOT_ID,
  timeoutMs = 2000,
): Promise<string> {
  const start = Date.now()
  let last = ""
  while (Date.now() - start < timeoutMs) {
    last = await auditText(h, rootID)
    if (regex.test(last)) return last
    await flush(10)
  }
  throw new Error(`audit text did not match ${regex}: ${last}`)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test("plan snapshots: atomic switch, deletion read_error, empty sections clear, strictScope deny, live sync", async (t) => {
  const h = await setupHarness(t, {
    config: { language: "en", strictScope: true, freshCoderReview: false, autoWatchdog: false },
  })
  const p1 = writePlan(h, "p1.md", ["src/a.ts"], ["npm test"])
  const p2 = writePlan(h, "p2.md", ["src/b.ts"], ["npm run lint"])
  const pEmpty = path.join(h.workdir, ".opencode/docs/plans/empty.md")
  fs.writeFileSync(
    pEmpty,
    "# Empty\n\n## 3. Allowed Files\n\n(no files listed)\n\n## 7. Verification Commands\n",
    "utf8",
  )
  const pMissing = path.join(h.workdir, ".opencode/docs/plans/missing.md")
  fs.writeFileSync(pMissing, "# Missing\n\n## Notes\n- nothing here\n", "utf8")

  makeRoot(h)
  await h.activateAB(ROOT_ID)

  await dispatchCoder(h, {
    childID: CODER_ID,
    prompt: `Execute \`${p1.rel}\``,
    callID: "call-p1",
  })
  // strictScope allows src/a.ts, denies src/b.ts for coder bound to P1.
  const allowA = await evaluateEdit(h, CODER_ID, path.join(h.workdir, "src/a.ts"))
  assert.equal(allowA.effect, undefined)
  const denyB = await evaluateEdit(h, CODER_ID, path.join(h.workdir, "src/b.ts"))
  assert.equal(denyB.effect, "deny")
  assert.match(denyB.message, /SCOPE GUARD/)

  // Plan switch: coder2 bound to P2 gets only src/b.ts; old P1 constraints replaced atomically.
  const CODER2 = "ses_coder00002"
  await dispatchCoder(h, {
    childID: CODER2,
    prompt: `Execute ${p2.rel}`,
    callID: "call-p2",
  })
  const c2DenyA = await evaluateEdit(h, CODER2, path.join(h.workdir, "src/a.ts"))
  assert.equal(c2DenyA.effect, "deny")
  const c2AllowB = await evaluateEdit(h, CODER2, path.join(h.workdir, "src/b.ts"))
  assert.equal(c2AllowB.effect, undefined)

  // Plan deleted / unreadable: snapshot read_error denies ALL edits under strictScope.
  fs.rmSync(p2.abs)
  const CODER3 = "ses_coder00003"
  await dispatchCoder(h, {
    childID: CODER3,
    prompt: `Execute ${p2.rel}`,
    callID: "call-p2-deleted",
  })
  const c3Deny = await evaluateEdit(h, CODER3, path.join(h.workdir, "src/b.ts"))
  assert.equal(c3Deny.effect, "deny")
  assert.match(c3Deny.message, /unreadable|read_error/)

  // Valid empty sections replace old constraints (empty allowedFiles + empty verifyCommands).
  const CODER4 = "ses_coder00004"
  await dispatchCoder(h, {
    childID: CODER4,
    prompt: `Execute .opencode/docs/plans/empty.md`,
    callID: "call-empty",
  })
  const c4Allow = await evaluateEdit(h, CODER4, path.join(h.workdir, "src/anything.ts"))
  assert.equal(c4Allow.effect, undefined)

  // Missing sections also clear old constraints and report missing_sections (not read_error).
  const CODER5 = "ses_coder00005"
  await dispatchCoder(h, {
    childID: CODER5,
    prompt: `Execute .opencode/docs/plans/missing.md`,
    callID: "call-missing",
  })
  const c5Allow = await evaluateEdit(h, CODER5, path.join(h.workdir, "src/anything.ts"))
  assert.equal(c5Allow.effect, undefined)

  // Live active-coder sync: Model A edits P1's plan doc -> coder bound to P1 picks up new scope.
  const CODER6 = "ses_coder00006"
  await dispatchCoder(h, {
    childID: CODER6,
    prompt: `Execute ${p1.rel}`,
    callID: "call-p1-live",
  })
  const c6Before = await evaluateEdit(h, CODER6, path.join(h.workdir, "src/a.ts"))
  assert.equal(c6Before.effect, undefined)
  writePlan(h, "p1.md", ["src/c.ts"], ["npm test"])
  const writeEvent: any = {
    sessionID: ROOT_ID,
    tool: "write",
    input: { path: p1.abs },
    status: "completed",
    result: { output: "plan updated" },
  }
  await h.invoke("execute.after", writeEvent)
  const c6DenyA = await evaluateEdit(h, CODER6, path.join(h.workdir, "src/a.ts"))
  assert.equal(c6DenyA.effect, "deny")
  const c6AllowC = await evaluateEdit(h, CODER6, path.join(h.workdir, "src/c.ts"))
  assert.equal(c6AllowC.effect, undefined)
})

test("parallel dual-coder isolation: per-call plan snapshots never share by messageID; cloned input fallback", async (t) => {
  const h = await setupHarness(t, {
    config: { language: "en", strictScope: true, freshCoderReview: false, autoWatchdog: false },
  })
  const p1 = writePlan(h, "p1.md", ["src/a.ts"], ["npm test"])
  const p2 = writePlan(h, "p2.md", ["src/b.ts"], ["npm run lint"])
  makeRoot(h)
  await h.activateAB(ROOT_ID)

  const CODER_A = "ses_coder0000a"
  const CODER_B = "ses_coder0000b"
  h.setSession(CODER_A, { parentID: ROOT_ID, agent: "coder", directory: h.workdir })
  h.setSession(CODER_B, { parentID: ROOT_ID, agent: "coder", directory: h.workdir })

  const inputA = { agent: "coder", prompt: `Execute ${p1.rel}`, description: "A" }
  const inputB = { agent: "coder", prompt: `Execute ${p2.rel}`, description: "B" }
  const beforeA: any = {
    sessionID: ROOT_ID,
    tool: "subagent",
    input: inputA,
    callID: "call-a",
    messageID: "msg_same_wave",
  }
  const beforeB: any = {
    sessionID: ROOT_ID,
    tool: "subagent",
    input: inputB,
    callID: "call-b",
    messageID: "msg_same_wave",
  }
  // Interleave before hooks (same messageID / same wave), then after hooks.
  await h.invoke("execute.before", beforeA)
  await h.invoke("execute.before", beforeB)
  const afterA: any = {
    sessionID: ROOT_ID,
    tool: "subagent",
    input: inputA,
    callID: "call-a",
    messageID: "msg_same_wave",
    status: "completed",
    result: { output: `started (sessionID: ${CODER_A})` },
  }
  const afterB: any = {
    sessionID: ROOT_ID,
    tool: "subagent",
    input: inputB,
    callID: "call-b",
    messageID: "msg_same_wave",
    status: "completed",
    result: { output: `started (sessionID: ${CODER_B})` },
  }
  await h.invoke("execute.after", afterA)
  await h.invoke("execute.after", afterB)

  assert.equal((await evaluateEdit(h, CODER_A, path.join(h.workdir, "src/a.ts"))).effect, undefined)
  assert.equal((await evaluateEdit(h, CODER_A, path.join(h.workdir, "src/b.ts"))).effect, "deny")
  assert.equal((await evaluateEdit(h, CODER_B, path.join(h.workdir, "src/b.ts"))).effect, undefined)
  assert.equal((await evaluateEdit(h, CODER_B, path.join(h.workdir, "src/a.ts"))).effect, "deny")

  // Cloned input between hooks: WeakMap miss -> execute.after parses the prompt's plan directly.
  const CODER_C = "ses_coder0000c"
  h.setSession(CODER_C, { parentID: ROOT_ID, agent: "coder", directory: h.workdir })
  const beforeInput = { agent: "coder", prompt: `Execute ${p1.rel}`, description: "C" }
  await h.invoke("execute.before", {
    sessionID: ROOT_ID,
    tool: "subagent",
    input: beforeInput,
    callID: "call-c",
    messageID: "msg_other",
  })
  const clonedInput = JSON.parse(JSON.stringify(beforeInput))
  await h.invoke("execute.after", {
    sessionID: ROOT_ID,
    tool: "subagent",
    input: clonedInput,
    callID: "call-c-different",
    messageID: "msg_other",
    status: "completed",
    result: { output: `started (sessionID: ${CODER_C})` },
  })
  assert.equal((await evaluateEdit(h, CODER_C, path.join(h.workdir, "src/a.ts"))).effect, undefined)
  assert.equal((await evaluateEdit(h, CODER_C, path.join(h.workdir, "src/b.ts"))).effect, "deny")
})

test("coder-review: dispatch slot cap, running/stale/failed summary, verdict only on completed latest edit", async (t) => {
  const h = await setupHarness(t, {
    config: { language: "en", strictScope: false, freshCoderReview: true, autoWatchdog: false },
  })
  const p1 = writePlan(h, "p1.md", ["src/a.ts"], ["npm test"])
  makeRoot(h)
  await h.activateAB(ROOT_ID)
  await dispatchCoder(h, { childID: CODER_ID, prompt: `Execute ${p1.rel}` })
  await coderTool(h, CODER_ID, "edit", { path: "src/a.ts", oldString: "a", newString: "b" })

  // Parallel review dispatches: pending slots reserve capacity (cap 2) so a 3rd is denied.
  const perm1 = await evaluateReviewPermission(h, CODER_ID)
  assert.equal(perm1.effect, undefined)
  const perm2 = await evaluateReviewPermission(h, CODER_ID)
  assert.equal(perm2.effect, undefined)
  const perm3 = await evaluateReviewPermission(h, CODER_ID)
  assert.equal(perm3.effect, "deny")
  // Non-completed execute.after settles pending slots on the early-return path.
  await h.invoke("execute.after", {
    sessionID: CODER_ID,
    tool: "subagent",
    input: { agent: "coder-review", prompt: "x" },
    status: "failed",
    result: { output: "depth error" },
  })
  await h.invoke("execute.after", {
    sessionID: CODER_ID,
    tool: "subagent",
    input: { agent: "coder-review", prompt: "x" },
    status: "failed",
    result: { output: "depth error" },
  })
  // Pending slots are back to 0 -> a new permission is allowed again.
  const permAgain = await evaluateReviewPermission(h, CODER_ID)
  assert.equal(permAgain.effect, undefined)
  // Settle that reservation via a completed dispatch missing childSessionID (leaked-slot regression).
  await dispatchReview(h, CODER_ID, undefined)
  const permAfterMissingChild = await evaluateReviewPermission(h, CODER_ID)
  // dispatch count is 1 (missing-child dispatch) and pending 0 -> still under cap 2 -> allowed.
  assert.equal(permAfterMissingChild.effect, undefined)
  await h.invoke("execute.after", {
    sessionID: CODER_ID,
    tool: "subagent",
    input: { agent: "coder-review", prompt: "x" },
    status: "failed",
    result: {},
  })

  // Reset round via re-dispatch so cap accounting starts clean for the state-machine flow below.
  await dispatchCoder(h, { childID: CODER_ID, prompt: `Execute ${p1.rel}` })
  const REVIEW1 = "ses_review0001"
  await evaluateReviewPermission(h, CODER_ID)
  await dispatchReview(h, CODER_ID, REVIEW1)

  // Dispatch/running must NOT report YES.
  let text = await auditText(h)
  assert.match(text, /blind-review run: IN_PROGRESS/)
  assert.doesNotMatch(text, /blind-review run: YES/)

  // Terminal failure -> INCOMPLETE.
  h.emitEvent({ type: "session.execution.failed", data: { sessionID: REVIEW1 } })
  text = await waitForAuditText(h, /blind-review run: INCOMPLETE/)

  // New round + new edit; dispatch review2 and complete with PASS verdict via context.
  await dispatchCoder(h, { childID: CODER_ID, prompt: `Execute ${p1.rel}` })
  await coderTool(h, CODER_ID, "edit", { path: "src/a.ts", oldString: "b", newString: "c" })
  const REVIEW2 = "ses_review0002"
  await evaluateReviewPermission(h, CODER_ID)
  await dispatchReview(h, CODER_ID, REVIEW2)
  h.setContext(REVIEW2, [{ type: "assistant", text: "Verdict: PASS — no blocking issues." }])
  h.emitEvent({ type: "session.idle", data: { sessionID: REVIEW2 } })
  text = await waitForAuditText(
    h,
    /blind-review run: YES \(completed on latest edit, verdict: PASS/,
  )
  // A newer edit makes the completed review STALE; with git diff + passing verify and NO review
  // for the latest edit, the Stage A self-reflection nudge DOES fire (proves trigger conditions).
  await coderTool(h, CODER_ID, "edit", { path: "src/a.ts", oldString: "c", newString: "d" })
  text = await auditText(h)
  assert.match(text, /blind-review run: STALE \(code edited after review\)/)
  await coderTool(h, CODER_ID, "shell", { command: "git diff --stat" }, { output: "1 file changed" })
  const reflectionFired = await coderTool(
    h,
    CODER_ID,
    "shell",
    { command: "npm test" },
    { output: "ok", metadata: { exitCode: 0 } },
  )
  assert.ok(JSON.stringify(reflectionFired.result).includes("STAGE A SELF-REFLECTION"))

  // New round + new edit + ACTIVE review for the latest edit: same clean diff/verify must be
  // suppressed by `hasActiveOrCompletedReviewForLatestEdit`, then interrupted -> INCOMPLETE.
  await dispatchCoder(h, { childID: CODER_ID, prompt: `Execute ${p1.rel}` })
  await coderTool(h, CODER_ID, "edit", { path: "src/a.ts", oldString: "d", newString: "e" })
  const REVIEW3 = "ses_review0003"
  await evaluateReviewPermission(h, CODER_ID)
  await dispatchReview(h, CODER_ID, REVIEW3)
  await coderTool(h, CODER_ID, "shell", { command: "git diff --stat" }, { output: "2 files changed" })
  const suppressed = await coderTool(
    h,
    CODER_ID,
    "shell",
    { command: "npm test" },
    { output: "ok", metadata: { exitCode: 0 } },
  )
  assert.ok(!JSON.stringify(suppressed.result).includes("STAGE A SELF-REFLECTION"))
  // Confirm validation actually passed and the review is active (suppression is the review gate).
  text = await auditText(h)
  assert.match(text, /Post-edit build\/test\/lint run: PASSED/)
  assert.match(text, /blind-review run: IN_PROGRESS/)
  h.emitEvent({ type: "session.execution.interrupted", data: { sessionID: REVIEW3 } })
  text = await waitForAuditText(h, /blind-review run: INCOMPLETE/)
})

test("verification aggregation: test fail + lint pass stays FAILED, stale late result dropped, rerun passes + nudges", async (t) => {
  const h = await setupHarness(t, {
    config: { language: "zh", strictScope: false, freshCoderReview: false, autoWatchdog: false },
  })
  const p1 = writePlan(h, "p1.md", ["src/a.ts"], ["npm test", "npm run lint"])
  makeRoot(h)
  await h.activateAB(ROOT_ID)
  await dispatchCoder(h, { childID: CODER_ID, prompt: `Execute ${p1.rel}` })
  await coderTool(h, CODER_ID, "edit", { path: "src/a.ts", oldString: "a", newString: "b" })

  // Failing test then passing lint: status must remain FAILED (lint never masks test failure).
  await coderTool(
    h,
    CODER_ID,
    "shell",
    { command: "npm test" },
    { output: "1 failed", metadata: { exitCode: 1 } },
  )
  const lintPass = await coderTool(
    h,
    CODER_ID,
    "shell",
    { command: "npm run lint" },
    { output: "clean", metadata: { exitCode: 0 } },
  )
  let text = await auditText(h)
  assert.match(text, /Post-edit build\/test\/lint run: FAILED/)
  assert.match(text, /NOT PASSED: npm test \(FAILED\)/)
  assert.ok(!JSON.stringify(lintPass.result).includes("STAGE A SELF-REFLECTION"))
  assert.ok(!/Post-edit build\/test\/lint run: PASSED/.test(text))

  // Late-arriving verification: shell starts on edit#1, newer edit lands, shell finishes -> dropped.
  const coderID = CODER_ID
  await h.invoke("execute.before", {
    sessionID: coderID,
    tool: "shell",
    input: { command: "npm test" },
  })
  await coderTool(h, coderID, "edit", { path: "src/a.ts", oldString: "b", newString: "c" })
  const lateShell: any = {
    sessionID: coderID,
    tool: "shell",
    input: { command: "npm test" },
    status: "completed",
    result: { output: "passed", metadata: { exitCode: 0 } },
    messageID: "msg_late_shell",
  }
  await h.invoke("execute.after", lateShell)
  assert.ok(JSON.stringify(lateShell.result).includes("过期"))
  text = await auditText(h)
  assert.match(text, /Stale verification results dropped \(started before a newer edit\): 1/)
  assert.match(text, /Post-edit build\/test\/lint run: NOT RUN/)
  assert.ok(!/Post-edit build\/test\/lint run: PASSED/.test(text))

  // Current-version reruns: test + lint both pass -> PASSED + ALL 2 ran & passed.
  await coderTool(h, CODER_ID, "shell", { command: "git diff --stat" }, { output: "1 file changed" })
  await coderTool(
    h,
    CODER_ID,
    "shell",
    { command: "npm test" },
    { output: "10 passed", metadata: { exitCode: 0 } },
  )
  text = await auditText(h)
  assert.match(text, /Post-edit build\/test\/lint run: INCOMPLETE/)
  const lintAfter = await coderTool(
    h,
    CODER_ID,
    "shell",
    { command: "npm run lint" },
    { output: "clean", metadata: { exitCode: 0 } },
  )
  text = await auditText(h)
  assert.match(text, /Post-edit build\/test\/lint run: PASSED/)
  assert.match(text, /ALL 2 ran & passed/)
  assert.ok(JSON.stringify(lintAfter.result).includes("SELF-REFLECTION"))
})

test("extra verification command: fail blocks speed guard, rerunning same command and passing clears failure", async (t) => {
  const h = await setupHarness(t, {
    config: { language: "en", strictScope: false, freshCoderReview: false, autoWatchdog: false },
  })
  // Plan has valid empty sections (no plan commands) so only extra commands are tracked.
  const emptyPlan = path.join(h.workdir, ".opencode/docs/plans/empty.md")
  fs.writeFileSync(
    emptyPlan,
    "# Empty\n\n## 3. Allowed Files\n- `src/a.ts`\n\n## 7. Verification Commands\n",
    "utf8",
  )
  makeRoot(h)
  await h.activateAB(ROOT_ID)
  await dispatchCoder(h, {
    childID: CODER_ID,
    prompt: "Execute .opencode/docs/plans/empty.md",
  })
  await coderTool(h, CODER_ID, "edit", { path: "src/a.ts", oldString: "a", newString: "b" })
  await coderTool(
    h,
    CODER_ID,
    "shell",
    { command: "pytest -q" },
    { output: "1 failed", metadata: { exitCode: 1 } },
  )
  let text = await auditText(h)
  assert.match(text, /Post-edit build\/test\/lint run: FAILED/)
  assert.match(text, /Extra verification commands not passed: pytest -q \(FAILED\)/)

  await coderTool(
    h,
    CODER_ID,
    "shell",
    { command: "pytest -q" },
    { output: "5 passed", metadata: { exitCode: 0 } },
  )
  text = await auditText(h)
  assert.match(text, /Post-edit build\/test\/lint run: PASSED/)
  assert.ok(!text.includes("Extra verification commands not passed"))
})

test("syncSessionInstruction: no maxRounds, dedup after put resolves, retry on error, remove/re-add", async (t) => {
  const h = await setupHarness(t, { config: { language: "zh", autoWatchdog: false } })
  makeRoot(h)
  await h.activateAB(ROOT_ID)
  const initialPuts = h.putCalls.length
  assert.equal(initialPuts, 1)
  const first = h.putCalls[0]!
  assert.equal(first.key, "ab-mode-state")
  assert.equal("maxRounds" in first.value, false)

  // Round changes never rewrite the instruction entry.
  await h.rpcHandlers.updateSessionRounds({ sessionID: ROOT_ID, action: "add", value: 2 })
  const roundState = await h.storageData.get(`session/${ROOT_ID}`)
  assert.equal(roundState.maxRounds, 5)
  await h.invokePrompt(ROOT_ID, "再加 2 轮")
  assert.equal(h.putCalls.length, initialPuts)

  // Identical resolved config update -> dedup (0 host writes).
  await h.rpcHandlers.updateConfig({ sessionID: ROOT_ID, effort: "medium", defaultRounds: 4 })
  assert.equal(h.putCalls.length, initialPuts)
  assert.equal(h.reloadCount, 0)

  // Config change: payload changes -> one put; repeating same change -> 0 writes.
  await h.rpcHandlers.updateConfig({ sessionID: ROOT_ID, effort: "high" })
  assert.equal(h.putCalls.length, initialPuts + 1)
  await h.rpcHandlers.updateConfig({ sessionID: ROOT_ID, effort: "high" })
  assert.equal(h.putCalls.length, initialPuts + 1)

  // Failed put does NOT record fingerprint; next sync retries and succeeds.
  h.failNextPut = true
  await h.rpcHandlers.updateConfig({ sessionID: ROOT_ID, effort: "low" })
  const afterFailAttempts = h.putCalls.length
  assert.equal(afterFailAttempts, initialPuts + 2)
  const lastHashEntry = h.entries.get(`${ROOT_ID}:ab-mode-state`)
  assert.equal(lastHashEntry?.effort, "high")
  await h.rpcHandlers.updateSessionRounds({ sessionID: ROOT_ID, action: "reset" })
  assert.equal(h.putCalls.length, initialPuts + 3)
  assert.equal(h.entries.get(`${ROOT_ID}:ab-mode-state`)?.effort, "low")

  // Switching to a non-primary agent removes the entry and clears the fingerprint.
  h.emitEvent({
    type: "session.agent.selected",
    data: { sessionID: ROOT_ID, agent: "build", model: { providerID: "google", id: "gemini-2.5-pro" } },
  })
  await waitFor(() => h.removeCalls.length === 1)
  assert.equal(h.entries.has(`${ROOT_ID}:ab-mode-state`), false)
  // Re-entering architect writes the instruction entry again.
  const putsBeforeReenter = h.putCalls.length
  h.emitEvent({
    type: "session.agent.selected",
    data: { sessionID: ROOT_ID, agent: "architect", model: { providerID: "google", id: "gemini-2.5-pro" } },
  })
  await waitFor(() => h.putCalls.length === putsBeforeReenter + 1)
})

test("syncSessionInstruction: failed put clears previous payload fingerprint so reverting to it retries", async (t) => {
  const h = await setupHarness(t, { config: { language: "zh", autoWatchdog: false } })
  makeRoot(h)
  await h.activateAB(ROOT_ID)
  // Payload A (medium) put succeeds.
  assert.equal(h.putCalls.length, 1)
  assert.equal(h.putCalls[0]!.value.effort, "medium")
  // Payload B (high) put succeeds.
  await h.rpcHandlers.updateConfig({ sessionID: ROOT_ID, effort: "high" })
  assert.equal(h.putCalls.length, 2)
  // Payload A (medium) put succeeds again (payload matches earlier A).
  await h.rpcHandlers.updateConfig({ sessionID: ROOT_ID, effort: "medium" })
  assert.equal(h.putCalls.length, 3)
  // Payload B fails: catch must clear the recorded A fingerprint.
  h.failNextPut = true
  await h.rpcHandlers.updateConfig({ sessionID: ROOT_ID, effort: "high" })
  assert.equal(h.putCalls.length, 4)
  assert.equal(h.entries.get(`${ROOT_ID}:ab-mode-state`)?.effort, "medium")
  // Reverting to payload A must issue a fresh put (not dedup against the cleared A fingerprint).
  await h.rpcHandlers.updateConfig({ sessionID: ROOT_ID, effort: "medium" })
  assert.equal(h.putCalls.length, 5)
  assert.equal(h.putCalls[4]!.value.effort, "medium")
  assert.equal(h.entries.get(`${ROOT_ID}:ab-mode-state`)?.effort, "medium")
})

test("session.agent.selected model guard & agent reload key: exact ref match skips switchModel; same refs skip reload", async (t) => {
  const h = await setupHarness(t, { config: { language: "zh", autoWatchdog: false } })
  // Root currently on the exact Model A ref (no declared variants in temp HOME).
  makeRoot(h)
  await h.activateAB(ROOT_ID)
  h.switchModelCalls.length = 0

  h.emitEvent({
    type: "session.agent.selected",
    data: {
      sessionID: ROOT_ID,
      agent: "architect",
      model: { providerID: "google", id: "gemini-2.5-pro" },
    },
  })
  await flush(25)
  assert.equal(h.switchModelCalls.length, 0)

  // Different variant is NOT an exact match -> switchModel runs.
  h.emitEvent({
    type: "session.agent.selected",
    data: {
      sessionID: ROOT_ID,
      agent: "architect",
      model: { providerID: "google", id: "gemini-2.5-pro", variant: "high" },
    },
  })
  await waitFor(() => h.switchModelCalls.length === 1)

  // Without event model, fresh session.get is used for comparison.
  h.setSession(ROOT_ID, {
    agent: "architect",
    model: { providerID: "google", id: "gemini-2.5-pro" },
  })
  const beforeCalls = h.switchModelCalls.length
  h.emitEvent({
    type: "session.agent.selected",
    data: { sessionID: ROOT_ID, agent: "architect" },
  })
  await flush(25)
  assert.equal(h.switchModelCalls.length, beforeCalls)

  // Agent reload key uses resolved refs: rounds/config edits with identical refs do not reload.
  const reloadsBefore = h.reloadCount
  await h.rpcHandlers.updateConfig({ sessionID: ROOT_ID, defaultRounds: 6 })
  assert.equal(h.reloadCount, reloadsBefore)
  await h.rpcHandlers.updateConfig({ sessionID: ROOT_ID, modelB: "deepseek/deepseek-chat" })
  assert.equal(h.reloadCount, reloadsBefore)
  // Language change does change the agent definition key -> reload.
  await h.rpcHandlers.updateConfig({ language: "en" })
  assert.equal(h.reloadCount, reloadsBefore + 1)
})

test("noisy read/execute nudges, watermark tiers, cache truncation, short-circuit, in-flight sharing, compaction reset", async (t) => {
  const h = await setupHarness(t, {
    config: { language: "en", autoWatchdog: false, freshCoderReview: false },
  })
  makeRoot(h)
  await h.activateAB(ROOT_ID)

  // --- Noisy binary/image read nudge (one-shot) & huge execute nudge (one-shot) ---
  const noisyRead: any = {
    sessionID: ROOT_ID,
    tool: "read",
    input: { path: "assets/logo.png", offset: 1, limit: 10 },
    status: "completed",
    result: { output: "x".repeat(25_000) },
  }
  await h.invoke("execute.after", noisyRead)
  assert.ok(noisyRead.result.output.includes("[ab-mode NOISY READ]"))
  const noisyRead2: any = {
    sessionID: ROOT_ID,
    tool: "read",
    input: { path: "assets/logo.png", offset: 1, limit: 10 },
    status: "completed",
    result: { output: "x".repeat(25_000) },
  }
  await h.invoke("execute.after", noisyRead2)
  assert.ok(!noisyRead2.result.output.includes("[ab-mode NOISY READ]"))

  const hugeExec: any = {
    sessionID: ROOT_ID,
    tool: "execute",
    input: { command: "cat big.log" },
    status: "completed",
    result: { output: "y".repeat(21_000) },
  }
  await h.invoke("execute.after", hugeExec)
  assert.ok(hugeExec.result.output.includes("[ab-mode HUGE OUTPUT]"))
  const hugeExec2: any = {
    sessionID: ROOT_ID,
    tool: "execute",
    input: { command: "cat big.log" },
    status: "completed",
    result: { output: "y".repeat(21_000) },
  }
  await h.invoke("execute.after", hugeExec2)
  assert.ok(!hugeExec2.result.output.includes("[ab-mode HUGE OUTPUT]"))

  // --- Watermark / cache truncation via every-6th primary tool call ---
  const triggerWatermarkCheck = async (): Promise<string> => {
    const nudges: string[] = []
    for (let i = 0; i < 6; i++) {
      const ev: any = {
        sessionID: ROOT_ID,
        tool: "grep",
        input: { pattern: "foo" },
        status: "completed",
        result: { output: "small" },
      }
      await h.invoke("execute.after", ev)
      if (ev.result.output !== "small") nudges.push(ev.result.output)
    }
    return nudges.join("\n")
  }

  h.setContext(ROOT_ID, [
    { type: "assistant", tokens: { input: 310_000, cache: { read: 5_000 } } },
  ])
  const ctxCallsBefore = () =>
    h.contextCalls.filter((c) => c.sessionID === ROOT_ID).length

  // First check: cache truncation nudge (input >= 300k, cacheRead < 10%).
  const firstOut = await triggerWatermarkCheck()
  assert.ok(firstOut.includes("[ab-mode CACHE TRUNCATION]"), firstOut)
  const callsAfterFirst = ctxCallsBefore()

  // Second check: truncation already warned, tier 2 watermark fires.
  const secondOut = await triggerWatermarkCheck()
  assert.ok(secondOut.includes("[ab-mode CONTEXT WATERMARK]"))
  assert.ok(secondOut.includes("220k"))
  const callsAfterSecond = ctxCallsBefore()
  assert.equal(callsAfterSecond, callsAfterFirst + 1)

  // Third check: max tier + truncation warned -> short-circuit with 0 host context RPC.
  const thirdOut = await triggerWatermarkCheck()
  assert.equal(thirdOut, "")
  assert.equal(ctxCallsBefore(), callsAfterSecond)

  // Compaction hook re-arms watermark + truncation checks.
  await h.invokeCompaction(ROOT_ID)
  h.setContext(ROOT_ID, [
    { type: "assistant", tokens: { input: 160_000, cache: { read: 0 } } },
  ])
  const afterCompaction = await triggerWatermarkCheck()
  assert.ok(afterCompaction.includes("[ab-mode CONTEXT WATERMARK]"))
  assert.ok(afterCompaction.includes("150k"))
  assert.equal(ctxCallsBefore(), callsAfterSecond + 1)

  // session.compacted event fallback also re-arms checks (tier 2 -> tier 1 again after reset).
  h.emitEvent({ type: "session.compacted", data: { sessionID: ROOT_ID } })
  await flush(25)
  h.setContext(ROOT_ID, [
    { type: "assistant", tokens: { input: 160_000, cache: { read: 0 } } },
  ])
  const beforeEventReset = ctxCallsBefore()
  const afterEventReset = await triggerWatermarkCheck()
  assert.ok(afterEventReset.includes("[ab-mode CONTEXT WATERMARK]"))
  assert.equal(ctxCallsBefore(), beforeEventReset + 1)

  // --- In-flight sharing: concurrent watermark checks share ONE ctx.session.context RPC ---
  // Reset via compaction so level = 0 and no max-tier short-circuit.
  await h.invokeCompaction(ROOT_ID)
  h.setContext(ROOT_ID, [
    { type: "assistant", tokens: { input: 100_000, cache: { read: 0 } } },
  ])
  let releaseContext: (() => void) | undefined
  let contextStarted: (() => void) | undefined
  const startedPromise = new Promise<void>((resolve) => {
    contextStarted = resolve
  })
  h.contextHandler = async () =>
    await new Promise((resolve) => {
      releaseContext = () =>
        resolve([
          { type: "assistant", tokens: { input: 230_000, cache: { read: 0 } } },
        ])
      contextStarted?.()
    })
  // So far 4 (noisy guards) + 5 * 6 (watermark loops) = 34 root tool calls: one more -> 35,
  // then rootCallA is #36 (divisible by 6) which triggers the %6 watermark check.
  const alignCall: any = {
    sessionID: ROOT_ID,
    tool: "grep",
    input: { pattern: "align" },
    status: "completed",
    result: { output: "small" },
  }
  await h.invoke("execute.after", alignCall)
  const inFlightCountBefore = ctxCallsBefore()
  const rootCallA: any = {
    sessionID: ROOT_ID,
    tool: "grep",
    input: { pattern: "a" },
    status: "completed",
    result: { output: "A" },
  }
  const pA = h.invoke("execute.after", rootCallA)
  await startedPromise
  // Now A is waiting inside maybeBuildContextWatermarkNudge's in-flight promise (level 2 nudge).
  assert.equal(ctxCallsBefore(), inFlightCountBefore + 1)
  // Advance 5 root tool calls (counts 37..41) without triggering the %6 check; rootCallB then
  // lands on count 42 (the next multiple of 6) and must park on A's shared in-flight promise.
  for (let i = 0; i < 5; i++) {
    const filler: any = {
      sessionID: ROOT_ID,
      tool: "grep",
      input: { pattern: `filler-${i}` },
      status: "completed",
      result: { output: "small" },
    }
    await h.invoke("execute.after", filler)
    assert.equal(filler.result.output, "small")
  }
  const callsBeforeB = ctxCallsBefore()
  const rootCallB: any = {
    sessionID: ROOT_ID,
    tool: "grep",
    input: { pattern: "b" },
    status: "completed",
    result: { output: "B" },
  }
  const pB = h.invoke("execute.after", rootCallB)
  // Give B time to reach the shared in-flight promise; it must NOT issue a second context RPC.
  await flush(30)
  assert.equal(ctxCallsBefore(), callsBeforeB)
  assert.ok(releaseContext, "context promise should be pending")
  releaseContext?.()
  await Promise.all([pA, pB])
  assert.equal(ctxCallsBefore(), inFlightCountBefore + 1)
  assert.ok(rootCallA.result.output.includes("[ab-mode CONTEXT WATERMARK]"))
  assert.ok(rootCallB.result.output.includes("[ab-mode CONTEXT WATERMARK]"))
  h.contextHandler = undefined
})

test("/ab same-session reset clears nudge/watermark state and second small binary read nudges", async (t) => {
  const h = await setupHarness(t, {
    config: { language: "en", autoWatchdog: false, freshCoderReview: false },
  })
  makeRoot(h)
  await h.activateAB(ROOT_ID)

  // First small noisy read: no nudge yet (first occurrence under 20k).
  const firstRead: any = {
    sessionID: ROOT_ID,
    tool: "read",
    input: { path: "docs/readme.pdf", offset: 1, limit: 5 },
    status: "completed",
    result: { output: "tiny" },
  }
  await h.invoke("execute.after", firstRead)
  assert.ok(!firstRead.result.output.includes("[ab-mode NOISY READ]"))
  // Second noisy read in same session: 2nd+ binary/image read triggers one-shot nudge.
  const secondRead: any = {
    sessionID: ROOT_ID,
    tool: "read",
    input: { path: "docs/readme.pdf", offset: 1, limit: 5 },
    status: "completed",
    result: { output: "tiny" },
  }
  await h.invoke("execute.after", secondRead)
  assert.ok(secondRead.result.output.includes("[ab-mode NOISY READ]"))

  // Large noisy read nudge then /ab reset clears noisyReadNudged so the nudge can fire again.
  const hugeRead1: any = {
    sessionID: ROOT_ID,
    tool: "read",
    input: { path: "dist/app.min.js" },
    status: "completed",
    result: { output: "z".repeat(22_000) },
  }
  await h.invoke("execute.after", hugeRead1)
  // Already nudged in this session -> one-shot stays quiet.
  assert.ok(!hugeRead1.result.output.includes("[ab-mode NOISY READ]"))

  const abCommand = h.commandDefs.get("ab")
  assert.ok(abCommand, "expected /ab command to be registered")
  await abCommand.execute({
    sessionID: ROOT_ID,
    prompt: { text: "--medium" },
    delivery: {},
  })
  const hugeRead2: any = {
    sessionID: ROOT_ID,
    tool: "read",
    input: { path: "dist/app.min.js" },
    status: "completed",
    result: { output: "z".repeat(22_000) },
  }
  await h.invoke("execute.after", hugeRead2)
  assert.ok(hugeRead2.result.output.includes("[ab-mode NOISY READ]"))
})

// ---------------------------------------------------------------------------
// Phase 2: Blind-review preload pack, coder slow-tool/reuse gate, prompt dedup, serial-batch tip
// ---------------------------------------------------------------------------

test("Phase 2 blind-review preload: real git repo index, explicit model preserved, idempotent, plan file index", async (t) => {
  const h = await setupHarness(t, {
    config: { language: "en", strictScope: false, freshCoderReview: false, autoWatchdog: false },
  })
  const plan = writePlan(h, "p2-preload.md", ["src/a.ts"], ["npm test"])
  fs.mkdirSync(path.join(h.workdir, "src"), { recursive: true })
  fs.writeFileSync(path.join(h.workdir, "src/a.ts"), "export const a = 1\n", "utf8")
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: h.workdir, stdio: "pipe" })
  git("init", "-q")
  git("config", "user.email", "test@example.com")
  git("config", "user.name", "Test")
  git("add", "-A")
  git("commit", "-q", "-m", "init")
  // Modified tracked file + untracked new file so both status and diff --stat are non-empty.
  fs.writeFileSync(path.join(h.workdir, "src/a.ts"), "export const a = 2\n", "utf8")
  fs.writeFileSync(path.join(h.workdir, "src/new.ts"), "export const n = 1\n", "utf8")

  makeRoot(h)
  await h.activateAB(ROOT_ID)
  await dispatchCoder(h, { childID: CODER_ID, prompt: `Execute ${plan.rel}`, callID: "call-p2-coder" })
  await coderTool(h, CODER_ID, "edit", { path: "src/a.ts", oldString: "a = 1", newString: "a = 2" })
  await coderTool(h, CODER_ID, "shell", { command: "git diff --stat" }, { output: "1 file changed" })
  await coderTool(
    h,
    CODER_ID,
    "shell",
    { command: "npm test" },
    { output: "5 passed", metadata: { exitCode: 0 } },
  )

  // coder-review (dispatched from coder session): preload injected, sessionID stripped, explicit model kept.
  const crInput: any = {
    agent: "coder-review",
    prompt: "Review the code changes",
    sessionID: "ses_should_be_removed1",
    model: "google/gemini-2.5-pro#low",
  }
  const crBefore = {
    sessionID: CODER_ID,
    tool: "subagent",
    input: crInput,
    callID: "call-p2-cr",
    messageID: "msg_p2_cr",
  }
  await h.invoke("execute.before", crBefore)
  assert.equal(crInput.sessionID, undefined)
  assert.equal(crInput.model, "google/gemini-2.5-pro#low")
  assert.ok(crInput.prompt.includes("[ab-mode Preloaded Review Context]"))
  assert.ok(crInput.prompt.includes("full source-read and diff access is unchanged"))
  assert.ok(crInput.prompt.includes("git diff --stat:"))
  assert.ok(crInput.prompt.includes("src/a.ts"))
  assert.ok(crInput.prompt.includes("Edited files (1): src/a.ts"))
  assert.ok(crInput.prompt.includes("git status --short:"))
  assert.ok(crInput.prompt.includes("?? src/new.ts"))
  assert.ok(crInput.prompt.includes("Verification: Post-edit verification: PASSED"))
  // Idempotent: existing marker prevents duplicate preload.
  const once = crInput.prompt
  await h.invoke("execute.before", crBefore)
  assert.equal(crInput.prompt, once)
  assert.equal(crInput.prompt.split("[ab-mode Preloaded Review Context]").length - 1, 1)

  // architect-review: resolves latest coder audit via latestCoderByParent; explicit model preserved.
  const arInput: any = {
    agent: "architect-review",
    prompt: `Review diff against ${plan.rel}`,
    model: "google/gemini-2.5-pro",
  }
  await h.invoke("execute.before", {
    sessionID: ROOT_ID,
    tool: "subagent",
    input: arInput,
    callID: "call-p2-ar",
    messageID: "msg_p2_ar",
  })
  assert.equal(arInput.model, "google/gemini-2.5-pro")
  assert.ok(arInput.prompt.includes("[ab-mode Preloaded Review Context]"))
  assert.ok(arInput.prompt.includes("git diff --stat:"))
  assert.ok(arInput.prompt.includes("src/a.ts"))
  assert.ok(arInput.prompt.includes("Post-edit verification: PASSED"))

  // plan-review-arch: [exists]/[new] tags, globs never stat'ed, verify commands + guidance.
  const reviewPlan = writePlan(
    h,
    "p2-plan-review.md",
    ["src/a.ts", "src/new.ts", "src/future.ts", "src/**/*.ts"],
    ["npm test"],
  )
  const prInput: any = {
    agent: "plan-review-arch",
    prompt: `Review plan ${reviewPlan.rel}`,
    model: "google/gemini-2.5-pro",
  }
  await h.invoke("execute.before", {
    sessionID: ROOT_ID,
    tool: "subagent",
    input: prInput,
    callID: "call-p2-pr",
    messageID: "msg_p2_pr",
  })
  assert.equal(prInput.model, "google/gemini-2.5-pro")
  assert.ok(prInput.prompt.includes("[ab-mode Preloaded Review Context]"))
  assert.ok(prInput.prompt.includes("Allowed Files (4):"))
  assert.ok(prInput.prompt.includes("  - [exists] src/a.ts"))
  assert.ok(prInput.prompt.includes("  - [exists] src/new.ts"))
  assert.ok(prInput.prompt.includes("  - [new] src/future.ts"))
  assert.ok(prInput.prompt.includes("  - [glob] src/**/*.ts"))
  assert.ok(!prInput.prompt.includes("[new] src/**/*.ts"))
  assert.ok(prInput.prompt.includes("Verification Commands (1):"))
  assert.ok(prInput.prompt.includes("  - npm test"))
  assert.ok(prInput.prompt.includes("Read-only navigation index"))

  // All-glob plan end-to-end: [glob] tag only, never [new] on a glob pattern.
  const globPlan = writePlan(h, "p2-glob-plan.md", ["src/**/*.ts", "tests/?.test.ts"], ["npm test"])
  const globInput: any = { agent: "plan-review-impl", prompt: `Review plan ${globPlan.rel}` }
  await h.invoke("execute.before", {
    sessionID: ROOT_ID,
    tool: "subagent",
    input: globInput,
    callID: "call-p2-pr-glob",
    messageID: "msg_p2_pr_glob",
  })
  assert.ok(globInput.prompt.includes("Allowed Files (2):"))
  assert.ok(globInput.prompt.includes("  - [glob] src/**/*.ts"))
  assert.ok(!globInput.prompt.includes("[new] src/**/*.ts"))
})

test("Phase 2 blind-review preload degrades silently outside a git repo", async (t) => {
  const h = await setupHarness(t, {
    config: { language: "en", strictScope: false, freshCoderReview: false, autoWatchdog: false },
  })
  makeRoot(h)
  await h.activateAB(ROOT_ID)
  const input: any = {
    agent: "architect-review",
    prompt: "Review the code changes",
    model: "google/gemini-2.5-pro",
  }
  await h.invoke("execute.before", {
    sessionID: ROOT_ID,
    tool: "subagent",
    input,
    callID: "call-p2-nongit",
    messageID: "msg_p2_nongit",
  })
  // No git repo, no coder audit, no plan => no preload block, prompt untouched, explicit model kept.
  assert.equal(input.model, "google/gemini-2.5-pro")
  assert.equal(input.prompt, "Review the code changes")
  assert.ok(!input.prompt.includes("[ab-mode Preloaded Review Context]"))
})

test("Phase 2 coder wall-time/slow-tool breakdown, deduplicated parallel intervals, and heavy reuse advisory", async (t) => {
  const h = await setupHarness(t, {
    config: { language: "en", strictScope: false, freshCoderReview: false, autoWatchdog: false },
  })
  const plan = writePlan(h, "p2-slow.md", ["src/a.ts"], ["npm test"])
  makeRoot(h)
  await h.activateAB(ROOT_ID)
  await dispatchCoder(h, { childID: CODER_ID, prompt: `Execute ${plan.rel}`, callID: "call-p2-slow" })

  const realNow = Date.now
  try {
    let fakeNow = realNow()
    Date.now = () => fakeNow
    // Single 65s slow shell tool -> slow-tools record + wall-time breakdown line.
    const slowBefore = { sessionID: CODER_ID, tool: "shell", input: { command: "npm test" } }
    await h.invoke("execute.before", slowBefore)
    fakeNow += 65_000
    const slowAfter: any = {
      sessionID: CODER_ID,
      tool: "shell",
      input: { command: "npm test" },
      status: "completed",
      result: { output: "10 passed", metadata: { exitCode: 0 } },
      messageID: "msg_p2_slow",
    }
    await h.invoke("execute.after", slowAfter)
    let text = await auditText(h)
    assert.match(text, /- Execution telemetry: /)
    assert.match(text, /- Tool wall-time breakdown: tools 1m05s \/ model\+wait 0s; slow \(>=60s\): shell: npm test \(1m05s\)/)
    // Existing regex-locked audit lines remain byte-for-byte intact.
    assert.match(text, /- Post-edit build\/test\/lint run: PASSED/)
    assert.match(text, /- Plan Section 7 commands after last edit: ALL 1 ran & passed/)

    // 20s model/wait idle + parallel 30s tools (2 concurrent): wall time must be deduplicated (65+30=95s),
    // not summed per tool (65+60=125s), so model+wait stays 20s.
    fakeNow += 20_000
    await h.invoke("execute.before", { sessionID: CODER_ID, tool: "shell", input: { command: "cat a" } })
    await h.invoke("execute.before", { sessionID: CODER_ID, tool: "shell", input: { command: "cat b" } })
    fakeNow += 30_000
    await h.invoke("execute.after", {
      sessionID: CODER_ID,
      tool: "shell",
      input: { command: "cat a" },
      status: "completed",
      result: { output: "a" },
      messageID: "msg_p2_par_a",
    })
    await h.invoke("execute.after", {
      sessionID: CODER_ID,
      tool: "shell",
      input: { command: "cat b" },
      status: "completed",
      result: { output: "b" },
      messageID: "msg_p2_par_b",
    })
    text = await auditText(h)
    assert.match(text, /- Tool wall-time breakdown: tools 1m35s \/ model\+wait 20s/)
  } finally {
    Date.now = realNow
  }

  // Heavy coder reuse (>=35 turns) appends a non-blocking REUSE NOTE on dispatch, without denying.
  for (let i = 0; i < 35; i++) {
    await coderTool(h, CODER_ID, "read", { path: "src/a.ts" }, { output: "source" })
  }
  const reuse = await dispatchCoder(h, {
    childID: CODER_ID,
    prompt: `Execute ${plan.rel}`,
    callID: "call-p2-reuse",
    input: {
      agent: "coder",
      prompt: `Execute ${plan.rel}`,
      description: "reuse",
      sessionID: CODER_ID,
    },
  })
  const reuseOut = JSON.stringify(reuse.afterEvent.result)
  assert.ok(reuseOut.includes("[ab-mode] Coder Round"))
  assert.ok(reuseOut.includes("[ab-mode REUSE NOTE]"))
  assert.match(reuseOut, /\d+ turns/)
})

test("Phase 2 heavy reuse RPC path: 25-35 turns checks normalized ctx.session.context usage", async (t) => {
  const h = await setupHarness(t, {
    config: { language: "en", strictScope: false, freshCoderReview: false, autoWatchdog: false },
  })
  const plan = writePlan(h, "p2-reuse-rpc.md", ["src/a.ts"], ["npm test"])
  makeRoot(h)
  await h.activateAB(ROOT_ID)
  const CODER2 = "ses_coder00002"
  await dispatchCoder(h, { childID: CODER2, prompt: `Execute ${plan.rel}`, callID: "call-p2-rpc-init" })
  for (let i = 0; i < 25; i++) {
    await coderTool(h, CODER2, "read", { path: "src/a.ts" }, { output: "source" })
  }
  // Wrapped `{ data: [...] }` shape with `role` + `metadata.tokens` (no top-level tokens/type).
  h.contextHandler = async ({ sessionID }) =>
    sessionID === CODER2
      ? {
          data: [
            {
              role: "assistant",
              metadata: { tokens: { input: 100_000, cache: { read: 30_000 } } },
            },
          ],
        }
      : []
  const beforeCtxCalls = h.contextCalls.filter((c) => c.sessionID === CODER2).length
  const reuse = await dispatchCoder(h, {
    childID: CODER2,
    prompt: `Execute ${plan.rel}`,
    callID: "call-p2-rpc-reuse",
    input: {
      agent: "coder",
      prompt: `Execute ${plan.rel}`,
      description: "reuse rpc",
      sessionID: CODER2,
    },
  })
  h.contextHandler = undefined
  assert.equal(h.contextCalls.filter((c) => c.sessionID === CODER2).length, beforeCtxCalls + 1)
  const out = JSON.stringify(reuse.afterEvent.result)
  assert.ok(out.includes("[ab-mode REUSE NOTE]"))
  assert.ok(out.includes("130k"))
  assert.ok(out.includes("25 turns"))
})

test("Phase 2 prompt contract: mandatory tokens preserved and Architect/Investigator prompts shortened", async (t) => {
  const h = await setupHarness(t, { config: { language: "zh", autoWatchdog: false } })
  const textOf = (id: string): string => {
    const val = h.agentInstructions.get(id)
    if (typeof val === "string") return val
    return val?.selected ?? ""
  }
  const architect = textOf("architect")
  const investigator = textOf("investigator")
  const coder = textOf("coder")
  const coderReview = textOf("coder-review")
  const architectReview = textOf("architect-review")
  const planReviewArch = textOf("plan-review-arch")
  const planReviewImpl = textOf("plan-review-impl")

  // Length ceilings (>=1,200 chars saved vs 20,412 / 19,822 baselines).
  assert.ok(architect.length <= 19_200, `architect prompt too long: ${architect.length}`)
  assert.ok(investigator.length <= 18_600, `investigator prompt too long: ${investigator.length}`)
  assert.ok(20412 - architect.length >= 1200, `architect saved only ${20412 - architect.length}`)
  assert.ok(19822 - investigator.length >= 1200, `investigator saved only ${19822 - investigator.length}`)

  const sharedTokens = [
    "coder",
    "explore",
    "coder-review",
    "architect-review",
    "plan-review-arch",
    "plan-review-impl",
    "ab-mode-state",
    "ab_update_config",
    "ab_inspect_subagent",
    "ab_interrupt_subagent",
    "## Post-Review Supplement & Final Outcome",
    "Allowed Files",
    "Verification Commands",
    "[ab-mode WATCHDOG]",
    "[ab-mode Objective Coder Audit",
    "[ab-mode] Coder Round N/M dispatched",
    "Remaining optional rounds",
    '"继续"',
    '"再加 N 轮"',
    "git status -sb",
    "150",
    "300",
    "8",
    "6",
    "30",
    "20",
  ]
  for (const token of sharedTokens) {
    assert.ok(architect.includes(token), `architect missing token: ${token}`)
    assert.ok(investigator.includes(token), `investigator missing token: ${token}`)
  }
  // Hard-denies wording corrected (no stale confirmation escalation prose).
  assert.ok(architect.includes("hard-denies such shell commands"))
  assert.ok(investigator.includes("hard-denies such shell commands"))
  assert.ok(!architect.includes("escalates such shell commands to an explicit user confirmation"))
  assert.ok(!investigator.includes("escalates such shell commands to an explicit user confirmation"))
  // Role-specific tokens.
  for (const token of ["100", "Compact 4-Section", "Full 8-Section", "Fast Incremental Check", "Full Gate Check"]) {
    assert.ok(architect.includes(token), `architect missing role token: ${token}`)
  }
  for (const token of ["[REVIEW_MODE: ROOT_CAUSE_FORENSICS]", "Root-Cause Confidence", "Hypothesis", "Reproduction & Verification Commands"]) {
    assert.ok(investigator.includes(token), `investigator missing role token: ${token}`)
  }
  assert.ok(!investigator.includes("Compact 4-Section"), "investigator must not carry Architect 4-section plan text")
  assert.ok(!investigator.includes("<100"), "investigator must not carry Architect <100-line sizing text")
  assert.ok(coder.includes("Fast Incremental Check") && coder.includes("Full Gate Check"))
  // Reviewer/Coder verdict + nudge tokens.
  const reviewerAndCoder = [coder, coderReview, architectReview, planReviewArch, planReviewImpl].join("\n")
  for (const token of ["Verdict", "PASS", "CHANGES_REQUESTED", "CLEAN", "FIX_NEEDED", "[ab-mode STEP BUDGET]", "[ab-mode STAGE A SELF-REFLECTION]"]) {
    assert.ok(reviewerAndCoder.includes(token), `reviewer/coder prompts missing token: ${token}`)
  }
})

test("Phase 2 serial-batch tip: 3 consecutive single execute/read-only shell turns fire once; parallel turn resets; /ab clears", async (t) => {
  const h = await setupHarness(t, {
    config: { language: "en", autoWatchdog: false, freshCoderReview: false },
  })
  makeRoot(h)
  await h.activateAB(ROOT_ID)

  const runTurn = async (
    msgID: string,
    tool: string,
    input: Record<string, any>,
    result: any = { output: "ok" },
  ): Promise<string> => {
    await h.invoke("execute.before", { sessionID: ROOT_ID, tool, input, messageID: msgID })
    const afterEvent: any = {
      sessionID: ROOT_ID,
      tool,
      input,
      messageID: msgID,
      status: "completed",
      result,
    }
    await h.invoke("execute.after", afterEvent)
    return JSON.stringify(afterEvent.result)
  }

  assert.ok(!(await runTurn("msg_s1", "execute", { command: "echo one" })).includes("[ab-mode PARALLEL TIP]"))
  assert.ok(!(await runTurn("msg_s2", "execute", { command: "echo two" })).includes("[ab-mode PARALLEL TIP]"))
  const third = await runTurn("msg_s3", "shell", { command: "cat package.json" })
  assert.ok(third.includes("[ab-mode PARALLEL TIP]"))
  assert.ok(third.includes("Promise.allSettled"))
  assert.ok(third.includes("dependent serial steps unchanged"))
  // One-shot: 4th single turn does not repeat the tip.
  assert.ok(!(await runTurn("msg_s4", "execute", { command: "echo four" })).includes("[ab-mode PARALLEL TIP]"))

  // /ab same-session reset clears nudged + streak state.
  const abCommand = h.commandDefs.get("ab")
  assert.ok(abCommand)
  await abCommand.execute({ sessionID: ROOT_ID, prompt: { text: "--medium" }, delivery: {} })
  assert.ok(!(await runTurn("msg_r1", "execute", { command: "echo r1" })).includes("[ab-mode PARALLEL TIP]"))
  assert.ok(!(await runTurn("msg_r2", "execute", { command: "echo r2" })).includes("[ab-mode PARALLEL TIP]"))
  const resetThird = await runTurn("msg_r3", "execute", { command: "echo r3" })
  assert.ok(resetThird.includes("[ab-mode PARALLEL TIP]"))

  // Reset again, then a 2-tool parallel turn (same messageID) must never false-fire and resets streak.
  await abCommand.execute({ sessionID: ROOT_ID, prompt: { text: "--medium" }, delivery: {} })
  await h.invoke("execute.before", { sessionID: ROOT_ID, tool: "execute", input: { command: "echo p1" }, messageID: "msg_p" })
  await h.invoke("execute.before", { sessionID: ROOT_ID, tool: "execute", input: { command: "echo p2" }, messageID: "msg_p" })
  const parA: any = {
    sessionID: ROOT_ID,
    tool: "execute",
    input: { command: "echo p1" },
    messageID: "msg_p",
    status: "completed",
    result: { output: "p1" },
  }
  await h.invoke("execute.after", parA)
  assert.ok(!JSON.stringify(parA.result).includes("[ab-mode PARALLEL TIP]"))
  const parB: any = {
    sessionID: ROOT_ID,
    tool: "execute",
    input: { command: "echo p2" },
    messageID: "msg_p",
    status: "completed",
    result: { output: "p2" },
  }
  await h.invoke("execute.after", parB)
  assert.ok(!JSON.stringify(parB.result).includes("[ab-mode PARALLEL TIP]"))
  assert.ok(!(await runTurn("msg_q1", "execute", { command: "echo q1" })).includes("[ab-mode PARALLEL TIP]"))
  assert.ok(!(await runTurn("msg_q2", "execute", { command: "echo q2" })).includes("[ab-mode PARALLEL TIP]"))
  const afterParallelThird = await runTurn("msg_q3", "execute", { command: "echo q3" })
  assert.ok(afterParallelThird.includes("[ab-mode PARALLEL TIP]"))

  // A failed/result-less turn in between breaks the consecutive-single streak (R2-3).
  await abCommand.execute({ sessionID: ROOT_ID, prompt: { text: "--medium" }, delivery: {} })
  assert.ok(!(await runTurn("msg_f1", "execute", { command: "echo f1" })).includes("[ab-mode PARALLEL TIP]"))
  await h.invoke("execute.before", {
    sessionID: ROOT_ID,
    tool: "execute",
    input: { command: "echo f2" },
    messageID: "msg_f2",
  })
  const failedTurn: any = {
    sessionID: ROOT_ID,
    tool: "execute",
    input: { command: "echo f2" },
    messageID: "msg_f2",
    status: "failed",
    result: { output: "boom" },
  }
  await h.invoke("execute.after", failedTurn)
  assert.ok(!JSON.stringify(failedTurn.result).includes("[ab-mode PARALLEL TIP]"))
  assert.ok(!(await runTurn("msg_f3", "execute", { command: "echo f3" })).includes("[ab-mode PARALLEL TIP]"))
  assert.ok(!(await runTurn("msg_f4", "execute", { command: "echo f4" })).includes("[ab-mode PARALLEL TIP]"))
  const afterFailedThird = await runTurn("msg_f5", "execute", { command: "echo f5" })
  assert.ok(afterFailedThird.includes("[ab-mode PARALLEL TIP]"))
})
