import type { MemoryFeedback, MemoryFeedbackAction } from "./feedback.ts"

const DAY_IN_MS = 24 * 60 * 60 * 1000

export const DEFAULT_FEEDBACK_HALF_LIFE_DAYS = 90
export const MIN_FEEDBACK_WEIGHT = 0.5
export const MAX_FEEDBACK_WEIGHT = 1.5

export interface RankingProfileOptions {
  /** Evaluation clock; defaults to now. */
  readonly now?: string | number | Date
  /** Feedback evidence half-life in days; `<= 0` disables decay. */
  readonly halfLifeDays?: number
}

export interface RankingProfileEntry {
  readonly recordId: string
  /** Multiplier applied to a hit's relevance score. */
  readonly weight: number
  /** Decayed signed evidence behind `weight`. */
  readonly net: number
  readonly shown: number
  readonly referenced: number
  readonly adopted: number
  readonly corrected: number
  readonly ignored: number
}

export interface RankingProfile {
  readonly entries: readonly RankingProfileEntry[]
  /** Convenience lookup derived from `entries`. */
  readonly weights: Readonly<Record<string, number>>
}

export interface FeedbackRankableHit {
  readonly record: { readonly id: string }
  readonly score: number
}

const ACTION_WEIGHT: Readonly<Record<MemoryFeedbackAction, number>> = {
  shown: 0,
  referenced: 0.5,
  adopted: 1,
  corrected: -1,
  ignored: -0.5,
}

function toTimestamp(value: RankingProfileOptions["now"] | undefined): number {
  if (value instanceof Date) {
    const time = value.getTime()
    return Number.isFinite(time) ? time : Date.now()
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : Date.now()
  if (typeof value === "string") {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return Date.now()
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return 1
  if (value < min) return min
  if (value > max) return max
  return value
}

function decayFor(occurredAt: string, now: number, halfLifeDays: number): number {
  if (halfLifeDays <= 0) return 1
  const occurred = Date.parse(occurredAt)
  if (!Number.isFinite(occurred)) return 1
  const ageDays = Math.max(0, now - occurred) / DAY_IN_MS
  return Math.pow(0.5, ageDays / halfLifeDays)
}

/**
 * Derive a per-record ranking multiplier from recall/injection feedback
 * (docs/architecture.md §9). Feedback stays an append-only side log; this is
 * a read-side projection and never mutates `MemoryRecord`.
 *
 * - positive: `adopted` (+1), `referenced` (+0.5)
 * - negative: `corrected` (-1), `ignored` (-0.5)
 * - `shown` is recorded but carries no weight
 * - weight = clamp(0.5, 1.5, 1 + 0.1 * decayed net evidence)
 */
export function buildRankingProfile(
  feedback: readonly MemoryFeedback[],
  options: RankingProfileOptions = {},
): RankingProfile {
  const now = toTimestamp(options.now)
  const halfLifeDays =
    typeof options.halfLifeDays === "number" &&
    Number.isFinite(options.halfLifeDays)
      ? options.halfLifeDays
      : DEFAULT_FEEDBACK_HALF_LIFE_DAYS
  const counts = new Map<
    string,
    {
      shown: number
      referenced: number
      adopted: number
      corrected: number
      ignored: number
      net: number
    }
  >()
  for (const event of feedback) {
    const entry = counts.get(event.recordId) ?? {
      shown: 0,
      referenced: 0,
      adopted: 0,
      corrected: 0,
      ignored: 0,
      net: 0,
    }
    entry[event.action] += 1
    entry.net += ACTION_WEIGHT[event.action] * decayFor(event.occurredAt, now, halfLifeDays)
    counts.set(event.recordId, entry)
  }
  const entries: RankingProfileEntry[] = [...counts.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([recordId, entry]) => {
      const weight = Number(
        clamp(1 + 0.1 * entry.net, MIN_FEEDBACK_WEIGHT, MAX_FEEDBACK_WEIGHT).toFixed(6),
      )
      return {
        recordId,
        weight,
        net: Number(entry.net.toFixed(6)),
        shown: entry.shown,
        referenced: entry.referenced,
        adopted: entry.adopted,
        corrected: entry.corrected,
        ignored: entry.ignored,
      }
    })
  const weights: Record<string, number> = {}
  for (const entry of entries) weights[entry.recordId] = entry.weight
  return { entries, weights }
}

/**
 * Re-rank hits by `score * feedback weight`. The input is never mutated, ties
 * keep the original order (higher weight wins an exact score tie), and an
 * optional `limit` truncates after ranking.
 */
export function rankHitsByFeedback<T extends FeedbackRankableHit>(
  hits: readonly T[],
  profile: RankingProfile | Readonly<Record<string, number>>,
  options: { readonly limit?: number } = {},
): T[] {
  const weights: Readonly<Record<string, number>> =
    (profile as RankingProfile).weights ?? (profile as Readonly<Record<string, number>>)
  const ranked = hits
    .map((hit, index) => {
      const weight = weights[hit.record.id] ?? 1
      return { hit, weight, adjusted: hit.score * weight, index }
    })
    .sort(
      (left, right) =>
        right.adjusted - left.adjusted ||
        right.weight - left.weight ||
        left.index - right.index,
    )
    .map(({ hit }) => hit)
  if (options.limit === undefined || !Number.isFinite(options.limit)) return ranked
  return ranked.slice(0, Math.max(0, Math.floor(options.limit)))
}
