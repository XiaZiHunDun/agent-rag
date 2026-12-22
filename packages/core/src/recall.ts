/**
 * A fact that can be ranked by query overlap.
 */
export interface RankableFact {
  readonly subject: string
  readonly predicate: string
  readonly value: unknown
  readonly [key: string]: unknown
}

export interface RankedFact<F extends RankableFact = RankableFact> {
  readonly fact: F
  readonly score: number
}

function tokenize(text: string): string[] {
  const normalized = text.normalize("NFKC").toLowerCase()
  const tokens: string[] = []
  for (const match of normalized.matchAll(/[a-z0-9_]+|[\u3400-\u9fff]+/g)) {
    const part = match[0]
    if (/^[a-z0-9_]+$/.test(part)) {
      tokens.push(part)
      continue
    }
    const chars = [...part]
    for (let index = 0; index < chars.length; index += 1) {
      tokens.push(chars[index] as string)
      const next = chars[index + 1]
      if (next) tokens.push(`${chars[index]}${next}`)
    }
  }
  return tokens
}

function valueText(value: unknown): string {
  return value === null || value === undefined ? "" : String(value)
}

/**
 * Rank facts by word overlap between `query` and each fact's
 * subject/predicate/value.
 *
 * An empty query preserves input order with every score set to 0. Ties keep
 * input order, and the input array is never mutated.
 */
export function rankFacts<F extends RankableFact>(
  facts: readonly F[],
  query: string,
): RankedFact<F>[] {
  const queryTokens = [...new Set(tokenize(query))]
  if (queryTokens.length === 0) {
    return facts.map((fact) => ({ fact, score: 0 }))
  }

  return facts
    .map((fact, index) => {
      const factTokens = new Set(
        tokenize(`${fact.subject} ${fact.predicate} ${valueText(fact.value)}`),
      )
      let score = 0
      for (const token of queryTokens) {
        if (factTokens.has(token)) score += 1
      }
      return { fact, score, index }
    })
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(({ fact, score }) => ({ fact, score }))
}
