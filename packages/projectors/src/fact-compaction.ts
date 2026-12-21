import {
  compactFacts,
  createMemoryRecord,
  history,
  normalizeTags,
  stableMemoryId,
  type CompactFact,
  type HistoryFact,
  type MemoryFactValue,
  type MemoryRecord,
  type MemoryReviewStatus,
  type ProjectionContext,
  type ProjectionEvent,
  type Projector,
} from "@agent-rag/core"

/** Character budget used by `compactFacts` when the payload omits `maxChars`. */
export const DEFAULT_FACT_COMPACT_MAX_CHARS = 2000

export interface FactCompactionInput extends CompactFact, HistoryFact {
  readonly id: string
  readonly subject: string
  readonly predicate: string
  readonly value: unknown
  readonly prevId?: string
  readonly status?: string
  readonly updatedAt?: string | number | Date
}

export interface FactCompactionOptions {
  /** Character budget passed to `compactFacts`. */
  readonly maxChars?: number
}

/** A fact annotated with its revision-chain metadata. */
export type ProjectedFact<F extends FactCompactionInput = FactCompactionInput> = F & {
  readonly versionCount: number
  /** Predecessor id of this fact, when it is part of a revision chain. */
  readonly prevId?: string
}

export interface FactCompactionResult<F extends FactCompactionInput = FactCompactionInput> {
  /** Compact summary produced by `compactFacts`. */
  readonly summary: string
  /** Every input fact, preserving input order, annotated with version metadata. */
  readonly facts: readonly ProjectedFact<F>[]
  readonly kept: readonly F[]
  readonly dropped: readonly F[]
}

export interface FactCompactionPayload {
  readonly facts: readonly FactCompactionInput[]
  readonly maxChars?: number
}

/**
 * Build the compact summary plus per-fact version chain view.
 *
 * `compactFacts` decides which facts fit the character budget and renders the
 * summary; `history` walks `prevId` links for every fact so each entry gets
 * `versionCount` (chain length) and its `prevId`. Pure: input facts are never
 * mutated, and an empty list yields an empty summary and no facts.
 */
export function projectFactHistory<F extends FactCompactionInput>(
  facts: readonly F[],
  options: FactCompactionOptions = {},
): FactCompactionResult<F> {
  const compacted = compactFacts(facts, options.maxChars ?? DEFAULT_FACT_COMPACT_MAX_CHARS)
  const projected = facts.map((fact) => ({
    ...fact,
    versionCount: history(facts, fact.id).length,
    prevId: fact.prevId,
  })) as ProjectedFact<F>[]

  return {
    summary: compacted.summary,
    facts: projected,
    kept: compacted.kept,
    dropped: compacted.dropped,
  }
}

function memoryFactValue(value: unknown): MemoryFactValue {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value
  }
  return String(value)
}

function reviewStatus(status: string | undefined): MemoryReviewStatus {
  if (status === "candidate" || status === "superseded") return status
  return "confirmed"
}

/**
 * Projects a compacted fact-list view into memory records.
 *
 * Each input fact becomes a stable `note` record carrying the shared compact
 * `summary` and its own `versionCount` / `prevId` slots. The event type is
 * `facts.compacted` (manual/import sources); empty fact lists produce no
 * records.
 */
export class FactCompactionProjector implements Projector {
  readonly name = "fact-compaction"
  readonly sourceKind = "manual" as const

  supports(event: ProjectionEvent): boolean {
    if (event.source.kind !== "manual" && event.source.kind !== "import") return false
    return event.type === "facts.compacted" || event.type === "facts.projected"
  }

  /** Pure helper shared with the event-based `project` entry point. */
  projectFacts<F extends FactCompactionInput>(
    facts: readonly F[],
    options: FactCompactionOptions = {},
  ): FactCompactionResult<F> {
    return projectFactHistory(facts, options)
  }

  project(event: ProjectionEvent, context: ProjectionContext): readonly MemoryRecord[] {
    const payload = event.payload as FactCompactionPayload | null | undefined
    if (!payload || typeof payload !== "object") throw new Error("payload is required")
    if (!Array.isArray(payload.facts)) throw new Error("payload.facts must be an array")

    const projected = this.projectFacts(payload.facts, { maxChars: payload.maxChars })
    if (projected.facts.length === 0) return []

    const scope = context.scope
    if (scope.scope === "project" && !scope.projectId) {
      throw new Error("project-scope context requires projectId")
    }

    return projected.facts.map((fact) => {
      const title = `${fact.subject} ${fact.predicate}`.trim().slice(0, 200) || fact.id
      const text = `${fact.subject} ${fact.predicate} ${String(fact.value)}`.trim().slice(0, 20_000)
      const recordScope = scope.scope === "project"
        ? { scope: "project" as const, projectId: scope.projectId! }
        : { scope: "user" as const }

      return createMemoryRecord({
        id: stableMemoryId({
          scope: scope.scope,
          ownerId: scope.ownerId,
          ...(scope.projectId === undefined ? {} : { projectId: scope.projectId }),
          kind: "note",
          source: { kind: event.source.kind, ref: fact.id },
          dedupeKey: `fact-compaction:${fact.id}`,
        }),
        ...recordScope,
        ownerId: scope.ownerId,
        kind: "note",
        title,
        text,
        facts: {
          subject: fact.subject,
          predicate: fact.predicate,
          value: memoryFactValue(fact.value),
          summary: projected.summary,
          versionCount: fact.versionCount,
          ...(fact.prevId === undefined ? {} : { prevId: fact.prevId }),
          ...(fact.status === undefined ? {} : { factStatus: fact.status }),
        },
        tags: normalizeTags(["fact", "compacted"]),
        source: {
          kind: event.source.kind,
          ref: fact.id,
          version: event.occurredAt,
          ...(event.source.client === undefined ? {} : { client: event.source.client }),
        },
        confidence: 0.9,
        sensitivity: "normal",
        status: reviewStatus(fact.status),
        validFrom: event.occurredAt,
        createdAt: event.occurredAt,
        updatedAt: event.occurredAt,
      })
    })
  }
}

export { FactCompactionProjector as FactHistoryProjector }
