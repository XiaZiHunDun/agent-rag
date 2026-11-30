import { randomUUID } from "node:crypto"
import { mkdir, open as openFile, readFile, stat, unlink } from "node:fs/promises"
import { dirname } from "node:path"

interface LockFile {
  readonly pid: number
  readonly token: string
  readonly createdAt: string
}

/** Cross-process lock tuning shared by the JSON store and project registry. */
export interface FileLockOptions {
  /** Delay between lock acquisition attempts, in milliseconds. Defaults to 20. */
  readonly retryMs?: number
  /** Maximum time to wait for the lock, in milliseconds. Defaults to 5000. */
  readonly timeoutMs?: number
  /** Age after which an existing lock is considered stale and reclaimed, in milliseconds. Defaults to 30000. */
  readonly staleMs?: number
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

/** Fill defaults once so callers can pass the resolved options on every write. */
export function resolveFileLockOptions(
  options: FileLockOptions = {},
): Required<FileLockOptions> {
  return {
    retryMs: options.retryMs ?? DEFAULT_LOCK_RETRY_MS,
    timeoutMs: options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
    staleMs: options.staleMs ?? DEFAULT_LOCK_STALE_MS,
  }
}

/** Cheap identity of an on-disk snapshot used to notice external writes. */
export async function fileSignature(filePath: string): Promise<string | null> {
  try {
    const info = await stat(filePath)
    return `${info.ino}:${info.size}:${info.mtimeMs}`
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null
    throw error
  }
}

/**
 * Serialize a read-modify-write cycle across processes using an exclusive
 * `<path>.lock` file with retry, timeout and stale-lock recovery.
 */
export async function withFileLock<T>(
  lockPath: string,
  options: Required<FileLockOptions>,
  operation: () => Promise<T>,
): Promise<T> {
  const release = await acquireLock(lockPath, options)
  try {
    return await operation()
  } finally {
    await release()
  }
}

async function acquireLock(
  lockPath: string,
  options: Required<FileLockOptions>,
): Promise<() => Promise<void>> {
  await mkdir(dirname(lockPath), { recursive: true })
  const { retryMs, timeoutMs, staleMs } = options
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
      handle = await openFile(lockPath, "wx", 0o600)
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error
      if (Date.now() >= deadline) {
        throw new Error(`timed out after ${timeoutMs}ms waiting for lock file ${lockPath}`)
      }
      await reclaimStaleLock(lockPath, staleMs)
      await delay(retryMs)
      continue
    }

    try {
      await handle.writeFile(payload, "utf8")
    } catch (error) {
      await handle.close().catch(() => {})
      await unlink(lockPath).catch(() => {})
      throw error
    }
    await handle.close()

    let released = false
    return async () => {
      if (released) return
      released = true
      try {
        const raw = await readFile(lockPath, "utf8")
        if (parseLockToken(raw) !== token) return
        await unlink(lockPath)
      } catch (error) {
        if (errorCode(error) !== "ENOENT") throw error
      }
    }
  }
}

async function reclaimStaleLock(lockPath: string, staleMs: number): Promise<void> {
  let info
  try {
    info = await stat(lockPath)
  } catch (error) {
    if (errorCode(error) === "ENOENT") return
    throw error
  }

  let raw: string
  try {
    raw = await readFile(lockPath, "utf8")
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
    latest = await stat(lockPath)
  } catch (error) {
    if (errorCode(error) === "ENOENT") return
    throw error
  }
  if (latest.mtimeMs !== info.mtimeMs || latest.ino !== info.ino) return

  try {
    await unlink(lockPath)
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error
  }
}
