import { randomUUID } from "node:crypto"

export interface RevisionFact {
  readonly id: string
  readonly status?: string
  readonly reason?: string
  readonly prevId?: string
  readonly updatedAt?: string | number | Date
  readonly [key: string]: unknown
}

interface RevisionNode {
  readonly id: string
  readonly status?: string
  readonly reason?: string
  readonly prevId?: string
  readonly updatedAt?: string | number | Date
}

/**
 * Create a new active revision of the fact with `id` and mark the previous
 * version as superseded.
 *
 * The returned list keeps the superseded fact in place and appends the new
 * fact, whose `prevId` points at the old version. Input facts are never
 * mutated; an unknown `id` returns the original list unchanged.
 */
export function updateFact<F extends RevisionNode>(
  facts: readonly F[],
  id: string,
  patch: Partial<F>,
): readonly F[] {
  const index = facts.findIndex((fact) => fact.id === id)
  if (index === -1) return facts

  const old = facts[index]!
  const newId = randomUUID()
  const now = new Date().toISOString()
  const newFact = {
    ...old,
    ...patch,
    id: newId,
    prevId: old.id,
    status: "active",
    updatedAt: now,
  } as F
  const superseded = {
    ...old,
    status: "superseded",
    reason: `revised:${newId}`,
  } as F

  return [
    ...facts.slice(0, index),
    superseded,
    ...facts.slice(index + 1),
    newFact,
  ]
}
