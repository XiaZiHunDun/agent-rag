/**
 * Dry-run mirror for agentmemory (POC, see docs/15 §十七).
 *
 * Local stores stay authoritative. In `shadow` mode every confirmed, non-secret,
 * non-expired record is also written to agentmemory, and every recall is run
 * against agentmemory in parallel. The comparison is only logged: the caller
 * still receives the local hits, so a bug in the mirror can never change a
 * response or fail a local write.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import type {
  ForgottenFact,
  MarkExpiredOptions,
  MemoryHit,
  MemoryQuery,
  MemoryRecord,
  MemoryScopeRef,
  TextMemoryStore,
} from "@agent-rag/core"

export type AgentMemoryMirrorMode = "off" | "shadow"

export interface AgentMemoryMirrorEvent {
  readonly event: string
  readonly [key: string]: unknown
}

export interface AgentMemoryMirrorOptions {
  /** Base URL, e.g. http://127.0.0.1:3111/agentmemory */
  readonly url: string
  readonly token?: string
  readonly mode?: AgentMemoryMirrorMode
  readonly clock?: () => string
  readonly timeoutMs?: number
  readonly fetchImpl?: typeof fetch
  /** Receives one structured event per mirror action; defaults to stderr. */
  readonly log?: (event: AgentMemoryMirrorEvent) => void
  /** Persists recordId -> remoteId so deletes survive a process restart. */
  readonly statePath?: string
}

export interface AgentMemoryMirrorStats {
  readonly upserts: number
  readonly deletes: number
  readonly searches: number
  readonly errors: number
  readonly skipped: number
}

export interface AgentMemoryMirror {
  readonly mode: AgentMemoryMirrorMode
  /** Fire-and-forget: writes are queued and never fail the local path. */
  upsert(record: MemoryRecord): void
  delete(recordId: string): void
  /** Mirror a bulk scope delete so remote copies do not become orphans. */
  deleteScope(scope: MemoryScopeRef): void
  /** Backfill records that have no remote copy yet (startup, after downtime). */
  reconcile(records: readonly MemoryRecord[]): Promise<void>
  /** Compare a local recall with agentmemory; never returns remote hits. */
  search(query: MemoryQuery, localHits: readonly MemoryHit[]): void
  /** Await queued work (tests, graceful shutdown). */
  flush(): Promise<void>
  stats(): AgentMemoryMirrorStats
}

const KIND_TO_TYPE: Readonly<Record<string, string>> = {
  profile: "preference",
  preference: "preference",
  relationship: "relationship",
  commitment: "fact",
  decision: "architecture",
  convention: "architecture",
  recipe: "workflow",
  issue: "bug",
  task_summary: "fact",
  note: "fact",
  environment: "fact",
}

const DAY_MS = 86_400_000

function isConfirmed(record: MemoryRecord): boolean {
  return record.status !== "candidate"
}

function isExpired(record: MemoryRecord, now: string): boolean {
  return record.validTo !== undefined && Date.parse(record.validTo) <= Date.parse(now)
}

function remoteProject(record: MemoryRecord): string {
  return remoteProjectForScope(record)
}

function remoteContent(record: MemoryRecord): string {
  return `${record.title}\n${record.text}`.trim()
}

function ttlDays(record: MemoryRecord, now: string): number | undefined {
  if (record.validTo === undefined) return undefined
  const remaining = Date.parse(record.validTo) - Date.parse(now)
  if (!Number.isFinite(remaining) || remaining <= 0) return undefined
  return remaining / DAY_MS
}

/** agentmemory's recall result nests the text under `observation`. */
function remoteTitle(item: unknown): string | null {
  if (typeof item !== "object" || item === null) return null
  const observation = (item as { observation?: unknown }).observation
  if (typeof observation === "object" && observation !== null) {
    const record = observation as { title?: unknown; narrative?: unknown }
    if (typeof record.title === "string" && record.title !== "") return record.title
    if (typeof record.narrative === "string" && record.narrative !== "") return record.narrative
  }
  const direct = item as { title?: unknown; content?: unknown }
  if (typeof direct.title === "string" && direct.title !== "") return direct.title
  if (typeof direct.content === "string" && direct.content !== "") return direct.content
  return null
}

function normalizeForCompare(text: string): string {
  return text.replace(/\s+/g, "").trim().toLowerCase()
}

const CJK_SPLIT = /([\u3400-\u9fff]+)/
const CJK_ONLY = /^[\u3400-\u9fff]+$/

/**
 * agentmemory indexes CJK text by bigrams and matches a query token as a
 * whole, so a natural-language sentence like "日期按哪个时区算" finds nothing
 * while "时区" does. Expand each CJK run into overlapping bigrams.
 */
export function toAgentMemoryQuery(text: string): string {
  const tokens: string[] = []
  for (const raw of text.replace(/[，。！？、；：,.!?;:]/g, " ").split(/\s+/)) {
    if (raw === "") continue
    for (const part of raw.split(CJK_SPLIT).filter((item) => item !== "")) {
      if (!CJK_ONLY.test(part)) {
        tokens.push(part)
      } else if (part.length <= 2) {
        tokens.push(part)
      } else {
        for (let index = 0; index < part.length - 1; index += 1) {
          tokens.push(part.slice(index, index + 2))
        }
      }
    }
  }
  return tokens.length === 0 ? text : tokens.join(" ")
}

interface RemoteMemoryRef {
  readonly remoteId: string
  /** agentmemory project the mirrored memory lives in (used by deleteScope). */
  readonly project: string
}

function remoteProjectForScope(scope: MemoryScopeRef): string {
  // Include the owner in the project key: the same repository can be used by
  // different owners, while the local store keeps them strictly isolated.
  return scope.scope === "project"
    ? `project:${scope.ownerId}:${scope.projectId ?? ""}`
    : `user:${scope.ownerId}`
}

function loadRemoteRefs(statePath: string | undefined): Map<string, RemoteMemoryRef> {
  const refs = new Map<string, RemoteMemoryRef>()
  if (statePath === undefined) return refs
  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf8")) as unknown
    if (typeof parsed !== "object" || parsed === null) return refs
    const raw = parsed as {
      records?: unknown
    }
    const records = typeof raw.records === "object" && raw.records !== null
      ? (raw.records as Record<string, unknown>)
      : (parsed as Record<string, unknown>)
    for (const [id, value] of Object.entries(records)) {
      if (typeof value === "string" && value !== "") {
        // v1 state was a flat recordId -> remoteId map.
        refs.set(id, { remoteId: value, project: "" })
      } else if (typeof value === "object" && value !== null) {
        const entry = value as { remoteId?: unknown; project?: unknown }
        if (typeof entry.remoteId === "string" && entry.remoteId !== "") {
          refs.set(id, {
            remoteId: entry.remoteId,
            project: typeof entry.project === "string" ? entry.project : "",
          })
        }
      }
    }
  } catch {
    // Missing or corrupt state only costs deletes, never local reads/writes.
  }
  return refs
}

function saveRemoteRefs(
  statePath: string | undefined,
  refs: ReadonlyMap<string, RemoteMemoryRef>,
): void {
  if (statePath === undefined) return
  try {
    mkdirSync(dirname(statePath), { recursive: true })
    const tempPath = `${statePath}.${process.pid}.tmp`
    writeFileSync(
      tempPath,
      `${JSON.stringify({ version: 2, records: Object.fromEntries(refs) }, null, 2)}\n`,
      { mode: 0o600 },
    )
    // Atomic replace: a crash mid-write must never truncate the mapping.
    renameSync(tempPath, statePath)
  } catch {
    // Persisting the mapping is best-effort during the dry run.
  }
}

export function createAgentMemoryMirror(options: AgentMemoryMirrorOptions): AgentMemoryMirror {
  const mode = options.mode ?? "shadow"
  const clock = options.clock ?? (() => new Date().toISOString())
  const timeoutMs = options.timeoutMs ?? 2_000
  const fetchImpl = options.fetchImpl ?? fetch
  const log = options.log ?? ((event) => console.error(JSON.stringify(event)))
  const counters = { upserts: 0, deletes: 0, searches: 0, errors: 0, skipped: 0 }
  const remoteRefs = loadRemoteRefs(options.statePath)
  let queue: Promise<void> = Promise.resolve()

  /** Adopt mappings written by another process before a read-modify-write. */
  function refreshRemoteRefs(): void {
    if (options.statePath === undefined) return
    if (!existsSync(options.statePath)) {
      // A missing file means an operator asked for a rebuild.
      remoteRefs.clear()
      return
    }
    const disk = loadRemoteRefs(options.statePath)
    remoteRefs.clear()
    for (const [id, ref] of disk) remoteRefs.set(id, ref)
  }

  const headers = (): Record<string, string> => ({
    "content-type": "application/json",
    ...(options.token === undefined ? {} : { authorization: `Bearer ${options.token}` }),
  })

  async function post(path: string, body: unknown): Promise<unknown> {
    const response = await fetchImpl(`${options.url}${path}`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) {
      throw new Error(`${path} returned HTTP ${response.status}`)
    }
    const text = await response.text()
    return text === "" ? null : JSON.parse(text)
  }

  async function callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const payload = await post("/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }) as {
      result?: { content?: readonly { type?: string; text?: string }[] }
      error?: unknown
    }
    if (payload.error !== undefined) throw new Error(`mcp ${name}: ${JSON.stringify(payload.error)}`)
    const texts = (payload.result?.content ?? [])
      .filter((item) => item.type === "text" && typeof item.text === "string")
      .map((item) => item.text as string)
    if (texts.length === 0) return null
    return JSON.parse(texts[0] as string)
  }

  function enqueue(task: () => Promise<void>): void {
    queue = queue.then(task).catch((error: unknown) => {
      counters.errors += 1
      log({
        event: "agentmemory-error",
        mode,
        message: error instanceof Error ? error.message : String(error),
      })
    })
  }

  async function deleteRemote(recordId: string, reason: string): Promise<boolean> {
    refreshRemoteRefs()
    const ref = remoteRefs.get(recordId)
    if (ref === undefined) {
      counters.skipped += 1
      log({ event: "agentmemory-delete-unmapped", mode, id: recordId, reason })
      return false
    }
    await callTool("memory_governance_delete", {
      memoryIds: ref.remoteId,
      reason: `agent-rag mirror ${reason}`,
    })
    remoteRefs.delete(recordId)
    saveRemoteRefs(options.statePath, remoteRefs)
    counters.deletes += 1
    log({ event: "agentmemory-delete", mode, id: recordId, remoteId: ref.remoteId, reason })
    return true
  }

  async function mirrorUpsert(record: MemoryRecord): Promise<void> {
    refreshRemoteRefs()
    const now = clock()
    if (!isConfirmed(record) || record.sensitivity === "secret" || isExpired(record, now)) {
      counters.skipped += 1
      // A record that used to be visible must not stay in the remote index
      // after it is demoted to candidate, marked secret, or expires.
      if (remoteRefs.has(record.id)) await deleteRemote(record.id, "no-longer-visible")
      return
    }
    const content = remoteContent(record)
    if (content === "") {
      counters.skipped += 1
      if (remoteRefs.has(record.id)) await deleteRemote(record.id, "empty-content")
      return
    }
    const project = remoteProject(record)
    const body: Record<string, unknown> = {
      content,
      type: KIND_TO_TYPE[record.kind] ?? "fact",
      project,
      agentId: record.source.client ?? "agent-rag",
      concepts: [
        "agent-rag",
        `agent-rag:${record.id}`,
        record.kind,
        ...(record.tags ?? []),
      ],
    }
    const ttl = ttlDays(record, now)
    if (ttl !== undefined) body["ttlDays"] = ttl
    const payload = await post("/remember", body) as { memory?: { id?: unknown } } | null
    const remoteId = payload?.memory?.id
    if (typeof remoteId === "string" && remoteId !== "") {
      const previous = remoteRefs.get(record.id)
      if (previous !== undefined && previous.remoteId !== remoteId) {
        // agentmemory only supersedes near-identical content; a rewritten
        // record otherwise leaves the old copy visible, so retire it here.
        try {
          await callTool("memory_governance_delete", {
            memoryIds: previous.remoteId,
            reason: "agent-rag mirror superseded",
          })
          counters.deletes += 1
          log({
            event: "agentmemory-delete",
            mode,
            id: record.id,
            remoteId: previous.remoteId,
            reason: "superseded",
          })
        } catch (error) {
          log({
            event: "agentmemory-error",
            mode,
            message: `supersede delete failed: ${error instanceof Error ? error.message : String(error)}`,
          })
        }
      }
      remoteRefs.set(record.id, { remoteId, project })
      saveRemoteRefs(options.statePath, remoteRefs)
    }
    counters.upserts += 1
    log({
      event: "agentmemory-upsert",
      mode,
      id: record.id,
      remoteId: typeof remoteId === "string" ? remoteId : null,
      project,
      type: body["type"],
      ttlDays: body["ttlDays"] ?? null,
    })
  }

  return {
    mode,
    upsert(record) {
      if (mode === "off") return
      enqueue(() => mirrorUpsert(record))
    },
    delete(recordId) {
      if (mode === "off") return
      enqueue(() => deleteRemote(recordId, "forget").then(() => undefined))
    },
    deleteScope(scope) {
      if (mode === "off") return
      enqueue(async () => {
        refreshRemoteRefs()
        const project = remoteProjectForScope(scope)
        const ids = [...remoteRefs.entries()]
          .filter(([, ref]) => ref.project === project)
          .map(([id]) => id)
        for (const id of ids) {
          try {
            await deleteRemote(id, "scope")
          } catch (error) {
            counters.errors += 1
            log({
              event: "agentmemory-error",
              mode,
              message: `scope delete failed for ${id}: ${error instanceof Error ? error.message : String(error)}`,
            })
          }
        }
      })
    },
    search(query, localHits) {
      if (mode !== "shadow") return
      const text = query.text.trim()
      // agentmemory rejects empty queries; an empty local query is just
      // "list recent", which the shadow run cannot reproduce.
      if (text === "") return
      enqueue(async () => {
        const started = Date.now()
        const project = remoteProjectForScope(query.scope)
        const remoteQuery = toAgentMemoryQuery(text)
        const payload = await callTool("memory_recall", {
          query: remoteQuery,
          project,
          limit: query.limit ?? 10,
          targetLayer: "memory",
          // Read across agents: the mirror tags rows with the writing client,
          // and an isolated deployment would otherwise hide other assistants.
          agentId: "*",
        }) as { results?: readonly unknown[] } | null
        const items = Array.isArray(payload?.results) ? payload.results : []
        const remoteTitles = items.map(remoteTitle).filter((title): title is string => title !== null)
        // agentmemory returns the whole remember payload as `title`, which is
        // `${title}\n${text}`, so a local title matches by containment.
        const remoteBlob = normalizeForCompare(remoteTitles.join("\n"))
        const localTitles = localHits.map((hit) => hit.record.title)
        const overlap = localTitles.filter((title) => {
          const normalized = normalizeForCompare(title)
          return normalized !== "" && remoteBlob.includes(normalized)
        }).length
        counters.searches += 1
        log({
          event: "agentmemory-shadow-recall",
          mode,
          text: query.text,
          ...(remoteQuery === text ? {} : { remoteQuery }),
          project,
          local: localHits.length,
          remote: remoteTitles.length,
          overlap,
          latencyMs: Date.now() - started,
          remoteTitles: remoteTitles
            .slice(0, 5)
            .map((title) => (title.length > 80 ? `${title.slice(0, 80)}…` : title)),
        })
      })
    },
    reconcile(records) {
      if (mode === "off") return Promise.resolve()
      enqueue(async () => {
        refreshRemoteRefs()
        let mirrored = 0
        for (const record of records) {
          if (remoteRefs.has(record.id)) continue
          const before = counters.upserts
          try {
            await mirrorUpsert(record)
          } catch (error) {
            counters.errors += 1
            log({
              event: "agentmemory-error",
              mode,
              message: `reconcile failed for ${record.id}: ${error instanceof Error ? error.message : String(error)}`,
            })
          }
          if (counters.upserts > before) mirrored += 1
        }
        log({
          event: "agentmemory-reconcile",
          mode,
          scanned: records.length,
          mirrored,
          known: remoteRefs.size,
        })
      })
      return queue
    },
    async flush() {
      await queue
    },
    stats() {
      return { ...counters }
    },
  }
}

/** Build a mirror from env; returns null unless AGENT_RAG_AGENTMEMORY_URL is set. */
export function createAgentMemoryMirrorFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): AgentMemoryMirror | null {
  const url = env["AGENT_RAG_AGENTMEMORY_URL"]
  if (url === undefined || url === "") return null
  const mode = env["AGENT_RAG_AGENTMEMORY_MODE"] === "off" ? "off" : "shadow"
  const logPath = env["AGENT_RAG_AGENTMEMORY_LOG"]
  // Default next to the memory data so deletes survive restarts without
  // requiring an extra env var.
  const statePath =
    env["AGENT_RAG_AGENTMEMORY_STATE"] ??
    join(env["AGENT_RAG_HOME"] ?? join(homedir(), ".agent-rag"), "agentmemory-mirror.json")
  const timeout = Number(env["AGENT_RAG_AGENTMEMORY_TIMEOUT_MS"] ?? "")
  if (logPath !== undefined && logPath !== "") {
    try {
      mkdirSync(dirname(logPath), { recursive: true })
    } catch {
      // The append below stays best-effort.
    }
  }
  return createAgentMemoryMirror({
    url: url.replace(/\/+$/, ""),
    ...(env["AGENT_RAG_AGENTMEMORY_TOKEN"] === undefined
      ? {}
      : { token: env["AGENT_RAG_AGENTMEMORY_TOKEN"] }),
    mode,
    ...(statePath === undefined || statePath === "" ? {} : { statePath }),
    ...(Number.isFinite(timeout) && timeout > 0 ? { timeoutMs: timeout } : {}),
    ...(logPath === undefined || logPath === ""
      ? {}
      : {
          log: (event) => {
            try {
              appendFileSync(logPath, `${JSON.stringify(event)}\n`, { mode: 0o600 })
            } catch {
              // A full disk must not break the local memory path.
            }
          },
        }),
  })
}

/**
 * Wrap a store: local behaviour is unchanged, mirror work runs after it and is
 * never allowed to throw into the caller.
 */
export function withAgentMemoryMirror(
  store: TextMemoryStore,
  mirror: AgentMemoryMirror | null,
): TextMemoryStore {
  if (mirror === null || mirror.mode === "off") return store
  return {
    async upsert(record) {
      await store.upsert(record)
      mirror.upsert(record)
    },
    async upsertMany(records) {
      await store.upsertMany(records)
      for (const record of records) mirror.upsert(record)
    },
    get: (id) => store.get(id),
    async delete(id) {
      await store.delete(id)
      mirror.delete(id)
    },
    async deleteScope(scope) {
      const deleted = await store.deleteScope(scope)
      mirror.deleteScope(scope)
      return deleted
    },
    async search(query) {
      const hits = await store.search(query)
      mirror.search(query, hits)
      return hits
    },
    markExpired(
      input?: MarkExpiredOptions | string | number | Date,
      ttlDays?: number,
    ): Promise<readonly ForgottenFact[]> {
      if (input !== undefined && typeof input === "object" && !(input instanceof Date)) {
        return store.markExpired(input)
      }
      return store.markExpired(input, ttlDays)
    },
    listAll: () => store.listAll(),
    stats: () => store.stats(),
    addFeedback: (entries) => store.addFeedback(entries),
    listFeedback: (query) => store.listFeedback(query),
    feedbackStats: (query) => store.feedbackStats(query),
  }
}
