import type { MemoryKind, MemoryRecord, MemoryScope } from "./memory-record.ts"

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
 * O2 read-only audit: multiple injectable records in the same scope sharing
 * kind + title (same display slot). Does not mutate or pick a winner.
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
    const scopeKey = record.scope === "project"
      ? `project:${record.projectId ?? ""}`
      : `user:${record.ownerId}`
    const slotKey = `${scopeKey}\0${record.kind}\0${record.title.trim().toLowerCase()}`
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
      title: first.title,
      recordIds: bucket.map((item) => item.id).sort(),
    })
    if (groups.length >= maxGroups) break
  }
  groups.sort((left, right) => left.title.localeCompare(right.title, "zh-CN"))
  return { scanned: active.length, groups }
}