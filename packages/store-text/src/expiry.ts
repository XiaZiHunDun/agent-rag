import { forgetExpired } from "@agent-rag/core"
import type {
  ForgottenFact,
  MarkExpiredOptions,
  MemoryHit,
  MemoryRecord,
  MemoryScopeRef,
} from "@agent-rag/core"

/** Default maximum fact age in days before it is forgotten on read. */
export const DEFAULT_TTL_DAYS = 180

/** Validate and resolve a TTL setting, falling back to 180 days. */
export function resolveTtlDays(ttlDays: number | undefined): number {
  const value = ttlDays ?? DEFAULT_TTL_DAYS
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError("ttlDays must be a non-negative finite number")
  }
  return value
}

/** Drop hits whose records are TTL-expired according to `forgetExpired`. */
export function filterExpiredHits(
  hits: readonly MemoryHit[],
  now: string | number | Date,
  ttlDays: number,
): MemoryHit[] {
  const result = forgetExpired(
    hits.map((hit) => hit.record),
    now,
    ttlDays,
  )
  if (result.forgotten.length === 0) return [...hits]
  const expired = new Set(result.forgotten.map((fact) => fact.id))
  return hits.filter((hit) => !expired.has(hit.record.id))
}

/** Compute the records an explicit markExpired call must persist. */
export function expiredChanges(
  records: readonly MemoryRecord[],
  now: string | number | Date,
  ttlDays: number,
): { readonly forgotten: readonly ForgottenFact[]; readonly changed: readonly MemoryRecord[] } {
  const result = forgetExpired(records, now, ttlDays)
  if (result.forgotten.length === 0) {
    return { forgotten: result.forgotten, changed: [] }
  }
  const expired = new Set(result.forgotten.map((fact) => fact.id))
  return {
    forgotten: result.forgotten,
    changed: result.kept.filter((record) => expired.has(record.id)),
  }
}

export interface ResolvedMarkExpired {
  readonly now: string | number | Date
  readonly ttlDays: number
  readonly scope?: MemoryScopeRef
}

/** Normalize object-style and positional markExpired arguments. */
export function resolveMarkExpiredInput(
  input: MarkExpiredOptions | string | number | Date | undefined,
  ttlDaysArg: number | undefined,
  defaultTtlDays: number,
): ResolvedMarkExpired {
  if (
    input !== undefined &&
    typeof input === "object" &&
    !(input instanceof Date)
  ) {
    return {
      now: input.now ?? new Date(),
      ttlDays: resolveTtlDays(input.ttlDays ?? defaultTtlDays),
      ...(input.scope === undefined ? {} : { scope: input.scope }),
    }
  }
  if (typeof input === "number" && ttlDaysArg === undefined && input > 0 && input < 100_000) {
    return { now: new Date(), ttlDays: resolveTtlDays(input) }
  }
  return {
    now: input ?? new Date(),
    ttlDays: resolveTtlDays(ttlDaysArg ?? defaultTtlDays),
  }
}
