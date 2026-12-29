import type {
  MemoryFacts,
  MemoryHit,
  MemoryKind,
  MemoryQuery,
  MemorySensitivity,
  ProjectLocator,
  TextMemoryStore,
} from "@agent-rag/core"
import {
  MAX_FEEDBACK_LIMIT,
  MAX_MEMORY_LIMIT,
  buildMemoryContext,
  buildRankingProfile,
  rankHitsByFeedback,
  resolveLimit,
  type MemoryContextResult,
} from "@agent-rag/core"

/** Kinds that are injected even when they do not match the current goal. */
export const PINNED_USER_KINDS: readonly MemoryKind[] = ["profile", "preference", "commitment"]

/**
 * Candidates are model-inferred and not yet confirmed by the owner, so they are
 * filtered out of recall/injection by default (docs/15 §十七). We overscan and
 * then trim so a few candidates don't shrink the result set below the limit.
 */
const CANDIDATE_OVERSCAN = 3

export async function searchVisible(
  store: TextMemoryStore,
  query: MemoryQuery,
  includeCandidates: boolean,
): Promise<readonly MemoryHit[]> {
  if (includeCandidates) return store.search(query)
  const limit = resolveLimit(query.limit)
  const hits = await store.search({
    ...query,
    limit: Math.min(MAX_MEMORY_LIMIT, limit * CANDIDATE_OVERSCAN),
  })
  return hits
    .filter((hit) => hit.record.status !== "candidate")
    .slice(0, limit)
}

export interface MemoryInjectionRequest {
  readonly ownerId: string
  readonly projectId?: string
  /** Record ids already injected this turn (e.g. butler desk recall); omitted from text. */
  readonly excludeRecordIds?: readonly string[]
  /** Current task goal; also used as the recall query. */
  readonly goal: string
  /** Changed / relevant file paths, appended to the recall query. */
  readonly files?: readonly string[]
  /** Character budget for the rendered block. */
  readonly maxChars?: number
  readonly includeSensitive?: boolean
  readonly pinnedLimit?: number
  readonly userLimit?: number
  readonly projectLimit?: number
  /** Evaluation clock; defaults to now. */
  readonly now?: string
}

export interface MemoryInjectionResult extends MemoryContextResult {
  readonly userHits: readonly MemoryHit[]
  readonly projectHits: readonly MemoryHit[]
}

function buildQuery(request: MemoryInjectionRequest): string {
  return [request.goal, ...(request.files ?? [])]
    .map((part) => part.trim())
    .filter(Boolean)
    .join("\n")
}

/**
 * Collect user + project hits for a task and render the injectable block.
 *
 * User memory is always seeded with the pinned profile/preferences so a
 * personal assistant keeps a consistent persona even for unrelated tasks.
 */
function withoutExcluded(
  hits: readonly MemoryHit[],
  exclude: ReadonlySet<string>,
): readonly MemoryHit[] {
  if (exclude.size === 0) return hits
  return hits.filter((hit) => !exclude.has(hit.record.id))
}

export async function collectInjection(
  store: TextMemoryStore,
  request: MemoryInjectionRequest,
): Promise<MemoryInjectionResult> {
  const query = buildQuery(request)
  const exclude = new Set(
    (request.excludeRecordIds ?? [])
      .map((id) => id.trim())
      .filter((id) => id !== ""),
  )
  const includeSensitive = request.includeSensitive ?? false
  const now = request.now === undefined ? {} : { now: request.now }
  const userScope = { scope: "user" as const, ownerId: request.ownerId }
  const pinnedLimit = request.pinnedLimit ?? 3
  const userLimit = request.userLimit ?? 6
  const projectLimit = request.projectLimit ?? 8

  const [pinnedRaw, userMatchedRaw, projectHitsRaw, feedback] = await Promise.all([
    searchVisible(store, {
      scope: userScope,
      text: "",
      kinds: PINNED_USER_KINDS,
      limit: Math.min(MAX_MEMORY_LIMIT, pinnedLimit * 2),
      includeSensitive,
      ...now,
    }, false),
    query
      ? searchVisible(store, {
          scope: userScope,
          text: query,
          limit: Math.min(MAX_MEMORY_LIMIT, userLimit * 2),
          includeSensitive,
          ...now,
        }, false)
      : Promise.resolve([] as readonly MemoryHit[]),
    request.projectId
      ? searchVisible(store, {
          scope: { scope: "project", ownerId: request.ownerId, projectId: request.projectId },
          text: query,
          limit: Math.min(MAX_MEMORY_LIMIT, projectLimit * 2),
          includeSensitive,
          ...now,
        }, false)
      : Promise.resolve([] as readonly MemoryHit[]),
    store.listFeedback({ ownerId: request.ownerId, limit: MAX_FEEDBACK_LIMIT }),
  ])
  const rankingProfile = buildRankingProfile(
    feedback,
    request.now === undefined ? {} : { now: request.now },
  )

  const pinned = rankHitsByFeedback(
    withoutExcluded(pinnedRaw, exclude),
    rankingProfile,
    { limit: pinnedLimit },
  )
  const userMatched = rankHitsByFeedback(
    withoutExcluded(userMatchedRaw, exclude),
    rankingProfile,
    { limit: userLimit },
  )
  const projectHits = rankHitsByFeedback(
    withoutExcluded(projectHitsRaw, exclude),
    rankingProfile,
    { limit: projectLimit },
  )

  const seen = new Set(pinned.map((hit) => hit.record.id))
  const userHits = [...pinned, ...userMatched.filter((hit) => !seen.has(hit.record.id))]

  const context = buildMemoryContext({
    user: userHits,
    project: projectHits,
    ...(request.maxChars === undefined ? {} : { maxChars: request.maxChars }),
  })

  return { ...context, userHits, projectHits }
}

export type TaskMemoryStatus = "completed" | "failed" | "partial"

export interface MemoryItemInput {
  readonly kind: MemoryKind
  readonly title: string
  readonly text: string
  readonly tags?: readonly string[]
  readonly confidence?: number
  readonly sensitivity?: MemorySensitivity
}

export interface TaskReportInput {
  /** Use a projectId obtained from ProjectRegistry. */
  readonly projectId?: string
  /** Or let the server resolve it from a remote/path/name. */
  readonly project?: ProjectLocator
  readonly taskId: string
  readonly goal: string
  readonly summary: string
  readonly status: TaskMemoryStatus
  readonly changedFiles?: readonly string[]
  readonly tests?: {
    readonly command: string
    readonly passed: boolean
    readonly summary?: string
  }
  readonly items?: readonly MemoryItemInput[]
  /** Assistant name recorded in source.client, e.g. "dsh-wfxm". */
  readonly client?: string
  readonly occurredAt?: string
}

export interface SessionFactInput {
  readonly title: string
  readonly text: string
  readonly kind?: MemoryKind
  readonly tags?: readonly string[]
  readonly confidence?: number
  readonly sensitivity?: MemorySensitivity
  /**
   * `candidate` (default) keeps an inferred fact out of recall/injection until
   * the owner confirms it; `confirmed` writes it as an owner-approved fact.
   */
  readonly status?: "candidate" | "confirmed"
}

export interface SessionProfileInput {
  readonly displayName?: string
  readonly communicationStyle?: string
  readonly preferences?: readonly string[]
  readonly commitments?: readonly string[]
  readonly relationships?: readonly {
    readonly name: string
    readonly relation: string
    readonly notes?: string
  }[]
}

export interface SessionReportInput {
  readonly sessionId: string
  readonly summary: string
  readonly profile?: SessionProfileInput
  readonly facts?: readonly SessionFactInput[]
  readonly client?: string
  readonly occurredAt?: string
}

export interface ReportResult {
  readonly projectId?: string
  readonly written: number
  readonly recordIds: readonly string[]
  readonly issues: readonly string[]
}

export interface RecallRequest {
  readonly ownerId?: string
  readonly projectId?: string
  readonly text: string
  readonly limit?: number
  readonly kinds?: readonly MemoryKind[]
  readonly tags?: readonly string[]
  readonly minConfidence?: number
  readonly includeSensitive?: boolean
  readonly includeExpired?: boolean
  /** Review mode: include unconfirmed candidates. Default false. */
  readonly includeCandidates?: boolean
  /** Ranking mode: `"score"` (default), `"salience"` (confidence * recency * accessCount) or `"feedback"` (score * ranking_profile weight). */
  readonly rankBy?: "score" | "salience" | "feedback"
  /** When true, increment `facts.accessCount` for returned hits. Default false. */
  readonly trackAccess?: boolean
}

export interface RememberRequest {
  readonly ownerId?: string
  readonly scope?: "user" | "project"
  readonly projectId?: string
  readonly kind: MemoryKind
  readonly title: string
  readonly text: string
  readonly facts?: MemoryFacts
  readonly tags?: readonly string[]
  /** Ids of records this write replaces, within the same scope. */
  readonly supersedes?: readonly string[]
  readonly confidence?: number
  readonly sensitivity?: MemorySensitivity
  readonly client?: string
  readonly validFrom?: string
  readonly validTo?: string
}
