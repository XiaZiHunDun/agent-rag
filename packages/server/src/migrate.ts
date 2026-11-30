import { stat } from "node:fs/promises"
import { join } from "node:path"
import { JsonTextStore, SqliteTextStore } from "@agent-rag/store-text"

export interface MigrateJsonToSqliteOptions {
  readonly dataDir: string
  /** Merge into a non-empty SQLite target instead of refusing. */
  readonly force?: boolean
  /** Report what would happen without creating or writing the target. */
  readonly dryRun?: boolean
  readonly batchSize?: number
}

export interface MigrateJsonToSqliteResult {
  readonly sourceFile: string
  readonly targetFile: string
  readonly sourceRecords: number
  readonly existingRecords: number
  readonly migrated: number
  readonly verified: number
  readonly dryRun: boolean
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  }
}

function batch<T>(items: readonly T[], size: number): T[][] {
  const batches: T[][] = []
  for (let index = 0; index < items.length; index += size) {
    batches.push(items.slice(index, index + size))
  }
  return batches
}

/**
 * Copy `memory.json` into `memory.sqlite` in the same data directory.
 *
 * Source records are validated by `JsonTextStore.open` before anything is
 * written. The target must be empty unless `force` is set, and every migrated
 * record is read back and compared by checksum. `projects.json` stays as-is
 * because the SQLite store reuses the same project registry.
 */
export async function migrateJsonToSqlite(
  options: MigrateJsonToSqliteOptions,
): Promise<MigrateJsonToSqliteResult> {
  const sourceFile = join(options.dataDir, "memory.json")
  const targetFile = join(options.dataDir, "memory.sqlite")
  if (!(await fileExists(sourceFile))) {
    throw new Error(`JSON snapshot not found: ${sourceFile}`)
  }

  const source = await JsonTextStore.open(sourceFile)
  const records = await source.listAll()
  const targetExists = await fileExists(targetFile)

  if (options.dryRun === true) {
    let existingRecords = 0
    if (targetExists) {
      const target = await SqliteTextStore.open(targetFile)
      try {
        existingRecords = (await target.stats()).total
      } finally {
        target.close()
      }
    }
    if (existingRecords > 0 && options.force !== true) {
      throw new Error(
        `SQLite target already has ${existingRecords} records: ${targetFile} (use --force to merge)`,
      )
    }
    return {
      sourceFile,
      targetFile,
      sourceRecords: records.length,
      existingRecords,
      migrated: 0,
      verified: 0,
      dryRun: true,
    }
  }

  const target = await SqliteTextStore.open(targetFile)
  try {
    const existingRecords = (await target.stats()).total
    if (existingRecords > 0 && options.force !== true) {
      throw new Error(
        `SQLite target already has ${existingRecords} records: ${targetFile} (use --force to merge)`,
      )
    }

    const batchSize = options.batchSize ?? 500
    let migrated = 0
    for (const chunk of batch(records, batchSize)) {
      await target.upsertMany(chunk)
      migrated += chunk.length
    }

    let verified = 0
    for (const record of records) {
      const stored = await target.get(record.id)
      if (stored === null || stored.checksum !== record.checksum) {
        throw new Error(`verification failed for record ${record.id}`)
      }
      verified += 1
    }

    return {
      sourceFile,
      targetFile,
      sourceRecords: records.length,
      existingRecords,
      migrated,
      verified,
      dryRun: false,
    }
  } finally {
    target.close()
  }
}
