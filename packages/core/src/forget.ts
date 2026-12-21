import type { MemoryRecord } from "./memory-record.ts"

const DAY_MS = 24 * 60 * 60 * 1000

export interface ForgottenFact {
  readonly id: string
  readonly reason: "expired"
}

export interface ForgetExpiredResult {
  readonly kept: readonly MemoryRecord[]
  readonly forgotten: readonly ForgottenFact[]
}

/**
 * Forget active facts whose `updatedAt` is older than `ttlDays` relative to `now`.
 *
 * Pure: input records are never mutated. Expired facts stay in `kept` with
 * `status: "superseded"` so already-forgotten facts are skipped on repeat calls.
 */
export function forgetExpired(
  facts: readonly MemoryRecord[],
  now: string | number | Date,
  ttlDays: number,
): ForgetExpiredResult {
  const nowMs = now instanceof Date ? now.getTime() : typeof now === "number" ? now : Date.parse(now)
  const ttlMs = ttlDays * DAY_MS
  const kept: MemoryRecord[] = []
  const forgotten: ForgottenFact[] = []

  for (const fact of facts) {
    if (fact.status === "superseded") {
      kept.push(fact)
      continue
    }
    const updatedAtMs = Date.parse(fact.updatedAt)
    if (Number.isFinite(nowMs) && Number.isFinite(updatedAtMs) && nowMs - updatedAtMs > ttlMs) {
      kept.push({ ...fact, status: "superseded" })
      forgotten.push({ id: fact.id, reason: "expired" })
    } else {
      kept.push(fact)
    }
  }

  return { kept, forgotten }
}
