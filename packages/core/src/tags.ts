/**
 * Tag validation failure; transports map it to a request error and projectors
 * surface its message through `ProjectionReport.issues`.
 */
export class TagValidationError extends Error {
  readonly issues: readonly string[]

  constructor(issues: readonly string[]) {
    super(issues.join("; "))
    this.name = "TagValidationError"
    this.issues = issues
  }
}

/**
 * Normalize a tag list: trim each value, deduplicate by first occurrence, and
 * reject empty values instead of silently dropping them.
 *
 * Every write path (manual remember, task items, session facts) and every tag
 * filter uses this helper so `" release "` is stored and queried as `"release"`.
 */
export function normalizeTags(raw: readonly string[]): readonly string[]
export function normalizeTags(
  raw: readonly string[] | undefined,
): readonly string[] | undefined
export function normalizeTags(
  raw: readonly string[] | undefined,
): readonly string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    throw new TagValidationError(["tags must be an array"])
  }
  if (raw.length === 0) {
    throw new TagValidationError(["tags must be a non-empty array"])
  }
  const seen = new Set<string>()
  const normalized: string[] = []
  for (const [index, value] of raw.entries()) {
    if (typeof value !== "string") {
      throw new TagValidationError([
        `tags must contain non-empty strings (index ${index} is not a string)`,
      ])
    }
    const tag = value.trim()
    if (tag.length === 0) {
      throw new TagValidationError([
        `tags must contain non-empty strings (index ${index} is empty after trimming)`,
      ])
    }
    if (!seen.has(tag)) {
      seen.add(tag)
      normalized.push(tag)
    }
  }
  return normalized
}
