export type ConflictSource = "user" | "doc" | "inferred" | (string & {})

export type ConflictStrategy = "prefer-user" | "prefer-newer" | "prefer-confidence"

export interface ConflictFact {
  readonly id: string
  readonly subject: string
  readonly predicate: string
  readonly value: unknown
  readonly source: ConflictSource | { readonly kind?: string; readonly type?: string }
  readonly updatedAt: string | number | Date
  readonly confidence: number
  readonly status?: string
  readonly reason?: string
}

export interface ConflictDecision {
  /** Id of the fact that was superseded. */
  readonly id: string
  /** Id of the winning fact in the same subject+predicate group. */
  readonly winnerId: string
  readonly reason: string
}

export interface ResolveConflictsResult<F extends ConflictFact = ConflictFact> {
  readonly resolved: readonly F[]
  readonly decisions: readonly ConflictDecision[]
}

const SOURCE_AUTHORITY: Readonly<Record<string, number>> = {
  user: 3,
  doc: 2,
  inferred: 1,
}

function sourceName(source: ConflictFact["source"]): string {
  if (typeof source === "string") return source.toLowerCase()
  return (source.kind ?? source.type ?? "").toLowerCase()
}

function authority(fact: ConflictFact): number {
  return SOURCE_AUTHORITY[sourceName(fact.source)] ?? 0
}

function updatedAtMs(fact: ConflictFact): number {
  if (fact.updatedAt instanceof Date) return fact.updatedAt.getTime()
  if (typeof fact.updatedAt === "number") return fact.updatedAt
  const parsed = Date.parse(fact.updatedAt)
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY
}

function confidenceOf(fact: ConflictFact): number {
  return typeof fact.confidence === "number" && Number.isFinite(fact.confidence)
    ? fact.confidence
    : Number.NEGATIVE_INFINITY
}

function isActive(fact: ConflictFact): boolean {
  return fact.status === undefined || fact.status === "active" || fact.status === "confirmed"
}

/** Deterministic JSON-like encoding so structurally equal values compare equal. */
function valueKey(value: unknown): string {
  if (value === null) return "null"
  if (typeof value !== "object") return `${typeof value}:${String(value)}`
  if (Array.isArray(value)) return `[${value.map(valueKey).join(",")}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${valueKey(item)}`).join(",")}}`
}

function compareFacts(a: ConflictFact, b: ConflictFact): number {
  const authorityDiff = authority(b) - authority(a)
  if (authorityDiff !== 0) return authorityDiff

  const updatedAtDiff = updatedAtMs(b) - updatedAtMs(a)
  if (updatedAtDiff !== 0 && Number.isFinite(updatedAtDiff)) return updatedAtDiff
  if (updatedAtMs(a) !== updatedAtMs(b)) return updatedAtMs(b) > updatedAtMs(a) ? 1 : -1

  const confidenceDiff = confidenceOf(b) - confidenceOf(a)
  if (confidenceDiff !== 0 && Number.isFinite(confidenceDiff)) return confidenceDiff
  if (confidenceOf(a) !== confidenceOf(b)) return confidenceOf(b) > confidenceOf(a) ? 1 : -1

  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

function compareByStrategy(
  a: ConflictFact,
  b: ConflictFact,
  strategy: ConflictStrategy | undefined,
): number {
  if (strategy === undefined) return compareFacts(a, b)

  let primary = 0
  if (strategy === "prefer-user") {
    primary = authority(b) - authority(a)
  } else if (strategy === "prefer-newer") {
    const aMs = updatedAtMs(a)
    const bMs = updatedAtMs(b)
    if (aMs !== bMs) primary = bMs > aMs ? 1 : -1
  } else if (strategy === "prefer-confidence") {
    const aConfidence = confidenceOf(a)
    const bConfidence = confidenceOf(b)
    if (aConfidence !== bConfidence) primary = bConfidence > aConfidence ? 1 : -1
  }

  return primary !== 0 ? primary : compareFacts(a, b)
}

/**
 * Resolve conflicts among active facts that share `subject + predicate` but
 * disagree on `value`.
 *
 * Winner order by default: source authority (`user > doc > inferred`) → newer
 * `updatedAt` → higher `confidence` (then deterministic id order). An optional
 * `strategy` promotes one criterion ahead of that order (`prefer-user`,
 * `prefer-newer`, `prefer-confidence`); ties fall back to the default rules.
 * Losers are returned with `status: "superseded"` and
 * `reason: "conflict:<winnerId>"`.
 *
 * Pure: the input facts are never mutated. Re-running on `resolved` is a no-op
 * because only the winner remains active.
 */
export function resolveConflicts<F extends ConflictFact>(
  facts: readonly F[],
  strategy?: ConflictStrategy,
): ResolveConflictsResult<F> {
  const groups = new Map<string, F[]>()
  for (const fact of facts) {
    if (!isActive(fact)) continue
    const key = `${fact.subject}\u0000${fact.predicate}`
    const group = groups.get(key)
    if (group) group.push(fact)
    else groups.set(key, [fact])
  }

  const supersededReason = new Map<string, string>()
  const decisions: ConflictDecision[] = []

  for (const group of groups.values()) {
    if (group.length < 2) continue
    const distinctValues = new Set(group.map((fact) => valueKey(fact.value)))
    if (distinctValues.size < 2) continue

    const winner = [...group].sort((a, b) => compareByStrategy(a, b, strategy))[0]!
    for (const fact of group) {
      if (fact.id === winner.id) continue
      const reason = `conflict:${winner.id}`
      supersededReason.set(fact.id, reason)
      decisions.push({ id: fact.id, winnerId: winner.id, reason })
    }
  }

  if (supersededReason.size === 0) {
    return { resolved: facts, decisions }
  }

  const resolved = facts.map((fact) => {
    const reason = supersededReason.get(fact.id)
    if (reason === undefined || !isActive(fact)) return fact
    return { ...fact, status: "superseded", reason }
  })

  return { resolved, decisions }
}
