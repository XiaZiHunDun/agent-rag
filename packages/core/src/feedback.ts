import { createHash } from "node:crypto"

/**
 * Recall feedback (docs/architecture.md §9).
 *
 * Feedback is evidence about what happened *after* a memory was shown; it is an
 * append-only event log, never part of the knowledge index and never an input
 * to scoring. Records are keyed by their stable id, so a retry with the same
 * `id` (or the same `occurredAt`) does not add a second row.
 */

export type MemoryFeedbackSurface = "recall" | "inject"

/** Runtime list; keep in sync with `MemoryFeedbackAction` above. */
export const MEMORY_FEEDBACK_ACTIONS = [
  "shown",
  "referenced",
  "adopted",
  "corrected",
  "ignored",
] as const

export type MemoryFeedbackAction = (typeof MEMORY_FEEDBACK_ACTIONS)[number]

export const MEMORY_FEEDBACK_SURFACES = ["recall", "inject"] as const

const ACTIONS = new Set<string>(MEMORY_FEEDBACK_ACTIONS)
const SURFACES = new Set<string>(MEMORY_FEEDBACK_SURFACES)

const MAX_QUERY_LENGTH = 2_000
const MAX_REASON_LENGTH = 500
const MAX_CLIENT_LENGTH = 64
const MAX_LIMIT = 1_000
export const DEFAULT_FEEDBACK_LIMIT = 100

export interface MemoryFeedbackInput {
  /** Idempotency key; when omitted it is derived from the other fields. */
  readonly id?: string
  readonly ownerId: string
  /** Defaults to the record's project when the record is project-scoped. */
  readonly projectId?: string
  readonly recordId: string
  readonly surface: MemoryFeedbackSurface
  readonly action: MemoryFeedbackAction
  /** The recall/injection query the record was returned for. */
  readonly query?: string
  readonly reason?: string
  /** Assistant that reported the event, e.g. "dsh-wfxm". */
  readonly sourceClient?: string
  /** When the event happened; a retry must resend the same value. */
  readonly occurredAt?: string
  /** Server receive time. */
  readonly createdAt?: string
}

export interface MemoryFeedback {
  readonly id: string
  readonly ownerId: string
  readonly projectId?: string
  readonly recordId: string
  readonly surface: MemoryFeedbackSurface
  readonly action: MemoryFeedbackAction
  readonly query?: string
  readonly reason?: string
  readonly sourceClient?: string
  readonly occurredAt: string
  readonly createdAt: string
}

export interface FeedbackQuery {
  readonly ownerId: string
  readonly projectId?: string
  readonly recordId?: string
  readonly surface?: MemoryFeedbackSurface
  readonly action?: MemoryFeedbackAction
  readonly since?: string
  readonly until?: string
  /** Defaults to {@link DEFAULT_FEEDBACK_LIMIT}; max {@link MAX_FEEDBACK_LIMIT}. */
  readonly limit?: number
}

export interface FeedbackStatsQuery {
  readonly ownerId: string
  readonly projectId?: string
  readonly since?: string
  readonly until?: string
}

export interface MemoryFeedbackStats {
  readonly total: number
  readonly byAction: Readonly<Record<string, number>>
  readonly bySurface: Readonly<Record<string, number>>
}

export const MAX_FEEDBACK_LIMIT = MAX_LIMIT

export class FeedbackValidationError extends Error {
  readonly issues: readonly string[]

  constructor(issues: readonly string[]) {
    super(`invalid memory feedback: ${issues.join("; ")}`)
    this.name = "FeedbackValidationError"
    this.issues = issues
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || value.trim().length === 0) return false
  return Number.isFinite(Date.parse(value))
}

/**
 * Deterministic id for one feedback event.
 *
 * `occurredAt` is part of the key on purpose: two corrections of the same
 * record at different times are two rows, while a retried report of the same
 * event collapses into one (INSERT OR IGNORE / ON CONFLICT DO NOTHING).
 */
export function memoryFeedbackId(input: {
  readonly ownerId: string
  readonly recordId: string
  readonly surface: string
  readonly action: string
  readonly query?: string
  readonly occurredAt: string
}): string {
  const payload = [
    input.ownerId,
    input.recordId,
    input.surface,
    input.action,
    input.query ?? "",
    input.occurredAt,
  ].join("\u0000")
  return createHash("sha256").update(payload).digest("hex").slice(0, 32)
}

export function validateMemoryFeedback(value: unknown): readonly string[] {
  const issues: string[] = []
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return ["feedback must be an object"]
  }
  const fields = value as Record<string, unknown>

  if (!isNonEmptyString(fields["id"])) issues.push("id is required")
  if (!isNonEmptyString(fields["ownerId"])) issues.push("ownerId is required")
  if (!isNonEmptyString(fields["recordId"])) issues.push("recordId is required")
  if (!SURFACES.has(fields["surface"] as string)) {
    issues.push(`surface must be one of ${MEMORY_FEEDBACK_SURFACES.join("|")}`)
  }
  if (!ACTIONS.has(fields["action"] as string)) {
    issues.push(`action must be one of ${MEMORY_FEEDBACK_ACTIONS.join("|")}`)
  }

  if (fields["projectId"] !== undefined && !isNonEmptyString(fields["projectId"])) {
    issues.push("projectId must be a non-empty string")
  }
  if (fields["query"] !== undefined) {
    if (typeof fields["query"] !== "string") {
      issues.push("query must be a string")
    } else if (fields["query"].length > MAX_QUERY_LENGTH) {
      issues.push(`query must be <= ${MAX_QUERY_LENGTH} characters`)
    }
  }
  if (fields["reason"] !== undefined) {
    if (typeof fields["reason"] !== "string") {
      issues.push("reason must be a string")
    } else if (fields["reason"].length > MAX_REASON_LENGTH) {
      issues.push(`reason must be <= ${MAX_REASON_LENGTH} characters`)
    }
  }
  if (fields["sourceClient"] !== undefined) {
    if (
      !isNonEmptyString(fields["sourceClient"]) ||
      fields["sourceClient"].length > MAX_CLIENT_LENGTH
    ) {
      issues.push(`sourceClient must be a non-empty string <= ${MAX_CLIENT_LENGTH} characters`)
    }
  }
  if (!isIsoDate(fields["occurredAt"])) issues.push("occurredAt must be an ISO date")
  if (!isIsoDate(fields["createdAt"])) issues.push("createdAt must be an ISO date")

  return issues
}

/** Build a validated feedback row, filling the id, occurredAt and createdAt. */
export function createMemoryFeedback(input: MemoryFeedbackInput): MemoryFeedback {
  const occurredAt = input.occurredAt ?? new Date().toISOString()
  const feedback: MemoryFeedback = {
    id:
      input.id ??
      memoryFeedbackId({
        ownerId: input.ownerId,
        recordId: input.recordId,
        surface: input.surface,
        action: input.action,
        ...(input.query === undefined ? {} : { query: input.query }),
        occurredAt,
      }),
    ownerId: input.ownerId,
    ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
    recordId: input.recordId,
    surface: input.surface,
    action: input.action,
    ...(input.query === undefined ? {} : { query: input.query }),
    ...(input.reason === undefined ? {} : { reason: input.reason }),
    ...(input.sourceClient === undefined ? {} : { sourceClient: input.sourceClient }),
    occurredAt,
    createdAt: input.createdAt ?? new Date().toISOString(),
  }
  const issues = validateMemoryFeedback(feedback)
  if (issues.length > 0) throw new FeedbackValidationError(issues)
  return feedback
}

/** Resolve the feedback list limit, rejecting invalid values instead of clamping. */
export function resolveFeedbackLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_FEEDBACK_LIMIT
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new RangeError(`limit must be an integer between 1 and ${MAX_LIMIT}`)
  }
  return limit
}

/**
 * In-memory matcher shared by the JSON and in-memory stores; the SQL stores
 * push the same predicates down into the query.
 */
export function feedbackMatchesQuery(
  feedback: MemoryFeedback,
  query: FeedbackQuery | FeedbackStatsQuery,
): boolean {
  if (feedback.ownerId !== query.ownerId) return false
  if (query.projectId !== undefined && feedback.projectId !== query.projectId) return false
  if ("recordId" in query && query.recordId !== undefined && feedback.recordId !== query.recordId) {
    return false
  }
  if ("surface" in query && query.surface !== undefined && feedback.surface !== query.surface) {
    return false
  }
  if ("action" in query && query.action !== undefined && feedback.action !== query.action) {
    return false
  }
  if (query.since !== undefined && Date.parse(feedback.occurredAt) < Date.parse(query.since)) {
    return false
  }
  if (query.until !== undefined && Date.parse(feedback.occurredAt) > Date.parse(query.until)) {
    return false
  }
  return true
}

/** Aggregate feedback rows into totals; used by the in-memory-backed stores. */
export function summarizeFeedback(
  entries: Iterable<MemoryFeedback>,
): MemoryFeedbackStats {
  const byAction: Record<string, number> = {}
  const bySurface: Record<string, number> = {}
  let total = 0
  for (const entry of entries) {
    total += 1
    byAction[entry.action] = (byAction[entry.action] ?? 0) + 1
    bySurface[entry.surface] = (bySurface[entry.surface] ?? 0) + 1
  }
  return { total, byAction, bySurface }
}
