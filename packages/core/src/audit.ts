import type { MemoryFacts, MemoryKind, MemoryRecord, MemoryScope } from "./memory-record.ts"

export interface ActiveSlotConflictGroup {
  readonly scope: MemoryScope
  readonly ownerId: string
  readonly projectId?: string
  readonly kind: MemoryKind
  readonly title: string
  readonly recordIds: readonly string[]
}

export interface ActiveSlotConflictReport {
  readonly scanned: number
  readonly groups: readonly ActiveSlotConflictGroup[]
}

function isActiveInjectable(record: MemoryRecord): boolean {
  const status = record.status
  if (status === "superseded" || status === "candidate") return false
  return true
}

/** A record retired via `supersedes` keeps its status but closes `validTo`. */
function isExpiredAt(record: MemoryRecord, nowMs: number): boolean {
  if (record.validTo === undefined) return false
  const validToMs = Date.parse(record.validTo)
  if (Number.isNaN(validToMs)) return false
  return validToMs <= nowMs
}

/**
 * Structured slot when `facts` carries a subject/predicate pair (e.g.
 * `kind=environment` probe evidence). Returns null so callers fall back to the
 * display title.
 */
function factsSlot(facts: MemoryFacts | undefined): { key: string; label: string } | null {
  if (facts === undefined) return null
  const subject = facts["subject"]
  const predicate = facts["predicate"]
  if (typeof subject !== "string" || subject.trim().length === 0) return null
  if (typeof predicate !== "string" || predicate.trim().length === 0) return null
  const trimmedSubject = subject.trim()
  const trimmedPredicate = predicate.trim()
  return {
    key: `facts\0${trimmedSubject.toLowerCase()}\0${trimmedPredicate.toLowerCase()}`,
    label: `${trimmedSubject}.${trimmedPredicate}`,
  }
}

/**
 * Canonical slot key shared by O2 audit and multi-assistant write handling:
 * scope + kind + facts subject/predicate when present, otherwise kind + title.
 */
export function activeSlotKey(record: MemoryRecord): string {
  const scopeKey = record.scope === "project"
    ? `project:${record.projectId ?? ""}`
    : `user:${record.ownerId}`
  const slot = factsSlot(record.facts)
  return slot === null
    ? `${scopeKey}\0${record.kind}\0title\0${record.title.trim().toLowerCase()}`
    : `${scopeKey}\0${record.kind}\0${slot.key}`
}

/**
 * O2 read-only audit: multiple injectable records in the same scope sharing
 * kind + subject/predicate when `facts` provides them, otherwise kind + title
 * (same display slot). Does not mutate or pick a winner.
 * Records whose validity window already closed (validTo <= now) are expired,
 * not active, matching recall's default filtering.
 */
export function findActiveSlotConflicts(
  records: readonly MemoryRecord[],
  options?: { ownerId?: string; maxGroups?: number; now?: string },
): ActiveSlotConflictReport {
  const maxGroups = options?.maxGroups ?? 50
  const ownerFilter = options?.ownerId
  const nowMs = Date.parse(options?.now ?? new Date().toISOString())
  const active = records.filter((record) => {
    if (!isActiveInjectable(record)) return false
    if (isExpiredAt(record, nowMs)) return false
    if (ownerFilter !== undefined && record.ownerId !== ownerFilter) return false
    return true
  })
  const buckets = new Map<string, MemoryRecord[]>()
  for (const record of active) {
    const slotKey = activeSlotKey(record)
    const bucket = buckets.get(slotKey) ?? []
    bucket.push(record)
    buckets.set(slotKey, bucket)
  }
  const groups: ActiveSlotConflictGroup[] = []
  for (const bucket of buckets.values()) {
    if (bucket.length < 2) continue
    const first = bucket[0]!
    groups.push({
      scope: first.scope,
      ownerId: first.ownerId,
      ...(first.projectId === undefined ? {} : { projectId: first.projectId }),
      kind: first.kind,
      title: factsSlot(first.facts)?.label ?? first.title,
      recordIds: bucket.map((item) => item.id).sort(),
    })
    if (groups.length >= maxGroups) break
  }
  groups.sort((left, right) => left.title.localeCompare(right.title, "zh-CN"))
  return { scanned: active.length, groups }
}