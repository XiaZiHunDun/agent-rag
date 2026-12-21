export interface MergeFact {
  readonly id: string
  readonly subject: string
  readonly predicate: string
  readonly value: unknown
  readonly updatedAt: string | number | Date
  readonly status?: string
  readonly reason?: string
}

export interface MergeDecision {
  /** Id of the fact that was merged into the kept fact. */
  readonly id: string
  /** Id of the kept fact in the same subject+predicate+value group. */
  readonly keptId: string
  readonly reason: string
}

export interface MergeFactsResult<F extends MergeFact = MergeFact> {
  readonly kept: readonly F[]
  readonly merged: readonly MergeDecision[]
}

function isActive(fact: MergeFact): boolean {
  return fact.status === undefined || fact.status === "active" || fact.status === "confirmed"
}

function updatedAtMs(fact: MergeFact): number {
  if (fact.updatedAt instanceof Date) return fact.updatedAt.getTime()
  if (typeof fact.updatedAt === "number") return fact.updatedAt
  const parsed = Date.parse(fact.updatedAt)
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY
}

/** Case-insensitive value key with all whitespace removed. */
function normalizeValue(value: unknown): string {
  if (typeof value === "string") return value.replace(/\s+/g, "").toLowerCase()
  if (value === null || typeof value !== "object") return String(value).toLowerCase()
  return JSON.stringify(value).replace(/\s+/g, "").toLowerCase()
}

/**
 * Merge active facts that share `subject + predicate` and the same normalized
 * `value` (whitespace removed, lower-cased).
 *
 * In each group the fact with the newest `updatedAt` is kept (ties keep input
 * order); the others are returned with `status: "superseded"` and
 * `reason: "merged:<keptId>"`. Already-superseded facts are skipped, so
 * re-running on `kept` is a no-op.
 *
 * Pure: the input facts are never mutated.
 */
export function mergeFacts<F extends MergeFact>(
  facts: readonly F[],
): MergeFactsResult<F> {
  const groups = new Map<string, F[]>()
  for (const fact of facts) {
    if (!isActive(fact)) continue
    const key = `${fact.subject}\u0000${fact.predicate}\u0000${normalizeValue(fact.value)}`
    const group = groups.get(key)
    if (group) group.push(fact)
    else groups.set(key, [fact])
  }

  const mergedReason = new Map<string, string>()
  const merged: MergeDecision[] = []

  for (const group of groups.values()) {
    if (group.length < 2) continue

    let kept = group[0]!
    for (const fact of group.slice(1)) {
      if (updatedAtMs(fact) > updatedAtMs(kept)) kept = fact
    }

    for (const fact of group) {
      if (fact.id === kept.id) continue
      const reason = `merged:${kept.id}`
      mergedReason.set(fact.id, reason)
      merged.push({ id: fact.id, keptId: kept.id, reason })
    }
  }

  if (mergedReason.size === 0) {
    return { kept: facts, merged }
  }

  const kept = facts.map((fact) => {
    const reason = mergedReason.get(fact.id)
    if (reason === undefined || !isActive(fact)) return fact
    return { ...fact, status: "superseded", reason }
  })

  return { kept, merged }
}
