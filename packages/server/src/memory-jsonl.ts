import {
  memoryChecksum,
  validateMemoryRecord,
  type MemoryRecord,
  type TextMemoryStore,
} from "@agent-rag/core"

/**
 * Serialize records as JSONL: one complete MemoryRecord per line.
 *
 * Records are expected to be sorted by the store (see `listAll`), so the same
 * data always produces the same bytes.
 */
export function serializeMemoryJsonl(records: readonly MemoryRecord[]): string {
  if (records.length === 0) return ""
  return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`
}

/**
 * Parse a JSONL backup.
 *
 * Every non-blank line must be a complete, valid MemoryRecord. Errors carry the
 * original 1-based line number so the CLI can report `第 N 行: 原因`. Parsing
 * and validation happen before any write, which keeps imports all-or-nothing.
 */
export function parseMemoryJsonl(content: string): readonly MemoryRecord[] {
  const records: MemoryRecord[] = []
  const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/)

  for (const [index, line] of lines.entries()) {
    if (line.trim().length === 0) continue

    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new Error(`第 ${index + 1} 行: ${reason}`)
    }

    const issues = validateMemoryRecord(parsed)
    if (issues.length > 0) {
      throw new Error(`第 ${index + 1} 行: ${issues.join("; ")}`)
    }
    records.push(parsed as MemoryRecord)
  }

  return records
}

/** Content checksum, falling back to a computed one for legacy records. */
export function memoryRecordChecksum(record: MemoryRecord): string {
  return (
    record.checksum ??
    memoryChecksum({
      title: record.title.trim(),
      text: record.text.trim(),
      ...(record.facts === undefined ? {} : { facts: record.facts }),
    })
  )
}

export interface MemoryImportOptions {
  readonly force?: boolean
}

export interface MemoryImportResult {
  readonly imported: number
  readonly skipped: number
  readonly overwritten: number
}

/**
 * Idempotent import of already-parsed records: same checksum = skip, different
 * checksum = conflict (abort before any write unless force), new id = insert.
 * Used by both the CLI and HTTP transports so chain fields travel identically.
 */
export async function importMemoryRecords(
  store: TextMemoryStore,
  records: readonly MemoryRecord[],
  options: MemoryImportOptions = {},
): Promise<MemoryImportResult> {
  // A later line for the same id wins, matching the previous upsert behavior.
  const byId = new Map<string, MemoryRecord>()
  for (const record of records) byId.set(record.id, record)

  const conflicts: {
    readonly id: string
    readonly existingChecksum: string
    readonly incomingChecksum: string
  }[] = []
  const toWrite: MemoryRecord[] = []
  let skipped = 0

  for (const record of byId.values()) {
    const existing = await store.get(record.id)
    if (!existing) {
      toWrite.push(record)
      continue
    }
    const existingChecksum = memoryRecordChecksum(existing)
    const incomingChecksum = memoryRecordChecksum(record)
    if (existingChecksum === incomingChecksum) {
      skipped += 1
      continue
    }
    conflicts.push({ id: record.id, existingChecksum, incomingChecksum })
    if (options.force === true) toWrite.push(record)
  }

  if (conflicts.length > 0 && options.force !== true) {
    const sample = conflicts[0]!
    throw new Error(
      `import conflict: ${conflicts.length} record(s) already exist with a different checksum; ` +
        `example: ${sample.id} (existing ${sample.existingChecksum}, ` +
        `incoming ${sample.incomingChecksum}); use --force to overwrite`,
    )
  }

  if (toWrite.length > 0) await store.upsertMany(toWrite)

  return {
    imported: byId.size - skipped - conflicts.length,
    skipped,
    overwritten: options.force === true ? conflicts.length : 0,
  }
}

export async function importMemoryJsonl(
  store: TextMemoryStore,
  content: string,
  options: MemoryImportOptions = {},
): Promise<MemoryImportResult> {
  const records = parseMemoryJsonl(content)
  return importMemoryRecords(store, records, options)
}
