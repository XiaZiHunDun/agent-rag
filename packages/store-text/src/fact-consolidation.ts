import {
  memoryChecksum,
  mergeFacts,
  resolveConflicts,
  scopeKey,
  type ConflictFact,
  type ConflictStrategy,
  type MemoryFactValue,
  type MemoryFacts,
  type MemoryRecord,
  type MergeFact,
} from "@agent-rag/core"

interface ConsolidationFact extends ConflictFact, MergeFact {
  readonly recordId: string
  readonly predicate: string
}

/**
 * Internal indirection used by tests to simulate a consolidation failure
 * without making the main write fail.
 */
export const factConsolidationHooks = {
  resolve: (facts: readonly ConsolidationFact[], strategy?: ConflictStrategy) =>
    resolveConflicts(facts, strategy),
  merge: (facts: readonly ConsolidationFact[]) => mergeFacts(facts),
}

function isActiveRecord(record: MemoryRecord): boolean {
  return record.status !== "superseded"
}

function replaceRecord(
  record: MemoryRecord,
  facts: MemoryFacts | undefined,
  status?: MemoryRecord["status"],
): MemoryRecord {
  const { facts: _oldFacts, ...rest } = record
  const next: MemoryRecord = {
    ...rest,
    ...(facts === undefined ? {} : { facts }),
    ...(status === undefined ? {} : { status }),
  }
  if (record.checksum === undefined) return next
  return {
    ...next,
    checksum: memoryChecksum({ title: record.title, text: record.text, facts }),
  }
}

/** Log a consolidation failure without ever affecting the main write result. */
export function logFactConsolidationError(error: unknown): void {
  try {
    console.error("[store-text] fact consolidation failed:", error)
  } catch {
    // Logging is best-effort; the main write must still succeed.
  }
}

/**
 * Resolve conflicts and merge duplicate facts on active record facts, then
 * return only the records whose persisted representation changed.
 *
 * A record fact maps to a fact whose subject is the record's scope key and
 * whose predicate is the `facts` key. Facts superseded by conflict resolution
 * or merging are removed from the record's active facts; when no active fact
 * remains, the record itself is marked `"superseded"`.
 */
export function consolidateRecords(
  records: readonly MemoryRecord[],
  strategy?: ConflictStrategy,
): readonly MemoryRecord[] {
  const projected: ConsolidationFact[] = []
  for (const record of records) {
    if (!isActiveRecord(record) || record.facts === undefined) continue
    const subject = scopeKey(record)
    for (const [predicate, value] of Object.entries(record.facts)) {
      projected.push({
        id: `${record.id}:${predicate}`,
        recordId: record.id,
        subject,
        predicate,
        value,
        source: record.source,
        updatedAt: record.updatedAt,
        confidence: record.confidence,
        ...(record.status === undefined ? {} : { status: record.status }),
      })
    }
  }
  if (projected.length === 0) return []

  const resolved = factConsolidationHooks.resolve(projected, strategy).resolved
  const merged = factConsolidationHooks.merge(resolved).kept

  const superseded = new Set<string>()
  for (const fact of merged) {
    if (fact.status !== "superseded") continue
    superseded.add(`${fact.recordId}\u0000${fact.predicate}`)
  }
  if (superseded.size === 0) return []

  const changes: MemoryRecord[] = []
  for (const record of records) {
    if (!isActiveRecord(record) || record.facts === undefined) continue
    const remaining: Record<string, MemoryFactValue> = {}
    let lost = false
    for (const [predicate, value] of Object.entries(record.facts)) {
      if (superseded.has(`${record.id}\u0000${predicate}`)) {
        lost = true
        continue
      }
      remaining[predicate] = value
    }
    if (!lost) continue

    if (Object.keys(remaining).length === 0) {
      changes.push(replaceRecord(record, undefined, "superseded"))
    } else {
      changes.push(replaceRecord(record, remaining))
    }
  }
  return changes
}

/** Run consolidation, catching and logging any error so the write still succeeds. */
export function consolidateRecordsSafely(
  records: readonly MemoryRecord[],
  strategy?: ConflictStrategy,
): readonly MemoryRecord[] {
  try {
    return consolidateRecords(records, strategy)
  } catch (error) {
    logFactConsolidationError(error)
    return []
  }
}
