import type {
  ForgottenFact,
  ForgottenSummary,
  MemoryFeedbackAction,
  MemoryFeedbackSurface,
  MemoryHit,
  MemoryRecord,
  MemoryStatsOptions,
  MemoryStoreStats,
  ProjectIdentity,
  ProjectLocator,
  RankingProfile,
} from "@agent-rag/core"
import type {
  MemoryInjectionRequest,
  MemoryInjectionResult,
  RecallRequest,
  RememberRequest,
  ReportResult,
  SessionReportInput,
  TaskReportInput,
} from "./injection.ts"

export interface AgentRagHttpClientOptions {
  /** Base URL, e.g. http://127.0.0.1:8787 */
  readonly baseUrl: string
  readonly token?: string
  /** Default owner for all calls; can be overridden per request. */
  readonly ownerId?: string
  /** Assistant name attached to writes, e.g. "dsh-wfxm". */
  readonly client?: string
  readonly fetch?: typeof fetch
  readonly timeoutMs?: number
}

export class AgentRagHttpClientError extends Error {
  readonly status: number
  readonly body: unknown

  constructor(status: number, body: unknown) {
    const message =
      typeof body === "object" && body !== null && "error" in body
        ? String((body as { error: unknown }).error)
        : `agent-rag request failed with status ${status}`
    super(message)
    this.name = "AgentRagHttpClientError"
    this.status = status
    this.body = body
  }
}

export interface AgentRagHealth {
  readonly ok: boolean
  readonly name: string
  readonly version: string
  /** Present only when the server has no token configured or the request is authenticated. */
  readonly total?: number
}

/** Three mutually exclusive forget targets: one id, one source, or a scope. */
export interface AgentRagHttpForgetRequest {
  readonly ownerId?: string
  readonly projectId?: string
  readonly id?: string
  readonly source?: string
}

export interface AgentRagHttpListForgottenRequest {
  readonly ownerId?: string
  readonly projectId?: string
  readonly limit?: number
}

export interface AgentRagHttpExpireRequest {
  readonly ownerId?: string
  readonly projectId?: string
  readonly ttlDays?: number
  readonly now?: string
}

export interface AgentRagHttpRestoreRequest {
  readonly ownerId?: string
  readonly projectId?: string
  readonly ids: readonly string[]
}

export interface AgentRagHttpHistoryRequest {
  readonly ownerId?: string
  readonly projectId?: string
  readonly id: string
}

export interface AgentRagHttpReviseRequest extends AgentRagHttpHistoryRequest {
  readonly patch: Partial<MemoryRecord>
}

type OwnerScoped<T> = Omit<T, "ownerId"> & { readonly ownerId?: string }

/** One recall/injection feedback event sent to `POST /v1/feedback`. */
export interface FeedbackReportRequest {
  readonly ownerId?: string
  readonly projectId?: string
  readonly recordId: string
  readonly surface: MemoryFeedbackSurface
  readonly action: MemoryFeedbackAction
  readonly query?: string
  readonly reason?: string
  readonly client?: string
  readonly occurredAt?: string
  readonly id?: string
}

/**
 * HTTP client for a shared agent-rag server.
 *
 * Use this when multiple assistants should read and write the same memory
 * service instead of embedding their own store.
 */
export class AgentRagHttpClient {
  private readonly baseUrl: string
  private readonly token?: string
  private readonly defaultOwnerId?: string
  private readonly clientName?: string
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number

  constructor(options: AgentRagHttpClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "")
    this.token = options.token
    this.defaultOwnerId = options.ownerId
    this.clientName = options.client
    this.fetchImpl = options.fetch ?? fetch
    this.timeoutMs = options.timeoutMs ?? 15_000
  }

  async health(): Promise<AgentRagHealth> {
    return this.call<AgentRagHealth>("GET", "/health")
  }

  async inject(
    request: OwnerScoped<MemoryInjectionRequest>,
  ): Promise<MemoryInjectionResult> {
    return this.call<MemoryInjectionResult>("POST", "/v1/context", this.withOwner(request))
  }

  async recall(request: RecallRequest): Promise<readonly MemoryHit[]> {
    const result = await this.call<{ hits: readonly MemoryHit[] }>(
      "POST",
      "/v1/recall",
      this.withOwner(request),
    )
    return result.hits
  }

  async rankingProfile(request: { readonly now?: string } = {}): Promise<RankingProfile> {
    const query = request.now === undefined ? "" : `?now=${encodeURIComponent(request.now)}`
    return this.call<RankingProfile>("GET", `/v1/ranking-profile${query}`)
  }

  async remember(request: RememberRequest): Promise<MemoryRecord> {
    const body = {
      ...this.withOwner(request),
      ...(request.client === undefined && this.clientName !== undefined
        ? { client: this.clientName }
        : {}),
    }
    const result = await this.call<{ record: MemoryRecord }>("POST", "/v1/remember", body)
    return result.record
  }

  async reportTask(request: OwnerScoped<TaskReportInput>): Promise<ReportResult> {
    return this.call<ReportResult>("POST", "/v1/tasks/report", this.withWriteDefaults(request))
  }

  async reportSession(request: OwnerScoped<SessionReportInput>): Promise<ReportResult> {
    return this.call<ReportResult>("POST", "/v1/sessions/report", this.withWriteDefaults(request))
  }

  async resolveProject(locator: ProjectLocator): Promise<ProjectIdentity> {
    const result = await this.call<{ project: ProjectIdentity }>(
      "POST",
      "/v1/projects/resolve",
      locator,
    )
    return result.project
  }

  async listProjects(): Promise<readonly ProjectIdentity[]> {
    const result = await this.call<{ projects: readonly ProjectIdentity[] }>(
      "GET",
      "/v1/projects",
    )
    return result.projects
  }

  async recordFeedback(
    request: OwnerScoped<FeedbackReportRequest>,
  ): Promise<{ readonly accepted: number; readonly duplicates: number }> {
    return this.call<{ accepted: number; duplicates: number }>(
      "POST",
      "/v1/feedback",
      this.withWriteDefaults(request),
    )
  }

  async stats(options: MemoryStatsOptions = {}): Promise<MemoryStoreStats> {
    const params = new URLSearchParams()
    if (options.byKind === true) params.set("byKind", "1")
    if (options.bySource === true) params.set("bySource", "1")
    const query = params.toString()
    return this.call<MemoryStoreStats>(
      "GET",
      query === "" ? "/v1/stats" : `/v1/stats?${query}`,
    )
  }

  async forget(request: AgentRagHttpForgetRequest = {}): Promise<number> {
    // Id/source deletion is global, so it does not require an owner. Scope
    // deletion keeps resolving ownerId from the constructor default.
    const targeted = request.id !== undefined || request.source !== undefined
    if (
      targeted &&
      (request.ownerId !== undefined || request.projectId !== undefined)
    ) {
      throw new Error("id/source and ownerId/projectId are mutually exclusive")
    }
    const body = targeted
      ? { ...request, confirm: true }
      : { ...this.withOwner(request), confirm: true }
    const result = await this.call<{ deleted: number }>("POST", "/v1/forget", body)
    return result.deleted
  }

  async listForgotten(
    request: AgentRagHttpListForgottenRequest = {},
  ): Promise<readonly ForgottenSummary[]> {
    const ownerId = request.ownerId ?? this.defaultOwnerId
    if (!ownerId) throw new Error("ownerId is required (pass it per call or in the constructor)")
    const params = new URLSearchParams({ ownerId })
    if (request.projectId !== undefined) params.set("projectId", request.projectId)
    if (request.limit !== undefined) params.set("limit", String(request.limit))
    const result = await this.call<{ forgotten: readonly ForgottenSummary[] }>(
      "GET",
      `/v1/forgotten?${params.toString()}`,
    )
    return result.forgotten
  }

  async markExpired(
    request: AgentRagHttpExpireRequest = {},
  ): Promise<readonly ForgottenFact[]> {
    const result = await this.call<{ expired: readonly ForgottenFact[] }>(
      "POST",
      "/v1/expire",
      this.withOwner(request),
    )
    return result.expired
  }

  async restore(request: AgentRagHttpRestoreRequest): Promise<readonly string[]> {
    const result = await this.call<{ restored: readonly string[] }>(
      "POST",
      "/v1/restore",
      this.withOwner(request),
    )
    return result.restored
  }

  async history(request: AgentRagHttpHistoryRequest): Promise<readonly MemoryRecord[]> {
    const ownerId = request.ownerId ?? this.defaultOwnerId
    if (!ownerId) throw new Error("ownerId is required (pass it per call or in the constructor)")
    const params = new URLSearchParams({ ownerId, id: request.id })
    if (request.projectId !== undefined) params.set("projectId", request.projectId)
    const result = await this.call<{ history: readonly MemoryRecord[] }>(
      "GET",
      `/v1/history?${params.toString()}`,
    )
    return result.history
  }

  async revise(request: AgentRagHttpReviseRequest): Promise<MemoryRecord> {
    const result = await this.call<{ record: MemoryRecord }>(
      "POST",
      "/v1/revise",
      this.withOwner(request),
    )
    return result.record
  }

  private withOwner<T extends { readonly ownerId?: string }>(
    request: T,
  ): Omit<T, "ownerId"> & { ownerId: string } {
    const ownerId = request.ownerId ?? this.defaultOwnerId
    if (!ownerId) throw new Error("ownerId is required (pass it per call or in the constructor)")
    return { ...request, ownerId }
  }

  private withWriteDefaults<T extends { readonly ownerId?: string; readonly client?: string }>(
    request: T,
  ): { ownerId: string; client?: string } & T {
    const ownerId = request.ownerId ?? this.defaultOwnerId
    if (!ownerId) throw new Error("ownerId is required (pass it per call or in the constructor)")
    const client = request.client ?? this.clientName
    return {
      ...request,
      ownerId,
      ...(client === undefined ? {} : { client }),
    } as { ownerId: string; client?: string } & T
  }

  private async call<T>(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<T> {
    const headers: Record<string, string> = { accept: "application/json" }
    if (body !== undefined) headers["content-type"] = "application/json"
    if (this.token) headers["authorization"] = `Bearer ${this.token}`

    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(this.timeoutMs),
    })

    const text = await response.text()
    let payload: unknown
    if (text) {
      try {
        payload = JSON.parse(text)
      } catch {
        payload = text
      }
    }
    if (!response.ok) throw new AgentRagHttpClientError(response.status, payload)
    return payload as T
  }
}
