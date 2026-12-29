import {
  MAX_FEEDBACK_LIMIT,
  MAX_MEMORY_LIMIT,
  assertSupersedeTargetsInScope,
  buildRankingProfile,
  projectAndStore,
  rankHitsByFeedback,
  rankHitsBySalience,
  resolveLimit,
  retireSupersededRecords,
  type MemoryHit,
  type MemoryQuery,
  type MemoryRecord,
  type MemoryScopeRef,
  type MemoryStatsOptions,
  type MemoryStoreStats,
  type ProjectionCheckpointStore,
  type ProjectionContext,
  type ProjectionEvent,
  type ProjectionRunReport,
  type Projector,
  type TextMemoryStore,
} from "@agent-rag/core"
import {
  collectInjection,
  searchVisible,
  type MemoryInjectionRequest,
  type MemoryInjectionResult,
} from "./injection.ts"

export interface AgentRagClientOptions {
  readonly store: TextMemoryStore
  readonly checkpointStore?: ProjectionCheckpointStore
  readonly projectors?: readonly Projector[]
}

/**
 * Thin facade used by WFXM runtimes.
 *
 * The butler runtime and task runtime each register their own projectors and
 * pass events with an explicit scope; the client never guesses a scope.
 */
export class AgentRagClient {
  private readonly store: TextMemoryStore
  private readonly checkpointStore?: ProjectionCheckpointStore
  private readonly projectors = new Map<string, Projector>()

  constructor(options: AgentRagClientOptions) {
    this.store = options.store
    this.checkpointStore = options.checkpointStore
    for (const projector of options.projectors ?? []) this.register(projector)
  }

  register(projector: Projector): void {
    this.projectors.set(projector.name, projector)
  }

  async project(
    projectorName: string,
    events: readonly ProjectionEvent[],
    context: ProjectionContext,
  ): Promise<ProjectionRunReport> {
    const projector = this.projectors.get(projectorName)
    if (!projector) throw new Error(`unknown projector: ${projectorName}`)
    return projectAndStore(
      projector,
      events,
      context,
      {
        upsertMany: async (records) => {
          for (const record of records) {
            await assertSupersedeTargetsInScope(this.store, record)
          }
          await this.store.upsertMany(records)
          for (const record of records) {
            await retireSupersededRecords(this.store, record)
          }
        },
      },
      {
        ...(this.checkpointStore === undefined
          ? {}
          : { checkpointStore: this.checkpointStore }),
      },
    )
  }

  async recall(query: MemoryQuery): Promise<readonly MemoryHit[]> {
    let hits: readonly MemoryHit[]
    if (query.rankBy === "salience") {
      const limit = resolveLimit(query.limit)
      const candidateQuery: MemoryQuery = {
        ...query,
        limit: Math.min(MAX_MEMORY_LIMIT, limit * 3),
      }
      const candidates = await searchVisible(
        this.store,
        candidateQuery,
        query.includeCandidates === true,
      )
      // When a text query is given, keep salience reranking within the relevant
      // score band so unrelated recent records do not displace strong matches.
      const hasText = typeof query.text === "string" && query.text.trim() !== ""
      const maxScore = candidates.reduce((best, hit) => Math.max(best, hit.score), 0)
      const eligible =
        hasText && maxScore > 0
          ? candidates.filter((hit) => hit.score >= maxScore * 0.35)
          : candidates
      hits = rankHitsBySalience(eligible, {
        now: query.now ?? new Date().toISOString(),
        limit,
      })
    } else if (query.rankBy === "feedback") {
      const limit = resolveLimit(query.limit)
      const candidateQuery: MemoryQuery = {
        ...query,
        limit: Math.min(MAX_MEMORY_LIMIT, limit * 3),
      }
      const candidates = await searchVisible(
        this.store,
        candidateQuery,
        query.includeCandidates === true,
      )
      const feedback = await this.store.listFeedback({
        ownerId: query.scope.ownerId,
        limit: MAX_FEEDBACK_LIMIT,
      })
      const profile = buildRankingProfile(
        feedback,
        query.now === undefined ? {} : { now: query.now },
      )
      hits = rankHitsByFeedback(candidates, profile, { limit })
    } else {
      hits = await searchVisible(this.store, query, query.includeCandidates === true)
    }
    if (query.trackAccess === true && this.store.touchAccess !== undefined) {
      await this.store.touchAccess(hits.map((hit) => hit.record.id))
    }
    return hits
  }

  /** Recall user + project memory and render an injectable system-prompt block. */
  async inject(request: MemoryInjectionRequest): Promise<MemoryInjectionResult> {
    return collectInjection(this.store, request)
  }

  /** Writes the record, then closes the validity window of superseded ones. */
  async remember(record: MemoryRecord): Promise<readonly string[]> {
    // Validate first so a rejected cross-scope supersedes leaves no record behind.
    await assertSupersedeTargetsInScope(this.store, record)
    await this.store.upsert(record)
    return retireSupersededRecords(this.store, record)
  }

  async get(id: string): Promise<MemoryRecord | null> {
    return this.store.get(id)
  }

  async forget(scope: MemoryScopeRef): Promise<number> {
    return this.store.deleteScope(scope)
  }

  async stats(options?: MemoryStatsOptions): Promise<MemoryStoreStats> {
    const stats = await this.store.stats()
    // Keep the legacy no-argument call returning every breakdown the store
    // provides; callers that pass options explicitly select what they need.
    if (options === undefined) return stats
    return {
      total: stats.total,
      byScope: stats.byScope,
      ...(options.byKind === true ? { byKind: stats.byKind ?? {} } : {}),
      ...(options.bySource === true ? { bySource: stats.bySource ?? {} } : {}),
    }
  }
}
