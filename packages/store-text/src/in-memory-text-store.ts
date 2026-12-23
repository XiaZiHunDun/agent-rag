import {
  FeedbackValidationError,
  MemoryValidationError,
  feedbackMatchesQuery,
  history as historyRecords,
  isExpired,
  listForgotten as listForgottenRecords,
  recordMatchesScope,
  restoreRecords,
  resolveFeedbackLimit,
  resolveLimit,
  scopeKey,
  summarizeFeedback,
  validateMemoryFeedback,
  validateMemoryRecord,
  validateScopeRef,
} from "@agent-rag/core"
import type {
  ConflictStrategy,
  FeedbackQuery,
  FeedbackStatsQuery,
  ForgottenFact,
  ForgottenSummary,
  MarkExpiredOptions,
  MemoryFeedback,
  MemoryFeedbackStats,
  MemoryHit,
  MemoryQuery,
  MemoryRecord,
  MemoryScopeRef,
  MemoryStoreStats,
  RestoreTime,
  TextMemoryStore,
} from "@agent-rag/core"
import { prepareRecordForUpsert } from "./fact-upsert.ts"
import {
  consolidateRecordsSafely,
  logFactConsolidationError,
} from "./fact-consolidation.ts"
import { applyRevision } from "./revision-records.ts"
import { TextIndex, factValuesText } from "./text-index.ts"
import {
  expiredChanges,
  filterExpiredHits,
  resolveMarkExpiredInput,
  resolveTtlDays,
} from "./expiry.ts"

export interface InMemoryTextStoreOptions {
  /** Default TTL in days for searches; defaults to 180. */
  readonly ttlDays?: number
  /** Conflict resolution strategy applied on write consolidation. */
  readonly conflictStrategy?: ConflictStrategy
}

/**
 * In-memory text store: canonical text + structured facts, BM25 retrieval,
 * strict scope isolation. This is the reference implementation for the
 * TextMemoryStore contract.
 */
export class InMemoryTextStore implements TextMemoryStore {
  private readonly records = new Map<string, MemoryRecord>()
  private readonly index = new TextIndex()
  private readonly feedback = new Map<string, MemoryFeedback>()
  private readonly ttlDays: number
  private readonly conflictStrategy: ConflictStrategy | undefined

  constructor(options: InMemoryTextStoreOptions = {}) {
    this.ttlDays = resolveTtlDays(options.ttlDays)
    this.conflictStrategy = options.conflictStrategy
  }

  async upsert(record: MemoryRecord): Promise<void> {
    this.upsertSync(record)
  }

  async upsertMany(records: readonly MemoryRecord[]): Promise<void> {
    for (const record of records) {
      const issues = validateMemoryRecord(record)
      if (issues.length > 0) throw new MemoryValidationError(issues)
    }
    for (const record of records) this.upsertSync(record)
  }

  async get(id: string): Promise<MemoryRecord | null> {
    return this.records.get(id) ?? null
  }

  async delete(id: string): Promise<void> {
    this.deleteSync(id)
  }

  async touchAccess(ids: readonly string[]): Promise<void> {
    for (const id of new Set(ids)) {
      const record = this.records.get(id)
      if (record === undefined) continue
      const current = record.facts?.accessCount
      const accessCount =
        typeof current === "number" && Number.isFinite(current) ? current + 1 : 1
      this.storeSync({
        ...record,
        facts: { ...(record.facts ?? {}), accessCount },
      })
    }
  }

  async deleteScope(scope: MemoryScopeRef): Promise<number> {
    const issues = validateScopeRef(scope)
    if (issues.length > 0) throw new Error(`invalid scope: ${issues.join("; ")}`)
    let deleted = 0
    for (const [id, record] of [...this.records]) {
      if (!recordMatchesScope(record, scope)) continue
      this.deleteSync(id)
      deleted += 1
    }
    return deleted
  }

  async addFeedback(
    entries: readonly MemoryFeedback[],
  ): Promise<{ accepted: number; duplicates: number }> {
    for (const [index, entry] of entries.entries()) {
      const issues = validateMemoryFeedback(entry)
      if (issues.length > 0) {
        throw new FeedbackValidationError(issues.map((issue) => `entries[${index}]: ${issue}`))
      }
    }
    let accepted = 0
    let duplicates = 0
    for (const entry of entries) {
      if (this.feedback.has(entry.id)) {
        duplicates += 1
        continue
      }
      this.feedback.set(entry.id, entry)
      accepted += 1
    }
    return { accepted, duplicates }
  }

  async listFeedback(query: FeedbackQuery): Promise<readonly MemoryFeedback[]> {
    const limit = resolveFeedbackLimit(query.limit)
    return [...this.feedback.values()]
      .filter((entry) => feedbackMatchesQuery(entry, query))
      .sort(
        (a, b) =>
          Date.parse(b.occurredAt) - Date.parse(a.occurredAt) || a.id.localeCompare(b.id),
      )
      .slice(0, limit)
  }

  async feedbackStats(query: FeedbackStatsQuery): Promise<MemoryFeedbackStats> {
    return summarizeFeedback(
      [...this.feedback.values()].filter((entry) => feedbackMatchesQuery(entry, query)),
    )
  }

  /** Snapshot of feedback for JSON persistence (sorted by id). */
  feedbackSnapshot(): readonly MemoryFeedback[] {
    return [...this.feedback.values()].sort((a, b) => a.id.localeCompare(b.id))
  }

  /** Seed feedback loaded from a snapshot file; ids already present are kept. */
  async loadFeedback(entries: readonly MemoryFeedback[]): Promise<void> {
    await this.addFeedback(entries)
  }

  async search(query: MemoryQuery): Promise<readonly MemoryHit[]> {
    const issues = validateScopeRef(query.scope)
    if (issues.length > 0) throw new Error(`invalid scope: ${issues.join("; ")}`)
    const now = query.now ?? new Date().toISOString()
    const limit = resolveLimit(query.limit)
    const text = query.text.trim()

    const candidates: { record: MemoryRecord; score: number; matchedTerms: readonly string[] }[] = []
    if (text) {
      for (const hit of this.index.search(text)) {
        const record = this.records.get(hit.id)
        if (!record) continue
        candidates.push({ record, score: hit.score, matchedTerms: hit.matchedTerms })
      }
    } else {
      for (const record of this.records.values()) {
        candidates.push({ record, score: 0, matchedTerms: [] })
      }
    }

    const kinds = new Set(query.kinds ?? [])
    const tags = new Set(query.tags ?? [])
    const minConfidence = query.minConfidence ?? 0
    const ttlDays = resolveTtlDays(query.ttlDays ?? this.ttlDays)

    const matched = candidates.filter(({ record }) => {
      if (!recordMatchesScope(record, query.scope)) return false
      if (record.status === "superseded") return false
      if (!query.includeSensitive && record.sensitivity === "secret") return false
      if (!query.includeExpired && isExpired(record, now)) return false
      if (record.confidence < minConfidence) return false
      if (kinds.size > 0 && !kinds.has(record.kind)) return false
      if (tags.size > 0) {
        const recordTags = record.tags ?? []
        if (!recordTags.some((tag) => tags.has(tag))) return false
      }
      return true
    })

    return filterExpiredHits(matched, now, ttlDays)
      .sort(
        (a, b) =>
          b.score - a.score ||
          Date.parse(b.record.updatedAt) - Date.parse(a.record.updatedAt) ||
          a.record.id.localeCompare(b.record.id),
      )
      .slice(0, limit)
  }

  async markExpired(
    input?: MarkExpiredOptions | string | number | Date,
    ttlDaysArg?: number,
  ): Promise<readonly ForgottenFact[]> {
    const { now, ttlDays, scope } = resolveMarkExpiredInput(input, ttlDaysArg, this.ttlDays)
    if (scope !== undefined) {
      const issues = validateScopeRef(scope)
      if (issues.length > 0) throw new Error(`invalid scope: ${issues.join("; ")}`)
    }
    const records =
      scope === undefined
        ? [...this.records.values()]
        : [...this.records.values()].filter((record) => recordMatchesScope(record, scope))
    const { changed, forgotten } = expiredChanges(records, now, ttlDays)
    for (const record of changed) this.storeSync(record)
    return forgotten
  }

  async listForgotten(
    scope?: MemoryScopeRef,
    limit?: number,
  ): Promise<readonly ForgottenSummary[]> {
    if (scope !== undefined) {
      const issues = validateScopeRef(scope)
      if (issues.length > 0) throw new Error(`invalid scope: ${issues.join("; ")}`)
    }
    const records =
      scope === undefined
        ? this.snapshot()
        : this.snapshot().filter((record) => recordMatchesScope(record, scope))
    return listForgottenRecords(
      records,
      limit === undefined ? {} : { limit },
    )
  }

  async restore(
    ids: readonly string[],
    now: RestoreTime = new Date().toISOString(),
  ): Promise<readonly string[]> {
    const { records, restored } = restoreRecords(this.snapshot(), ids, now)
    if (restored.length === 0) return restored
    const restoredIds = new Set(restored)
    for (const record of records) {
      if (restoredIds.has(record.id)) this.storeSync(record)
    }
    return restored
  }

  async history(id: string): Promise<readonly MemoryRecord[]> {
    return historyRecords(this.snapshot(), id)
  }

  async revise(
    id: string,
    patch: Partial<MemoryRecord>,
  ): Promise<MemoryRecord | null> {
    const applied = applyRevision(this.snapshot(), id, patch)
    if (applied === null) return null
    this.storeSync(applied.superseded)
    this.storeSync(applied.revision)
    return applied.revision
  }

  async listAll(): Promise<readonly MemoryRecord[]> {
    return this.snapshot()
  }

  async stats(): Promise<MemoryStoreStats> {
    const byScope: Record<string, number> = {}
    const byKind: Record<string, number> = {}
    const bySource: Record<string, number> = {}
    for (const record of this.records.values()) {
      const key = scopeKey({
        scope: record.scope,
        ownerId: record.ownerId,
        ...(record.projectId === undefined ? {} : { projectId: record.projectId }),
      })
      byScope[key] = (byScope[key] ?? 0) + 1
      byKind[record.kind] = (byKind[record.kind] ?? 0) + 1
      const client = record.source.client?.trim() || "unknown"
      bySource[client] = (bySource[client] ?? 0) + 1
    }
    return { total: this.records.size, byScope, byKind, bySource }
  }

  /** Snapshot for JSON persistence and replay tests. */
  snapshot(): readonly MemoryRecord[] {
    return [...this.records.values()].sort((a, b) => a.id.localeCompare(b.id))
  }

  /**
   * Restore persisted records without write-time normalization or dedupe.
   * Loading an existing snapshot must preserve its stored content verbatim.
   */
  loadRecords(records: readonly MemoryRecord[]): void {
    for (const record of records) {
      const issues = validateMemoryRecord(record)
      if (issues.length > 0) throw new MemoryValidationError(issues)
    }
    for (const record of records) this.storeSync(record)
  }

  private upsertSync(record: MemoryRecord): void {
    const issues = validateMemoryRecord(record)
    if (issues.length > 0) throw new MemoryValidationError(issues)
    const prepared = prepareRecordForUpsert(record, [...this.records.values()])
    if (prepared === null) return
    this.storeSync(prepared)
    this.consolidateSync()
  }

  private consolidateSync(): void {
    const changes = consolidateRecordsSafely([...this.records.values()], this.conflictStrategy)
    if (changes.length === 0) return
    try {
      for (const changed of changes) this.storeSync(changed)
    } catch (error) {
      logFactConsolidationError(error)
    }
  }

  private storeSync(record: MemoryRecord): void {
    this.index.remove(record.id)
    this.records.set(record.id, record)
    this.index.add(record.id, {
      title: record.title,
      text: record.text,
      facts: factValuesText(record.facts),
      ...(record.tags === undefined ? {} : { tags: record.tags }),
    })
  }

  private deleteSync(id: string): void {
    if (!this.records.has(id)) return
    this.records.delete(id)
    this.index.remove(id)
    // Feedback is evidence about a record; it must not outlive the record.
    for (const [feedbackId, entry] of [...this.feedback]) {
      if (entry.recordId === id) this.feedback.delete(feedbackId)
    }
  }
}
