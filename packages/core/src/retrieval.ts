import type { MemoryKind, MemoryRecord } from "./memory-record.ts"
import type { ForgottenFact } from "./forget.ts"
import type { ForgottenSummary, RestoreTime } from "./restore.ts"
import type { MemoryScopeRef } from "./scope.ts"
import type {
  FeedbackQuery,
  FeedbackStatsQuery,
  MemoryFeedback,
  MemoryFeedbackStats,
} from "./feedback.ts"

export const DEFAULT_MEMORY_LIMIT = 10
export const MAX_MEMORY_LIMIT = 50

export interface MemoryQuery {
  readonly scope: MemoryScopeRef
  /** Free text; empty string means "recent records in scope". */
  readonly text: string
  readonly kinds?: readonly MemoryKind[]
  /** Any-of tag filter. */
  readonly tags?: readonly string[]
  readonly minConfidence?: number
  /** Include records whose validTo is in the past. Default false. */
  readonly includeExpired?: boolean
  /** Include sensitivity="secret" records. Default false. */
  readonly includeSensitive?: boolean
  /**
   * Include `status="candidate"` records (review / maintenance only).
   * Default false: unconfirmed facts never reach recall or injection.
   */
  readonly includeCandidates?: boolean
  /** Evaluation clock; defaults to now. */
  readonly now?: string
  /**
   * Maximum age in days based on `updatedAt` before a record is treated as
   * expired. Defaults to 180. Reads filter expired records out without writing.
   */
  readonly ttlDays?: number
  readonly limit?: number
  /**
   * Result ordering: `"score"` (default) keeps store relevance ordering;
   * `"salience"` re-ranks candidates by salience; `"feedback"` re-ranks by
   * `score * ranking_profile weight` before truncating to `limit`.
   */
  readonly rankBy?: "score" | "salience" | "feedback"
  /**
   * Accumulate access counts for returned records when the store supports
   * `touchAccess`. Does not affect score or result ordering.
   */
  readonly trackAccess?: boolean
}

/** Options for explicitly persisting TTL-expired facts as superseded. */
export interface MarkExpiredOptions {
  /** Evaluation clock; defaults to now. */
  readonly now?: string | number | Date
  /** Maximum age in days; defaults to the store's configured TTL (180). */
  readonly ttlDays?: number
  /** Restrict the operation to one scope; defaults to every scope. */
  readonly scope?: MemoryScopeRef
}

export interface MemoryHit {
  readonly record: MemoryRecord
  readonly score: number
  readonly matchedTerms: readonly string[]
}

/** Optional breakdowns to include in a stats response. */
export interface MemoryStatsOptions {
  /** Include per-kind counts; only `true` requests the breakdown. */
  readonly byKind?: boolean
  /** Include per-source.client counts; only `true` requests the breakdown. */
  readonly bySource?: boolean
}

export interface MemoryStoreStats {
  readonly total: number
  readonly byScope: Readonly<Record<string, number>>
  /** Per-kind counts; optional for stores that cannot provide them. */
  readonly byKind?: Readonly<Record<string, number>>
  /**
   * Per-source counts keyed by `source.client`; records without a client are
   * grouped under `"unknown"`. Optional for stores that cannot provide them.
   */
  readonly bySource?: Readonly<Record<string, number>>
}

/** Common contract implemented by text stores (in-memory, SQLite FTS, Postgres). */
export interface TextMemoryStore {
  upsert(record: MemoryRecord): Promise<void>
  upsertMany(records: readonly MemoryRecord[]): Promise<void>
  get(id: string): Promise<MemoryRecord | null>
  /** Delete one record by id. Deleting an unknown id is a no-op. */
  delete(id: string): Promise<void>
  /**
   * Increment `facts.accessCount` for records matching `ids` (missing starts at
   * 1) without changing `updatedAt`; unknown ids are ignored.
   */
  touchAccess?(ids: readonly string[]): Promise<void>
  /** Returns the number of deleted records. */
  deleteScope(scope: MemoryScopeRef): Promise<number>
  search(query: MemoryQuery): Promise<readonly MemoryHit[]>
  /**
   * Explicitly persist TTL-expired records with `status="superseded"`.
   *
   * Reads apply the same TTL filter without writing. Calling this method is
   * the only way expired facts are marked in the backing store. Returns the
   * facts that were newly marked.
   */
  markExpired(options?: MarkExpiredOptions): Promise<readonly ForgottenFact[]>
  markExpired(
    now?: string | number | Date,
    ttlDays?: number,
  ): Promise<readonly ForgottenFact[]>
  /**
   * Return every stored record regardless of scope, sensitivity or expiry.
   *
   * Intended for backup/export; it must not be used for retrieval because it
   * bypasses scope isolation. Implementations should return records sorted by
   * id so exports are deterministic.
   */
  listAll(): Promise<readonly MemoryRecord[]>
  stats(): Promise<MemoryStoreStats>
  /**
   * Append feedback events (docs/architecture.md §9).
   *
   * Rows whose id already exists are counted as `duplicates` and left untouched,
   * so a retried report is safe. Feedback lives in its own table/collection: it
   * is not indexed for retrieval and does not influence scoring.
   */
  addFeedback(entries: readonly MemoryFeedback[]): Promise<{
    readonly accepted: number
    readonly duplicates: number
  }>
  /** Newest first. Deleting a record also deletes its feedback rows. */
  listFeedback(query: FeedbackQuery): Promise<readonly MemoryFeedback[]>
  feedbackStats(query: FeedbackStatsQuery): Promise<MemoryFeedbackStats>
  /**
   * List records in the recycle bin (superseded records that can be restored),
   * optionally restricted to one scope and capped by `limit`.
   */
  listForgotten?(
    scope?: MemoryScopeRef,
    limit?: number,
  ): Promise<readonly ForgottenSummary[]>
  /**
   * Restore superseded records by id: set status back to `"confirmed"` and
   * refresh `updatedAt` to `now` (defaults to the current time). Unknown ids
   * are skipped. Returns the ids that were actually restored.
   */
  restore?(
    ids: readonly string[],
    now?: RestoreTime,
  ): Promise<readonly string[]>
  /**
   * Return the revision chain ending at `id`, oldest first. Follows the
   * `prevId` links created by `revise` (and `supersedes` metadata persisted on
   * each newer version). Unknown ids return an empty list.
   */
  history?(id: string): Promise<readonly MemoryRecord[]>
  /**
   * Create a new revision of record `id` with `patch`: mark the previous
   * version `superseded` with `reason: "revised:<newId>"`, persist the new
   * version with `prevId`/`supersedes` pointing at the previous version, and
   * return it. Unknown ids are a no-op and return `null`.
   */
  revise?(
    id: string,
    patch: Partial<MemoryRecord>,
  ): Promise<MemoryRecord | null>
}

/** Resolve the recall limit, rejecting invalid values instead of clamping. */
export function resolveLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_MEMORY_LIMIT
  if (
    typeof limit !== "number" ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > MAX_MEMORY_LIMIT
  ) {
    throw new RangeError(`limit must be an integer between 1 and ${MAX_MEMORY_LIMIT}`)
  }
  return limit
}

export function isExpired(record: MemoryRecord, now: string): boolean {
  if (!record.validTo) return false
  return Date.parse(record.validTo) <= Date.parse(now)
}
