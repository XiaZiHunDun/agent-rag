/**
 * Aggregates agentmemory shadow JSONL into the numbers needed to decide
 * whether the remote index is good enough to blend into recall.
 */

export interface ShadowLatencyStats {
  readonly p50: number
  readonly p95: number
  readonly max: number
}

export interface ShadowScopeStats {
  readonly recalls: number
  readonly local: number
  readonly remote: number
  readonly overlap: number
}

export interface ShadowReport {
  readonly events: number
  readonly recalls: number
  readonly upserts: number
  readonly deletes: number
  readonly errors: number
  readonly reconciles: number
  readonly localHits: number
  readonly remoteHits: number
  readonly overlap: number
  /** overlap / localHits, 0 when there were no local hits. */
  readonly coverage: number
  readonly remoteOnly: number
  readonly localOnly: number
  readonly latencyMs: ShadowLatencyStats
  readonly byProject: Readonly<Record<string, ShadowScopeStats>>
}

interface ShadowEvent {
  readonly event?: unknown
  readonly project?: unknown
  readonly local?: unknown
  readonly remote?: unknown
  readonly overlap?: unknown
  readonly latencyMs?: unknown
}

function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[index] ?? 0
}

export function buildShadowReport(lines: readonly string[]): ShadowReport {
  const counters = { recalls: 0, upserts: 0, deletes: 0, errors: 0, reconciles: 0 }
  let localHits = 0
  let remoteHits = 0
  let overlapTotal = 0
  const latencies: number[] = []
  const byProject: Record<string, { recalls: number; local: number; remote: number; overlap: number }> = {}
  let parsed = 0

  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed === "") continue
    let event: ShadowEvent
    try {
      event = JSON.parse(trimmed) as ShadowEvent
    } catch {
      continue
    }
    if (typeof event !== "object" || event === null) continue
    parsed += 1
    switch (event.event) {
      case "agentmemory-upsert":
        counters.upserts += 1
        break
      case "agentmemory-delete":
      case "agentmemory-delete-unmapped":
        counters.deletes += 1
        break
      case "agentmemory-error":
        counters.errors += 1
        break
      case "agentmemory-reconcile":
        counters.reconciles += 1
        break
      case "agentmemory-shadow-recall": {
        counters.recalls += 1
        const local = asNumber(event.local)
        const remote = asNumber(event.remote)
        const overlap = Math.min(asNumber(event.overlap), local, remote)
        localHits += local
        remoteHits += remote
        overlapTotal += overlap
        latencies.push(asNumber(event.latencyMs))
        const project = typeof event.project === "string" && event.project !== ""
          ? event.project
          : "(none)"
        const scope = byProject[project] ?? { recalls: 0, local: 0, remote: 0, overlap: 0 }
        byProject[project] = {
          recalls: scope.recalls + 1,
          local: scope.local + local,
          remote: scope.remote + remote,
          overlap: scope.overlap + overlap,
        }
        break
      }
      default:
        break
    }
  }

  latencies.sort((a, b) => a - b)
  return {
    events: parsed,
    ...counters,
    localHits,
    remoteHits,
    overlap: overlapTotal,
    coverage: localHits === 0 ? 0 : overlapTotal / localHits,
    remoteOnly: Math.max(0, remoteHits - overlapTotal),
    localOnly: Math.max(0, localHits - overlapTotal),
    latencyMs: {
      p50: percentile(latencies, 50),
      p95: percentile(latencies, 95),
      max: latencies.length === 0 ? 0 : (latencies[latencies.length - 1] ?? 0),
    },
    byProject,
  }
}

export function buildShadowReportFromJsonl(jsonl: string): ShadowReport {
  return buildShadowReport(jsonl.split("\n"))
}
