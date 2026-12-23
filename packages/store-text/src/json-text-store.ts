import { randomUUID } from "node:crypto"
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import {
  FeedbackValidationError,
  MemoryValidationError,
  validateMemoryFeedback,
  validateMemoryRecord,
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
import {
  fileSignature,
  resolveFileLockOptions,
  withFileLock,
  type FileLockOptions,
} from "./file-lock.ts"
import { InMemoryTextStore } from "./in-memory-text-store.ts"
import { resolveTtlDays } from "./expiry.ts"

interface SnapshotFile {
  /** 1 = records only (pre-feedback); 2 = records + feedback. */
  readonly version: 1 | 2
  readonly records: readonly MemoryRecord[]
  readonly feedback?: readonly MemoryFeedback[]
}

interface LoadedSnapshot {
  readonly records: readonly MemoryRecord[]
  readonly feedback: readonly MemoryFeedback[]
}

/** Cross-process lock tuning for {@link JsonTextStore}. */
export type JsonTextStoreLockOptions = FileLockOptions

export interface JsonTextStoreOptions {
  readonly lock?: JsonTextStoreLockOptions
  /** Default TTL in days for searches; defaults to 180. */
  readonly ttlDays?: number
  /** Conflict resolution strategy applied on write consolidation. */
  readonly conflictStrategy?: ConflictStrategy
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code
}

async function readSnapshotFile(filePath: string): Promise<LoadedSnapshot> {
  let raw: string
  try {
    raw = await readFile(filePath, "utf8")
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { records: [], feedback: [] }
    throw error
  }

  const parsed = JSON.parse(raw) as Partial<SnapshotFile>
  if (parsed.version !== 1 && parsed.version !== 2) {
    throw new Error(`unsupported memory snapshot version: ${String(parsed.version)}`)
  }
  if (!Array.isArray(parsed.records)) {
    throw new Error("memory snapshot records must be an array")
  }
  for (const [index, item] of parsed.records.entries()) {
    const issues = validateMemoryRecord(item)
    if (issues.length > 0) {
      throw new MemoryValidationError(issues.map((issue) => `records[${index}]: ${issue}`))
    }
  }

  const feedback = parsed.feedback ?? []
  if (!Array.isArray(feedback)) {
    throw new Error("memory snapshot feedback must be an array")
  }
  for (const [index, item] of feedback.entries()) {
    const issues = validateMemoryFeedback(item)
    if (issues.length > 0) {
      throw new FeedbackValidationError(issues.map((issue) => `feedback[${index}]: ${issue}`))
    }
  }
  return { records: parsed.records, feedback }
}

/**
 * JSON-file backed text store.
 *
 * Every mutation holds a cross-process `<file>.lock` (with retry, timeout and
 * stale-lock recovery), reloads the latest on-disk snapshot, then rewrites the
 * whole file atomically (temp file + rename). Reads refresh the in-process
 * snapshot when the file's inode/size/mtime changed, so a record written by
 * another process (CLI or a second server) is visible without reopening.
 * Suitable for single-user local use and tests; a SQLite FTS5 / Postgres
 * tsvector adapter should replace it when concurrency or volume grows.
 */
export class JsonTextStore implements TextMemoryStore {
  private readonly filePath: string
  private readonly lockPath: string
  private readonly lock: Required<JsonTextStoreLockOptions>
  private readonly ttlDays: number
  private readonly conflictStrategy: ConflictStrategy | undefined
  private inner: InMemoryTextStore
  private signature: string | null = null

  private constructor(
    filePath: string,
    inner: InMemoryTextStore,
    options: JsonTextStoreOptions,
  ) {
    this.filePath = filePath
    this.lockPath = `${filePath}.lock`
    this.lock = resolveFileLockOptions(options.lock)
    this.ttlDays = resolveTtlDays(options.ttlDays)
    this.conflictStrategy = options.conflictStrategy
    this.inner = inner
  }

  static async open(filePath: string, options: JsonTextStoreOptions = {}): Promise<JsonTextStore> {
    const snapshot = await readSnapshotFile(filePath)
    const inner = new InMemoryTextStore({
      ttlDays: resolveTtlDays(options.ttlDays),
      ...(options.conflictStrategy === undefined
        ? {}
        : { conflictStrategy: options.conflictStrategy }),
    })
    inner.loadRecords(snapshot.records)
    await inner.loadFeedback(snapshot.feedback)
    const store = new JsonTextStore(filePath, inner, options)
    store.signature = await fileSignature(filePath)
    return store
  }

  async upsert(record: MemoryRecord): Promise<void> {
    await this.withLock(async () => {
      await this.reloadFromDisk()
      await this.inner.upsert(record)
      await this.commit()
    })
  }

  async upsertMany(records: readonly MemoryRecord[]): Promise<void> {
    await this.withLock(async () => {
      await this.reloadFromDisk()
      await this.inner.upsertMany(records)
      await this.commit()
    })
  }

  async get(id: string): Promise<MemoryRecord | null> {
    await this.ensureFresh()
    return this.inner.get(id)
  }

  async delete(id: string): Promise<void> {
    await this.withLock(async () => {
      await this.reloadFromDisk()
      const existing = await this.inner.get(id)
      if (!existing) return
      await this.inner.delete(id)
      await this.commit()
    })
  }

  async deleteScope(scope: MemoryScopeRef): Promise<number> {
    return this.withLock(async () => {
      await this.reloadFromDisk()
      const deleted = await this.inner.deleteScope(scope)
      if (deleted > 0) await this.commit()
      return deleted
    })
  }

  async search(query: MemoryQuery): Promise<readonly MemoryHit[]> {
    await this.ensureFresh()
    return this.inner.search(query)
  }

  async markExpired(
    input?: MarkExpiredOptions | string | number | Date,
    ttlDaysArg?: number,
  ): Promise<readonly ForgottenFact[]> {
    return this.withLock(async () => {
      await this.reloadFromDisk()
      const forgotten = await this.inner.markExpired(input, ttlDaysArg)
      if (forgotten.length > 0) await this.commit()
      return forgotten
    })
  }

  async listForgotten(
    scope?: MemoryScopeRef,
    limit?: number,
  ): Promise<readonly ForgottenSummary[]> {
    await this.ensureFresh()
    return this.inner.listForgotten(scope, limit)
  }

  async restore(
    ids: readonly string[],
    now?: RestoreTime,
  ): Promise<readonly string[]> {
    return this.withLock(async () => {
      await this.reloadFromDisk()
      const restored = await this.inner.restore(ids, now)
      if (restored.length > 0) await this.commit()
      return restored
    })
  }

  async history(id: string): Promise<readonly MemoryRecord[]> {
    await this.ensureFresh()
    return this.inner.history(id)
  }

  async revise(
    id: string,
    patch: Partial<MemoryRecord>,
  ): Promise<MemoryRecord | null> {
    return this.withLock(async () => {
      await this.reloadFromDisk()
      const revised = await this.inner.revise(id, patch)
      if (revised !== null) await this.commit()
      return revised
    })
  }

  async listAll(): Promise<readonly MemoryRecord[]> {
    await this.ensureFresh()
    return this.inner.snapshot()
  }

  async stats(): Promise<MemoryStoreStats> {
    await this.ensureFresh()
    return this.inner.stats()
  }

  async addFeedback(
    entries: readonly MemoryFeedback[],
  ): Promise<{ accepted: number; duplicates: number }> {
    return this.withLock(async () => {
      await this.reloadFromDisk()
      const result = await this.inner.addFeedback(entries)
      if (result.accepted > 0) await this.commit()
      return result
    })
  }

  async listFeedback(query: FeedbackQuery): Promise<readonly MemoryFeedback[]> {
    await this.ensureFresh()
    return this.inner.listFeedback(query)
  }

  async feedbackStats(query: FeedbackStatsQuery): Promise<MemoryFeedbackStats> {
    await this.ensureFresh()
    return this.inner.feedbackStats(query)
  }

  /** Reload when another process replaced the snapshot since the last read. */
  private async ensureFresh(): Promise<void> {
    if ((await fileSignature(this.filePath)) === this.signature) return
    await this.reloadFromDisk()
  }

  private async reloadFromDisk(): Promise<void> {
    const snapshot = await readSnapshotFile(this.filePath)
    const inner = new InMemoryTextStore({
      ttlDays: this.ttlDays,
      ...(this.conflictStrategy === undefined ? {} : { conflictStrategy: this.conflictStrategy }),
    })
    inner.loadRecords(snapshot.records)
    await inner.loadFeedback(snapshot.feedback)
    this.inner = inner
    this.signature = await fileSignature(this.filePath)
  }

  private withLock<T>(operation: () => Promise<T>): Promise<T> {
    return withFileLock(this.lockPath, this.lock, operation)
  }

  private async commit(): Promise<void> {
    const snapshot: SnapshotFile = {
      version: 2,
      records: this.inner.snapshot(),
      feedback: this.inner.feedbackSnapshot(),
    }
    await mkdir(dirname(this.filePath), { recursive: true })
    const tempPath = `${this.filePath}.${randomUUID()}.tmp`
    try {
      await writeFile(tempPath, `${JSON.stringify(snapshot, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      })
      await rename(tempPath, this.filePath)
      // The snapshot holds memory content, so it is always owner-only. The
      // explicit chmod also tightens a pre-existing file whose wider mode
      // rename would otherwise preserve.
      await chmod(this.filePath, 0o600)
      this.signature = await fileSignature(this.filePath)
    } catch (error) {
      await unlink(tempPath).catch(() => {})
      throw error
    }
  }
}
