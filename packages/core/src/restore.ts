export type RestoreTime = string | number | Date

export interface RestorableRecord {
  readonly id: string
  readonly status?: string
  readonly reason?: string
  readonly title?: string
  readonly updatedAt?: RestoreTime
}

export interface RestoreRecordsResult<F extends RestorableRecord = RestorableRecord> {
  readonly records: readonly F[]
  readonly restored: readonly string[]
}

export interface ForgottenSummary {
  readonly id: string
  readonly title: string
  readonly reason: string
}

export interface ListForgottenOptions {
  /** Maximum number of forgotten records to return. */
  readonly limit?: number
}

function isRestorable(record: RestorableRecord): boolean {
  return (
    record.status === "superseded" &&
    !(typeof record.reason === "string" && record.reason.startsWith("revised:"))
  )
}

function formatUpdatedAt(now: RestoreTime): string {
  if (typeof now === "string") return now
  if (now instanceof Date) return now.toISOString()
  return new Date(now).toISOString()
}

/**
 * Restore superseded records that were forgotten (rather than superseded by a
 * newer revision). Records matching an id in `ids` get `status: "confirmed"`
 * and `updatedAt: now`. Records whose `status` is not `"superseded"` or whose
 * `reason` starts with `"revised:"` are skipped, as are ids that match no
 * record. Pure: the input array and record objects are never mutated.
 */
export function restoreRecords<F extends RestorableRecord>(
  records: readonly F[],
  ids: readonly string[],
  now: RestoreTime,
): RestoreRecordsResult<F> {
  const targets = new Set(ids)
  const updatedAt = formatUpdatedAt(now)
  const restored: string[] = []
  const result: F[] = []

  for (const record of records) {
    if (!targets.has(record.id) || !isRestorable(record)) {
      result.push(record)
      continue
    }
    restored.push(record.id)
    result.push({ ...record, status: "confirmed", updatedAt } as F)
  }

  return { records: result, restored }
}

/**
 * Summarise records that can be restored from the recycle bin: superseded
 * records whose `reason` does not start with `"revised:"`. Records without an
 * explicit reason are treated as expired. Read-only: never mutates input.
 */
export function listForgotten(
  records: readonly RestorableRecord[],
  options: ListForgottenOptions = {},
): readonly ForgottenSummary[] {
  const limit = options.limit
  const summaries: ForgottenSummary[] = []

  for (const record of records) {
    if (!isRestorable(record)) continue
    summaries.push({
      id: record.id,
      title: record.title ?? "",
      reason: record.reason ?? "expired",
    })
    if (limit !== undefined && summaries.length >= limit) break
  }

  return summaries
}
