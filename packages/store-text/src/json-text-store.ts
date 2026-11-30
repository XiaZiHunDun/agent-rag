import { randomUUID } from "node:crypto"
import {
  chmod,
  mkdir,
  open as openFile,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises"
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
import { InMemoryTextStore } from "./in-memory-text-store.ts"

interface SnapshotFile {
  readonly version: 1
  readonly records: readonly MemoryRecord[]
}

interface LockFile {
  readonly pid: number
  readonly token: string
  readonly createdAt: string
}

/** Cross-process lock tuning for {@link JsonTextStore}. */
export interface JsonTextStoreLockOptions {
  /** Delay between lock acquisition attempts, in milliseconds. Defaults to 20. */
  readonly retryMs?: number
  /** Maximum time to wait for the lock, in milliseconds. Defaults to 5000. */
  readonly timeoutMs?: number
  /** Age after which an existing lock is considered stale and reclaimed, in milliseconds. Defaults to 30000. */
  readonly staleMs?: number
}

export interface JsonTextStoreOptions {
  readonly lock?: JsonTextStoreLockOptions
}

const DEFAULT_LOCK_RETRY_MS = 20
const DEFAULT_LOCK_TIMEOUT_MS = 5_000
const DEFAULT_LOCK_STALE_MS = 30_000

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function parseLockToken(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw) as Partial<LockFile>
    return typeof parsed.token === "string" ? parsed.token : null
  } catch {
    return null
  }
}

function parseLockCreatedAt(raw: string): number | null {
  try {
    const parsed = JSON.parse(raw) as Partial<LockFile>
    if (typeof parsed.createdAt !== "string") return null
    const timestamp = Date.parse(parsed.createdAt)
    return Number.isFinite(timestamp) ? timestamp : null
  } catch {
    return null
  }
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
 * whole file atomically (temp file + rename). Reads (`get`/`search`/`listAll`/
 * `stats`) only use the in-process snapshot, so another process must reopen the
 * store to observe writes. Suitable for single-user local use and tests; a
 * SQLite FTS5 / Postgres tsvector adapter should replace it when concurrency or
 * volume grows.
 */
export class JsonTextStore implements TextMemoryStore {
  private readonly filePath: string
  private readonly lockPath: string
  private readonly lock: Required<JsonTextStoreLockOptions>
  private inner: InMemoryTextStore

  private constructor(
    filePath: string,
    inner: InMemoryTextStore,
    options: JsonTextStoreOptions,
  ) {
    this.filePath = filePath
    this.lockPath = `${filePath}.lock`
    this.lock = {
      retryMs: options.lock?.retryMs ?? DEFAULT_LOCK_RETRY_MS,
      timeoutMs: options.lock?.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
      staleMs: options.lock?.staleMs ?? DEFAULT_LOCK_STALE_MS,
    }
    this.inner = inner
  }

  static async open(filePath: string, options: JsonTextStoreOptions = {}): Promise<JsonTextStore> {
    const records = await readSnapshotFile(filePath)
    const inner = new InMemoryTextStore()
    await inner.upsertMany(records)
    return new JsonTextStore(filePath, inner, options)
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
    return this.inner.search(query)
  }

  async listAll(): Promise<readonly MemoryRecord[]> {
    return this.inner.snapshot()
  }

  async stats(): Promise<MemoryStoreStats> {
    return this.inner.stats()
  }

  private async reloadFromDisk(): Promise<void> {
    const records = await readSnapshotFile(this.filePath)
    const inner = new InMemoryTextStore()
    await inner.upsertMany(records)
    this.inner = inner
  }

  private async withLock<T>(operation: () => Promise<T>): Promise<T> {
    const release = await this.acquireLock()
    try {
      return await operation()
    } finally {
      await release()
    }
  }

  private async acquireLock(): Promise<() => Promise<void>> {
    await mkdir(dirname(this.lockPath), { recursive: true })
    const { retryMs, timeoutMs, staleMs } = this.lock
    const deadline = Date.now() + timeoutMs
    const token = randomUUID()
    const payload = `${JSON.stringify({
      pid: process.pid,
      token,
      createdAt: new Date().toISOString(),
    } satisfies LockFile)}\n`

    for (;;) {
      let handle
      try {
        handle = await openFile(this.lockPath, "wx", 0o600)
      } catch (error) {
        if (errorCode(error) !== "EEXIST") throw error
        if (Date.now() >= deadline) {
          throw new Error(
            `timed out after ${timeoutMs}ms waiting for lock file ${this.lockPath}`,
          )
        }
        await this.reclaimStaleLock(staleMs)
        await delay(retryMs)
        continue
      }

      try {
        await handle.writeFile(payload, "utf8")
      } catch (error) {
        await handle.close().catch(() => {})
        await unlink(this.lockPath).catch(() => {})
        throw error
      }
      await handle.close()

      let released = false
      return async () => {
        if (released) return
        released = true
        try {
          const raw = await readFile(this.lockPath, "utf8")
          if (parseLockToken(raw) !== token) return
          await unlink(this.lockPath)
        } catch (error) {
          if (errorCode(error) !== "ENOENT") throw error
        }
      }
    }
  }

  private async reclaimStaleLock(staleMs: number): Promise<void> {
    let info
    try {
      info = await stat(this.lockPath)
    } catch (error) {
      if (errorCode(error) === "ENOENT") return
      throw error
    }

    let raw: string
    try {
      raw = await readFile(this.lockPath, "utf8")
    } catch (error) {
      if (errorCode(error) === "ENOENT") return
      throw error
    }

    const createdAt = parseLockCreatedAt(raw)
    const mtimeAge = Date.now() - info.mtimeMs
    const createdAge = createdAt === null ? 0 : Date.now() - createdAt
    if (Math.max(mtimeAge, createdAge) <= staleMs) return

    // Re-check identity right before unlinking; a waiter may have reclaimed it
    // and a new owner may have created a fresh lock in the meantime.
    let latest
    try {
      latest = await stat(this.lockPath)
    } catch (error) {
      if (errorCode(error) === "ENOENT") return
      throw error
    }
    if (latest.mtimeMs !== info.mtimeMs || latest.ino !== info.ino) return

    try {
      await unlink(this.lockPath)
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error
    }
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
    } catch (error) {
      await unlink(tempPath).catch(() => {})
      throw error
    }
  }
}
