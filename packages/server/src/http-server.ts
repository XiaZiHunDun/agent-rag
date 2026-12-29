import { timingSafeEqual } from "node:crypto"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import {
  MEMORY_FEEDBACK_ACTIONS,
  MEMORY_FEEDBACK_SURFACES,
  MemoryValidationError,
  ProjectIdentityError,
  type MemoryFacts,
  type MemoryRecord,
  type MemoryFeedbackAction,
  type MemoryFeedbackSurface,
  type ProjectLocator,
} from "@agent-rag/core"
import type {
  MemoryItemInput,
  RecallRequest,
  RememberRequest,
  SessionFactInput,
  SessionProfileInput,
  TaskReportInput,
} from "@agent-rag/client"
import {
  AgentRagRequestError,
  type AgentRagService,
  type FeedbackWriteRequest,
} from "./service.ts"
import { createMcpServer } from "./mcp-server.ts"

type TaskTests = NonNullable<TaskReportInput["tests"]>

export interface HttpServerOptions {
  readonly service: AgentRagService
  /**
   * When set, every non-health request must send `Authorization: Bearer <token>`.
   * `/health` stays public but only includes `total` for an authenticated caller.
   */
  readonly token?: string
  readonly maxBodyBytes?: number
  readonly name?: string
  readonly version?: string
  /**
   * Canonical owner for this deployment. When set, requests may omit `ownerId`
   * (it defaults to this value) but must not send a different one.
   */
  readonly ownerId?: string
  /** Default project for the HTTP MCP endpoint's tools. */
  readonly projectId?: string
  readonly defaultClient?: string
  /**
   * Serve MCP over Streamable HTTP at `/mcp` on this same listener, sharing
   * the token and service. Off by default; stdio remains the local transport.
   */
  readonly mcp?: boolean
}

class HttpError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
    this.name = "HttpError"
  }
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  const body = `${JSON.stringify(payload)}\n`
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  })
  response.end(body)
}

function hasValidBearer(header: string | undefined, token: string): boolean {
  if (header === undefined) return false
  const expected = Buffer.from(`Bearer ${token}`)
  const actual = Buffer.from(header)
  if (actual.length !== expected.length) return false
  return timingSafeEqual(actual, expected)
}

/**
 * Bind the caller-supplied owner to the deployment's canonical owner. Omitted
 * values fall back to the service default; a different id is refused instead
 * of silently reading or writing another owner's memory.
 */
function assertOwner(value: string | undefined, ownerId: string | undefined): void {
  if (ownerId === undefined || value === undefined) return
  if (value !== ownerId) {
    throw new HttpError(403, "ownerId is not allowed for this deployment")
  }
}

function assertBodyOwner(body: Record<string, unknown>, ownerId: string | undefined): void {
  assertOwner(optionalString(body, "ownerId"), ownerId)
}

async function readJson(request: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > maxBytes) throw new HttpError(413, "request body too large")
    chunks.push(buffer)
  }
  if (size === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"))
  } catch {
    throw new HttpError(400, "invalid JSON body")
  }
}

function asObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new HttpError(400, "body must be a JSON object")
  }
  return value as Record<string, unknown>
}

function optionalString(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key]
  if (value === undefined) return undefined
  if (typeof value !== "string") throw new HttpError(400, `${key} must be a string`)
  return value
}

function requiredString(body: Record<string, unknown>, key: string): string {
  const value = optionalString(body, key)
  if (!value || value.trim().length === 0) throw new HttpError(400, `${key} is required`)
  return value
}

function optionalNumber(body: Record<string, unknown>, key: string): number | undefined {
  const value = body[key]
  if (value === undefined) return undefined
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new HttpError(400, `${key} must be a number`)
  }
  return value
}

function optionalBoolean(body: Record<string, unknown>, key: string): boolean | undefined {
  const value = body[key]
  if (value === undefined) return undefined
  if (typeof value !== "boolean") throw new HttpError(400, `${key} must be a boolean`)
  return value
}

function queryBoolean(params: URLSearchParams, key: string): boolean | undefined {
  if (!params.has(key)) return undefined
  const value = params.get(key)
  if (value === "true" || value === "1") return true
  if (value === "false" || value === "0") return false
  throw new HttpError(400, `invalid ${key}: expected true, false, 1, or 0`)
}

function optionalStringArray(body: Record<string, unknown>, key: string): string[] | undefined {
  const value = body[key]
  if (value === undefined) return undefined
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new HttpError(400, `${key} must be an array of strings`)
  }
  return value as string[]
}

function optionalObject<T>(body: Record<string, unknown>, key: string): T | undefined {
  const value = body[key]
  if (value === undefined) return undefined
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new HttpError(400, `${key} must be an object`)
  }
  return value as T
}

function optionalObjectArray<T>(body: Record<string, unknown>, key: string): T[] | undefined {
  const value = body[key]
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new HttpError(400, `${key} must be an array`)
  return value as T[]
}

function feedbackSurface(body: Record<string, unknown>): MemoryFeedbackSurface {
  const value = requiredString(body, "surface")
  if (!MEMORY_FEEDBACK_SURFACES.includes(value as MemoryFeedbackSurface)) {
    throw new HttpError(400, `surface must be one of ${MEMORY_FEEDBACK_SURFACES.join("|")}`)
  }
  return value as MemoryFeedbackSurface
}

function feedbackAction(body: Record<string, unknown>): MemoryFeedbackAction {
  const value = requiredString(body, "action")
  if (!MEMORY_FEEDBACK_ACTIONS.includes(value as MemoryFeedbackAction)) {
    throw new HttpError(400, `action must be one of ${MEMORY_FEEDBACK_ACTIONS.join("|")}`)
  }
  return value as MemoryFeedbackAction
}

/** One event object from `POST /v1/feedback` (single body or `events[]` item). */
function readFeedbackEvent(
  body: Record<string, unknown>,
  ownerId?: string,
): FeedbackWriteRequest {
  const eventOwnerId = optionalString(body, "ownerId")
  assertOwner(eventOwnerId, ownerId)
  const projectId = optionalString(body, "projectId")
  const query = optionalString(body, "query")
  const reason = optionalString(body, "reason")
  const client = optionalString(body, "client")
  const occurredAt = optionalString(body, "occurredAt")
  const id = optionalString(body, "id")
  return {
    ...(eventOwnerId === undefined ? {} : { ownerId: eventOwnerId }),
    ...(projectId === undefined ? {} : { projectId }),
    recordId: requiredString(body, "recordId"),
    surface: feedbackSurface(body),
    action: feedbackAction(body),
    ...(query === undefined ? {} : { query }),
    ...(reason === undefined ? {} : { reason }),
    ...(client === undefined ? {} : { client }),
    ...(occurredAt === undefined ? {} : { occurredAt }),
    ...(id === undefined ? {} : { id }),
  }
}

function queryString(params: URLSearchParams, key: string): string | undefined {
  const value = params.get(key)
  if (value === null) return undefined
  if (value.trim().length === 0) throw new HttpError(400, `${key} must not be empty`)
  return value
}

function queryEnum<T extends string>(
  params: URLSearchParams,
  key: string,
  allowed: readonly T[],
): T | undefined {
  const value = queryString(params, key)
  if (value === undefined) return undefined
  if (!allowed.includes(value as T)) {
    throw new HttpError(400, `${key} must be one of ${allowed.join("|")}`)
  }
  return value as T
}

function queryLimit(params: URLSearchParams): number | undefined {
  const raw = queryString(params, "limit")
  if (raw === undefined) return undefined
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1) {
    throw new HttpError(400, "limit must be a positive integer")
  }
  return value
}

function feedbackQueryFromUrl(
  params: URLSearchParams,
  ownerId?: string,
): {
  ownerId?: string
  projectId?: string
  recordId?: string
  surface?: MemoryFeedbackSurface
  action?: MemoryFeedbackAction
  since?: string
  until?: string
  limit?: number
} {
  const requestedOwner = queryString(params, "ownerId")
  assertOwner(requestedOwner, ownerId)
  // With a bound deployment owner, never expose another owner's event stream.
  const resolvedOwner = requestedOwner ?? ownerId
  const projectId = queryString(params, "projectId")
  const recordId = queryString(params, "recordId")
  const surface = queryEnum(params, "surface", MEMORY_FEEDBACK_SURFACES)
  const action = queryEnum(params, "action", MEMORY_FEEDBACK_ACTIONS)
  const since = queryString(params, "since")
  const until = queryString(params, "until")
  const limit = queryLimit(params)
  return {
    ...(resolvedOwner === undefined ? {} : { ownerId: resolvedOwner }),
    ...(projectId === undefined ? {} : { projectId }),
    ...(recordId === undefined ? {} : { recordId }),
    ...(surface === undefined ? {} : { surface }),
    ...(action === undefined ? {} : { action }),
    ...(since === undefined ? {} : { since }),
    ...(until === undefined ? {} : { until }),
    ...(limit === undefined ? {} : { limit }),
  }
}

function statusFor(error: unknown): number {
  if (error instanceof HttpError) return error.status
  if (
    error instanceof MemoryValidationError ||
    error instanceof ProjectIdentityError ||
    error instanceof AgentRagRequestError
  ) {
    return 400
  }
  return 500
}

function errorMessage(error: unknown, status: number): string {
  if (status >= 500) return "internal server error"
  return error instanceof Error ? error.message : String(error)
}

/**
 * Dependency-free HTTP JSON API.
 *
 * Binds to localhost by default at the CLI layer; set a token when exposing the
 * service to other machines.
 */
export function createHttpServer(options: HttpServerOptions): ReturnType<typeof createServer> {
  const service = options.service
  const token = options.token
  const maxBodyBytes = options.maxBodyBytes ?? 1_000_000
  const name = options.name ?? "agent-rag"
  const version = options.version ?? "0.1.0"
  const ownerId = options.ownerId
  const mcpEnabled = options.mcp === true

  return createServer((request, response) => {
    void (async (): Promise<void> => {
      try {
        const url = new URL(request.url ?? "/", "http://localhost")
        const path = url.pathname
        const authorized =
          token === undefined || hasValidBearer(request.headers.authorization, token)

        if (request.method === "GET" && path === "/health") {
          if (!authorized) {
            sendJson(response, 200, { ok: true, name, version })
            return
          }
          const stats = await service.stats()
          sendJson(response, 200, { ok: true, name, version, total: stats.total })
          return
        }

        if (!authorized) {
          sendJson(response, 401, { error: "unauthorized" })
          return
        }

        if (mcpEnabled && path === "/mcp") {
          if (request.method !== "POST") {
            sendJson(response, 405, {
              jsonrpc: "2.0",
              error: { code: -32000, message: "Method not allowed." },
              id: null,
            })
            return
          }
          const parsed = await readJson(request, maxBodyBytes)
          const mcpServer = createMcpServer({
            service,
            ...(ownerId === undefined ? {} : { defaultOwnerId: ownerId }),
            ...(options.projectId === undefined ? {} : { defaultProjectId: options.projectId }),
            defaultClient: options.defaultClient ?? "mcp-http",
            version,
          })
          // Stateless: one server/transport per POST keeps sessions out of the
          // JSON API process and lets any number of clients share the service.
          const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
          await mcpServer.connect(transport)
          response.on("close", () => {
            void transport.close()
            void mcpServer.close()
          })
          await transport.handleRequest(request, response, parsed)
          return
        }

        if (request.method === "GET" && path === "/v1/audit/conflicts") {
          const requestedOwner = queryString(url.searchParams, "ownerId")
          assertOwner(requestedOwner, ownerId)
          const resolvedOwner = requestedOwner ?? ownerId
          const limit = queryLimit(url.searchParams)
          const report = await service.auditConflicts({
            ...(resolvedOwner === undefined ? {} : { ownerId: resolvedOwner }),
            ...(limit === undefined ? {} : { limit }),
          })
          sendJson(response, 200, report)
          return
        }
        if (request.method === "GET" && path === "/v1/stats") {
          const byKind = queryBoolean(url.searchParams, "byKind")
          const bySource = queryBoolean(url.searchParams, "bySource")
          const byFeedback = queryBoolean(url.searchParams, "byFeedback")
          const stats = await service.stats({
            byKind: byKind === true,
            bySource: bySource === true,
          })
          sendJson(response, 200, {
            total: stats.total,
            byScope: stats.byScope,
            ...(byKind === true ? { byKind: stats.byKind ?? {} } : {}),
            ...(bySource === true ? { bySource: stats.bySource ?? {} } : {}),
            ...(byFeedback === true ? { feedback: await service.feedbackStats() } : {}),
          })
          return
        }
        if (request.method === "GET" && path === "/v1/export") {
          const requestedOwner = queryString(url.searchParams, "ownerId")
          assertOwner(requestedOwner, ownerId)
          const resolvedOwner = requestedOwner ?? ownerId
          const scopeRaw = queryString(url.searchParams, "scope")
          if (scopeRaw !== undefined && scopeRaw !== "user" && scopeRaw !== "project") {
            throw new HttpError(400, "scope must be user or project")
          }
          const result = await service.exportMemoryJsonl({
            ...(resolvedOwner === undefined ? {} : { ownerId: resolvedOwner }),
            ...(scopeRaw === undefined ? {} : { scope: scopeRaw }),
          })
          sendJson(response, 200, {
            format: "agent-rag-memory-jsonl",
            version: 1,
            ...result,
          })
          return
        }
        if (request.method === "POST" && path === "/v1/import") {
          const parsed = await readJson(request, Math.max(maxBodyBytes, 10_000_000))
          const body = asObject(parsed)
          const jsonl = requiredString(body, "jsonl")
          const force = optionalBoolean(body, "force") === true
          const result = await service.importMemoryJsonl(jsonl, { force })
          sendJson(response, 200, result)
          return
        }
        if (request.method === "GET" && path === "/v1/feedback") {
          const events = await service.listFeedback(
            feedbackQueryFromUrl(url.searchParams, ownerId),
          )
          sendJson(response, 200, { events })
          return
        }
        if (request.method === "GET" && path === "/v1/feedback/stats") {
          const stats = await service.feedbackStats(
            feedbackQueryFromUrl(url.searchParams, ownerId),
          )
          sendJson(response, 200, stats)
          return
        }
        if (request.method === "GET" && path === "/v1/ranking-profile") {
          const requestedOwner = queryString(url.searchParams, "ownerId")
          assertOwner(requestedOwner, ownerId)
          const resolvedOwner = requestedOwner ?? ownerId
          const now = queryString(url.searchParams, "now")
          const profile = await service.rankingProfile({
            ...(resolvedOwner === undefined ? {} : { ownerId: resolvedOwner }),
            ...(now === undefined ? {} : { now }),
          })
          sendJson(response, 200, profile)
          return
        }
        if (request.method === "GET" && path === "/v1/forgotten") {
          const requestedOwner = queryString(url.searchParams, "ownerId")
          assertOwner(requestedOwner, ownerId)
          const resolvedOwner = requestedOwner ?? ownerId
          const projectId = queryString(url.searchParams, "projectId")
          const limit = queryLimit(url.searchParams)
          const forgotten = await service.listForgotten({
            ...(resolvedOwner === undefined ? {} : { ownerId: resolvedOwner }),
            ...(projectId === undefined ? {} : { projectId }),
            ...(limit === undefined ? {} : { limit }),
          })
          sendJson(response, 200, { forgotten })
          return
        }
        if (request.method === "GET" && path === "/v1/history") {
          const requestedOwner = queryString(url.searchParams, "ownerId")
          assertOwner(requestedOwner, ownerId)
          const resolvedOwner = requestedOwner ?? ownerId
          const id = queryString(url.searchParams, "id")
          if (id === undefined) throw new HttpError(400, "id is required")
          const projectId = queryString(url.searchParams, "projectId")
          const history = await service.history({
            ...(resolvedOwner === undefined ? {} : { ownerId: resolvedOwner }),
            ...(projectId === undefined ? {} : { projectId }),
            id,
          })
          sendJson(response, 200, { history })
          return
        }
        if (request.method === "GET" && path === "/v1/projects") {
          sendJson(response, 200, { projects: await service.listProjects() })
          return
        }

        const body = asObject(await readJson(request, maxBodyBytes))
        assertBodyOwner(body, ownerId)

        if (request.method === "POST" && path === "/v1/projects/resolve") {
          const locator: ProjectLocator = {
            ...(optionalString(body, "remoteUrl") === undefined
              ? {}
              : { remoteUrl: optionalString(body, "remoteUrl") }),
            ...(optionalString(body, "localPath") === undefined
              ? {}
              : { localPath: optionalString(body, "localPath") }),
            ...(optionalString(body, "name") === undefined
              ? {}
              : { name: optionalString(body, "name") }),
          }
          sendJson(response, 200, { project: await service.resolveProject(locator) })
          return
        }

        if (request.method === "POST" && path === "/v1/audit/run") {
          const requestedOwner = optionalString(body, "ownerId")
          const resolvedOwner = requestedOwner ?? ownerId
          const expiredDays = optionalNumber(body, "expiredDays")
          const now = optionalString(body, "now")
          const limit = optionalNumber(body, "limit")
          const result = await service.auditRun({
            ...(resolvedOwner === undefined ? {} : { ownerId: resolvedOwner }),
            ...(expiredDays === undefined ? {} : { expiredDays }),
            ...(now === undefined ? {} : { now }),
            ...(limit === undefined ? {} : { limit }),
          })
          sendJson(response, 200, result)
          return
        }

        if (request.method === "POST" && path === "/v1/context") {
          const result = await service.inject({
            ...(optionalString(body, "ownerId") === undefined
              ? {}
              : { ownerId: optionalString(body, "ownerId") }),
            ...(optionalString(body, "projectId") === undefined
              ? {}
              : { projectId: optionalString(body, "projectId") }),
            goal: optionalString(body, "goal") ?? "",
            ...(optionalStringArray(body, "files") === undefined
              ? {}
              : { files: optionalStringArray(body, "files") }),
            ...(optionalNumber(body, "maxChars") === undefined
              ? {}
              : { maxChars: optionalNumber(body, "maxChars") }),
            ...(optionalBoolean(body, "includeSensitive") === undefined
              ? {}
              : { includeSensitive: optionalBoolean(body, "includeSensitive") }),
            ...(optionalStringArray(body, "excludeRecordIds") === undefined
              ? {}
              : { excludeRecordIds: optionalStringArray(body, "excludeRecordIds") }),
          })
          sendJson(response, 200, result)
          return
        }

        if (request.method === "POST" && path === "/v1/assemble/butler") {
          let limits:
            | { maxChars?: number; maxRecords?: number; sessionSnippets?: number }
            | undefined
          const rawLimits = body["limits"]
          if (rawLimits !== undefined) {
            if (typeof rawLimits !== "object" || rawLimits === null || Array.isArray(rawLimits)) {
              throw new HttpError(400, "limits must be an object")
            }
            const rec = rawLimits as Record<string, unknown>
            const numberField = (key: string): number | undefined => {
              const value = rec[key]
              if (value === undefined) return undefined
              if (typeof value !== "number" || !Number.isFinite(value)) {
                throw new HttpError(400, `limits.${key} must be a number`)
              }
              return value
            }
            const maxChars = numberField("maxChars")
            const maxRecords = numberField("maxRecords")
            const sessionSnippets = numberField("sessionSnippets")
            limits = {
              ...(maxChars === undefined ? {} : { maxChars }),
              ...(maxRecords === undefined ? {} : { maxRecords }),
              ...(sessionSnippets === undefined ? {} : { sessionSnippets }),
            }
          }
          const result = await service.assembleButler({
            ...(optionalString(body, "ownerId") === undefined
              ? {}
              : { ownerId: optionalString(body, "ownerId") }),
            ...(optionalString(body, "projectId") === undefined
              ? {}
              : { projectId: optionalString(body, "projectId") }),
            ...(optionalString(body, "threadId") === undefined
              ? {}
              : { threadId: optionalString(body, "threadId") }),
            ...(optionalString(body, "query") === undefined
              ? {}
              : { query: optionalString(body, "query") }),
            ...(limits === undefined ? {} : { limits }),
          })
          sendJson(response, 200, result)
          return
        }

        if (request.method === "POST" && path === "/v1/recall") {
          const recall: RecallRequest = {
            ...(optionalString(body, "ownerId") === undefined
              ? {}
              : { ownerId: optionalString(body, "ownerId") }),
            ...(optionalString(body, "projectId") === undefined
              ? {}
              : { projectId: optionalString(body, "projectId") }),
            text: optionalString(body, "text") ?? "",
            ...(optionalNumber(body, "limit") === undefined
              ? {}
              : { limit: optionalNumber(body, "limit") }),
            ...(optionalStringArray(body, "kinds") === undefined
              ? {}
              : { kinds: optionalStringArray(body, "kinds") as RecallRequest["kinds"] }),
            ...(optionalStringArray(body, "tags") === undefined
              ? {}
              : { tags: optionalStringArray(body, "tags") }),
            ...(optionalNumber(body, "minConfidence") === undefined
              ? {}
              : { minConfidence: optionalNumber(body, "minConfidence") }),
            ...(optionalBoolean(body, "includeSensitive") === undefined
              ? {}
              : { includeSensitive: optionalBoolean(body, "includeSensitive") }),
            ...(optionalBoolean(body, "includeExpired") === undefined
              ? {}
              : { includeExpired: optionalBoolean(body, "includeExpired") }),
            ...(optionalBoolean(body, "includeCandidates") === undefined
              ? {}
              : { includeCandidates: optionalBoolean(body, "includeCandidates") }),
            ...(optionalString(body, "rankBy") === undefined
              ? {}
              : { rankBy: optionalString(body, "rankBy") as RecallRequest["rankBy"] }),
            ...(optionalBoolean(body, "trackAccess") === undefined
              ? {}
              : { trackAccess: optionalBoolean(body, "trackAccess") }),
          }
          sendJson(response, 200, { hits: await service.recall(recall) })
          return
        }

        if (request.method === "POST" && path === "/v1/remember") {
          const remember: RememberRequest = {
            ...(optionalString(body, "ownerId") === undefined
              ? {}
              : { ownerId: optionalString(body, "ownerId") }),
            ...(optionalString(body, "projectId") === undefined
              ? {}
              : { projectId: optionalString(body, "projectId") }),
            scope: optionalString(body, "scope") as RememberRequest["scope"],
            kind: requiredString(body, "kind") as RememberRequest["kind"],
            title: requiredString(body, "title"),
            text: requiredString(body, "text"),
            ...(optionalObject<MemoryFacts>(body, "facts") === undefined
              ? {}
              : { facts: optionalObject<MemoryFacts>(body, "facts") }),
            ...(optionalStringArray(body, "tags") === undefined
              ? {}
              : { tags: optionalStringArray(body, "tags") }),
            ...(optionalStringArray(body, "supersedes") === undefined
              ? {}
              : { supersedes: optionalStringArray(body, "supersedes") }),
            ...(optionalNumber(body, "confidence") === undefined
              ? {}
              : { confidence: optionalNumber(body, "confidence") }),
            ...(optionalString(body, "sensitivity") === undefined
              ? {}
              : { sensitivity: optionalString(body, "sensitivity") as RememberRequest["sensitivity"] }),
            ...(optionalString(body, "client") === undefined
              ? {}
              : { client: optionalString(body, "client") }),
            ...(optionalString(body, "validFrom") === undefined
              ? {}
              : { validFrom: optionalString(body, "validFrom") }),
            ...(optionalString(body, "validTo") === undefined
              ? {}
              : { validTo: optionalString(body, "validTo") }),
          }
          sendJson(response, 200, { record: await service.remember(remember) })
          return
        }

        if (request.method === "POST" && path === "/v1/feedback") {
          const events = body["events"]
          let write: FeedbackWriteRequest | FeedbackWriteRequest[]
          if (events === undefined) {
            write = readFeedbackEvent(body, ownerId)
          } else if (!Array.isArray(events)) {
            throw new HttpError(400, "events must be an array")
          } else {
            write = events.map((item, index) => {
              if (typeof item !== "object" || item === null || Array.isArray(item)) {
                throw new HttpError(400, `events[${index}] must be an object`)
              }
              return readFeedbackEvent(item as Record<string, unknown>, ownerId)
            })
          }
          sendJson(response, 200, await service.recordFeedback(write))
          return
        }

        if (request.method === "POST" && path === "/v1/tasks/report") {
          const status = requiredString(body, "status")
          if (status !== "completed" && status !== "failed" && status !== "partial") {
            throw new HttpError(400, "status must be completed, failed, or partial")
          }
          const result = await service.reportTask({
            ...(optionalString(body, "ownerId") === undefined
              ? {}
              : { ownerId: optionalString(body, "ownerId") }),
            ...(optionalString(body, "projectId") === undefined
              ? {}
              : { projectId: optionalString(body, "projectId") }),
            ...(optionalObject<ProjectLocator>(body, "project") === undefined
              ? {}
              : { project: optionalObject<ProjectLocator>(body, "project") }),
            taskId: requiredString(body, "taskId"),
            goal: requiredString(body, "goal"),
            summary: requiredString(body, "summary"),
            status,
            ...(optionalStringArray(body, "changedFiles") === undefined
              ? {}
              : { changedFiles: optionalStringArray(body, "changedFiles") }),
            ...(optionalObject<TaskTests>(body, "tests") === undefined
              ? {}
              : { tests: optionalObject<TaskTests>(body, "tests") }),
            ...(optionalObjectArray<MemoryItemInput>(body, "items") === undefined
              ? {}
              : { items: optionalObjectArray<MemoryItemInput>(body, "items") }),
            ...(optionalString(body, "client") === undefined
              ? {}
              : { client: optionalString(body, "client") }),
            ...(optionalString(body, "occurredAt") === undefined
              ? {}
              : { occurredAt: optionalString(body, "occurredAt") }),
          })
          sendJson(response, 200, result)
          return
        }

        if (request.method === "POST" && path === "/v1/sessions/report") {
          const result = await service.reportSession({
            ...(optionalString(body, "ownerId") === undefined
              ? {}
              : { ownerId: optionalString(body, "ownerId") }),
            sessionId: requiredString(body, "sessionId"),
            summary: optionalString(body, "summary") ?? "",
            ...(optionalObject<SessionProfileInput>(body, "profile") === undefined
              ? {}
              : { profile: optionalObject<SessionProfileInput>(body, "profile") }),
            ...(optionalObjectArray<SessionFactInput>(body, "facts") === undefined
              ? {}
              : { facts: optionalObjectArray<SessionFactInput>(body, "facts") }),
            ...(optionalString(body, "client") === undefined
              ? {}
              : { client: optionalString(body, "client") }),
            ...(optionalString(body, "occurredAt") === undefined
              ? {}
              : { occurredAt: optionalString(body, "occurredAt") }),
          })
          sendJson(response, 200, result)
          return
        }

        if (request.method === "POST" && path === "/v1/expire") {
          const requestedOwner = optionalString(body, "ownerId")
          const resolvedOwner = requestedOwner ?? ownerId
          const projectId = optionalString(body, "projectId")
          const ttlDays = optionalNumber(body, "ttlDays")
          const now = optionalString(body, "now")
          const expired = await service.markExpired({
            ...(resolvedOwner === undefined ? {} : { ownerId: resolvedOwner }),
            ...(projectId === undefined ? {} : { projectId }),
            ...(ttlDays === undefined ? {} : { ttlDays }),
            ...(now === undefined ? {} : { now }),
          })
          sendJson(response, 200, { expired })
          return
        }

        if (request.method === "POST" && path === "/v1/restore") {
          const requestedOwner = optionalString(body, "ownerId")
          const resolvedOwner = requestedOwner ?? ownerId
          const projectId = optionalString(body, "projectId")
          const ids = optionalStringArray(body, "ids")
          if (ids === undefined) throw new HttpError(400, "ids is required")
          const restored = await service.restore({
            ...(resolvedOwner === undefined ? {} : { ownerId: resolvedOwner }),
            ...(projectId === undefined ? {} : { projectId }),
            ids,
          })
          sendJson(response, 200, { restored })
          return
        }

        if (request.method === "POST" && path === "/v1/revise") {
          const requestedOwner = optionalString(body, "ownerId")
          const resolvedOwner = requestedOwner ?? ownerId
          const projectId = optionalString(body, "projectId")
          const id = requiredString(body, "id")
          const patch = optionalObject<Partial<MemoryRecord>>(body, "patch")
          if (patch === undefined) throw new HttpError(400, "patch is required")
          const record = await service.revise({
            ...(resolvedOwner === undefined ? {} : { ownerId: resolvedOwner }),
            ...(projectId === undefined ? {} : { projectId }),
            id,
            patch,
          })
          sendJson(response, 200, { record })
          return
        }

        if (request.method === "POST" && path === "/v1/compact") {
          const requestedOwner = optionalString(body, "ownerId")
          const resolvedOwner = requestedOwner ?? ownerId
          const projectId = optionalString(body, "projectId")
          const maxChars = optionalNumber(body, "maxChars")
          const apply = optionalBoolean(body, "apply")
          const result = await service.compact({
            ...(resolvedOwner === undefined ? {} : { ownerId: resolvedOwner }),
            ...(projectId === undefined ? {} : { projectId }),
            ...(maxChars === undefined ? {} : { maxChars }),
            ...(apply === undefined ? {} : { apply }),
          })
          sendJson(response, 200, result)
          return
        }

        if (request.method === "POST" && path === "/v1/forget") {
          if (optionalBoolean(body, "confirm") !== true) {
            throw new HttpError(400, "confirm must be true")
          }

          const id = optionalString(body, "id")
          const source = optionalString(body, "source")
          const ownerId = optionalString(body, "ownerId")
          const projectId = optionalString(body, "projectId")
          if (id !== undefined && source !== undefined) {
            throw new HttpError(400, "id and source are mutually exclusive")
          }
          if (
            (id !== undefined || source !== undefined) &&
            (ownerId !== undefined || projectId !== undefined)
          ) {
            throw new HttpError(
              400,
              "id/source and ownerId/projectId are mutually exclusive",
            )
          }

          let deleted: number
          if (id !== undefined) {
            deleted = await service.forgetRecord(id)
          } else if (source !== undefined) {
            deleted = await service.forgetBySource(source)
          } else {
            deleted = await service.forget({
              ...(ownerId === undefined ? {} : { ownerId }),
              ...(projectId === undefined ? {} : { projectId }),
            })
          }
          sendJson(response, 200, { deleted })
          return
        }

        if (
          path === "/v1/context" ||
          path === "/v1/assemble/butler" ||
          path === "/v1/recall" ||
          path === "/v1/remember" ||
          path === "/v1/tasks/report" ||
          path === "/v1/sessions/report" ||
          path === "/v1/feedback" ||
          path === "/v1/feedback/stats" ||
          path === "/v1/ranking-profile" ||
          path === "/v1/forget" ||
          path === "/v1/forgotten" ||
          path === "/v1/expire" ||
          path === "/v1/restore" ||
          path === "/v1/history" ||
          path === "/v1/revise" ||
          path === "/v1/compact" ||
          path === "/v1/export" ||
          path === "/v1/import" ||
          path === "/v1/audit/run" ||
          path === "/v1/projects/resolve"
        ) {
          sendJson(response, 405, { error: "method not allowed" })
          return
        }

        sendJson(response, 404, { error: "not found" })
      } catch (error) {
        const status = statusFor(error)
        if (status >= 500) console.error("[agent-rag]", error)
        sendJson(response, status, { error: errorMessage(error, status) })
      }
    })()
  })
}
