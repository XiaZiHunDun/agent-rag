import {
  memoryChecksum,
  normalizeValue,
  scopeKey,
  writeFact,
  type MemoryFactValue,
  type MemoryFacts,
  type MemoryRecord,
  type WritableFact,
} from "@agent-rag/core"

/**
 * Normalize one structured memory fact value.
 *
 * Only string values are passed through `normalizeValue`; numbers, booleans
 * and null are already typed and must round-trip unchanged.
 */
export function normalizeFactValue(value: MemoryFactValue): MemoryFactValue {
  if (typeof value !== "string") return value
  return normalizeValue(value).value
}

function withFacts(record: MemoryRecord, facts: MemoryFacts): MemoryRecord {
  return {
    ...record,
    facts,
    ...(record.checksum === undefined
      ? {}
      : {
          checksum: memoryChecksum({
            title: record.title,
            text: record.text,
            facts,
          }),
        }),
  }
}

/** Normalize string fact values without touching any other record field. */
export function normalizeRecordFacts(record: MemoryRecord): MemoryRecord {
  if (record.facts === undefined) return record

  const normalized: Record<string, MemoryFactValue> = {}
  let changed = false
  for (const [predicate, rawValue] of Object.entries(record.facts)) {
    const value = normalizeFactValue(rawValue)
    if (value !== rawValue) changed = true
    normalized[predicate] = value
  }

  return changed ? withFacts(record, normalized) : record
}

function isActiveRecord(record: MemoryRecord): boolean {
  return record.status !== "superseded"
}

/**
 * Prepare a record for the write path.
 *
 * `MemoryRecord` has no separate subject/predicate columns: its scope key is
 * the subject and each `facts` entry is a predicate -> value pair. We project
 * active facts onto the `writeFact` shape so its exact
 * subject + predicate + value dedupe rule is reused. Duplicate fact entries
 * from an incoming record are dropped; when every fact in a new record is a
 * duplicate the whole record is skipped, leaving existing records untouched.
 */
export function prepareRecordForUpsert(
  record: MemoryRecord,
  existingRecords: readonly MemoryRecord[],
): MemoryRecord | null {
  const normalized = normalizeRecordFacts(record)
  if (normalized.facts === undefined || !isActiveRecord(normalized)) return normalized

  // Same-id writes keep their replacement semantics: they update an existing
  // record rather than adding a new one.
  if (existingRecords.some((existing) => existing.id === normalized.id)) {
    return normalized
  }

  const entries = Object.entries(normalized.facts)
  if (entries.length === 0) return normalized

  const writableFacts: WritableFact[] = []
  for (const existing of existingRecords) {
    if (existing.id === normalized.id || !isActiveRecord(existing)) continue
    const subject = scopeKey(existing)
    for (const [predicate, value] of Object.entries(existing.facts ?? {})) {
      writableFacts.push({
        id: `${existing.id}:${predicate}`,
        subject,
        predicate,
        value,
        status: "active",
        updatedAt: existing.updatedAt,
      })
    }
  }

  const subject = scopeKey(normalized)
  const keptFacts: Record<string, MemoryFactValue> = {}
  let dropped = false
  for (const [predicate, value] of entries) {
    const result = writeFact(writableFacts, { subject, predicate, value })
    if (!result.created) {
      dropped = true
      continue
    }
    writableFacts.push(result.fact)
    keptFacts[predicate] = value
  }

  if (!dropped) return normalized
  if (Object.keys(keptFacts).length === 0) return null
  return withFacts(normalized, keptFacts)
}
