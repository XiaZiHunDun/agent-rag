import { mkdir } from "node:fs/promises"
import { dirname } from "node:path"
import type { DatabaseSync, StatementSync } from "node:sqlite"
import {
  FeedbackValidationError,
  history as historyRecords,
  listForgotten as listForgottenRecords,
  resolveFeedbackLimit,
  resolveLimit,
  restoreRecords,
  scopeKey,
  validateMemoryFeedback,
  validateScopeRef,
  type ConflictStrategy,
  type FeedbackQuery,
  type FeedbackStatsQuery,
  type ForgottenFact,
  type ForgottenSummary,
  type MarkExpiredOptions,
  type MemoryFeedback,
  type MemoryFeedbackStats,
  type MemoryHit,
  type MemoryQuery,
  type MemoryRecord,
  type MemoryScopeRef,
  type MemoryStoreStats,
  type RestoreTime,
  type TextMemoryStore,
} from "@agent-rag/core"
import { prepareRecordForUpsert } from "./fact-upsert.ts"
import {
  consolidateRecordsSafely,
  logFactConsolidationError,
} from "./fact-consolidation.ts"
import { applyRevision } from "./revision-records.ts"
import { factValuesText, tokenize } from "./text-index.ts"
import {
  expiredChanges,
  filterExpiredHits,
  resolveMarkExpiredInput,
  resolveTtlDays,
} from "./expiry.ts"

interface MemoryRow {
  readonly id: string
  readonly scope: string
  readonly owner_id: string
  readonly project_id: string
  readonly kind: string
  readonly title: string
  readonly text: string
  readonly facts_json: string | null
  readonly tags_json: string
  readonly source_json: string
  readonly confidence: number
  readonly sensitivity: string
  readonly status: string
  readonly valid_from: string | null
  readonly valid_to: string | null
  readonly created_at: string
  readonly updated_at: string
  readonly supersedes_json: string | null
  readonly prev_id: string | null
  readonly reason: string | null
  readonly checksum: string | null
  readonly rank?: number
}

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
  readonly occurred_at: string
  readonly created_at: string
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
    occurredAt: row.occurred_at,
    createdAt: row.created_at,
  }
}

function toMillis(value: string | undefined): number | null {
  if (value === undefined) return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

function uniqueTokens(parts: readonly string[]): string {
  return [...new Set(parts.flatMap((part) => tokenize(part)))].join(" ")
}

function ftsQuery(text: string, terms: readonly string[]): string {
  const quoted = terms.map((term) => `"${term.replace(/"/g, '""')}"`)
  return quoted.length > 0 ? quoted.join(" OR ") : `"${text.replace(/"/g, '""')}"`
}

function matchedTermsFor(record: MemoryRecord, terms: readonly string[]): readonly string[] {
  if (terms.length === 0) return []
  const document = new Set(
    tokenize(
      [
        record.title,
        record.text,
        factValuesText(record.facts),
        (record.tags ?? []).join(" "),
      ].join(" "),
    ),
  )
  return [...new Set(terms)].filter((term) => document.has(term))
}

function rowToRecord(row: MemoryRow): MemoryRecord {
  const facts = row.facts_json === null ? undefined : JSON.parse(row.facts_json)
  const tags = JSON.parse(row.tags_json) as readonly string[]
  const supersedes = row.supersedes_json === null ? undefined : JSON.parse(row.supersedes_json)
  return {
    id: row.id,
    schemaVersion: 1,
    scope: row.scope as MemoryRecord["scope"],
    ownerId: row.owner_id,
    ...(row.project_id === "" ? {} : { projectId: row.project_id }),
    kind: row.kind as MemoryRecord["kind"],
    title: row.title,
    text: row.text,
    ...(facts === undefined ? {} : { facts }),
    ...(tags.length === 0 ? {} : { tags }),
    source: JSON.parse(row.source_json),
    confidence: Number(row.confidence),
    sensitivity: row.sensitivity as MemoryRecord["sensitivity"],
    ...(row.status === "candidate"
      ? { status: "candidate" as const }
      : row.status === "superseded"
        ? { status: "superseded" as const }
        : {}),
    ...(row.valid_from === null ? {} : { validFrom: row.valid_from }),
    ...(row.valid_to === null ? {} : { validTo: row.valid_to }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(supersedes === undefined ? {} : { supersedes }),
    ...(row.prev_id === null || row.prev_id === undefined ? {} : { prevId: row.prev_id }),
    ...(row.reason === null || row.reason === undefined ? {} : { reason: row.reason }),
    ...(row.checksum === null ? {} : { checksum: row.checksum }),
  }
}

/**
 * SQLite FTS5 backed store (prototype).
 *
 * Records, tags and the full-text index live in one SQLite file. Writes run in
 * `BEGIN IMMEDIATE` transactions; readers use WAL, so the server and CLI can
 * share the file without the JSON snapshot's read-refresh dance. Search uses
 * the same unigram/bigram tokenizer as `TextIndex`; FTS5 BM25 ranks with the
 * title weighted 3x. Chinese bigram tokens already encode adjacency, so the
 * in-memory exact-phrase bonus is not ported here (Top-10 matches on the bench
 * corpus; see docs/architecture.md §11). Requires Node's experimental
 * `node:sqlite` module.
 */
export interface SqliteTextStoreOptions {
  /** Default TTL in days for searches; defaults to 180. */
  readonly ttlDays?: number
  /** Conflict resolution strategy applied on write consolidation. */
  readonly conflictStrategy?: ConflictStrategy
}

export class SqliteTextStore implements TextMemoryStore {
  private readonly db: DatabaseSync
  private readonly ttlDays: number
  private readonly conflictStrategy: ConflictStrategy | undefined
  private readonly statements = new Map<string, StatementSync>()

  private constructor(
    db: DatabaseSync,
    ttlDays: number,
    conflictStrategy: ConflictStrategy | undefined,
  ) {
    this.db = db
    this.ttlDays = ttlDays
    this.conflictStrategy = conflictStrategy
  }

  static async open(
    filePath: string,
    options: SqliteTextStoreOptions = {},
  ): Promise<SqliteTextStore> {
    await mkdir(dirname(filePath), { recursive: true })
    // Loaded lazily: importing node:sqlite prints an experimental warning, and
    // the default JSON store must not pay that cost on every CLI invocation.
    const { DatabaseSync } = await import("node:sqlite")
    const db = new DatabaseSync(filePath)
    db.exec("PRAGMA journal_mode = WAL")
    db.exec("PRAGMA synchronous = NORMAL")
    db.exec("PRAGMA temp_store = MEMORY")
    db.exec("PRAGMA busy_timeout = 5000")
    const store = new SqliteTextStore(
      db,
      resolveTtlDays(options.ttlDays),
      options.conflictStrategy,
    )
    store.migrate()
    return store
  }

  /** Reuse prepared statements; bulk loads otherwise re-compile every row. */
  private statement(sql: string): StatementSync {
    const cached = this.statements.get(sql)
    if (cached !== undefined) return cached
    const prepared = this.db.prepare(sql)
    this.statements.set(sql, prepared)
    return prepared
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memory_records (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        text TEXT NOT NULL,
        facts_json TEXT,
        tags_json TEXT NOT NULL,
        source_json TEXT NOT NULL,
        confidence REAL NOT NULL,
        sensitivity TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'confirmed',
        valid_from TEXT,
        valid_to TEXT,
        valid_from_ms INTEGER,
        valid_to_ms INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        supersedes_json TEXT,
        prev_id TEXT,
        reason TEXT,
        checksum TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_memory_scope
        ON memory_records(scope, owner_id, project_id);
      CREATE INDEX IF NOT EXISTS idx_memory_updated
        ON memory_records(updated_at_ms DESC);
      CREATE TABLE IF NOT EXISTS memory_tags (
        record_id TEXT NOT NULL,
        tag TEXT NOT NULL,
        PRIMARY KEY (record_id, tag)
      );
      CREATE INDEX IF NOT EXISTS idx_memory_tags_tag ON memory_tags(tag);
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
        record_id UNINDEXED,
        title_tokens,
        body_tokens,
        tokenize = 'unicode61'
      );
      CREATE TABLE IF NOT EXISTS memory_feedback (
        id TEXT PRIMARY KEY,
        record_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        project_id TEXT NOT NULL DEFAULT '',
        surface TEXT NOT NULL,
        action TEXT NOT NULL,
        query_text TEXT NOT NULL DEFAULT '',
        reason TEXT,
        source_client TEXT,
        occurred_at TEXT NOT NULL,
        occurred_at_ms INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memory_feedback_owner
        ON memory_feedback(owner_id, project_id, occurred_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_memory_feedback_record
        ON memory_feedback(record_id);
    `)
    // Additive migration for databases created before candidates existed.
    const columns = this.db.prepare("PRAGMA table_info(memory_records)").all() as {
      readonly name: string
    }[]
    if (!columns.some((column) => column.name === "status")) {
      this.db.exec(
        "ALTER TABLE memory_records ADD COLUMN status TEXT NOT NULL DEFAULT 'confirmed'",
      )
    }
    if (!columns.some((column) => column.name === "prev_id")) {
      this.db.exec("ALTER TABLE memory_records ADD COLUMN prev_id TEXT")
    }
    if (!columns.some((column) => column.name === "reason")) {
      this.db.exec("ALTER TABLE memory_records ADD COLUMN reason TEXT")
    }
  }

  close(): void {
    this.db.close()
  }

  async upsert(record: MemoryRecord): Promise<void> {
    this.transaction(() => this.upsertSync(record))
  }

  async upsertMany(records: readonly MemoryRecord[]): Promise<void> {
    this.transaction(() => {
      for (const record of records) this.upsertSync(record)
    })
  }

  private upsertSync(record: MemoryRecord): void {
    const existingRows = this.db
      .prepare(
        `SELECT * FROM memory_records
         WHERE status <> 'superseded'
           AND (id = ? OR (scope = ? AND owner_id = ? AND project_id = ?))`,
      )
      .all(
        record.id,
        record.scope,
        record.ownerId,
        record.projectId ?? "",
      ) as unknown as readonly MemoryRow[]
    const prepared = prepareRecordForUpsert(
      record,
      existingRows.map((row) => rowToRecord(row)),
    )
    if (prepared === null) return
    this.writeRecord(prepared)
    this.consolidateSync(prepared)
  }

  private consolidateSync(record: MemoryRecord): void {
    let changes: readonly MemoryRecord[]
    try {
      const rows = this.db
        .prepare(
          `SELECT * FROM memory_records
           WHERE scope = ? AND owner_id = ? AND project_id = ?`,
        )
        .all(record.scope, record.ownerId, record.projectId ?? "") as unknown as readonly MemoryRow[]
      changes = consolidateRecordsSafely(
        rows.map((row) => rowToRecord(row)),
        this.conflictStrategy,
      )
    } catch (error) {
      logFactConsolidationError(error)
      return
    }
    if (changes.length === 0) return
    try {
      for (const changed of changes) this.writeRecord(changed)
    } catch (error) {
      logFactConsolidationError(error)
    }
  }

  private writeRecord(record: MemoryRecord): void {
    const tags = record.tags ?? []
    const facts = record.facts === undefined ? null : JSON.stringify(record.facts)
    const supersedes =
      record.supersedes === undefined ? null : JSON.stringify(record.supersedes)
    const validFromMs = toMillis(record.validFrom)
    const validToMs = toMillis(record.validTo)
    const updatedAtMs = toMillis(record.updatedAt) ?? 0

    this.db
      .prepare(
        `INSERT INTO memory_records (
           id, scope, owner_id, project_id, kind, title, text, facts_json,
           tags_json, source_json, confidence, sensitivity, status, valid_from, valid_to,
           valid_from_ms, valid_to_ms, created_at, updated_at, updated_at_ms,
           supersedes_json, prev_id, reason, checksum
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           scope = excluded.scope,
           owner_id = excluded.owner_id,
           project_id = excluded.project_id,
           kind = excluded.kind,
           title = excluded.title,
           text = excluded.text,
           facts_json = excluded.facts_json,
           tags_json = excluded.tags_json,
           source_json = excluded.source_json,
           confidence = excluded.confidence,
           sensitivity = excluded.sensitivity,
           status = excluded.status,
           valid_from = excluded.valid_from,
           valid_to = excluded.valid_to,
           valid_from_ms = excluded.valid_from_ms,
           valid_to_ms = excluded.valid_to_ms,
           created_at = excluded.created_at,
           updated_at = excluded.updated_at,
           updated_at_ms = excluded.updated_at_ms,
           supersedes_json = excluded.supersedes_json,
           prev_id = excluded.prev_id,
           reason = excluded.reason,
           checksum = excluded.checksum`,
      )
      .run(
        record.id,
        record.scope,
        record.ownerId,
        record.projectId ?? "",
        record.kind,
        record.title,
        record.text,
        facts,
        JSON.stringify(tags),
        JSON.stringify(record.source),
        record.confidence,
        record.sensitivity,
        record.status ?? "confirmed",
        record.validFrom ?? null,
        record.validTo ?? null,
        validFromMs,
        validToMs,
        record.createdAt,
        record.updatedAt,
        updatedAtMs,
        supersedes,
        record.prevId ?? null,
        record.reason ?? null,
        record.checksum ?? null,
      )

    this.statement("DELETE FROM memory_tags WHERE record_id = ?").run(record.id)
    const insertTag = this.statement(
      "INSERT OR IGNORE INTO memory_tags (record_id, tag) VALUES (?, ?)",
    )
    for (const tag of tags) insertTag.run(record.id, tag)

    this.statement("DELETE FROM memory_fts WHERE record_id = ?").run(record.id)
    this.db
      .prepare(
        "INSERT INTO memory_fts (record_id, title_tokens, body_tokens) VALUES (?, ?, ?)",
      )
      .run(
        record.id,
        uniqueTokens([record.title]),
        uniqueTokens([
          record.text,
          factValuesText(record.facts),
          tags.join(" "),
        ]),
      )
  }

  async get(id: string): Promise<MemoryRecord | null> {
    const row = this.db
      .prepare("SELECT * FROM memory_records WHERE id = ?")
      .get(id) as unknown as MemoryRow | undefined
    return row === undefined ? null : rowToRecord(row)
  }

  async delete(id: string): Promise<void> {
    this.transaction(() => {
      this.statement("DELETE FROM memory_fts WHERE record_id = ?").run(id)
      this.statement("DELETE FROM memory_tags WHERE record_id = ?").run(id)
      this.statement("DELETE FROM memory_feedback WHERE record_id = ?").run(id)
      this.statement("DELETE FROM memory_records WHERE id = ?").run(id)
    })
  }

  async touchAccess(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return
    const uniqueIds = [...new Set(ids)]
    this.transaction(() => {
      const select = this.statement("SELECT * FROM memory_records WHERE id = ?")
      for (const id of uniqueIds) {
        const row = select.get(id) as unknown as MemoryRow | undefined
        if (row === undefined) continue
        const record = rowToRecord(row)
        const current = record.facts?.accessCount
        const accessCount =
          typeof current === "number" && Number.isFinite(current) ? current + 1 : 1
        this.writeRecord({
          ...record,
          facts: { ...(record.facts ?? {}), accessCount },
        })
      }
    })
  }

  async deleteScope(scope: MemoryScopeRef): Promise<number> {
    return this.transaction(() => {
      const match = "SELECT id FROM memory_records WHERE scope = ? AND owner_id = ? AND project_id = ?"
      const params = [scope.scope, scope.ownerId, scope.projectId ?? ""]
      const rows = this.statement(match).all(...params) as unknown as readonly {
        id: string
      }[]
      if (rows.length === 0) return 0
      this.db
        .prepare(
          "DELETE FROM memory_fts WHERE record_id IN (SELECT id FROM memory_records WHERE scope = ? AND owner_id = ? AND project_id = ?)",
        )
        .run(...params)
      this.db
        .prepare(
          "DELETE FROM memory_tags WHERE record_id IN (SELECT id FROM memory_records WHERE scope = ? AND owner_id = ? AND project_id = ?)",
        )
        .run(...params)
      this.db
        .prepare(
          "DELETE FROM memory_feedback WHERE record_id IN (SELECT id FROM memory_records WHERE scope = ? AND owner_id = ? AND project_id = ?)",
        )
        .run(...params)
      this.db
        .prepare("DELETE FROM memory_records WHERE scope = ? AND owner_id = ? AND project_id = ?")
        .run(...params)
      return rows.length
    })
  }

  async search(query: MemoryQuery): Promise<readonly MemoryHit[]> {
    const limit = resolveLimit(query.limit)
    const now = query.now ?? new Date().toISOString()
    const ttlDays = resolveTtlDays(query.ttlDays ?? this.ttlDays)
    const where: string[] = [
      "memory_records.scope = ?",
      "memory_records.owner_id = ?",
      "memory_records.project_id = ?",
      "memory_records.status <> 'superseded'",
    ]
    const params: (string | number)[] = [
      query.scope.scope,
      query.scope.ownerId,
      query.scope.projectId ?? "",
    ]

    if (query.includeSensitive !== true) {
      where.push("memory_records.sensitivity <> 'secret'")
    }
    if (query.includeExpired !== true) {
      where.push("(memory_records.valid_to_ms IS NULL OR memory_records.valid_to_ms > ?)")
      params.push(Date.parse(now))
    }
    if (query.kinds !== undefined && query.kinds.length > 0) {
      where.push(`memory_records.kind IN (${query.kinds.map(() => "?").join(", ")})`)
      params.push(...query.kinds)
    }
    if (query.minConfidence !== undefined) {
      where.push("memory_records.confidence >= ?")
      params.push(query.minConfidence)
    }
    if (query.tags !== undefined && query.tags.length > 0) {
      where.push(
        `EXISTS (
           SELECT 1 FROM memory_tags
           WHERE memory_tags.record_id = memory_records.id
             AND memory_tags.tag IN (${query.tags.map(() => "?").join(", ")})
         )`,
      )
      params.push(...query.tags)
    }

    const terms = [...new Set(tokenize(query.text))]
    let sql: string
    if (terms.length > 0) {
      where.push("memory_fts MATCH ?")
      params.push(ftsQuery(query.text, terms))
      sql = `SELECT memory_records.*, bm25(memory_fts, 0.0, 3.0, 1.0) AS rank
             FROM memory_records
             JOIN memory_fts ON memory_fts.record_id = memory_records.id
             WHERE ${where.join(" AND ")}
             ORDER BY rank ASC, memory_records.updated_at_ms DESC, memory_records.id ASC`
    } else {
      sql = `SELECT memory_records.*
             FROM memory_records
             WHERE ${where.join(" AND ")}
             ORDER BY memory_records.updated_at_ms DESC, memory_records.id ASC`
    }

    const rows = this.statement(sql).all(...params) as unknown as readonly MemoryRow[]
    const hits = rows.map((row) => {
      const record = rowToRecord(row)
      return {
        record,
        score: terms.length === 0 ? 0 : -Number(row.rank ?? 0),
        matchedTerms: matchedTermsFor(record, terms),
      }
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
    const rows = (
      scope === undefined
        ? this.statement("SELECT * FROM memory_records").all()
        : this.statement(
            "SELECT * FROM memory_records WHERE scope = ? AND owner_id = ? AND project_id = ?",
          ).all(scope.scope, scope.ownerId, scope.projectId ?? "")
    ) as unknown as readonly MemoryRow[]
    const { changed, forgotten } = expiredChanges(rows.map(rowToRecord), now, ttlDays)
    if (changed.length > 0) {
      this.transaction(() => {
        for (const record of changed) this.writeRecord(record)
      })
    }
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
    const rows = (
      scope === undefined
        ? this.statement("SELECT * FROM memory_records ORDER BY id ASC").all()
        : this.statement(
            "SELECT * FROM memory_records WHERE scope = ? AND owner_id = ? AND project_id = ? ORDER BY id ASC",
          ).all(scope.scope, scope.ownerId, scope.projectId ?? "")
    ) as unknown as readonly MemoryRow[]
    return listForgottenRecords(
      rows.map(rowToRecord),
      limit === undefined ? {} : { limit },
    )
  }

  async restore(
    ids: readonly string[],
    now: RestoreTime = new Date().toISOString(),
  ): Promise<readonly string[]> {
    if (ids.length === 0) return []
    return this.transaction(() => {
      const rows = this.statement(
        "SELECT * FROM memory_records ORDER BY id ASC",
      ).all() as unknown as readonly MemoryRow[]
      const { records, restored } = restoreRecords(rows.map(rowToRecord), ids, now)
      if (restored.length === 0) return restored
      const restoredIds = new Set(restored)
      for (const record of records) {
        if (restoredIds.has(record.id)) this.writeRecord(record)
      }
      return restored
    })
  }

  async history(id: string): Promise<readonly MemoryRecord[]> {
    const rows = this.db
      .prepare("SELECT * FROM memory_records ORDER BY id ASC")
      .all() as unknown as readonly MemoryRow[]
    return historyRecords(rows.map(rowToRecord), id)
  }

  async revise(
    id: string,
    patch: Partial<MemoryRecord>,
  ): Promise<MemoryRecord | null> {
    return this.transaction(() => {
      const row = this.db
        .prepare("SELECT * FROM memory_records WHERE id = ?")
        .get(id) as unknown as MemoryRow | undefined
      if (row === undefined) return null
      const rows = this.db
        .prepare("SELECT * FROM memory_records ORDER BY id ASC")
        .all() as unknown as readonly MemoryRow[]
      const applied = applyRevision(rows.map(rowToRecord), id, patch)
      if (applied === null) return null
      this.writeRecord(applied.superseded)
      this.writeRecord(applied.revision)
      return applied.revision
    })
  }

  async listAll(): Promise<readonly MemoryRecord[]> {
    const rows = this.db
      .prepare("SELECT * FROM memory_records ORDER BY id ASC")
      .all() as unknown as readonly MemoryRow[]
    return rows.map(rowToRecord)
  }

  async stats(): Promise<MemoryStoreStats> {
    const rows = this.db
      .prepare("SELECT scope, owner_id, project_id, kind, source_json FROM memory_records")
      .all() as unknown as readonly {
      scope: string
      owner_id: string
      project_id: string
      kind: string
      source_json: string
    }[]

    const byScope: Record<string, number> = {}
    const byKind: Record<string, number> = {}
    const bySource: Record<string, number> = {}
    for (const row of rows) {
      const key = scopeKey({
        scope: row.scope as MemoryRecord["scope"],
        ownerId: row.owner_id,
        ...(row.project_id === "" ? {} : { projectId: row.project_id }),
      })
      byScope[key] = (byScope[key] ?? 0) + 1
      byKind[row.kind] = (byKind[row.kind] ?? 0) + 1
      const source = JSON.parse(row.source_json) as MemoryRecord["source"]
      const client = source.client?.trim() || "unknown"
      bySource[client] = (bySource[client] ?? 0) + 1
    }
    return { total: rows.length, byScope, byKind, bySource }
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
    return this.transaction(() => {
      const insert = this.statement(
        `INSERT OR IGNORE INTO memory_feedback (
           id, record_id, owner_id, project_id, surface, action, query_text,
           reason, source_client, occurred_at, occurred_at_ms, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      let accepted = 0
      let duplicates = 0
      for (const entry of entries) {
        const result = insert.run(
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
          Date.parse(entry.occurredAt),
          entry.createdAt,
        )
        if (Number(result.changes) > 0) accepted += 1
        else duplicates += 1
      }
      return { accepted, duplicates }
    })
  }

  async listFeedback(query: FeedbackQuery): Promise<readonly MemoryFeedback[]> {
    const limit = resolveFeedbackLimit(query.limit)
    const { where, params } = this.feedbackWhere(query)
    params.push(limit)
    const rows = this.statement(
      `SELECT * FROM memory_feedback WHERE ${where.join(" AND ")}
       ORDER BY occurred_at_ms DESC, id ASC LIMIT ?`,
    ).all(...params) as unknown as readonly FeedbackRow[]
    return rows.map(rowToFeedback)
  }

  async feedbackStats(query: FeedbackStatsQuery): Promise<MemoryFeedbackStats> {
    const { where, params } = this.feedbackWhere(query)
    const rows = this.statement(
      `SELECT action, surface, COUNT(*) AS count FROM memory_feedback
       WHERE ${where.join(" AND ")} GROUP BY action, surface`,
    ).all(...params) as unknown as readonly {
      action: string
      surface: string
      count: number
    }[]
    const byAction: Record<string, number> = {}
    const bySurface: Record<string, number> = {}
    let total = 0
    for (const row of rows) {
      const count = Number(row.count)
      total += count
      byAction[row.action] = (byAction[row.action] ?? 0) + count
      bySurface[row.surface] = (bySurface[row.surface] ?? 0) + count
    }
    return { total, byAction, bySurface }
  }

  /** Shared predicate builder; `params` is mutated by the caller with the limit. */
  private feedbackWhere(query: FeedbackQuery | FeedbackStatsQuery): {
    where: string[]
    params: (string | number)[]
  } {
    const where = ["owner_id = ?"]
    const params: (string | number)[] = [query.ownerId]
    if (query.projectId !== undefined) {
      where.push("project_id = ?")
      params.push(query.projectId)
    }
    if ("recordId" in query && query.recordId !== undefined) {
      where.push("record_id = ?")
      params.push(query.recordId)
    }
    if ("surface" in query && query.surface !== undefined) {
      where.push("surface = ?")
      params.push(query.surface)
    }
    if ("action" in query && query.action !== undefined) {
      where.push("action = ?")
      params.push(query.action)
    }
    if (query.since !== undefined) {
      where.push("occurred_at_ms >= ?")
      params.push(Date.parse(query.since))
    }
    if (query.until !== undefined) {
      where.push("occurred_at_ms <= ?")
      params.push(Date.parse(query.until))
    }
    return { where, params }
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE")
    try {
      const result = operation()
      this.db.exec("COMMIT")
      return result
    } catch (error) {
      this.db.exec("ROLLBACK")
      throw error
    }
  }
}
