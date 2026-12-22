const DAY_IN_MS = 24 * 60 * 60 * 1000
const DEFAULT_HALF_LIFE_DAYS = 30

export type SalienceTime = string | number | Date

export interface SalienceInput {
  readonly confidence: number
  readonly updatedAt: SalienceTime
  readonly accessCount?: number
  readonly now: SalienceTime
  readonly halfLifeDays?: number
}

export interface SalienceRecord {
  readonly confidence: number
  readonly updatedAt: SalienceTime
  readonly accessCount?: number
}

export interface SalienceOptions {
  readonly halfLifeDays?: number
}

export interface RankedSalience<T> {
  readonly record: T
  readonly score: number
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  if (value <= 0) return 0
  if (value >= 1) return 1
  return value
}

function toTimestamp(value: SalienceTime | unknown): number | null {
  if (value instanceof Date) {
    const time = value.getTime()
    return Number.isFinite(time) ? time : null
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null
  }
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (trimmed.length === 0) return null
    const time = Date.parse(trimmed)
    return Number.isFinite(time) ? time : null
  }
  return null
}

/**
 * Score a memory by confidence, recency (half-life decay) and optional access
 * count. The result is clamped to 0..1. Invalid `updatedAt`/`now` timestamps
 * score 0, future timestamps are treated as age 0, and `halfLifeDays <= 0`
 * disables decay.
 */
export function scoreMemory(input: SalienceInput): number {
  const updatedAt = toTimestamp(input.updatedAt)
  const now = toTimestamp(input.now)
  if (updatedAt === null || now === null) return 0

  const confidence = clamp01(input.confidence)
  const accessCount =
    typeof input.accessCount === "number" && Number.isFinite(input.accessCount)
      ? Math.max(0, input.accessCount)
      : 0
  const accessBoost = 1 + 0.05 * Math.log1p(accessCount)
  const base = clamp01(confidence * accessBoost)

  const ageDays = Math.max(0, now - updatedAt) / DAY_IN_MS
  const halfLifeDays = input.halfLifeDays
  const effectiveHalfLife =
    halfLifeDays === undefined
      ? DEFAULT_HALF_LIFE_DAYS
      : typeof halfLifeDays === "number" &&
          Number.isFinite(halfLifeDays) &&
          halfLifeDays > 0
        ? halfLifeDays
        : null
  const decay =
    effectiveHalfLife === null
      ? 1
      : Math.pow(0.5, ageDays / effectiveHalfLife)

  return clamp01(base * decay)
}

/**
 * Rank records by salience in descending order. Ties keep input order, and
 * the input array is never mutated.
 */
export function rankBySalience<T extends SalienceRecord>(
  records: readonly T[],
  now: SalienceTime,
  options: SalienceOptions = {},
): RankedSalience<T>[] {
  return records
    .map((record, index) => ({
      record,
      score: scoreMemory({
        confidence: record.confidence,
        updatedAt: record.updatedAt,
        accessCount: record.accessCount,
        now,
        halfLifeDays: options.halfLifeDays,
      }),
      index,
    }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(({ record, score }) => ({ record, score }))
}

export interface SalienceHitRecord extends SalienceRecord {
  readonly updatedAt: SalienceTime
  readonly facts?: {
    readonly accessCount?: number
  }
}

export interface SalienceHit<T extends SalienceHitRecord = SalienceHitRecord> {
  readonly record: T
  readonly score: number
}

export interface RankHitsBySalienceOptions {
  readonly now: SalienceTime
  readonly halfLifeDays?: number
  readonly limit?: number
}

/**
 * Rank retrieval hits by the salience of each hit's record in descending
 * order. Ties keep the original hit order, `limit` truncates the result when
 * provided, and the input array and hit objects are never mutated.
 */
export function rankHitsBySalience<
  T extends SalienceHitRecord,
  H extends SalienceHit<T> = SalienceHit<T>,
>(
  hits: readonly H[],
  options: RankHitsBySalienceOptions,
): H[] {
  const ranked = hits
    .map((hit, index) => ({
      hit,
      score: scoreMemory({
        confidence: hit.record.confidence,
        updatedAt: hit.record.updatedAt,
        accessCount: hit.record.facts?.accessCount,
        now: options.now,
        halfLifeDays: options.halfLifeDays,
      }),
      index,
    }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(({ hit }) => hit)

  if (options.limit === undefined) return ranked
  if (!Number.isFinite(options.limit)) return ranked
  return ranked.slice(0, Math.max(0, Math.floor(options.limit)))
}
