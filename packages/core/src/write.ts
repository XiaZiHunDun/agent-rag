import { randomUUID } from "node:crypto"

export interface WritableFact {
  readonly id: string
  readonly subject: string
  readonly predicate: string
  readonly value: unknown
  readonly status?: string
  readonly updatedAt: string | number | Date
  readonly [key: string]: unknown
}

export interface WriteFactCandidate {
  readonly subject: string
  readonly predicate: string
  readonly value: unknown
  readonly id?: string
  readonly status?: string
  readonly updatedAt?: string | number | Date
  readonly [key: string]: unknown
}

export type WriteFactResult<F extends WritableFact = WritableFact> =
  | { readonly created: false; readonly deduped: true }
  | { readonly created: true; readonly fact: F }

/**
 * Append a fact unless an active fact with the same subject, predicate and
 * value already exists.
 *
 * Deduplication is exact and only considers facts whose `status` is `active`;
 * superseded or otherwise inactive facts do not block a new write.
 */
export function writeFact<F extends WritableFact>(
  facts: F[],
  candidate: WriteFactCandidate,
): WriteFactResult<F> {
  const duplicate = facts.find(
    (fact) =>
      fact.status === "active" &&
      fact.subject === candidate.subject &&
      fact.predicate === candidate.predicate &&
      fact.value === candidate.value,
  )

  if (duplicate) {
    return { created: false, deduped: true }
  }

  const now = new Date().toISOString()
  const fact = {
    id: randomUUID(),
    status: "active",
    updatedAt: now,
    ...candidate,
  } as F

  facts.push(fact)
  return { created: true, fact }
}
