export interface CompactFact {
  readonly subject: string
  readonly predicate: string
  readonly value: unknown
  readonly status?: string
  readonly updatedAt?: string | number | Date
  readonly [key: string]: unknown
}

export interface CompactFactsResult<F extends CompactFact = CompactFact> {
  readonly kept: readonly F[]
  readonly dropped: readonly F[]
  readonly summary: string
}

function isActive(fact: CompactFact): boolean {
  return fact.status === undefined || fact.status === "active" || fact.status === "confirmed"
}

function updatedAtMs(fact: CompactFact): number {
  const updatedAt = fact.updatedAt
  if (updatedAt instanceof Date) return updatedAt.getTime()
  if (typeof updatedAt === "number") return Number.isFinite(updatedAt) ? updatedAt : Number.NEGATIVE_INFINITY
  if (typeof updatedAt !== "string") return Number.NEGATIVE_INFINITY
  const parsed = Date.parse(updatedAt)
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY
}

function valueText(value: unknown): string {
  return String(value)
}

/**
 * Compact facts into a character budget.
 *
 * Facts are ordered by priority — active facts first, then newer `updatedAt`
 * first, with ties preserving input order — and greedily kept while the total
 * character count of their `value`s stays within `maxChars`. The summary joins
 * the kept facts in that retained order as `subject predicate value`, separated
 * by semicolons. Pure: input facts are never mutated.
 */
export function compactFacts<F extends CompactFact>(
  facts: readonly F[],
  maxChars: number,
): CompactFactsResult<F> {
  const budget = Number.isFinite(maxChars) ? Math.max(0, maxChars) : 0
  const ordered = facts
    .map((fact, index) => ({ fact, index }))
    .sort((a, b) => {
      const activeDelta = Number(isActive(b.fact)) - Number(isActive(a.fact))
      if (activeDelta !== 0) return activeDelta
      const timeDelta = updatedAtMs(b.fact) - updatedAtMs(a.fact)
      if (timeDelta !== 0) return timeDelta
      return a.index - b.index
    })

  const kept: F[] = []
  const dropped: F[] = []
  let used = 0
  for (const { fact } of ordered) {
    const size = valueText(fact.value).length
    if (used + size <= budget) {
      kept.push(fact)
      used += size
    } else {
      dropped.push(fact)
    }
  }

  const summary = kept
    .map((fact) => `${fact.subject} ${fact.predicate} ${valueText(fact.value)}`)
    .join("; ")

  return { kept, dropped, summary }
}
