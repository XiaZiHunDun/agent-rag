import {
  FeedbackValidationError,
  MemoryValidationError,
  recordMatchesScope,
  resolveFeedbackLimit,
  resolveLimit,
  scopeKey,
  validateMemoryFeedback,
  validateMemoryRecord,
  validateScopeRef,
} from "@agent-rag/core"
import type {
  ConflictStrategy,
  FeedbackQuery,
  FeedbackStatsQuery,
  ForgottenFact,
  MarkExpiredOptions,
  MemoryFacts,
  MemoryFeedback,
  MemoryFeedbackStats,
  MemoryHit,
  MemoryQuery,
  MemoryRecord,
  MemoryScopeRef,
  MemorySource,
  MemoryStoreStats,
  TextMemoryStore,
} from "@agent-rag/core"
import { prepareRecordForUpsert } from "./fact-upsert.ts"
import {
  consolidateRecordsSafely,
  logFactConsolidationError,
} from "./fact-consolidation.ts"
import { factValuesText, tokenize } from "./text-index.ts"
import {
  expiredChanges,
  filterExpiredHits,
  resolveMarkExpiredInput,
  resolveTtlDays,
} from "./expiry.ts"

/** Minimal SQL client contract; pg.Pool and PGlite both satisfy it. */
export interface SqlClient {
  query<T = Record<string, unknown>>(
    text: string,
    params?: readonly unknown[],
  ): Promise<{ rows: T[]; rowCount?: number | null; affectedRows?: number }>
}

interface MemoryRow {
  readonly id: string
  readonly schema_version: number
  readonly scope: string
  readonly owner_id: string
  readonly project_id: string
  readonly kind: string
  readonly title: string
  readonly text: string
  readonly facts: unknown
  readonly tags: unknown
  readonly source: unknown
  readonly confidence: number
  readonly sensitivity: string
  readonly status: string
  readonly valid_from: unknown
  readonly valid_to: unknown
  readonly created_at: unknown
  readonly updated_at: unknown
  readonly supersedes: unknown
  readonly checksum: string
}

const TABLE = "agent_rag_memory"
const FEEDBACK_TABLE = "agent_rag_feedback"

interface FeedbackRow {
  readonly id: string
  readonly record_id: string
  readonly owner_id: string
  readonly project_id: string
  readonly surface: string
  readonly action: string
  readonly query_text: string
  readonly reason: string | null
  readonly source_client: string | null
  readonly occurred_at: unknown
  readonly created_at: unknown
}

function rowToFeedback(row: FeedbackRow): MemoryFeedback {
  return {
    id: row.id,
    ownerId: row.owner_id,
    ...(row.project_id === "" ? {} : { projectId: row.project_id }),
    recordId: row.record_id,
    surface: row.surface as MemoryFeedback["surface"],
    action: row.action as MemoryFeedback["action"],
    ...(row.query_text === "" ? {} : { query: row.query_text }),
    ...(row.reason === null ? {} : { reason: row.reason }),
    ...(row.source_client === null ? {} : { sourceClient: row.source_client }),
    occurredAt: iso(row.occurred_at) ?? new Date(0).toISOString(),
    createdAt: iso(row.created_at) ?? new Date(0).toISOString(),
  }
}

function iso(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined
  if (value instanceof Date) return value.toISOString()
  return String(value)
}

function presentFacts(value: unknown): MemoryFacts | undefined {
  if (value === null || value === undefined) return undefined
  if (typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0) {
    return undefined
  }
  return value as MemoryFacts
}

function presentList<T>(value: unknown): readonly T[] | undefined {
  if (value === null || value === undefined) return undefined
  if (Array.isArray(value) && value.length === 0) return undefined
  return value as readonly T[]
}

function rowToRecord(row: MemoryRow): MemoryRecord {
  const facts = presentFacts(row.facts)
  const tags = presentList<string>(row.tags)
  const supersedes = presentList<string>(row.supersedes)
  return {
    id: row.id,
    schemaVersion: 1,
    scope: row.scope as MemoryRecord["scope"],
    ownerId: row.owner_id,
    ...(row.project_id ? { projectId: row.project_id } : {}),
    kind: row.kind as MemoryRecord["kind"],
    title: row.title,
    text: row.text,
    ...(facts === undefined ? {} : { facts }),
    ...(tags === undefined ? {} : { tags }),
    source: row.source as MemorySource,
    confidence: row.confidence,
    sensitivity: row.sensitivity as MemoryRecord["sensitivity"],
    ...(row.status === "candidate"
      ? { status: "candidate" as const }
      : row.status === "superseded"
        ? { status: "superseded" as const }
        : {}),
    ...(iso(row.valid_from) === undefined ? {} : { validFrom: iso(row.valid_from) }),
    ...(iso(row.valid_to) === undefined ? {} : { validTo: iso(row.valid_to) }),
    createdAt: iso(row.created_at) ?? new Date(0).toISOString(),
    updatedAt: iso(row.updated_at) ?? new Date(0).toISOString(),
    ...(supersedes === undefined ? {} : { supersedes }),
    checksum: row.checksum,
  }
}

function searchTextOf(record: MemoryRecord): { text: string; tokens: string } {
  const raw = `${record.title}\n${record.text}\n${factValuesText(record.facts)}\n${(record.tags ?? []).join(" ")}`
  return { text: raw, tokens: [...new Set(tokenize(raw))].join(" ") }
}

function queryTokens(text: string): string {
  // OR semantics, matching the in-memory BM25 index: any query term counts.
  return [...new Set(tokenize(text))].join(" | ")
}

/**
 * Postgres-backed text store.
 *
 * Records live in a regular table; a tokenized column is fed into `tsvector`
 * so Chinese bigrams and Latin words both work with the `simple` configuration.
 * The SQL client is injected, so WFXM can reuse its pool and tests can use PGlite.
 */
export interface PostgresTextStoreOptions {
  /** Default TTL in days for searches; defaults to 180. */
  readonly ttlDays?: number
  /** Conflict resolution strategy applied on write consolidation. */
  readonly conflictStrategy?: ConflictStrategy
}

export class PostgresTextStore implements TextMemoryStore {
  private readonly client: SqlClient
  private readonly ttlDays: number
  private readonly conflictStrategy: ConflictStrategy | undefined

  private constructor(
    client: SqlClient,
    ttlDays: number,
    conflictStrategy: ConflictStrategy | undefined,
  ) {
    this.client = client
    this.ttlDays = ttlDays
    this.conflictStrategy = conflictStrategy
  }

  static async open(
    client: SqlClient,
    options: PostgresTextStoreOptions = {},
  ): Promise<PostgresTextStore> {
    const store = new PostgresTextStore(
      client,
      resolveTtlDays(options.ttlDays),
      options.conflictStrategy,
    )
    await store.init()
    return store
  }

  async upsert(record: MemoryRecord): Promise<void> {
    const issues = validateMemoryRecord(record)
    if (issues.length > 0) throw new MemoryValidationError(issues)
    const existing = await this.client.query<MemoryRow>(
      `SELECT * FROM ${TABLE}
       WHERE status <> 'superseded'
         AND (id=$1 OR (scope=$2 AND owner_id=$3 AND project_id=$4))`,
      [record.id, record.scope, record.ownerId, record.projectId ?? ""],
    )
    const prepared = prepareRecordForUpsert(record, existing.rows.map(rowToRecord))
    if (prepared === null) return
    await this.writeRecord(prepared)
    await this.consolidate(prepared)
  }

  private async consolidate(record: MemoryRecord): Promise<void> {
    try {
      const result = await this.client.query<MemoryRow>(
        `SELECT * FROM ${TABLE}
         WHERE scope=$1 AND owner_id=$2 AND project_id=$3`,
        [record.scope, record.ownerId, record.projectId ?? ""],
      )
      const changes = consolidateRecordsSafely(
        result.rows.map(rowToRecord),
        this.conflictStrategy,
      )
      for (const changed of changes) await this.writeRecord(changed)
    } catch (error) {
      logFactConsolidationError(error)
    }
  }

  private async writeRecord(record: MemoryRecord): Promise<void> {
    const search = searchTextOf(record)
    await this.client.query(
      `INSERT INTO ${TABLE} (
        id, schema_version, scope, owner_id, project_id, kind, title, text,
        facts, tags, source, confidence, sensitivity, status, valid_from, valid_to,
        created_at, updated_at, supersedes, checksum, search_text, search_vector
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11::jsonb,$12,$13,$14,$15,$16,
        $17,$18,$19::jsonb,$20,$21,to_tsvector('simple',$21)
      )
      ON CONFLICT (id) DO UPDATE SET
        schema_version=EXCLUDED.schema_version,
        scope=EXCLUDED.scope,
        owner_id=EXCLUDED.owner_id,
        project_id=EXCLUDED.project_id,
        kind=EXCLUDED.kind,
        title=EXCLUDED.title,
        text=EXCLUDED.text,
        facts=EXCLUDED.facts,
        tags=EXCLUDED.tags,
        source=EXCLUDED.source,
        confidence=EXCLUDED.confidence,
        sensitivity=EXCLUDED.sensitivity,
        status=EXCLUDED.status,
        valid_from=EXCLUDED.valid_from,
        valid_to=EXCLUDED.valid_to,
        updated_at=EXCLUDED.updated_at,
        supersedes=EXCLUDED.supersedes,
        checksum=EXCLUDED.checksum,
        search_text=EXCLUDED.search_text,
        search_vector=EXCLUDED.search_vector`,
      [
        record.id,
        record.schemaVersion,
        record.scope,
        record.ownerId,
        record.projectId ?? "",
        record.kind,
        record.title,
        record.text,
        JSON.stringify(record.facts ?? {}),
        JSON.stringify(record.tags ?? []),
        JSON.stringify(record.source),
        record.confidence,
        record.sensitivity,
        record.status ?? "confirmed",
        record.validFrom ?? null,
        record.validTo ?? null,
        record.createdAt,
        record.updatedAt,
        JSON.stringify(record.supersedes ?? []),
        record.checksum ?? "",
        search.tokens,
      ],
    )
  }

  async upsertMany(records: readonly MemoryRecord[]): Promise<void> {
    for (const record of records) {
      const issues = validateMemoryRecord(record)
      if (issues.length > 0) throw new MemoryValidationError(issues)
    }
    for (const record of records) await this.upsert(record)
  }

  async get(id: string): Promise<MemoryRecord | null> {
    const result = await this.client.query<MemoryRow>(
      `SELECT * FROM ${TABLE} WHERE id=$1 LIMIT 1`,
      [id],
    )
    const row = result.rows[0]
    return row ? rowToRecord(row) : null
  }

  async delete(id: string): Promise<void> {
    await this.client.query(`DELETE FROM ${FEEDBACK_TABLE} WHERE record_id=$1`, [id])
    await this.client.query(`DELETE FROM ${TABLE} WHERE id=$1`, [id])
  }

  async deleteScope(scope: MemoryScopeRef): Promise<number> {
    const issues = validateScopeRef(scope)
    if (issues.length > 0) throw new Error(`invalid scope: ${issues.join("; ")}`)
    await this.client.query(
      `DELETE FROM ${FEEDBACK_TABLE}
       WHERE record_id IN (
         SELECT id FROM ${TABLE} WHERE scope=$1 AND owner_id=$2 AND project_id=$3
       )`,
      [scope.scope, scope.ownerId, scope.projectId ?? ""],
    )
    const result = await this.client.query(
      `DELETE FROM ${TABLE} WHERE scope=$1 AND owner_id=$2 AND project_id=$3`,
      [scope.scope, scope.ownerId, scope.projectId ?? ""],
    )
    return result.affectedRows ?? result.rowCount ?? 0
  }

  async search(query: MemoryQuery): Promise<readonly MemoryHit[]> {
    const issues = validateScopeRef(query.scope)
    if (issues.length > 0) throw new Error(`invalid scope: ${issues.join("; ")}`)
    const now = query.now ?? new Date().toISOString()
    const limit = resolveLimit(query.limit)
    const ttlDays = resolveTtlDays(query.ttlDays ?? this.ttlDays)
    const tokens = queryTokens(query.text)

    const where: string[] = [
      "scope=$1",
      "owner_id=$2",
      "project_id=$3",
      "status <> 'superseded'",
    ]
    const params: unknown[] = [query.scope.scope, query.scope.ownerId, query.scope.projectId ?? ""]
    let rank = "0::float8"

    if (tokens) {
      params.push(tokens)
      const index = params.length
      where.push(`search_vector @@ to_tsquery('simple', $${index})`)
      rank = `ts_rank_cd(search_vector, to_tsquery('simple', $${index}))`
    }
    if (!query.includeSensitive) where.push("sensitivity <> 'secret'")
    if (!query.includeExpired) {
      params.push(now)
      where.push(`(valid_to IS NULL OR valid_to > $${params.length}::timestamptz)`)
    }
    const minConfidence = query.minConfidence ?? 0
    if (minConfidence > 0) {
      params.push(minConfidence)
      where.push(`confidence >= $${params.length}`)
    }
    if (query.kinds && query.kinds.length > 0) {
      const placeholders = query.kinds.map((kind) => {
        params.push(kind)
        return `$${params.length}`
      })
      where.push(`kind IN (${placeholders.join(",")})`)
    }
    if (query.tags && query.tags.length > 0) {
      // Filter in SQL so tags do not interact with LIMIT; the JS check below
      // stays as a guard for rows written by older schemas.
      params.push([...query.tags])
      where.push(`tags ?| $${params.length}::text[]`)
    }
    const result = await this.client.query<MemoryRow & { rank: number }>(
      `SELECT *, ${rank} AS rank FROM ${TABLE}
       WHERE ${where.join(" AND ")}
       ORDER BY rank DESC, updated_at DESC`,
      params,
    )

    const tags = new Set(query.tags ?? [])
    const hits = result.rows
      .map((row) => {
        const record = rowToRecord(row)
        return { record, score: Number(row.rank ?? 0), matchedTerms: [] as string[] }
      })
      .filter(({ record }) => {
        if (!recordMatchesScope(record, query.scope)) return false
        if (tags.size > 0) {
          const recordTags = record.tags ?? []
          if (!recordTags.some((tag) => tags.has(tag))) return false
        }
        return true
      })
    return filterExpiredHits(hits, now, ttlDays).slice(0, limit)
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
    const result =
      scope === undefined
        ? await this.client.query<MemoryRow>(`SELECT * FROM ${TABLE}`)
        : await this.client.query<MemoryRow>(
            `SELECT * FROM ${TABLE} WHERE scope=$1 AND owner_id=$2 AND project_id=$3`,
            [scope.scope, scope.ownerId, scope.projectId ?? ""],
          )
    const { changed, forgotten } = expiredChanges(result.rows.map(rowToRecord), now, ttlDays)
    for (const record of changed) await this.writeRecord(record)
    return forgotten
  }

  async listAll(): Promise<readonly MemoryRecord[]> {
    const result = await this.client.query<MemoryRow>(`SELECT * FROM ${TABLE} ORDER BY id`)
    return result.rows.map(rowToRecord)
  }

  async stats(): Promise<MemoryStoreStats> {
    const result = await this.client.query<{
      scope: string
      owner_id: string
      project_id: string
      kind: string
      source_client: string
      count: string | number
    }>(
      `SELECT scope, owner_id, project_id, kind,
              COALESCE(NULLIF(BTRIM(source->>'client'), ''), 'unknown') AS source_client,
              COUNT(*) AS count
       FROM ${TABLE}
       GROUP BY scope, owner_id, project_id, kind,
                COALESCE(NULLIF(BTRIM(source->>'client'), ''), 'unknown')`,
    )
    const byScope: Record<string, number> = {}
    const byKind: Record<string, number> = {}
    const bySource: Record<string, number> = {}
    let total = 0
    for (const row of result.rows) {
      const count = Number(row.count)
      total += count
      const key = scopeKey({
        scope: row.scope as MemoryRecord["scope"],
        ownerId: row.owner_id,
        ...(row.project_id ? { projectId: row.project_id } : {}),
      })
      byScope[key] = (byScope[key] ?? 0) + count
      byKind[row.kind] = (byKind[row.kind] ?? 0) + count
      bySource[row.source_client] = (bySource[row.source_client] ?? 0) + count
    }
    return { total, byScope, byKind, bySource }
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
      const result = await this.client.query(
        `INSERT INTO ${FEEDBACK_TABLE} (
           id, record_id, owner_id, project_id, surface, action, query_text,
           reason, source_client, occurred_at, created_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (id) DO NOTHING`,
        [
          entry.id,
          entry.recordId,
          entry.ownerId,
          entry.projectId ?? "",
          entry.surface,
          entry.action,
          entry.query ?? "",
          entry.reason ?? null,
          entry.sourceClient ?? null,
          entry.occurredAt,
          entry.createdAt,
        ],
      )
      if (Number(result.affectedRows ?? result.rowCount ?? 0) > 0) accepted += 1
      else duplicates += 1
    }
    return { accepted, duplicates }
  }

  async listFeedback(query: FeedbackQuery): Promise<readonly MemoryFeedback[]> {
    const limit = resolveFeedbackLimit(query.limit)
    const { where, params } = this.feedbackWhere(query)
    params.push(limit)
    const result = await this.client.query<FeedbackRow>(
      `SELECT * FROM ${FEEDBACK_TABLE} WHERE ${where.join(" AND ")}
       ORDER BY occurred_at DESC, id ASC LIMIT $${params.length}`,
      params,
    )
    return result.rows.map(rowToFeedback)
  }

  async feedbackStats(query: FeedbackStatsQuery): Promise<MemoryFeedbackStats> {
    const { where, params } = this.feedbackWhere(query)
    const result = await this.client.query<{
      action: string
      surface: string
      count: string | number
    }>(
      `SELECT action, surface, COUNT(*) AS count FROM ${FEEDBACK_TABLE}
       WHERE ${where.join(" AND ")} GROUP BY action, surface`,
      params,
    )
    const byAction: Record<string, number> = {}
    const bySurface: Record<string, number> = {}
    let total = 0
    for (const row of result.rows) {
      const count = Number(row.count)
      total += count
      byAction[row.action] = (byAction[row.action] ?? 0) + count
      bySurface[row.surface] = (bySurface[row.surface] ?? 0) + count
    }
    return { total, byAction, bySurface }
  }

  private feedbackWhere(query: FeedbackQuery | FeedbackStatsQuery): {
    where: string[]
    params: unknown[]
  } {
    const where = ["owner_id=$1"]
    const params: unknown[] = [query.ownerId]
    if (query.projectId !== undefined) {
      params.push(query.projectId)
      where.push(`project_id=$${params.length}`)
    }
    if ("recordId" in query && query.recordId !== undefined) {
      params.push(query.recordId)
      where.push(`record_id=$${params.length}`)
    }
    if ("surface" in query && query.surface !== undefined) {
      params.push(query.surface)
      where.push(`surface=$${params.length}`)
    }
    if ("action" in query && query.action !== undefined) {
      params.push(query.action)
      where.push(`action=$${params.length}`)
    }
    if (query.since !== undefined) {
      params.push(query.since)
      where.push(`occurred_at >= $${params.length}::timestamptz`)
    }
    if (query.until !== undefined) {
      params.push(query.until)
      where.push(`occurred_at <= $${params.length}::timestamptz`)
    }
    return { where, params }
  }

  private async init(): Promise<void> {
    await this.client.query(
      `CREATE TABLE IF NOT EXISTS ${TABLE} (
        id TEXT PRIMARY KEY,
        schema_version INTEGER NOT NULL,
        scope TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        project_id TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        text TEXT NOT NULL,
        facts JSONB NOT NULL DEFAULT '{}'::jsonb,
        tags JSONB NOT NULL DEFAULT '[]'::jsonb,
        source JSONB NOT NULL,
        confidence DOUBLE PRECISION NOT NULL,
        sensitivity TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'confirmed',
        valid_from TIMESTAMPTZ,
        valid_to TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL,
        supersedes JSONB NOT NULL DEFAULT '[]'::jsonb,
        checksum TEXT NOT NULL,
        search_text TEXT NOT NULL,
        search_vector TSVECTOR NOT NULL
      )`,
    )
    await this.client.query(
      `ALTER TABLE ${TABLE} ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'confirmed'`,
    )
    await this.client.query(
      `CREATE INDEX IF NOT EXISTS ${TABLE}_scope_idx
       ON ${TABLE} (scope, owner_id, project_id, updated_at DESC)`,
    )
    await this.client.query(
      `CREATE INDEX IF NOT EXISTS ${TABLE}_fts_idx
       ON ${TABLE} USING GIN (search_vector)`,
    )
    await this.client.query(
      `CREATE TABLE IF NOT EXISTS ${FEEDBACK_TABLE} (
        id TEXT PRIMARY KEY,
        record_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        project_id TEXT NOT NULL DEFAULT '',
        surface TEXT NOT NULL,
        action TEXT NOT NULL,
        query_text TEXT NOT NULL DEFAULT '',
        reason TEXT,
        source_client TEXT,
        occurred_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL
      )`,
    )
    await this.client.query(
      `CREATE INDEX IF NOT EXISTS ${FEEDBACK_TABLE}_owner_idx
       ON ${FEEDBACK_TABLE} (owner_id, project_id, occurred_at DESC)`,
    )
    await this.client.query(
      `CREATE INDEX IF NOT EXISTS ${FEEDBACK_TABLE}_record_idx
       ON ${FEEDBACK_TABLE} (record_id)`,
    )
  }
}

export { searchTextOf }
