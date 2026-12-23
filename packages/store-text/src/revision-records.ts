import {
  MemoryValidationError,
  memoryChecksum,
  updateFact,
  validateMemoryRecord,
  type MemoryRecord,
} from "@agent-rag/core"

export interface AppliedRevision {
  readonly superseded: MemoryRecord
  readonly revision: MemoryRecord
}

/**
 * Apply one revision using the pure core helper and adapt the result to the
 * persisted MemoryRecord contract (`active` -> `confirmed`, explicit
 * `supersedes` link and refreshed content checksum).
 */
export function applyRevision(
  records: readonly MemoryRecord[],
  id: string,
  patch: Partial<MemoryRecord>,
): AppliedRevision | null {
  const snapshot = [...records]
  const previousIds = new Set(snapshot.map((record) => record.id))
  const updated = updateFact(snapshot, id, patch)
  if (updated === snapshot) return null

  const superseded = updated.find((record) => record.id === id)
  const next = updated.find(
    (record) => !previousIds.has(record.id) && record.prevId === id,
  )
  if (superseded === undefined || next === undefined) return null

  const revision: MemoryRecord = {
    ...next,
    status: "confirmed",
    supersedes: [id],
    checksum: memoryChecksum({
      title: next.title,
      text: next.text,
      ...(next.facts === undefined ? {} : { facts: next.facts }),
    }),
  }

  const issues = [...validateMemoryRecord(superseded), ...validateMemoryRecord(revision)]
  if (issues.length > 0) throw new MemoryValidationError(issues)
  return { superseded, revision }
}
