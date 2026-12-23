export interface HistoryFact {
  readonly id: string
  readonly prevId?: string
  readonly [key: string]: unknown
}

interface HistoryNode {
  readonly id: string
  readonly prevId?: string
}

/**
 * Return the full revision chain ending at `id`, ordered from the oldest
 * version to the newest. Unknown ids yield an empty list. Traversal stops
 * when a predecessor is missing or a cycle is detected, and never walks
 * more than 100 links.
 */
export function history<F extends HistoryNode>(
  facts: readonly F[],
  id: string,
): F[] {
  const byId = new Map(facts.map((fact) => [fact.id, fact]))
  const target = byId.get(id)
  if (!target) return []

  const chain: F[] = []
  const seen = new Set<string>()
  let current: F | undefined = target
  let steps = 0

  while (current && steps < 100 && !seen.has(current.id)) {
    chain.push(current)
    seen.add(current.id)
    steps += 1
    current = current.prevId === undefined ? undefined : byId.get(current.prevId)
  }

  return chain.reverse()
}
