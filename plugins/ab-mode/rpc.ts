import { Rpc } from "@opencode/plugin/rpc"

export interface ABActivityItem {
  time: number
  kind: "start" | "done" | "warn" | "error"
  label: string
}

export interface ABSubagentLiveState {
  rootSessionID: string
  childSessionID: string
  agent: string
  taskLabel: string
  model: string
  round: number
  maxRounds: number
  status: "running" | "idle" | "error"
  currentAction: string
  activeTool: string | null
  activeToolTimeoutMs: number | null
  pendingPermissions: number
  watchdogNotified: boolean
  editedCount: number
  stepCount: number
  startedAt: number
  lastActivityAt: number
  recentEvents: ABActivityItem[]
}

export interface ABConfigPayload {
  language: "zh" | "en"
  effort: "low" | "medium" | "high"
  modelA: string
  modelB: string
  /** A/B-spawned `explore` model: "" = Model B, "inherit"/"modelA" = Model A, or provider/model[#variant]. */
  exploreModel?: string
  planReviewModel: string
  planReviewMode: "auto" | "always" | "off"
  defaultRounds: number
  autoTrigger: boolean
  strictScope: boolean
  freshCoderReview: boolean
  autoWatchdog: boolean
  reviewMode: "hybrid" | "stateful" | "fresh"
  planApproval: "auto" | "first-only" | "confirm"
  /** Auto-save project Q&A/issue docs, A/B plans & post-review plan supplements under `.opencode/docs/`. */
  autoSaveDocs?: boolean
  /** Skill IDs Architect / Investigator may load (all others hidden). Optional for older clients. */
  primarySkills?: string[]
}

export interface ABGetConfigOutput {
  config: ABConfigPayload
  session: {
    roundsUsed: number
    maxRounds: number
    planPath: string | null
    allowedFiles: string[]
    coderSessionID: string | null
    auditLines: string[]
    overrides: string[]
  } | null
}

const ActivityItemSchema = {
  type: "object",
  properties: {
    time: { type: "number" },
    kind: { type: "string", enum: ["start", "done", "warn", "error"] },
    label: { type: "string" },
  },
  required: ["time", "kind", "label"],
  additionalProperties: false,
} as const

const SubagentLiveStateSchema = {
  type: "object",
  properties: {
    rootSessionID: { type: "string" },
    childSessionID: { type: "string" },
    agent: { type: "string" },
    taskLabel: { type: "string" },
    model: { type: "string" },
    round: { type: "number" },
    maxRounds: { type: "number" },
    status: { type: "string", enum: ["running", "idle", "error"] },
    currentAction: { type: "string" },
    activeTool: { anyOf: [{ type: "string" }, { type: "null" }] },
    activeToolTimeoutMs: { anyOf: [{ type: "number" }, { type: "null" }] },
    pendingPermissions: { type: "number" },
    watchdogNotified: { type: "boolean" },
    editedCount: { type: "number" },
    stepCount: { type: "number" },
    startedAt: { type: "number" },
    lastActivityAt: { type: "number" },
    recentEvents: { type: "array", items: ActivityItemSchema },
  },
  required: [
    "rootSessionID",
    "childSessionID",
    "agent",
    "taskLabel",
    "model",
    "round",
    "maxRounds",
    "status",
    "currentAction",
    "activeTool",
    "activeToolTimeoutMs",
    "pendingPermissions",
    "watchdogNotified",
    "editedCount",
    "stepCount",
    "startedAt",
    "lastActivityAt",
    "recentEvents",
  ],
  additionalProperties: false,
} as const

const ConfigSchema = {
  type: "object",
  properties: {
    language: { type: "string", enum: ["zh", "en"] },
    effort: { type: "string", enum: ["low", "medium", "high"] },
    modelA: { type: "string" },
    modelB: { type: "string" },
    exploreModel: { type: "string" },
    planReviewModel: { type: "string" },
    planReviewMode: { type: "string", enum: ["auto", "always", "off"] },
    defaultRounds: { type: "number" },
    autoTrigger: { type: "boolean" },
    strictScope: { type: "boolean" },
    freshCoderReview: { type: "boolean" },
    autoWatchdog: { type: "boolean" },
    reviewMode: { type: "string", enum: ["hybrid", "stateful", "fresh"] },
    planApproval: { type: "string", enum: ["auto", "first-only", "confirm"] },
    autoSaveDocs: { type: "boolean" },
    primarySkills: { type: "array", items: { type: "string" } },
  },
  required: [
    "language",
    "effort",
    "modelA",
    "modelB",
    "planReviewModel",
    "planReviewMode",
    "defaultRounds",
    "autoTrigger",
    "strictScope",
    "freshCoderReview",
    "autoWatchdog",
    "reviewMode",
    "planApproval",
  ],
  additionalProperties: false,
} as const

export const ABModeRpc = Rpc.define({
  id: "ab-mode",
  methods: {
    snapshot: {
      input: {
        type: "object",
        properties: {
          rootSessionID: { type: "string" },
          childSessionIDs: { type: "array", items: { type: "string" } },
        },
        required: ["rootSessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          items: { type: "array", items: SubagentLiveStateSchema },
          checkedChildSessionIDs: { type: "array", items: { type: "string" } },
        },
        required: ["items"],
        additionalProperties: false,
      },
    },
    getConfig: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          config: ConfigSchema,
          session: {
            anyOf: [
              { type: "null" },
              {
                type: "object",
                properties: {
                  roundsUsed: { type: "number" },
                  maxRounds: { type: "number" },
                  planPath: { anyOf: [{ type: "string" }, { type: "null" }] },
                  allowedFiles: { type: "array", items: { type: "string" } },
                  coderSessionID: { anyOf: [{ type: "string" }, { type: "null" }] },
                  auditLines: { type: "array", items: { type: "string" } },
                  overrides: { type: "array", items: { type: "string" } },
                },
                required: [
                  "roundsUsed",
                  "maxRounds",
                  "planPath",
                  "allowedFiles",
                  "coderSessionID",
                  "auditLines",
                  "overrides",
                ],
                additionalProperties: false,
              },
            ],
          },
        },
        required: ["config", "session"],
        additionalProperties: false,
      },
    },
    updateConfig: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          language: { type: "string", enum: ["zh", "en"] },
          effort: { type: "string", enum: ["low", "medium", "high"] },
          modelA: { type: "string" },
          modelB: { type: "string" },
          exploreModel: { type: "string" },
          planReviewModel: { type: "string" },
          planReviewMode: { type: "string", enum: ["auto", "always", "off"] },
          defaultRounds: { type: "number" },
          autoTrigger: { type: "boolean" },
          strictScope: { type: "boolean" },
          freshCoderReview: { type: "boolean" },
          autoWatchdog: { type: "boolean" },
          reviewMode: { type: "string", enum: ["hybrid", "stateful", "fresh"] },
          planApproval: { type: "string", enum: ["auto", "first-only", "confirm"] },
          autoSaveDocs: { type: "boolean" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          config: ConfigSchema,
        },
        required: ["config"],
        additionalProperties: false,
      },
    },
    updateSessionRounds: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          action: { type: "string", enum: ["set", "add", "reset"] },
          value: { type: "number" },
        },
        required: ["sessionID", "action"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          roundsUsed: { type: "number" },
          maxRounds: { type: "number" },
        },
        required: ["roundsUsed", "maxRounds"],
        additionalProperties: false,
      },
    },
    createNewSession: {
      input: {
        type: "object",
        properties: {
          directory: { type: "string" },
          taskText: { type: "string" },
          rounds: { type: "number" },
          modelA: { type: "string" },
          modelB: { type: "string" },
          planApproval: { type: "string", enum: ["auto", "first-only", "confirm"] },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
    },
  },
  events: {
    activity: {
      schema: SubagentLiveStateSchema,
    },
    openTab: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
    },
  },
})
