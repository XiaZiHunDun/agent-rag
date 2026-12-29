import { createHash, randomUUID } from "node:crypto"
import {
  AgentRagClient,
  type MemoryInjectionRequest,
  type MemoryInjectionResult,
  type RecallRequest,
  type RememberRequest,
  type ReportResult,
  type SessionReportInput,
  type TaskReportInput,
} from "@agent-rag/client"
import {
  compactFacts,
  createMemoryFeedback,
  createMemoryRecord,
  activeSlotKey,
  findActiveSlotConflicts,
  buildRankingProfile,
  DEFAULT_CONTEXT_MAX_CHARS,
  FeedbackValidationError,
  InMemoryProjectionCheckpointStore,
  MAX_FEEDBACK_LIMIT,
  MAX_MEMORY_LIMIT,
  MEMORY_KINDS,
  MIN_CONTEXT_MAX_CHARS,
  normalizeTags,
  recordMatchesScope,
  scopeKey,
  stableMemoryId,
  TagValidationError,
  validateMemoryRecord,
  type CompactFact,
  type FeedbackQuery,
  type FeedbackStatsQuery,
  type ForgottenFact,
  type ForgottenSummary,
  type MemoryFeedback,
  type MemoryFeedbackAction,
  type MemoryFeedbackStats,
  type MemoryFeedbackSurface,
  type MemoryHit,
  type MemoryKind,
  type MemoryRecord,
  type MemoryScope,
  type MemoryScopeRef,
  type MemoryStatsOptions,
  type MemoryStoreStats,
  type ProjectIdentity,
  type ProjectLocator,
  type ProjectRegistry,
  type ProjectionEvent,
  type RankingProfile,
  type TextMemoryStore,
} from "@agent-rag/core"
import {
  ButlerSessionProjector,
  FactCompactionProjector,
  TaskResultProjector,
} from "@agent-rag/projectors"
import { enrichProjectLocator } from "./project-discovery.ts"
import {
  importMemoryJsonl as importJsonlIntoStore,
  serializeMemoryJsonl,
  type MemoryImportResult,
} from "./memory-jsonl.ts"

export interface AgentRagServiceOptions {
  readonly store: TextMemoryStore
  readonly registry: ProjectRegistry
  /** Owner used when a request does not pass ownerId. */
  readonly defaultOwnerId?: string
  /** Assistant name recorded on writes; defaults to "api". */
  readonly defaultClient?: string
  /** Project used when a report does not pass projectId/project. */
  readonly defaultProjectId?: string
  /**
   * Directories that may be searched for `.git`. When omitted (or empty),
   * local `.git` discovery is disabled entirely: a path-only locator still
   * resolves through its path alias, but no `remoteUrl` is inferred.
   */
  readonly projectRoots?: readonly string[]
  readonly clock?: () => string
}

export interface TaskReportRequest extends TaskReportInput {
  readonly ownerId?: string
}

export interface SessionReportRequest extends SessionReportInput {
  readonly ownerId?: string
}

export interface ServiceInjectionRequest extends Omit<MemoryInjectionRequest, "ownerId"> {
  readonly ownerId?: string
}

export interface ButlerAssembleLimits {
  readonly maxChars?: number
  readonly maxRecords?: number
  /** Reserved for hosts that append session snippets locally; agent-rag does not own session turns. */
  readonly sessionSnippets?: number
}

export interface ButlerAssembleRequest {
  readonly ownerId?: string
  readonly projectId?: string
  readonly threadId?: string
  readonly query?: string
  readonly limits?: ButlerAssembleLimits
}

export interface ButlerAssembleSlice {
  readonly recordId: string
  readonly kind: MemoryKind
  readonly scope: MemoryRecord["scope"]
  readonly title: string
  readonly text: string
  readonly source: MemoryRecord["source"]
  readonly updatedAt: string
}

export interface ButlerAssembleResult {
  readonly slices: readonly ButlerAssembleSlice[]
  readonly degraded: false
  readonly usedChars: number
  readonly truncated: boolean
}

export type AuditCheck = "conflict" | "expired" | "no-source" | "orphan" | "stale"

export interface AuditFinding {
  readonly check: AuditCheck
  readonly recordId: string
  readonly kind: MemoryKind
  readonly scope: MemoryRecord["scope"]
  readonly title: string
  readonly detail: string
}

export interface AuditRunRequest {
  readonly ownerId?: string
  readonly expiredDays?: number
  readonly now?: string
  readonly limit?: number
}

export interface AuditRunResult {
  readonly checkedAt: string
  readonly scanned: number
  readonly status: "ok" | "warn"
  readonly counts: Readonly<Record<AuditCheck, number>>
  readonly findings: readonly AuditFinding[]
  readonly probeUnavailable: number
}

export interface ForgetRequest {
  readonly ownerId?: string
  readonly projectId?: string
}

export interface ListForgottenRequest {
  readonly ownerId?: string
  readonly projectId?: string
  readonly limit?: number
}

export interface RestoreRequest {
  readonly ownerId?: string
  readonly projectId?: string
  readonly ids: readonly string[]
}

export interface ExpireRequest {
  readonly ownerId?: string
  readonly projectId?: string
  readonly ttlDays?: number
  readonly now?: string
}

export type MarkExpiredRequest = ExpireRequest

export interface CompactRequest {
  readonly ownerId?: string
  readonly projectId?: string
  readonly maxChars?: number
  /** Persist superseded status for source records whose facts were all dropped. */
  readonly apply?: boolean
}

export interface CompactResult {
  readonly summary: string
  readonly total: number
  readonly kept: number
  readonly dropped: number
  readonly applied: boolean
  readonly supersededIds: readonly string[]
}

export interface HistoryRequest {
  readonly ownerId?: string
  readonly projectId?: string
  readonly id: string
}

export interface ReviseRequest extends HistoryRequest {
  readonly patch: Partial<MemoryRecord>
}

/** One recall/injection feedback event (docs/architecture.md §9). */
export interface FeedbackWriteRequest {
  readonly ownerId?: string
  readonly projectId?: string
  readonly recordId: string
  readonly surface: MemoryFeedbackSurface
  readonly action: MemoryFeedbackAction
  readonly query?: string
  readonly reason?: string
  readonly client?: string
  readonly occurredAt?: string
  /** Idempotency key; when omitted it is derived from the event fields. */
  readonly id?: string
}

export interface FeedbackListRequest {
  readonly ownerId?: string
  readonly projectId?: string
  readonly recordId?: string
  readonly surface?: MemoryFeedbackSurface
  readonly action?: MemoryFeedbackAction
  readonly since?: string
  readonly until?: string
  readonly limit?: number
}

export interface FeedbackStatsRequest {
  readonly ownerId?: string
  readonly projectId?: string
  readonly since?: string
  readonly until?: string
}

const MAX_FEEDBACK_BATCH = 100

/** Request-level validation failure; transports map it to HTTP 400. */
export class AgentRagRequestError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "AgentRagRequestError"
  }
}

const VALID_RECALL_KINDS: ReadonlySet<string> = new Set(MEMORY_KINDS)
const VALID_SENSITIVITIES: ReadonlySet<string> = new Set(["normal", "private", "secret"])
const REVISION_PATCH_FIELDS: ReadonlySet<string> = new Set([
  "kind",
  "title",
  "text",
  "facts",
  "tags",
  "source",
  "confidence",
  "sensitivity",
  "validFrom",
  "validTo",
])

/** Task report items may only use the kinds exposed by the MCP schema. */
const TASK_ITEM_KINDS = [
  "decision",
  "convention",
  "recipe",
  "issue",
  "note",
  "task_summary",
] as const
const VALID_TASK_ITEM_KINDS: ReadonlySet<string> = new Set(TASK_ITEM_KINDS)

/**
 * Reject malformed task items before projection.
 *
 * Without this, the projector silently dropped items with a missing text and
 * still wrote the task summary, while unknown kinds surfaced as a 200 report
 * with an issue instead of a request error.
 */
function validateTaskReportItems(items: unknown): void {
  if (items === undefined) return
  if (!Array.isArray(items)) {
    throw new AgentRagRequestError("items must be an array")
  }
  for (const [index, item] of items.entries()) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new AgentRagRequestError(`items[${index}] must be an object`)
    }
    const fields = item as Record<string, unknown>
    if (
      typeof fields["kind"] !== "string" ||
      !VALID_TASK_ITEM_KINDS.has(fields["kind"])
    ) {
      throw new AgentRagRequestError(
        `items[${index}].kind must be one of ${TASK_ITEM_KINDS.join("|")}`,
      )
    }
    for (const field of ["title", "text"] as const) {
      const value = fields[field]
      if (typeof value !== "string" || value.trim().length === 0) {
        throw new AgentRagRequestError(
          `items[${index}].${field} must be a non-empty string`,
        )
      }
    }
  }
}

function requireRequestObject(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new AgentRagRequestError(`${label} must be an object`)
  }
  return value as Record<string, unknown>
}

function validateOccurredAt(value: string | undefined): void {
  if (value === undefined) return
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
    throw new AgentRagRequestError("occurredAt must be an ISO date")
  }
}

function validateStringList(value: unknown, label: string): void {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new AgentRagRequestError(`${label} must be an array of strings`)
  }
}

/** Reject malformed task reports before projection writes a partial record. */
function validateTaskReportRequest(request: TaskReportRequest): void {
  validateTaskReportItems(request.items)
  if (request.tests !== undefined) {
    const tests = requireRequestObject(request.tests, "tests")
    const command = tests["command"]
    if (typeof command !== "string" || command.trim().length === 0) {
      throw new AgentRagRequestError("tests.command must be a non-empty string")
    }
    if (typeof tests["passed"] !== "boolean") {
      throw new AgentRagRequestError("tests.passed must be a boolean")
    }
    if (tests["summary"] !== undefined && typeof tests["summary"] !== "string") {
      throw new AgentRagRequestError("tests.summary must be a string")
    }
  }
  validateOccurredAt(request.occurredAt)
}

function validateSessionProfile(profile: unknown): void {
  const fields = requireRequestObject(profile, "profile")
  for (const key of ["displayName", "communicationStyle"] as const) {
    if (fields[key] !== undefined && typeof fields[key] !== "string") {
      throw new AgentRagRequestError(`profile.${key} must be a string`)
    }
  }
  for (const key of ["preferences", "commitments"] as const) {
    if (fields[key] !== undefined) validateStringList(fields[key], `profile.${key}`)
  }
  if (fields["relationships"] !== undefined) {
    if (!Array.isArray(fields["relationships"])) {
      throw new AgentRagRequestError("profile.relationships must be an array")
    }
    for (const [index, item] of fields["relationships"].entries()) {
      const relationship = requireRequestObject(item, `profile.relationships[${index}]`)
      for (const key of ["name", "relation"] as const) {
        const value = relationship[key]
        if (typeof value !== "string" || value.trim().length === 0) {
          throw new AgentRagRequestError(
            `profile.relationships[${index}].${key} must be a non-empty string`,
          )
        }
      }
      if (relationship["notes"] !== undefined && typeof relationship["notes"] !== "string") {
        throw new AgentRagRequestError(
          `profile.relationships[${index}].notes must be a string`,
        )
      }
    }
  }
}

function validateSessionFacts(facts: unknown): void {
  if (!Array.isArray(facts)) throw new AgentRagRequestError("facts must be an array")
  for (const [index, fact] of facts.entries()) {
    const fields = requireRequestObject(fact, `facts[${index}]`)
    for (const key of ["title", "text"] as const) {
      const value = fields[key]
      if (typeof value !== "string" || value.trim().length === 0) {
        throw new AgentRagRequestError(`facts[${index}].${key} must be a non-empty string`)
      }
    }
    if (
      fields["kind"] !== undefined &&
      (typeof fields["kind"] !== "string" || !VALID_RECALL_KINDS.has(fields["kind"]))
    ) {
      throw new AgentRagRequestError(`facts[${index}].kind is invalid`)
    }
    if (fields["confidence"] !== undefined) {
      const value = fields["confidence"]
      if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        value < 0 ||
        value > 1
      ) {
        throw new AgentRagRequestError(
          `facts[${index}].confidence must be a number between 0 and 1`,
        )
      }
    }
    if (
      fields["sensitivity"] !== undefined &&
      (typeof fields["sensitivity"] !== "string" ||
        !VALID_SENSITIVITIES.has(fields["sensitivity"]))
    ) {
      throw new AgentRagRequestError(`facts[${index}].sensitivity is invalid`)
    }
    if (fields["tags"] !== undefined) {
      validateStringList(fields["tags"], `facts[${index}].tags`)
    }
    if (
      fields["status"] !== undefined &&
      fields["status"] !== "candidate" &&
      fields["status"] !== "confirmed"
    ) {
      throw new AgentRagRequestError(`facts[${index}].status must be candidate or confirmed`)
    }
  }
}

/** Reject malformed session reports instead of silently dropping facts. */
function validateSessionReportRequest(request: SessionReportRequest): void {
  validateOccurredAt(request.occurredAt)
  if (request.profile !== undefined) validateSessionProfile(request.profile)
  if (request.facts !== undefined) validateSessionFacts(request.facts)
}

type SessionProfile = NonNullable<SessionReportInput["profile"]>

function splitFactList(value: unknown): string[] | undefined {
  if (typeof value !== "string") return undefined
  const items = value
    .split("; ")
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
  return items.length > 0 ? items : undefined
}

function parseRelationshipFacts(value: unknown): SessionProfile["relationships"] {
  const entries = splitFactList(value)
  if (entries === undefined) return undefined
  const relationships = entries.flatMap((entry) => {
    const separator = entry.indexOf(":")
    if (separator <= 0) return []
    const name = entry.slice(0, separator).trim()
    const relation = entry.slice(separator + 1).trim()
    if (name.length === 0 || relation.length === 0) return []
    return [{ name, relation }]
  })
  return relationships.length > 0 ? relationships : undefined
}

/**
 * Carry over profile fields the caller did not send.
 *
 * The profile record is keyed by `user-profile`, so a session report that only
 * contains a summary would otherwise replace the previous display name,
 * preferences, commitments and relationships with an empty profile.
 */
function mergeSessionProfile(
  profile: SessionProfile | undefined,
  facts: MemoryRecord["facts"],
): SessionProfile | undefined {
  const displayName =
    profile?.displayName ??
    (typeof facts?.["displayName"] === "string" ? facts["displayName"] : undefined)
  const communicationStyle =
    profile?.communicationStyle ??
    (typeof facts?.["communicationStyle"] === "string"
      ? facts["communicationStyle"]
      : undefined)
  const preferences = profile?.preferences ?? splitFactList(facts?.["preferences"])
  const commitments = profile?.commitments ?? splitFactList(facts?.["commitments"])
  const relationships =
    profile?.relationships ?? parseRelationshipFacts(facts?.["relationships"])

  if (
    displayName === undefined &&
    communicationStyle === undefined &&
    preferences === undefined &&
    commitments === undefined &&
    relationships === undefined
  ) {
    return undefined
  }
  return {
    ...(displayName === undefined ? {} : { displayName }),
    ...(communicationStyle === undefined ? {} : { communicationStyle }),
    ...(preferences === undefined ? {} : { preferences }),
    ...(commitments === undefined ? {} : { commitments }),
    ...(relationships === undefined ? {} : { relationships }),
  }
}

/** Reject a non-integer or too-small context budget instead of clamping it. */
function validateInjectionRequest(request: ServiceInjectionRequest): void {
  if (request.excludeRecordIds !== undefined) {
    if (
      !Array.isArray(request.excludeRecordIds)
      || request.excludeRecordIds.some((id) => typeof id !== "string")
    ) {
      throw new AgentRagRequestError("excludeRecordIds must be an array of strings")
    }
  }
  if (request.maxChars === undefined) return
  if (
    typeof request.maxChars !== "number" ||
    !Number.isInteger(request.maxChars) ||
    request.maxChars < MIN_CONTEXT_MAX_CHARS
  ) {
    throw new AgentRagRequestError(
      `maxChars must be an integer >= ${MIN_CONTEXT_MAX_CHARS}`,
    )
  }
}

function validateCompactMaxChars(value: unknown): number {
  if (value === undefined) return DEFAULT_CONTEXT_MAX_CHARS
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new AgentRagRequestError("maxChars must be an integer >= 0")
  }
  return value
}

function validateCompactApply(value: unknown): boolean {
  if (value === undefined) return false
  if (typeof value !== "boolean") {
    throw new AgentRagRequestError("apply must be a boolean")
  }
  return value
}

/** Validate write fields that transports may pass through untyped. */
function validateRememberRequest(request: RememberRequest): void {
  if (typeof request.kind !== "string" || !VALID_RECALL_KINDS.has(request.kind)) {
    throw new AgentRagRequestError(
      `invalid kind: ${String(request.kind)} (expected one of ${[...VALID_RECALL_KINDS].join("|")})`,
    )
  }
  if (
    request.sensitivity !== undefined &&
    (typeof request.sensitivity !== "string" ||
      !VALID_SENSITIVITIES.has(request.sensitivity))
  ) {
    throw new AgentRagRequestError(
      `invalid sensitivity: ${String(request.sensitivity)} (expected one of normal|private|secret)`,
    )
  }
  if (request.supersedes !== undefined) {
    if (
      !Array.isArray(request.supersedes) ||
      !request.supersedes.every(
        (id) => typeof id === "string" && id.trim().length > 0,
      )
    ) {
      throw new AgentRagRequestError(
        "supersedes must be an array of non-empty strings",
      )
    }
  }
}

interface NormalizedRecallFilters {
  readonly kinds?: readonly MemoryKind[]
  readonly tags?: readonly string[]
}

/**
 * Normalize request tags through the core helper, translating its validation
 * failure into the request-level error that HTTP surfaces as 400.
 */
function normalizeRequestTags(
  raw: readonly string[] | undefined,
): readonly string[] | undefined {
  try {
    return normalizeTags(raw)
  } catch (error) {
    if (error instanceof TagValidationError) {
      throw new AgentRagRequestError(error.message)
    }
    throw error
  }
}

/**
 * Validate recall filters and normalize the list-valued ones.
 *
 * Every transport (CLI, HTTP, MCP) funnels through this function. `tags` is
 * delegated to the core `normalizeTags` helper, so writes and recalls share
 * one trim/dedupe/reject-empty rule; `kinds` is validated here.
 */
function normalizeRecallFilters(request: RecallRequest): NormalizedRecallFilters {
  if (request.limit !== undefined) {
    if (
      !Number.isInteger(request.limit) ||
      request.limit < 1 ||
      request.limit > MAX_MEMORY_LIMIT
    ) {
      throw new AgentRagRequestError(
        `limit must be an integer between 1 and ${MAX_MEMORY_LIMIT}`,
      )
    }
  }
  if (request.minConfidence !== undefined) {
    if (
      typeof request.minConfidence !== "number" ||
      !Number.isFinite(request.minConfidence) ||
      request.minConfidence < 0 ||
      request.minConfidence > 1
    ) {
      throw new AgentRagRequestError("minConfidence must be a number between 0 and 1")
    }
  }
  if (
    request.rankBy !== undefined &&
    request.rankBy !== "score" &&
    request.rankBy !== "salience" &&
    request.rankBy !== "feedback"
  ) {
    throw new AgentRagRequestError('rankBy must be "score", "salience" or "feedback"')
  }
  if (request.trackAccess !== undefined && typeof request.trackAccess !== "boolean") {
    throw new AgentRagRequestError("trackAccess must be a boolean")
  }

  let kinds: readonly MemoryKind[] | undefined
  if (request.kinds !== undefined) {
    if (!Array.isArray(request.kinds)) {
      throw new AgentRagRequestError("kinds must be an array of memory kinds")
    }
    const seen = new Set<MemoryKind>()
    const normalized: MemoryKind[] = []
    for (const raw of request.kinds) {
      if (typeof raw !== "string") {
        throw new AgentRagRequestError(
          `invalid kind: ${String(raw)} (expected one of ${[...VALID_RECALL_KINDS].join("|")})`,
        )
      }
      const kind = raw.trim()
      if (!VALID_RECALL_KINDS.has(kind)) {
        throw new AgentRagRequestError(
          `invalid kind: ${raw} (expected one of ${[...VALID_RECALL_KINDS].join("|")})`,
        )
      }
      const typed = kind as MemoryKind
      if (!seen.has(typed)) {
        seen.add(typed)
        normalized.push(typed)
      }
    }
    kinds = normalized
  }

  const tags = normalizeRequestTags(request.tags)

  return {
    ...(kinds === undefined ? {} : { kinds }),
    ...(tags === undefined ? {} : { tags }),
  }
}

function taskEventType(status: TaskReportInput["status"]): string {
  if (status === "failed") return "task.failed"
  if (status === "partial") return "task.partial"
  return "task.completed"
}

/**
 * Application service shared by the HTTP and MCP transports.
 *
 * All identity (owner, project, client) resolution happens here so both
 * transports behave identically.
 */
export class AgentRagService {
  readonly client: AgentRagClient
  readonly registry: ProjectRegistry
  private readonly store: TextMemoryStore
  private readonly defaultOwnerId?: string
  private readonly defaultClient: string
  private readonly defaultProjectId?: string
  private readonly projectRoots?: readonly string[]
  private readonly clock: () => string
  /**
   * docs/36 #7: single-writer queue for this serve process. Multiple
   * assistants hit the same HTTP/MCP service concurrently; serializing
   * read-modify-write mutations avoids revision forks, lost imports and
   * interleaved supersede/retire chains.
   */
  private writeQueue: Promise<void> = Promise.resolve()

  private async runWrite<T>(operation: () => Promise<T> | T): Promise<T> {
    const previous = this.writeQueue
    let release!: () => void
    this.writeQueue = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      return await operation()
    } finally {
      release()
    }
  }

  constructor(options: AgentRagServiceOptions) {
    this.store = options.store
    this.registry = options.registry
    this.defaultOwnerId = options.defaultOwnerId
    this.defaultClient = options.defaultClient ?? "api"
    this.defaultProjectId = options.defaultProjectId
    this.projectRoots = options.projectRoots
    this.clock = options.clock ?? (() => new Date().toISOString())
    this.client = new AgentRagClient({
      store: options.store,
      checkpointStore: new InMemoryProjectionCheckpointStore(),
      projectors: [
        new ButlerSessionProjector(),
        new TaskResultProjector(),
        new FactCompactionProjector(),
      ],
    })
  }

  async inject(request: ServiceInjectionRequest): Promise<MemoryInjectionResult> {
    validateInjectionRequest(request)
    const ownerId = this.requireOwner(request.ownerId)
    return this.client.inject({ ...request, ownerId })
  }

  /**
   * Butler short context (docs/36 §10.2): pinned user profile/preferences plus
   * goal-matched user/project slices, capped by maxChars and maxRecords.
   * Session snippets stay on the host (ops.sqlite `session_turns`).
   */
  async assembleButler(request: ButlerAssembleRequest): Promise<ButlerAssembleResult> {
    const maxChars = request.limits?.maxChars ?? 800
    const maxRecords = request.limits?.maxRecords ?? 5
    if (!Number.isInteger(maxChars) || maxChars < MIN_CONTEXT_MAX_CHARS) {
      throw new AgentRagRequestError(
        `limits.maxChars must be an integer >= ${MIN_CONTEXT_MAX_CHARS}`,
      )
    }
    if (!Number.isInteger(maxRecords) || maxRecords < 1 || maxRecords > MAX_MEMORY_LIMIT) {
      throw new AgentRagRequestError(
        `limits.maxRecords must be an integer between 1 and ${MAX_MEMORY_LIMIT}`,
      )
    }
    const ownerId = this.requireOwner(request.ownerId)
    const query = typeof request.query === "string" ? request.query.trim() : ""
    const projectId = typeof request.projectId === "string" && request.projectId.trim() !== ""
      ? request.projectId
      : undefined
    const result = await this.client.inject({
      ownerId,
      ...(projectId === undefined ? {} : { projectId }),
      goal: query,
      maxChars,
      pinnedLimit: Math.min(3, maxRecords),
      userLimit: maxRecords,
      projectLimit: maxRecords,
    })
    const slices: ButlerAssembleSlice[] = result.entries.slice(0, maxRecords).map((entry) => ({
      recordId: entry.id,
      kind: entry.kind,
      scope: entry.scope,
      title: entry.title,
      text: entry.text,
      source: entry.source,
      updatedAt: entry.updatedAt,
    }))
    return {
      slices,
      degraded: false,
      usedChars: result.usedChars,
      truncated: result.truncated || result.entries.length > slices.length,
    }
  }

  /** Derived read-side ranking profile from recall/injection feedback. */
  async rankingProfile(request: { ownerId?: string; now?: string } = {}): Promise<RankingProfile> {
    const ownerId = this.requireOwner(request.ownerId)
    const feedback = await this.store.listFeedback({ ownerId, limit: MAX_FEEDBACK_LIMIT })
    return buildRankingProfile(feedback, request.now === undefined ? {} : { now: request.now })
  }

  async recall(request: RecallRequest): Promise<readonly MemoryHit[]> {
    const filters = normalizeRecallFilters(request)
    const ownerId = this.requireOwner(request.ownerId)
    const scope: MemoryScopeRef = request.projectId
      ? { scope: "project", ownerId, projectId: request.projectId }
      : { scope: "user", ownerId }
    return this.client.recall({
      scope,
      text: request.text,
      ...(request.limit === undefined ? {} : { limit: request.limit }),
      ...(filters.kinds === undefined ? {} : { kinds: filters.kinds }),
      ...(filters.tags === undefined ? {} : { tags: filters.tags }),
      ...(request.minConfidence === undefined ? {} : { minConfidence: request.minConfidence }),
      ...(request.includeSensitive === undefined
        ? {}
        : { includeSensitive: request.includeSensitive }),
      ...(request.includeExpired === undefined ? {} : { includeExpired: request.includeExpired }),
      ...(request.includeCandidates === undefined
        ? {}
        : { includeCandidates: request.includeCandidates }),
      ...(request.rankBy === undefined ? {} : { rankBy: request.rankBy }),
      ...(request.trackAccess === undefined ? {} : { trackAccess: request.trackAccess }),
    })
  }

  async remember(request: RememberRequest): Promise<MemoryRecord> {
    validateRememberRequest(request)
    const tags = normalizeRequestTags(request.tags)
    const ownerId = this.requireOwner(request.ownerId)
    const scope = request.scope ?? (request.projectId ? "project" : "user")
    if (scope === "project" && !request.projectId) {
      throw new AgentRagRequestError("projectId is required for project-scope memory")
    }
    if (scope === "user" && request.projectId) {
      throw new AgentRagRequestError("projectId must be omitted for user-scope memory")
    }
    const client = request.client ?? this.defaultClient
    const record = createMemoryRecord({
      scope,
      ownerId,
      ...(request.projectId === undefined ? {} : { projectId: request.projectId }),
      kind: request.kind,
      title: request.title,
      text: request.text,
      ...(request.facts === undefined ? {} : { facts: request.facts }),
      ...(tags === undefined ? {} : { tags }),
      ...(request.supersedes === undefined ? {} : { supersedes: request.supersedes }),
      source: { kind: "manual", ref: `manual:${client}:${randomUUID()}`, client },
      ...(request.confidence === undefined ? {} : { confidence: request.confidence }),
      ...(request.sensitivity === undefined ? {} : { sensitivity: request.sensitivity }),
      ...(request.validFrom === undefined ? {} : { validFrom: request.validFrom }),
      ...(request.validTo === undefined ? {} : { validTo: request.validTo }),
    })
    return this.runWrite(async () => {
      // docs/36 #7: concurrent assistants may write the same slot with the
      // same content; inside the write queue reuse the existing active record
      // so duplicate retries stay idempotent. Different content is left for
      // O2 multi-active auditing (never silently auto-resolved here).
      if (request.supersedes === undefined) {
        const nowMs = Date.parse(this.clock())
        const existing = (await this.store.listAll()).find((candidate) =>
          candidate.id !== record.id
          && activeSlotKey(candidate) === activeSlotKey(record)
          && (candidate.status === undefined || candidate.status === "confirmed")
          && (candidate.validTo === undefined
            || !Number.isFinite(Date.parse(candidate.validTo))
            || Date.parse(candidate.validTo) > nowMs)
          && candidate.title.trim().toLowerCase() === record.title.trim().toLowerCase()
          && candidate.text.trim() === record.text.trim()
          && JSON.stringify(candidate.facts ?? {}) === JSON.stringify(record.facts ?? {}))
        if (existing !== undefined) return existing
      }
      await this.client.remember(record)
      return record
    })
  }

  async reportTask(request: TaskReportRequest): Promise<ReportResult> {
    validateTaskReportRequest(request)
    const ownerId = this.requireOwner(request.ownerId)
    return this.runWrite(async () => {
      const projectId = await this.resolveProjectId(request)
      const occurredAt = request.occurredAt ?? this.clock()
      const client = request.client ?? this.defaultClient
      const event: ProjectionEvent = {
        id: `${projectId}:${request.taskId}:${occurredAt}`,
        type: taskEventType(request.status),
        occurredAt,
        source: { kind: "task_result", ref: request.taskId, client },
        payload: {
          taskId: request.taskId,
          projectId,
          goal: request.goal,
          summary: request.summary,
          status: request.status,
          ...(request.changedFiles === undefined ? {} : { changedFiles: request.changedFiles }),
          ...(request.tests === undefined ? {} : { tests: request.tests }),
          ...(request.items === undefined ? {} : { items: request.items }),
        },
      }
      const report = await this.client.project("task-result", [event], {
        scope: { scope: "project", ownerId, projectId },
        now: occurredAt,
      })
      return {
        projectId,
        written: report.written,
        recordIds: report.records.map((record) => record.id),
        issues: report.issues,
      }
    })
  }

  async reportSession(request: SessionReportRequest): Promise<ReportResult> {
    validateSessionReportRequest(request)
    const ownerId = this.requireOwner(request.ownerId)
    return this.runWrite(async () => {
      const occurredAt = request.occurredAt ?? this.clock()
      const client = request.client ?? this.defaultClient
      const existingProfile = await this.store.get(
        stableMemoryId({
          scope: "user",
          ownerId,
          kind: "profile",
          source: { kind: "assistant_session", ref: request.sessionId },
          dedupeKey: "user-profile",
        }),
      )
      const profile = mergeSessionProfile(request.profile, existingProfile?.facts)
      const event: ProjectionEvent = {
        id: `assistant-session:${ownerId}:${request.sessionId}:${occurredAt}`,
        type: "assistant.session.summarized",
        occurredAt,
        source: { kind: "assistant_session", ref: request.sessionId, client },
        payload: {
          userId: ownerId,
          sessionId: request.sessionId,
          summary: request.summary,
          ...(profile === undefined ? {} : { profile }),
          ...(request.facts === undefined ? {} : { facts: request.facts }),
        },
      }
      const report = await this.client.project("butler-session", [event], {
        scope: { scope: "user", ownerId },
        now: occurredAt,
      })
      return {
        written: report.written,
        recordIds: report.records.map((record) => record.id),
        issues: report.issues,
      }
    })
  }

  async resolveProject(locator: ProjectLocator): Promise<ProjectIdentity> {
    return this.registry.resolve(
      // No configured roots means an empty allow list: never inspect `.git`.
      // The path alias still resolves the identity, so this is not an error.
      await enrichProjectLocator(locator, this.projectRoots ?? []),
    )
  }

  async listProjects(): Promise<readonly ProjectIdentity[]> {
    return this.registry.list()
  }

  async stats(options?: MemoryStatsOptions): Promise<MemoryStoreStats> {
    return this.client.stats(options)
  }

  /**
   * docs/36 #6: deterministic JSONL export (sorted by the store) including
   * chain fields (`supersedes`/`prevId`/`validTo`/`tags`/`facts`/`checksum`).
   */
  async exportMemoryJsonl(options: {
    readonly ownerId?: string
    readonly scope?: MemoryScope
  } = {}): Promise<{ readonly count: number; readonly checksum: string; readonly jsonl: string }> {
    const all = await this.store.listAll()
    const records = all.filter((record) =>
      (options.ownerId === undefined || record.ownerId === options.ownerId)
      && (options.scope === undefined || record.scope === options.scope))
    const jsonl = serializeMemoryJsonl(records)
    const checksum = createHash("sha256").update(jsonl).digest("hex")
    return { count: records.length, checksum, jsonl }
  }

  /** docs/36 #6: idempotent JSONL import; conflicts reject before any write unless force. */
  async importMemoryJsonl(
    content: string,
    options: { readonly force?: boolean } = {},
  ): Promise<MemoryImportResult> {
    return this.runWrite(async () => {
      try {
        return await importJsonlIntoStore(this.store, content, options)
      } catch (error) {
        if (error instanceof AgentRagRequestError) throw error
        throw new AgentRagRequestError(error instanceof Error ? error.message : String(error))
      }
    })
  }

  /** O2 audit: multiple active records sharing a slot (facts subject+predicate, else kind+title) in one scope (read-only). */
  async auditConflicts(request: {
    readonly ownerId?: string
    readonly limit?: number
  } = {}): Promise<ReturnType<typeof findActiveSlotConflicts>> {
    const ownerId = this.requireOwner(request.ownerId)
    const all = await this.store.listAll()
    return findActiveSlotConflicts(all, {
      ownerId,
      maxGroups: request.limit ?? 20,
    })
  }

  /**
   * O2 five-class audit over active records in the caller's owner scope
   * (docs/36 §10.2, stage 3): conflict / expired / no-source / orphan / stale.
   * Read-only; never mutates or supersedes records.
   */
  async auditRun(request: AuditRunRequest = {}): Promise<AuditRunResult> {
    const ownerId = this.requireOwner(request.ownerId)
    const nowMs = request.now === undefined ? Date.now() : Date.parse(request.now)
    if (!Number.isFinite(nowMs)) {
      throw new AgentRagRequestError("now must be an ISO date")
    }
    const expiredDays = request.expiredDays ?? 90
    if (!Number.isFinite(expiredDays) || expiredDays < 0) {
      throw new AgentRagRequestError("expiredDays must be a non-negative number")
    }
    const limit = request.limit ?? 50
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new AgentRagRequestError("limit must be an integer between 1 and 200")
    }
    const nowIso = new Date(nowMs).toISOString()
    const all = await this.store.listAll()
    const ownerRecords = all.filter((record) => record.ownerId === ownerId)
    const active = ownerRecords.filter(
      (record) => record.status === undefined || record.status === "confirmed",
    )
    const findings: AuditFinding[] = []
    const counts: Record<AuditCheck, number> = {
      conflict: 0,
      expired: 0,
      "no-source": 0,
      orphan: 0,
      stale: 0,
    }
    const push = (check: AuditCheck, record: MemoryRecord, detail: string): void => {
      if (counts[check] >= limit) return
      counts[check] += 1
      findings.push({
        check,
        recordId: record.id,
        kind: record.kind,
        scope: record.scope,
        title: record.title,
        detail,
      })
    }
    const dayMs = 86_400_000
    const ageDays = (iso: string): number => {
      const parsed = Date.parse(iso)
      return Number.isFinite(parsed) ? Math.max(0, (nowMs - parsed) / dayMs) : 0
    }

    const conflicts = findActiveSlotConflicts(ownerRecords, {
      ownerId,
      maxGroups: limit,
      now: nowIso,
    })
    const activeById = new Map(active.map((record) => [record.id, record]))
    for (const group of conflicts.groups) {
      for (const recordId of group.recordIds) {
        const record = activeById.get(recordId)
        if (record === undefined) continue
        push("conflict", record, `${group.recordIds.length} active records share slot ${group.title}`)
      }
    }

    const projectIds = new Set((await this.registry.list()).map((project) => project.projectId))
    let probeUnavailable = 0
    for (const record of active) {
      const validToMs = record.validTo === undefined ? Number.NaN : Date.parse(record.validTo)
      const closed = Number.isFinite(validToMs) && validToMs <= nowMs
      const base = record.validFrom ?? record.createdAt
      const observedFact = record.facts?.["observedAt"]
      const observed = typeof observedFact === "string" && Number.isFinite(Date.parse(observedFact))
        ? observedFact
        : record.updatedAt
      if (closed || (ageDays(base) > expiredDays && ageDays(observed) > expiredDays)) {
        push(
          "expired",
          record,
          closed
            ? `validTo ${record.validTo} already passed`
            : `unconfirmed for more than ${expiredDays}d`,
        )
      }
      if (record.confidence <= 0) {
        push("no-source", record, "confidence is 0 (no confidence evidence)")
      }
      if (
        record.scope === "project"
        && (record.projectId === undefined
          || (projectIds.size > 0 && !projectIds.has(record.projectId)))
      ) {
        push(
          "orphan",
          record,
          record.projectId === undefined
            ? "scope=project without projectId"
            : `project ${record.projectId} is not registered`,
        )
      }
      if (record.kind === "environment") {
        const verification = record.facts?.["verification"]
        if (verification !== "match") {
          probeUnavailable += 1
        } else if (
          typeof observedFact === "string"
          && Number.isFinite(Date.parse(observedFact))
          && ageDays(observedFact) > expiredDays
        ) {
          push("stale", record, `environment observation older than ${expiredDays}d`)
        }
      }
    }

    return {
      checkedAt: nowIso,
      scanned: active.length,
      status: findings.length === 0 ? "ok" : "warn",
      counts,
      findings,
      probeUnavailable,
    }
  }

  async get(id: string): Promise<MemoryRecord | null> {
    return this.client.get(id)
  }

  async forget(request: ForgetRequest): Promise<number> {
    const ownerId = this.requireOwner(request.ownerId)
    const scope: MemoryScopeRef = request.projectId
      ? { scope: "project", ownerId, projectId: request.projectId }
      : { scope: "user", ownerId }
    return this.runWrite(() => this.client.forget(scope))
  }

  /**
   * Build a compacted summary of active facts in one target scope. Read-only
   * by default; with apply=true, source records whose facts were all dropped
   * are marked superseded (without a "revised:" reason) so they remain
   * restorable through the forgotten flow.
   */
  async compact(request: CompactRequest = {}): Promise<CompactResult> {
    const fields = requireRequestObject(request, "request")
    const ownerId = this.requireOwner(fields["ownerId"] as string | undefined)
    const projectId = this.validateOptionalProjectId(
      fields["projectId"] as string | undefined,
    )
    const maxChars = validateCompactMaxChars(fields["maxChars"])
    const apply = validateCompactApply(fields["apply"])
    return this.runWrite(async () => {
      const scope: MemoryScopeRef =
        projectId === undefined
          ? { scope: "user", ownerId }
          : { scope: "project", ownerId, projectId }
      const subject = scopeKey(scope)
      const facts: CompactFact[] = []
      const sourceRecords = new Map<string, MemoryRecord>()
      const factCounts = new Map<string, number>()
      for (const record of await this.store.listAll()) {
        if (!recordMatchesScope(record, scope)) continue
        if (record.status === "candidate" || record.status === "superseded") continue
        if (record.facts === undefined) continue
        const entries = Object.entries(record.facts)
        if (entries.length === 0) continue
        sourceRecords.set(record.id, record)
        factCounts.set(record.id, entries.length)
        for (const [predicate, value] of entries) {
          facts.push({
            subject,
            predicate,
            value,
            recordId: record.id,
            ...(record.status === undefined ? {} : { status: record.status }),
            updatedAt: record.updatedAt,
          })
        }
      }
      const result = compactFacts(facts, maxChars)
      let supersededIds: readonly string[] = []
      if (apply) {
        const droppedCounts = new Map<string, number>()
        for (const fact of result.dropped) {
          const recordId = fact.recordId
          if (typeof recordId !== "string") continue
          droppedCounts.set(recordId, (droppedCounts.get(recordId) ?? 0) + 1)
        }
        const updates: MemoryRecord[] = []
        const ids: string[] = []
        for (const [recordId, totalCount] of factCounts) {
          if ((droppedCounts.get(recordId) ?? 0) !== totalCount) continue
          const record = sourceRecords.get(recordId)
          if (record === undefined) continue
          ids.push(recordId)
          updates.push({ ...record, status: "superseded" })
        }
        if (updates.length > 0) await this.store.upsertMany(updates)
        supersededIds = ids
      }
      return {
        summary: result.summary,
        total: facts.length,
        kept: result.kept.length,
        dropped: result.dropped.length,
        applied: apply,
        supersededIds,
      }
    })
  }

  /**
   * Archive expired records for one owner into the restorable forgotten set.
   * With projectId, only that project scope is checked; otherwise every scope
   * owned by the caller is checked and the newly forgotten facts are combined.
   */
  async markExpired(request: ExpireRequest = {}): Promise<readonly ForgottenFact[]> {
    const fields = requireRequestObject(request, "request")
    const ownerId = this.requireRestoreOwner(fields["ownerId"] as string | undefined)
    const projectId = this.validateOptionalProjectId(
      fields["projectId"] as string | undefined,
    )
    const ttlDays = this.validateExpireTtlDays(fields["ttlDays"])
    const now = this.validateExpireNow(fields["now"])
    if (typeof this.store.markExpired !== "function") {
      throw new Error("store does not support markExpired")
    }

    const options = {
      now,
      ...(ttlDays === undefined ? {} : { ttlDays }),
    }
    return this.runWrite(async () => {
      if (projectId !== undefined) {
        return this.store.markExpired({
          ...options,
          scope: { scope: "project", ownerId, projectId },
        })
      }

      const projectIds = new Set<string>()
      for (const record of await this.store.listAll()) {
        if (record.ownerId !== ownerId || record.scope !== "project") continue
        if (record.projectId !== undefined) projectIds.add(record.projectId)
      }
      const expired: ForgottenFact[] = [
        ...(await this.store.markExpired({
          ...options,
          scope: { scope: "user", ownerId },
        })),
      ]
      for (const id of [...projectIds].sort()) {
        expired.push(
          ...(await this.store.markExpired({
            ...options,
            scope: { scope: "project", ownerId, projectId: id },
          })),
        )
      }
      return expired
    })
  }

  /** Delete one record by its global id; returns 0 when the id is unknown. */
  async forgetRecord(id: string): Promise<number> {
    const recordId = id.trim()
    if (!recordId) throw new AgentRagRequestError("id is required")
    return this.runWrite(async () => {
      const record = await this.store.get(recordId)
      if (!record) return 0
      await this.store.delete(recordId)
      return 1
    })
  }

  /** Delete every record whose `source.client` matches, across all scopes. */
  async forgetBySource(source: string): Promise<number> {
    const client = source.trim()
    if (!client) throw new AgentRagRequestError("source is required")
    return this.runWrite(async () => {
      const matches = (await this.store.listAll()).filter(
        (record) => record.source?.client === client,
      )
      for (const record of matches) {
        await this.store.delete(record.id)
      }
      return matches.length
    })
  }

  /** List restorable superseded records for one owner (optionally a project). */
  async listForgotten(
    request: ListForgottenRequest = {},
  ): Promise<readonly ForgottenSummary[]> {
    const ownerId = this.requireRestoreOwner(request.ownerId)
    const limit = this.validateRestoreLimit(request.limit)
    const projectId = this.validateOptionalProjectId(request.projectId)
    if (typeof this.store.listForgotten !== "function") {
      throw new Error("store does not support listForgotten")
    }

    if (projectId !== undefined) {
      return this.store.listForgotten(
        { scope: "project", ownerId, projectId },
        limit,
      )
    }

    // Without a project filter this is an owner-wide recycle bin. The store's
    // unscoped listing does not carry ownerId, so check each record before
    // returning it; apply the limit only after filtering.
    const summaries = await this.store.listForgotten(undefined, undefined)
    const forgotten: ForgottenSummary[] = []
    for (const summary of summaries) {
      const record = await this.store.get(summary.id)
      if (record?.ownerId !== ownerId) continue
      forgotten.push(summary)
      if (limit !== undefined && forgotten.length >= limit) break
    }
    return forgotten
  }

  /** Restore restorable forgotten records owned by the caller. */
  async restore(request: RestoreRequest): Promise<readonly string[]> {
    const ownerId = this.requireRestoreOwner(request.ownerId)
    const ids = this.validateRestoreIds(request.ids)
    const projectId = this.validateOptionalProjectId(request.projectId)
    if (typeof this.store.restore !== "function") {
      throw new Error("store does not support restore")
    }
    const restoreStore = this.store.restore

    // store.restore works on global ids, so verify ownership and the optional
    // project boundary before handing the batch over. Unknown ids remain a
    // no-op so callers can safely retry a partially restored list.
    return this.runWrite(async () => {
      for (const id of ids) {
        const record = await this.store.get(id)
        if (record === null) continue
        if (record.ownerId !== ownerId) {
          throw new AgentRagRequestError(`id belongs to another owner: ${id}`)
        }
        if (
          projectId !== undefined &&
          (record.scope !== "project" || record.projectId !== projectId)
        ) {
          throw new AgentRagRequestError(
            `id does not belong to project ${projectId}: ${id}`,
          )
        }
      }
      return restoreStore.call(this.store, ids, this.clock())
    })
  }

  /** Return one record's revision chain, oldest first. */
  async history(request: HistoryRequest): Promise<readonly MemoryRecord[]> {
    const fields = requireRequestObject(request, "request")
    const ownerId = this.requireRestoreOwner(
      fields["ownerId"] as string | undefined,
    )
    const id = this.validateRecordId(fields["id"])
    const projectId = this.validateOptionalProjectId(
      fields["projectId"] as string | undefined,
    )
    if (typeof this.store.history !== "function") {
      throw new Error("store does not support history")
    }

    const record = await this.store.get(id)
    if (record !== null) {
      this.assertRecordAccess(record, ownerId, projectId)
    }
    return this.store.history(id)
  }

  /** Create a new revision of one record owned by the caller. */
  async revise(request: ReviseRequest): Promise<MemoryRecord> {
    const fields = requireRequestObject(request, "request")
    const ownerId = this.requireRestoreOwner(
      fields["ownerId"] as string | undefined,
    )
    const id = this.validateRecordId(fields["id"])
    const projectId = this.validateOptionalProjectId(
      fields["projectId"] as string | undefined,
    )
    const patch = this.validateRevisionPatch(fields["patch"])
    if (typeof this.store.revise !== "function") {
      throw new Error("store does not support revise")
    }
    const reviseStore = this.store.revise

    return this.runWrite(async () => {
      const record = await this.store.get(id)
      if (record === null) {
        throw new AgentRagRequestError(`memory record not found: ${id}`)
      }
      this.assertRecordAccess(record, ownerId, projectId)
      if (record.status === "superseded") {
        throw new AgentRagRequestError(`cannot revise superseded record: ${id}`)
      }

      const issues = validateMemoryRecord({ ...record, ...patch })
      if (issues.length > 0) {
        throw new AgentRagRequestError(`invalid patch: ${issues.join("; ")}`)
      }
      const revision = await reviseStore.call(this.store, id, patch)
      if (revision === null) {
        throw new AgentRagRequestError(`memory record not found: ${id}`)
      }
      return revision
    })
  }

  private validateRecordId(id: unknown): string {
    if (typeof id !== "string" || id.trim().length === 0) {
      throw new AgentRagRequestError("id must be a non-empty string")
    }
    return id.trim()
  }

  private validateRevisionPatch(patch: unknown): Partial<MemoryRecord> {
    const fields = requireRequestObject(patch, "patch")
    const keys = Object.keys(fields)
    if (keys.length === 0) {
      throw new AgentRagRequestError("patch must be a non-empty object")
    }
    for (const key of keys) {
      if (!REVISION_PATCH_FIELDS.has(key)) {
        throw new AgentRagRequestError(`patch field is not allowed: ${key}`)
      }
    }
    return fields as Partial<MemoryRecord>
  }

  private assertRecordAccess(
    record: MemoryRecord,
    ownerId: string,
    projectId: string | undefined,
  ): void {
    if (record.ownerId !== ownerId) {
      throw new AgentRagRequestError(`id belongs to another owner: ${record.id}`)
    }
    if (
      projectId !== undefined &&
      (record.scope !== "project" || record.projectId !== projectId)
    ) {
      throw new AgentRagRequestError(
        `id does not belong to project ${projectId}: ${record.id}`,
      )
    }
  }

  private validateRestoreLimit(limit: number | undefined): number | undefined {
    if (limit === undefined) return undefined
    if (
      typeof limit !== "number" ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > MAX_MEMORY_LIMIT
    ) {
      throw new AgentRagRequestError(
        `limit must be an integer between 1 and ${MAX_MEMORY_LIMIT}`,
      )
    }
    return limit
  }

  private validateOptionalProjectId(
    projectId: string | undefined,
  ): string | undefined {
    if (projectId === undefined) return undefined
    if (typeof projectId !== "string" || projectId.trim().length === 0) {
      throw new AgentRagRequestError("projectId must be a non-empty string")
    }
    return projectId
  }

  private validateRestoreIds(ids: readonly string[]): readonly string[] {
    if (!Array.isArray(ids) || ids.length === 0) {
      throw new AgentRagRequestError("ids must be a non-empty array of strings")
    }
    const normalized: string[] = []
    for (const id of ids) {
      if (typeof id !== "string" || id.trim().length === 0) {
        throw new AgentRagRequestError("ids must be a non-empty array of strings")
      }
      normalized.push(id.trim())
    }
    return normalized
  }

  private validateExpireTtlDays(ttlDays: unknown): number | undefined {
    if (ttlDays === undefined) return undefined
    if (
      typeof ttlDays !== "number" ||
      !Number.isFinite(ttlDays) ||
      !Number.isInteger(ttlDays) ||
      ttlDays <= 0
    ) {
      throw new AgentRagRequestError("ttlDays must be a positive integer")
    }
    return ttlDays
  }

  private validateExpireNow(now: unknown): string {
    if (now === undefined) return this.clock()
    if (
      typeof now !== "string" ||
      now.trim().length === 0 ||
      !Number.isFinite(Date.parse(now))
    ) {
      throw new AgentRagRequestError("now must be an ISO date")
    }
    return now
  }

  private requireRestoreOwner(ownerId: string | undefined): string {
    const resolved = this.requireOwner(ownerId)
    if (resolved.trim().length === 0) {
      throw new AgentRagRequestError("ownerId is required")
    }
    return resolved
  }

  async recordFeedback(
    request: FeedbackWriteRequest | readonly FeedbackWriteRequest[],
  ): Promise<{ accepted: number; duplicates: number }> {
    const requests: readonly FeedbackWriteRequest[] = Array.isArray(request)
      ? request
      : [request]
    if (requests.length === 0) {
      throw new AgentRagRequestError("at least one feedback event is required")
    }
    if (requests.length > MAX_FEEDBACK_BATCH) {
      throw new AgentRagRequestError(
        `at most ${MAX_FEEDBACK_BATCH} feedback events per request`,
      )
    }
    return this.runWrite(async () => {
      const entries: MemoryFeedback[] = []
      for (const [index, item] of requests.entries()) {
        entries.push(await this.feedbackEntry(item, index))
      }
      return this.store.addFeedback(entries)
    })
  }

  async listFeedback(request: FeedbackListRequest = {}): Promise<readonly MemoryFeedback[]> {
    const ownerId = this.requireOwner(request.ownerId)
    const query: FeedbackQuery = {
      ownerId,
      ...(request.projectId === undefined ? {} : { projectId: request.projectId }),
      ...(request.recordId === undefined ? {} : { recordId: request.recordId }),
      ...(request.surface === undefined ? {} : { surface: request.surface }),
      ...(request.action === undefined ? {} : { action: request.action }),
      ...this.feedbackWindow(request),
      ...(request.limit === undefined ? {} : { limit: request.limit }),
    }
    try {
      return await this.store.listFeedback(query)
    } catch (error) {
      if (error instanceof RangeError) throw new AgentRagRequestError(error.message)
      throw error
    }
  }

  async feedbackStats(request: FeedbackStatsRequest = {}): Promise<MemoryFeedbackStats> {
    const ownerId = this.requireOwner(request.ownerId)
    return this.store.feedbackStats({
      ownerId,
      ...(request.projectId === undefined ? {} : { projectId: request.projectId }),
      ...this.feedbackWindow(request),
    })
  }

  private feedbackWindow(request: FeedbackStatsRequest): {
    since?: string
    until?: string
  } {
    for (const key of ["since", "until"] as const) {
      const value = request[key]
      if (value !== undefined && !Number.isFinite(Date.parse(value))) {
        throw new AgentRagRequestError(`${key} must be an ISO date`)
      }
    }
    return {
      ...(request.since === undefined ? {} : { since: request.since }),
      ...(request.until === undefined ? {} : { until: request.until }),
    }
  }

  /**
   * Validate one event against the knowledge store before it is appended.
   *
   * Candidates are excluded from recall/injection by default, so they cannot
   * legitimately receive feedback: the owner must confirm them first. The
   * lookup also fills `projectId` from the record when the caller omitted it.
   */
  private async feedbackEntry(
    request: FeedbackWriteRequest,
    index: number,
  ): Promise<MemoryFeedback> {
    const ownerId = this.requireOwner(request.ownerId)
    if (typeof request.recordId !== "string" || request.recordId.trim().length === 0) {
      throw new AgentRagRequestError(`events[${index}].recordId is required`)
    }
    const record = await this.store.get(request.recordId)
    if (record === null) {
      throw new AgentRagRequestError(`events[${index}].recordId not found: ${request.recordId}`)
    }
    if (record.ownerId !== ownerId) {
      throw new AgentRagRequestError(
        `events[${index}].recordId belongs to another owner: ${request.recordId}`,
      )
    }
    if (record.status === "candidate") {
      throw new AgentRagRequestError(
        `events[${index}].recordId is a candidate and cannot receive feedback: ${request.recordId}`,
      )
    }
    if (
      request.projectId !== undefined &&
      record.projectId !== undefined &&
      request.projectId !== record.projectId
    ) {
      throw new AgentRagRequestError(
        `events[${index}].projectId does not match record ${request.recordId}`,
      )
    }
    try {
      return createMemoryFeedback({
        ...(request.id === undefined ? {} : { id: request.id }),
        ownerId,
        ...(request.projectId === undefined && record.projectId === undefined
          ? {}
          : { projectId: request.projectId ?? record.projectId }),
        recordId: request.recordId,
        surface: request.surface,
        action: request.action,
        ...(request.query === undefined ? {} : { query: request.query }),
        ...(request.reason === undefined ? {} : { reason: request.reason }),
        ...(request.client === undefined ? {} : { sourceClient: request.client }),
        ...(request.occurredAt === undefined ? {} : { occurredAt: request.occurredAt }),
      })
    } catch (error) {
      if (error instanceof FeedbackValidationError) {
        throw new AgentRagRequestError(`events[${index}]: ${error.issues.join("; ")}`)
      }
      throw error
    }
  }

  private async resolveProjectId(request: TaskReportRequest): Promise<string> {
    if (request.projectId) return request.projectId
    if (request.project) return (await this.resolveProject(request.project)).projectId
    if (this.defaultProjectId) return this.defaultProjectId
    throw new AgentRagRequestError("projectId or project locator is required")
  }

  private requireOwner(ownerId: string | undefined): string {
    const resolved = ownerId ?? this.defaultOwnerId
    if (!resolved) throw new AgentRagRequestError("ownerId is required")
    return resolved
  }
}
