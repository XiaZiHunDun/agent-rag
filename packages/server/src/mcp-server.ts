import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { z } from "zod"
import {
  MEMORY_FEEDBACK_ACTIONS,
  MEMORY_FEEDBACK_SURFACES,
  MEMORY_KINDS,
  MIN_CONTEXT_MAX_CHARS,
  type ForgottenFact,
  type ForgottenSummary,
  type MemoryFacts,
  type MemoryHit,
  type MemoryRecord,
  type MemoryStatsOptions,
  type MemoryStoreStats,
  type ProjectIdentity,
  type ProjectLocator,
} from "@agent-rag/core"
import type {
  MemoryInjectionRequest,
  MemoryInjectionResult,
  RecallRequest,
  RememberRequest,
  ReportResult,
  SessionFactInput,
  SessionReportInput,
  TaskReportInput,
} from "@agent-rag/client"
import type {
  ExpireRequest,
  FeedbackWriteRequest,
  HistoryRequest,
  ListForgottenRequest,
  RestoreRequest,
  ReviseRequest,
} from "./service.ts"

type OwnerScoped<T> = Omit<T, "ownerId"> & { readonly ownerId?: string }

/**
 * Backend required by the MCP tools. Both the embedded AgentRagService and the
 * remote AgentRagHttpClient satisfy it, so `mcp --remote` and local stdio share
 * the same tool implementations.
 */
export interface McpMemoryBackend {
  inject(request: OwnerScoped<MemoryInjectionRequest>): Promise<MemoryInjectionResult>
  recall(request: RecallRequest): Promise<readonly MemoryHit[]>
  remember(request: RememberRequest): Promise<MemoryRecord>
  reportTask(request: OwnerScoped<TaskReportInput>): Promise<ReportResult>
  reportSession(request: OwnerScoped<SessionReportInput>): Promise<ReportResult>
  resolveProject(locator: ProjectLocator): Promise<ProjectIdentity>
  stats(options?: MemoryStatsOptions): Promise<MemoryStoreStats>
  recordFeedback(
    request: FeedbackWriteRequest,
  ): Promise<{ readonly accepted: number; readonly duplicates: number }>
  listForgotten?(
    request: ListForgottenRequest,
  ): Promise<readonly ForgottenSummary[]>
  markExpired?(request: ExpireRequest): Promise<readonly ForgottenFact[]>
  restore?(request: RestoreRequest): Promise<readonly string[]>
  history?(request: HistoryRequest): Promise<readonly MemoryRecord[]>
  revise?(request: ReviseRequest): Promise<MemoryRecord>
}

export interface McpServerOptions {
  readonly service: McpMemoryBackend
  /** Owner used when a tool call does not pass ownerId. */
  readonly defaultOwnerId?: string
  readonly defaultProjectId?: string
  readonly defaultClient?: string
  readonly version?: string
}

const factValue = z.union([z.string(), z.number(), z.boolean(), z.null()])
const memoryKindSchema = z.enum(MEMORY_KINDS)
const memorySensitivitySchema = z.enum(["normal", "private", "secret"])
const recallKindSchema = z.preprocess(
  (value) => (typeof value === "string" ? value.trim() : value),
  z.enum(MEMORY_KINDS, {
    errorMap: (_issue, ctx) => ({
      message: `invalid kind: ${String(ctx.data)} (expected one of ${MEMORY_KINDS.join("|")})`,
    }),
  }),
)
const projectLocatorSchema = z.object({
  remoteUrl: z.string().optional().describe("Git remote URL; preferred stable anchor"),
  localPath: z.string().optional().describe("Absolute path to the repository"),
  name: z.string().optional().describe("Human-readable project name (weak alias)"),
})

const contextOutputSchema = {
  text: z.string().describe("Rendered memory block; empty when nothing matched"),
  entries: z.number().int(),
  usedChars: z.number().int(),
  truncated: z.boolean(),
}

const sourceOutputSchema = z.object({
  kind: z.string(),
  ref: z.string(),
  version: z.string().optional(),
  client: z.string().optional(),
  excerpt: z.string().optional(),
})

const recallHitOutputSchema = z.object({
  id: z.string(),
  scope: z.enum(["user", "project"]),
  kind: z.string(),
  title: z.string(),
  text: z.string(),
  score: z.number(),
  confidence: z.number(),
  status: z.string(),
  source: sourceOutputSchema,
  updatedAt: z.string(),
})

const recallOutputSchema = { hits: z.array(recallHitOutputSchema) }
const statsOutputSchema = {
  total: z.number().int(),
  byScope: z.record(z.number()),
  byKind: z.record(z.number()).optional(),
  bySource: z.record(z.number()).optional(),
}
const feedbackOutputSchema = {
  accepted: z.number().int(),
  duplicates: z.number().int(),
}
const forgottenOutputSchema = {
  forgotten: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      reason: z.string(),
    }),
  ),
}
const expireOutputSchema = {
  expired: z.array(
    z.object({
      id: z.string(),
      reason: z.string(),
    }),
  ),
}
const restoreOutputSchema = {
  restored: z.array(z.string()),
}
const memoryRecordOutputSchema = z.object({
  id: z.string(),
  schemaVersion: z.number().int(),
  scope: z.enum(["user", "project"]),
  ownerId: z.string(),
  projectId: z.string().optional(),
  kind: z.string(),
  title: z.string(),
  text: z.string(),
  facts: z.record(factValue).optional(),
  tags: z.array(z.string()).optional(),
  source: sourceOutputSchema,
  confidence: z.number(),
  sensitivity: z.string(),
  status: z.string().optional(),
  validFrom: z.string().optional(),
  validTo: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  supersedes: z.array(z.string()).optional(),
  prevId: z.string().optional(),
  reason: z.string().optional(),
  checksum: z.string().optional(),
})
const historyOutputSchema = {
  history: z.array(memoryRecordOutputSchema),
}
const reviseOutputSchema = {
  record: memoryRecordOutputSchema,
}
const revisionPatchSchema = z
  .object({
    kind: memoryKindSchema.optional(),
    title: z.string().optional(),
    text: z.string().optional(),
    facts: z.record(factValue).optional(),
    tags: z.array(z.string()).optional(),
    source: sourceOutputSchema.optional(),
    confidence: z.number().min(0).max(1).optional(),
    sensitivity: memorySensitivitySchema.optional(),
    validFrom: z.string().optional(),
    validTo: z.string().optional(),
  })
  .strict()

function textResult(value: unknown): { content: { type: "text"; text: string }[] } {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2)
  return { content: [{ type: "text", text }] }
}

/**
 * MCP stdio server exposing recall / injection / remember / reports.
 *
 * Register it in an assistant's MCP config so the assistant can read and write
 * the same memory service as other assistants.
 */
export function createMcpServer(options: McpServerOptions): McpServer {
  const service = options.service
  const defaultOwnerId = options.defaultOwnerId
  const defaultProjectId = options.defaultProjectId
  const defaultClient = options.defaultClient ?? "mcp"

  const requireOwner = (): string => {
    if (!defaultOwnerId) {
      throw new Error(
        "ownerId is not configured; start agent-rag with --owner <id> or set AGENT_RAG_OWNER_ID",
      )
    }
    return defaultOwnerId
  }

  const server = new McpServer({
    name: "agent-rag",
    version: options.version ?? "0.1.0",
  })

  server.registerTool(
    "memory_context",
    {
      title: "Recall personal and project memory",
      description:
        "Return an injectable memory block for the current task. Call this at session start and prepend the text to your system prompt. Empty text means no relevant memory.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      outputSchema: contextOutputSchema,
      inputSchema: {
        goal: z.string().optional().describe("Current task goal or user request"),
        files: z.array(z.string()).optional().describe("Relevant or changed file paths"),
        projectId: z.string().optional().describe("Project id; defaults to the server project"),
        maxChars: z
          .number()
          .int()
          .min(MIN_CONTEXT_MAX_CHARS)
          .optional()
          .describe(`Character budget; integer >= ${MIN_CONTEXT_MAX_CHARS}`),
        includeSensitive: z
          .boolean()
          .optional()
          .describe("Include sensitivity=secret records; defaults to false"),
      },
    },
    async (args) => {
      const projectId = args.projectId ?? defaultProjectId
      const result = await service.inject({
        ownerId: requireOwner(),
        goal: args.goal ?? "",
        ...(args.files === undefined ? {} : { files: args.files }),
        ...(projectId === undefined ? {} : { projectId }),
        ...(args.maxChars === undefined ? {} : { maxChars: args.maxChars }),
        ...(args.includeSensitive === undefined
          ? {}
          : { includeSensitive: args.includeSensitive }),
      })
      if (!result.text) {
        return {
          content: [{ type: "text", text: "(no relevant memory)" }],
          structuredContent: { text: "", entries: 0, usedChars: 0, truncated: false },
        }
      }
      return {
        content: [
          {
            type: "text",
            text: `${result.text}\n\n<!-- entries=${result.entries.length} chars=${result.usedChars}${result.truncated ? " truncated" : ""} -->`,
          },
        ],
        structuredContent: {
          text: result.text,
          entries: result.entries.length,
          usedChars: result.usedChars,
          truncated: result.truncated,
        },
      }
    },
  )

  server.registerTool(
    "memory_recall",
    {
      title: "Search memory",
      description:
        "Search user or project memory. User scope holds profile/preferences; project scope holds conventions, decisions and task summaries.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      outputSchema: recallOutputSchema,
      inputSchema: {
        text: z.string().describe("Search query; empty string lists recent records"),
        scope: z.enum(["user", "project"]).optional().describe("Defaults to project when projectId is known"),
        projectId: z.string().optional(),
        limit: z.number().int().positive().max(50).optional(),
        kinds: z
          .array(recallKindSchema)
          .optional()
          .describe(
            "Filter by memory kind; any-of. Each value is trimmed and must be a known kind; duplicates are removed",
          ),
        tags: z
          .array(z.string())
          .min(1)
          .optional()
          .describe("Filter by tag; any-of. Values are trimmed and deduplicated"),
        minConfidence: z.number().min(0).max(1).optional(),
        includeSensitive: z.boolean().optional(),
        includeExpired: z.boolean().optional(),
        includeCandidates: z
          .boolean()
          .optional()
          .describe("Review mode: include unconfirmed candidate facts. Default false"),
        rankBy: z
          .enum(["score", "salience", "feedback"])
          .optional()
          .describe('Ranking mode: "score" (default), "salience" (confidence * recency * accessCount) or "feedback" (score * ranking_profile weight)'),
        trackAccess: z
          .boolean()
          .optional()
          .describe("When true, increment facts.accessCount for returned hits. Default false"),
      },
    },
    async (args) => {
      const projectId = args.projectId ?? defaultProjectId
      const scope = args.scope ?? (projectId ? "project" : "user")
      if (scope === "project" && projectId === undefined) {
        throw new Error("projectId is required when scope is project")
      }
      if (scope === "user" && args.projectId !== undefined) {
        throw new Error("projectId must be omitted when scope is user")
      }
      const hits = await service.recall({
        ownerId: requireOwner(),
        text: args.text,
        ...(scope === "project" && projectId ? { projectId } : {}),
        ...(args.limit === undefined ? {} : { limit: args.limit }),
        ...(args.kinds === undefined
          ? {}
          : { kinds: args.kinds as RecallRequest["kinds"] }),
        ...(args.tags === undefined ? {} : { tags: args.tags }),
        ...(args.minConfidence === undefined ? {} : { minConfidence: args.minConfidence }),
        ...(args.includeSensitive === undefined
          ? {}
          : { includeSensitive: args.includeSensitive }),
        ...(args.includeExpired === undefined ? {} : { includeExpired: args.includeExpired }),
        ...(args.includeCandidates === undefined
          ? {}
          : { includeCandidates: args.includeCandidates }),
        ...(args.rankBy === undefined ? {} : { rankBy: args.rankBy }),
        ...(args.trackAccess === undefined ? {} : { trackAccess: args.trackAccess }),
      })
      const hitsPayload = hits.map((hit) => ({
        id: hit.record.id,
        scope: hit.record.scope,
        kind: hit.record.kind,
        title: hit.record.title,
        text: hit.record.text,
        score: Number(hit.score.toFixed(4)),
        confidence: hit.record.confidence,
        status: hit.record.status ?? "confirmed",
        source: hit.record.source,
        updatedAt: hit.record.updatedAt,
      }))
      return {
        content: [{ type: "text", text: JSON.stringify(hitsPayload, null, 2) }],
        structuredContent: { hits: hitsPayload },
      }
    },
  )

  server.registerTool(
    "memory_remember",
    {
      title: "Save a durable fact",
      description:
        "Save an explicit conclusion (preference, convention, decision, recipe...). Do not dump raw transcripts; keep one fact per call.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: {
        kind: memoryKindSchema.describe("Memory kind"),
        title: z.string().describe("Short title"),
        text: z.string().describe("Concise, self-contained statement"),
        scope: z.enum(["user", "project"]).optional(),
        projectId: z.string().optional(),
        facts: z.record(factValue).optional(),
        tags: z.array(z.string()).optional(),
        supersedes: z
          .array(z.string())
          .optional()
          .describe(
            "Ids of records this memory supersedes; each id must be a non-empty string in the same scope.",
          ),
        confidence: z.number().min(0).max(1).optional(),
        sensitivity: memorySensitivitySchema.optional(),
      },
    },
    async (args) => {
      const projectId = args.projectId ?? defaultProjectId
      const scope = args.scope ?? (projectId ? "project" : "user")
      if (scope === "project" && projectId === undefined) {
        throw new Error("projectId is required when scope is project")
      }
      if (scope === "user" && args.projectId !== undefined) {
        throw new Error("projectId must be omitted when scope is user")
      }
      const record = await service.remember({
        ownerId: requireOwner(),
        kind: args.kind,
        title: args.title,
        text: args.text,
        scope,
        ...(scope === "project" && projectId ? { projectId } : {}),
        ...(args.facts === undefined ? {} : { facts: args.facts as MemoryFacts }),
        ...(args.tags === undefined ? {} : { tags: args.tags }),
        ...(args.supersedes === undefined ? {} : { supersedes: args.supersedes }),
        ...(args.confidence === undefined ? {} : { confidence: args.confidence }),
        ...(args.sensitivity === undefined ? {} : { sensitivity: args.sensitivity }),
        client: defaultClient,
      })
      return textResult(record)
    },
  )

  server.registerTool(
    "memory_report_task",
    {
      title: "Report task outcome",
      description:
        "After finishing a task, report its goal, summary, status and any extracted project knowledge. The server projects it into project memory.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: {
        taskId: z.string(),
        goal: z.string(),
        summary: z.string(),
        status: z.enum(["completed", "failed", "partial"]),
        projectId: z.string().optional(),
        project: projectLocatorSchema.optional().describe("Resolve project from remote/path/name"),
        changedFiles: z.array(z.string()).optional(),
        tests: z
          .object({
            command: z.string(),
            passed: z.boolean(),
            summary: z.string().optional(),
          })
          .optional(),
        items: z
          .array(
            z.object({
              kind: z.enum([
                "decision",
                "convention",
                "recipe",
                "issue",
                "note",
                "task_summary",
              ]),
              title: z.string(),
              text: z.string(),
              tags: z
                .array(z.string())
                .optional()
                .describe(
                  "Tags use the same rule as memory_remember: trimmed, deduplicated by first occurrence, and empty values rejected.",
                ),
            }),
          )
          .optional(),
        occurredAt: z.string().optional(),
      },
    },
    async (args) => {
      const projectId = args.projectId ?? defaultProjectId
      const result = await service.reportTask({
        ownerId: requireOwner(),
        taskId: args.taskId,
        goal: args.goal,
        summary: args.summary,
        status: args.status,
        ...(projectId === undefined ? {} : { projectId }),
        ...(args.project === undefined ? {} : { project: args.project as ProjectLocator }),
        ...(args.changedFiles === undefined ? {} : { changedFiles: args.changedFiles }),
        ...(args.tests === undefined ? {} : { tests: args.tests }),
        ...(args.items === undefined ? {} : { items: args.items }),
        ...(args.occurredAt === undefined ? {} : { occurredAt: args.occurredAt }),
        client: defaultClient,
      })
      return textResult(result)
    },
  )

  server.registerTool(
    "memory_report_session",
    {
      title: "Report session summary",
      description:
        "Report a summarized session with optional profile fields and explicit facts. Raw transcripts are not accepted.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: {
        sessionId: z.string(),
        summary: z.string(),
        profile: z
          .object({
            displayName: z.string().optional(),
            communicationStyle: z.string().optional(),
            preferences: z.array(z.string()).optional(),
            commitments: z.array(z.string()).optional(),
            relationships: z
              .array(
                z.object({
                  name: z.string(),
                  relation: z.string(),
                  notes: z.string().optional(),
                }),
              )
              .optional(),
          })
          .optional(),
        facts: z
          .array(
            z.object({
              title: z.string(),
              text: z.string(),
              kind: memoryKindSchema.optional().describe("Memory kind"),
              tags: z
                .array(z.string())
                .optional()
                .describe(
                  "Tags use the same rule as memory_remember: trimmed, deduplicated by first occurrence, and empty values rejected.",
                ),
              confidence: z.number().min(0).max(1).optional(),
              sensitivity: memorySensitivitySchema.optional(),
            }),
          )
          .optional(),
        occurredAt: z.string().optional(),
      },
    },
    async (args) => {
      const result = await service.reportSession({
        ownerId: requireOwner(),
        sessionId: args.sessionId,
        summary: args.summary,
        ...(args.profile === undefined ? {} : { profile: args.profile }),
        ...(args.facts === undefined ? {} : { facts: args.facts as SessionFactInput[] }),
        ...(args.occurredAt === undefined ? {} : { occurredAt: args.occurredAt }),
        client: defaultClient,
      })
      return textResult(result)
    },
  )

  server.registerTool(
    "project_resolve",
    {
      title: "Resolve project identity",
      description:
        "Resolve a git remote / local path / name to a stable projectId. Different assistants resolving the same repository get the same id and share project memory.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        remoteUrl: z.string().optional(),
        localPath: z.string().optional(),
        name: z.string().optional(),
      },
    },
    async (args) => {
      const locator: ProjectLocator = {
        ...(args.remoteUrl === undefined ? {} : { remoteUrl: args.remoteUrl }),
        ...(args.localPath === undefined ? {} : { localPath: args.localPath }),
        ...(args.name === undefined ? {} : { name: args.name }),
      }
      return textResult(await service.resolveProject(locator))
    },
  )

  server.registerTool(
    "memory_feedback",
    {
      title: "Report recall feedback",
      description:
        "Record what happened after a memory was returned by recall/injection: shown, referenced, adopted, corrected or ignored. Feedback is an audit log and never changes ranking.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      outputSchema: feedbackOutputSchema,
      inputSchema: {
        recordId: z.string().describe("Id of the memory record the event is about"),
        action: z.enum(MEMORY_FEEDBACK_ACTIONS).describe("What happened after the hit"),
        surface: z
          .enum(MEMORY_FEEDBACK_SURFACES)
          .optional()
          .describe("Where the record was returned; defaults to recall"),
        query: z.string().optional().describe("The recall/injection query that surfaced it"),
        reason: z.string().optional().describe("Optional short explanation"),
        occurredAt: z
          .string()
          .optional()
          .describe("ISO time of the event; resend the same value when retrying"),
      },
    },
    async (args) => {
      const result = await service.recordFeedback({
        ownerId: requireOwner(),
        recordId: args.recordId,
        surface: args.surface ?? "recall",
        action: args.action,
        ...(args.query === undefined ? {} : { query: args.query }),
        ...(args.reason === undefined ? {} : { reason: args.reason }),
        ...(args.occurredAt === undefined ? {} : { occurredAt: args.occurredAt }),
        client: defaultClient,
      })
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result,
      }
    },
  )

  server.registerTool(
    "memory_stats",
    {
      title: "Memory statistics",
      description:
        "Return record counts grouped by scope. Request byKind or bySource to add those breakdowns.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      outputSchema: statsOutputSchema,
      inputSchema: {
        byKind: z
          .boolean()
          .optional()
          .describe("Include per-kind record counts; defaults to false"),
        bySource: z
          .boolean()
          .optional()
          .describe(
            "Include per-source.client record counts; missing clients count as unknown; defaults to false",
          ),
      },
    },
    async (args) => {
      const stats = await service.stats(args)
      const payload = {
        total: stats.total,
        byScope: stats.byScope,
        ...(args.byKind === true ? { byKind: stats.byKind ?? {} } : {}),
        ...(args.bySource === true ? { bySource: stats.bySource ?? {} } : {}),
      }
      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
      }
    },
  )

  server.registerTool(
    "memory_list_forgotten",
    {
      title: "List forgotten memory",
      description:
        "List restorable forgotten (superseded) records for the configured owner. Optionally filter by project or limit the count.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      outputSchema: forgottenOutputSchema,
      inputSchema: {
        projectId: z.string().optional().describe("Project id; omit to include all scopes"),
        limit: z.number().int().positive().max(50).optional().describe("Maximum records to return"),
      },
    },
    async (args) => {
      if (typeof service.listForgotten !== "function") {
        throw new Error("memory backend does not support listForgotten")
      }
      const forgotten = await service.listForgotten({
        ownerId: requireOwner(),
        ...(args.projectId === undefined ? {} : { projectId: args.projectId }),
        ...(args.limit === undefined ? {} : { limit: args.limit }),
      })
      const payload = { forgotten }
      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
      }
    },
  )

  server.registerTool(
    "memory_expire",
    {
      title: "Archive expired memory",
      description:
        "Archive expired records into forgotten memory for the configured owner. Optionally restrict the check to one project, set the TTL in days, or evaluate at an explicit time.",
      annotations: { idempotentHint: true, openWorldHint: false },
      outputSchema: expireOutputSchema,
      inputSchema: {
        projectId: z
          .string()
          .optional()
          .describe("Optional project boundary; omit to check all owner scopes"),
        ttlDays: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Records older than this many days expire; defaults to store TTL"),
        now: z
          .string()
          .optional()
          .describe("ISO timestamp used as the expiry evaluation time"),
      },
    },
    async (args) => {
      if (typeof service.markExpired !== "function") {
        throw new Error("memory backend does not support markExpired")
      }
      const expired = await service.markExpired({
        ownerId: requireOwner(),
        ...(args.projectId === undefined ? {} : { projectId: args.projectId }),
        ...(args.ttlDays === undefined ? {} : { ttlDays: args.ttlDays }),
        ...(args.now === undefined ? {} : { now: args.now }),
      })
      const payload = { expired }
      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
      }
    },
  )

  server.registerTool(
    "memory_restore",
    {
      title: "Restore forgotten memory",
      description:
        "Restore forgotten records by id for the configured owner. Unknown or non-restorable ids are skipped.",
      annotations: { idempotentHint: true, openWorldHint: false },
      outputSchema: restoreOutputSchema,
      inputSchema: {
        ids: z
          .array(z.string())
          .min(1)
          .describe("Record ids previously returned by memory_list_forgotten"),
        projectId: z
          .string()
          .optional()
          .describe("Optional project boundary for the restore"),
      },
    },
    async (args) => {
      if (typeof service.restore !== "function") {
        throw new Error("memory backend does not support restore")
      }
      const restored = await service.restore({
        ownerId: requireOwner(),
        ids: args.ids,
        ...(args.projectId === undefined ? {} : { projectId: args.projectId }),
      })
      const payload = { restored }
      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
      }
    },
  )

  server.registerTool(
    "memory_history",
    {
      title: "Read memory revision history",
      description:
        "Return the revision chain for one record owned by the configured owner, oldest first.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      outputSchema: historyOutputSchema,
      inputSchema: {
        id: z.string().min(1).describe("Id of any version in the revision chain"),
        projectId: z
          .string()
          .optional()
          .describe("Optional project boundary for the lookup"),
      },
    },
    async (args) => {
      if (typeof service.history !== "function") {
        throw new Error("memory backend does not support history")
      }
      const history = await service.history({
        ownerId: requireOwner(),
        id: args.id,
        ...(args.projectId === undefined ? {} : { projectId: args.projectId }),
      })
      const payload = { history }
      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
      }
    },
  )

  server.registerTool(
    "memory_revise",
    {
      title: "Revise memory",
      description:
        "Create a new revision of one record owned by the configured owner; the previous version is preserved in history.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      outputSchema: reviseOutputSchema,
      inputSchema: {
        id: z.string().min(1).describe("Id of the record version to revise"),
        patch: revisionPatchSchema.describe(
          "Mutable fields to change; owner, scope, status and ids are immutable",
        ),
        projectId: z
          .string()
          .optional()
          .describe("Optional project boundary for the revision"),
      },
    },
    async (args) => {
      if (typeof service.revise !== "function") {
        throw new Error("memory backend does not support revise")
      }
      const record = await service.revise({
        ownerId: requireOwner(),
        id: args.id,
        patch: args.patch as Partial<MemoryRecord>,
        ...(args.projectId === undefined ? {} : { projectId: args.projectId }),
      })
      const payload = { record }
      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
      }
    },
  )

  return server
}

/** Connect the MCP server to stdio; never resolves while the client keeps it open. */
export async function runMcpServer(options: McpServerOptions): Promise<void> {
  const server = createMcpServer(options)
  await server.connect(new StdioServerTransport())
}
