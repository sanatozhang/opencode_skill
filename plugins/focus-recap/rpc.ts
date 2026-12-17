import { Rpc } from "@opencode/plugin/rpc"

export interface FocusAnchorPayload {
  topic: string
  constraints: string[]
  outOfScope: string[]
  locked: boolean
  source: "auto" | "manual" | "plan"
  updatedAt: number
}

export interface RecapEntryPayload {
  id: string
  completedAt: number
  durationMs: number
  outcome: "succeeded" | "failed" | "interrupted"
  summary: string
  changes: string
  nextStep: string
  waitingForUser: boolean
  onTopic: boolean
  toolCount: number
  editedFiles: string[]
  verifyStatus: "passed" | "failed" | "none"
  subagents: string[]
  summarizing: boolean
}

export interface DriftStatePayload {
  status: "unchecked" | "aligned" | "warning" | "off-track"
  reason: string
  checkedAt: number
  stepCount: number
}

export interface GitSafetyPayload {
  branch: string
  defaultBranch: string
  isDefaultBranch: boolean
  dirtyCount: number
  aheadCount: number
  hasUpstream: boolean
  unmergedCount: number
  level: "clean" | "warn" | "alert"
}

export interface FocusRecapSessionState {
  rootSessionID: string
  running: boolean
  activeSubagents?: number
  agent: string
  liveSteps: number
  liveEditedCount: number
  anchor: FocusAnchorPayload | null
  latestRecap: RecapEntryPayload | null
  historyCount: number
  drift: DriftStatePayload
  git: GitSafetyPayload | null
  updatedAt: number
}

export interface FocusRecapConfigPayload {
  enabled: boolean
  language: "zh" | "en"
  recapEnabled: boolean
  recapShowByDefault: boolean
  focusEnabled: boolean
  driftGuardEnabled: boolean
  gitGuardEnabled: boolean
  autoSteerOnDrift: boolean
  propagateToSubagents: boolean
  driftCheckInterval: number
  helperModel: string
}

const FocusAnchorSchema = {
  type: "object",
  properties: {
    topic: { type: "string" },
    constraints: { type: "array", items: { type: "string" } },
    outOfScope: { type: "array", items: { type: "string" } },
    locked: { type: "boolean" },
    source: { type: "string", enum: ["auto", "manual", "plan"] },
    updatedAt: { type: "number" },
  },
  required: ["topic", "constraints", "outOfScope", "locked", "source", "updatedAt"],
  additionalProperties: false,
} as const

const RecapEntrySchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    completedAt: { type: "number" },
    durationMs: { type: "number" },
    outcome: { type: "string", enum: ["succeeded", "failed", "interrupted"] },
    summary: { type: "string" },
    changes: { type: "string" },
    nextStep: { type: "string" },
    waitingForUser: { type: "boolean" },
    onTopic: { type: "boolean" },
    toolCount: { type: "number" },
    editedFiles: { type: "array", items: { type: "string" } },
    verifyStatus: { type: "string", enum: ["passed", "failed", "none"] },
    subagents: { type: "array", items: { type: "string" } },
    summarizing: { type: "boolean" },
  },
  required: [
    "id",
    "completedAt",
    "durationMs",
    "outcome",
    "summary",
    "changes",
    "nextStep",
    "waitingForUser",
    "onTopic",
    "toolCount",
    "editedFiles",
    "verifyStatus",
    "subagents",
    "summarizing",
  ],
  additionalProperties: false,
} as const

const DriftStateSchema = {
  type: "object",
  properties: {
    status: { type: "string", enum: ["unchecked", "aligned", "warning", "off-track"] },
    reason: { type: "string" },
    checkedAt: { type: "number" },
    stepCount: { type: "number" },
  },
  required: ["status", "reason", "checkedAt", "stepCount"],
  additionalProperties: false,
} as const

const GitSafetySchema = {
  type: "object",
  properties: {
    branch: { type: "string" },
    defaultBranch: { type: "string" },
    isDefaultBranch: { type: "boolean" },
    dirtyCount: { type: "number" },
    aheadCount: { type: "number" },
    hasUpstream: { type: "boolean" },
    unmergedCount: { type: "number" },
    level: { type: "string", enum: ["clean", "warn", "alert"] },
  },
  required: [
    "branch",
    "defaultBranch",
    "isDefaultBranch",
    "dirtyCount",
    "aheadCount",
    "hasUpstream",
    "unmergedCount",
    "level",
  ],
  additionalProperties: false,
} as const

const SessionStateSchema = {
  type: "object",
  properties: {
    rootSessionID: { type: "string" },
    running: { type: "boolean" },
    activeSubagents: { type: "number" },
    agent: { type: "string" },
    liveSteps: { type: "number" },
    liveEditedCount: { type: "number" },
    anchor: { anyOf: [{ type: "null" }, FocusAnchorSchema] },
    latestRecap: { anyOf: [{ type: "null" }, RecapEntrySchema] },
    historyCount: { type: "number" },
    drift: DriftStateSchema,
    git: { anyOf: [{ type: "null" }, GitSafetySchema] },
    updatedAt: { type: "number" },
  },
  required: [
    "rootSessionID",
    "running",
    "agent",
    "liveSteps",
    "liveEditedCount",
    "anchor",
    "latestRecap",
    "historyCount",
    "drift",
    "git",
    "updatedAt",
  ],
  additionalProperties: false,
} as const

const ConfigSchema = {
  type: "object",
  properties: {
    enabled: { type: "boolean" },
    language: { type: "string", enum: ["zh", "en"] },
    recapEnabled: { type: "boolean" },
    recapShowByDefault: { type: "boolean" },
    focusEnabled: { type: "boolean" },
    driftGuardEnabled: { type: "boolean" },
    gitGuardEnabled: { type: "boolean" },
    autoSteerOnDrift: { type: "boolean" },
    propagateToSubagents: { type: "boolean" },
    driftCheckInterval: { type: "number" },
    helperModel: { type: "string" },
  },
  required: [
    "enabled",
    "language",
    "recapEnabled",
    "recapShowByDefault",
    "focusEnabled",
    "driftGuardEnabled",
    "gitGuardEnabled",
    "autoSteerOnDrift",
    "propagateToSubagents",
    "driftCheckInterval",
    "helperModel",
  ],
  additionalProperties: false,
} as const

export const FocusRecapRpc = Rpc.define({
  id: "focus-recap",
  methods: {
    snapshot: {
      input: {
        type: "object",
        properties: {
          rootSessionID: { type: "string" },
        },
        required: ["rootSessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          state: SessionStateSchema,
          config: ConfigSchema,
          history: { type: "array", items: RecapEntrySchema },
        },
        required: ["state", "config", "history"],
        additionalProperties: false,
      },
    },
    setFocus: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          topic: { type: "string" },
          constraints: { type: "array", items: { type: "string" } },
          outOfScope: { type: "array", items: { type: "string" } },
          lock: { type: "boolean" },
        },
        required: ["sessionID", "topic"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          state: SessionStateSchema,
        },
        required: ["state"],
        additionalProperties: false,
      },
    },
    addFocusRule: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          kind: { type: "string", enum: ["constraint", "outOfScope"] },
          rule: { type: "string" },
        },
        required: ["sessionID", "kind", "rule"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          state: SessionStateSchema,
        },
        required: ["state"],
        additionalProperties: false,
      },
    },
    refreshFocus: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          state: SessionStateSchema,
        },
        required: ["state"],
        additionalProperties: false,
      },
    },
    clearFocus: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          unlockOnly: { type: "boolean" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          state: SessionStateSchema,
        },
        required: ["state"],
        additionalProperties: false,
      },
    },
    regenerateRecap: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          state: SessionStateSchema,
        },
        required: ["state"],
        additionalProperties: false,
      },
    },
    updateConfig: {
      input: {
        type: "object",
        properties: {
          enabled: { type: "boolean" },
          language: { type: "string", enum: ["zh", "en"] },
          recapEnabled: { type: "boolean" },
          recapShowByDefault: { type: "boolean" },
          focusEnabled: { type: "boolean" },
          driftGuardEnabled: { type: "boolean" },
          gitGuardEnabled: { type: "boolean" },
          autoSteerOnDrift: { type: "boolean" },
          propagateToSubagents: { type: "boolean" },
          driftCheckInterval: { type: "number" },
          helperModel: { type: "string" },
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
  },
  events: {
    state: SessionStateSchema,
    configUpdated: ConfigSchema,
  },
})
