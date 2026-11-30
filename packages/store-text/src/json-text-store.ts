import { randomUUID } from "node:crypto"
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import { MemoryValidationError, validateMemoryRecord } from "@agent-rag/core"
import type {
  MemoryHit,
  MemoryQuery,
  MemoryRecord,
  MemoryScopeRef,
  MemoryStoreStats,
  TextMemoryStore,
} from "@agent-rag/core"
import {
  fileSignature,
  resolveFileLockOptions,
  withFileLock,
  type FileLockOptions,
} from "./file-lock.ts"
import { InMemoryTextStore } from "./in-memory-text-store.ts"

interface SnapshotFile {
  readonly version: 1
  readonly records: readonly MemoryRecord[]
}

/** Cross-process lock tuning for {@link JsonTextStore}. */
export type JsonTextStoreLockOptions = FileLockOptions

export interface JsonTextStoreOptions {
  readonly lock?: JsonTextStoreLockOptions
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code
}

async function readSnapshotFile(filePath: string): Promise<readonly MemoryRecord[]> {
  let raw: string
  try {
    raw = await readFile(filePath, "utf8")
  } catch (error) {
    if (errorCode(error) === "ENOENT") return []
    throw error
  }

  const parsed = JSON.parse(raw) as Partial<SnapshotFile>
  if (parsed.version !== 1) {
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
  return parsed.records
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
    this.inner = inner
  }

  static async open(filePath: string, options: JsonTextStoreOptions = {}): Promise<JsonTextStore> {
    const records = await readSnapshotFile(filePath)
    const inner = new InMemoryTextStore()
    await inner.upsertMany(records)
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

  async listAll(): Promise<readonly MemoryRecord[]> {
    await this.ensureFresh()
    return this.inner.snapshot()
  }

  async stats(): Promise<MemoryStoreStats> {
    await this.ensureFresh()
    return this.inner.stats()
  }

  /** Reload when another process replaced the snapshot since the last read. */
  private async ensureFresh(): Promise<void> {
    if ((await fileSignature(this.filePath)) === this.signature) return
    await this.reloadFromDisk()
  }

  private async reloadFromDisk(): Promise<void> {
    const records = await readSnapshotFile(this.filePath)
    const inner = new InMemoryTextStore()
    await inner.upsertMany(records)
    this.inner = inner
    this.signature = await fileSignature(this.filePath)
  }

  private withLock<T>(operation: () => Promise<T>): Promise<T> {
    return withFileLock(this.lockPath, this.lock, operation)
  }

  private async commit(): Promise<void> {
    const snapshot: SnapshotFile = { version: 1, records: this.inner.snapshot() }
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
