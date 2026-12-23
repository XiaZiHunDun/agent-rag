import { chmod, open, readFile, writeFile } from "node:fs/promises"
import { parseArgs } from "node:util"
import { AgentRagHttpClient, collectInjection } from "@agent-rag/client"
import {
  MEMORY_FEEDBACK_ACTIONS,
  MEMORY_FEEDBACK_SURFACES,
  MEMORY_KINDS,
  MIN_CONTEXT_MAX_CHARS,
  isExpired,
  memoryChecksum,
  recordMatchesScope,
  type ConflictStrategy,
  type MemoryFacts,
  type MemoryFeedbackAction,
  type MemoryFeedbackSurface,
  type MemoryKind,
  type MemoryRecord,
  type MemoryScope,
  type MemorySensitivity,
} from "@agent-rag/core"
import { createHttpServer } from "./http-server.ts"
import {
  buildShadowReportFromJsonl,
  createAgentMemoryMirrorFromEnv,
  withAgentMemoryMirror,
} from "@agent-rag/store-text"
import type { AgentMemoryMirror } from "@agent-rag/store-text"
import { parseMemoryJsonl, serializeMemoryJsonl } from "./memory-jsonl.ts"
import { migrateJsonToSqlite } from "./migrate.ts"
import { runMcpServer } from "./mcp-server.ts"
import { enrichProjectLocator } from "./project-discovery.ts"
import { AgentRagService } from "./service.ts"
import {
  defaultDataDir,
  openStores,
  type OpenedStores,
  type StoreKind,
} from "./store-factory.ts"

const VERSION = "0.1.0"

const NO_PROJECT_ROOT_WARNING =
  "[agent-rag] warning: 未配置 --project-root，项目解析不做 .git 发现"

interface CliValues {
  readonly "data-dir"?: string
  readonly store?: string
  readonly "conflict-strategy"?: string
  readonly to?: string
  readonly owner?: string
  readonly user?: string
  readonly project?: string
  readonly "project-id"?: string
  readonly client?: string
  readonly host?: string
  readonly port?: string
  readonly token?: string
  readonly "project-root"?: readonly string[]
  readonly remote?: string
  readonly "remote-url"?: string
  readonly path?: string
  readonly name?: string
  readonly goal?: string
  readonly text?: string
  /** Single-valued for remember; repeatable for recall. */
  readonly kind?: string | readonly string[]
  readonly title?: string
  readonly scope?: string
  readonly limit?: string
  readonly "max-chars"?: string
  readonly "min-confidence"?: string
  readonly confidence?: string
  readonly supersedes?: readonly string[]
  readonly "valid-from"?: string
  readonly "valid-to"?: string
  readonly "ttl-days"?: string
  readonly now?: string
  readonly facts?: string
  readonly sensitivity?: string
  readonly tag?: string[]
  readonly "include-expired"?: boolean
  readonly "include-sensitive"?: boolean
  readonly "include-candidates"?: boolean
  readonly "by-kind"?: boolean
  readonly "by-source"?: boolean
  readonly since?: string
  readonly until?: string
  readonly timezone?: string
  readonly record?: string
  readonly action?: string
  readonly surface?: string
  readonly query?: string
  readonly reason?: string
  readonly "occurred-at"?: string
  readonly stats?: boolean
  readonly out?: string
  readonly in?: string
  readonly id?: string
  readonly source?: string
  readonly force?: boolean
  readonly expired?: boolean
  readonly "dry-run"?: boolean
  readonly yes?: boolean
  readonly apply?: boolean
  readonly mcp?: boolean
  readonly help?: boolean
}

const USAGE = `agent-rag ${VERSION} — personal memory for coding assistants

Usage:
  agent-rag <command> [options]

Commands:
  version [--json]        Print the CLI version (also --version)
  mcp                     Run an MCP stdio server (for dsh-wfxm, IDE agents)
  serve                   Run the HTTP JSON API server
  inject                  Print an injectable memory block for a goal
  compact                 Summarize active facts in a scope (--apply writes)
  recall [query]          Search memory and print hits as JSON
  remember                Save one durable fact
  forget                  Delete a whole scope, one source, or one id
  expire                  Archive expired records into forgotten memory
  purge --expired         Delete every record whose validTo has passed
  resolve                 Resolve a project locator to a stable projectId
  stats                   Print record counts by scope, kind or source
  feedback add|list|stats Record or read recall/injection feedback
  export --out <path>     Export all memory records as JSONL
  import --in <path>      Import memory records from a JSONL file
                          (add --force to overwrite conflicting ids)
  shadow-report [--in <path>]
                          Print an agentmemory shadow report as JSON
                          (default: AGENT_RAG_AGENTMEMORY_LOG)
  migrate --to sqlite     Copy memory.json into memory.sqlite in the data dir
                          (--dry-run previews; --force merges into a non-empty target)

Common options:
  --owner <id>            Canonical user id (or AGENT_RAG_OWNER_ID)
  --client <name>         Assistant name recorded on writes (default: cli)
  --data-dir <dir>        Data directory (default: ~/.agent-rag, or AGENT_RAG_HOME)
  --store json|sqlite|memory
                          Store backend (default: json; sqlite is experimental)
  --conflict-strategy prefer-user|prefer-newer|prefer-confidence
                          Conflict resolution strategy on write (optional)
  --project <path>        Local repository path; resolved to a projectId
  --project-id <id>       Explicit project id

serve options:
  --host <host>           Default 127.0.0.1
  --port <port>           Default 8787
  --token <token>         Require Authorization: Bearer <token> (or AGENT_RAG_TOKEN)
  --mcp                   Also serve MCP over Streamable HTTP at /mcp
                          (same token and service as the JSON API)
  --project-root <dir>    Only discover .git for localPaths inside this
                          directory; repeat for multiple roots. When omitted,
                          project resolution does not discover .git.

mcp options:
  --remote <url>          Use a shared agent-rag server instead of a local store
                          (or AGENT_RAG_REMOTE, e.g. http://127.0.0.1:8787)
  --token <token>         Token for the shared server (or AGENT_RAG_TOKEN)
  --project <path>        Resolved remotely to a projectId on the shared server
  --project-root <dir>    Only discover .git for localPaths inside this
                          directory; repeat for multiple roots. When omitted,
                          project resolution does not discover .git.

inject options:
  --goal <text>           Current task goal
  --max-chars <n>         Context budget (integer >= 200, default: 2500)
  --include-sensitive     Include sensitivity=secret records

compact options:
  --max-chars <n>         Summary budget (integer >= 0, default: 2500)
  --apply                 Mark source records whose facts were all dropped as
                          superseded (restorable via forgotten/restore)
  Reads the target user scope, or the project scope when --project or
  --project-id is given. Without --apply, original records are never modified.

recall options:
  --kind <kind>           Filter by memory kind; repeat for any-of (trimmed, deduped)
  --tag <tag>             Filter by tag; repeat for any-of (trimmed, deduped)
  --min-confidence <n>    Only records with confidence >= n (0..1)
  --include-expired       Include records whose validTo has passed
  --include-sensitive     Include sensitivity=secret records
  --include-candidates    Review mode: include unconfirmed candidate facts
  --limit <n>             Max hits (integer 1..50, default: 10)

remember options:
  --kind <kind>           Single value: profile|preference|decision|...
  --title <title> --text <text>
  --scope user|project    Default: project when a project id is known
  --tag <tag>             Repeatable; trimmed, deduped, empty rejected
  --sensitivity <level>   normal|private|secret
  --confidence <n>        Number in 0..1 (default: 0.8)
  --supersedes <id>       Mark an existing record in the same scope as replaced;
                          repeat for multiple ids
  --valid-from <ISO>      ISO timestamp; must be earlier than --valid-to
  --valid-to <ISO>        ISO timestamp
  --facts <json>          JSON object whose values are string, number,
                          boolean, or null

stats options:
  --by-kind               Include per-kind record counts
  --by-source             Include per-source.client record counts; records
                          without source.client are counted as unknown

feedback options:
  add                     Append one event; requires --record and --action
  list                    Print matching events, newest first (default)
  stats                   Print totals grouped by action and surface
  --record <id>           Memory record the event is about (required for add)
  --action <action>       shown|referenced|adopted|corrected|ignored
                          (required for add; a filter for list/stats)
  --surface <surface>     recall|inject (default for add: recall)
  --query <text>          The recall/injection query that surfaced the record
  --reason <text>         Optional short explanation
  --occurred-at <ISO>     Event time; resend the same value to retry idempotently
  --since/--until <time>  Filter events by occurredAt (inclusive)
  --limit <n>             Max events for list (1..1000, default: 100)
  --stats                 Same as the "stats" subcommand

migrate options:
  --to sqlite             Target store (only sqlite is supported)
  --dry-run               Report counts without creating or writing the target
  --force                 Merge into a non-empty memory.sqlite

forget options:
  --id <id>               Delete exactly one record by id, regardless of scope
  --source <client>       Delete every record whose source.client matches,
                          across user and project scopes
  --dry-run               Preview the matched/deleted counts; never writes
  --yes                   Required to actually delete
  --id and --source are mutually exclusive. Without either, deletes the
  current scope: project when --project or --project-id is given, otherwise
  the user scope.

expire options:
  --ttl-days <n>          Expire records older than this many days (positive
                          integer; default: store TTL, 180 days)
  --now <ISO>             Evaluate expiry at this timestamp (default: now)
  Without --project/--project-id, checks every scope owned by the caller.

purge options:
  --expired               Required; select records whose validTo has passed
                          across user and project scopes
  --dry-run               Preview matched/deleted counts; never writes
  --yes                   Required to actually delete

export options:
  --out <path>            Destination JSONL file (required)
  --scope user|project    Only export records in that scope
  --source <client>       Only export records whose source.client matches
  --since <time>          Only records with createdAt >= time; a pure
                          YYYY-M-D means 00:00:00.000 that day
  --until <time>          Only records with createdAt <= time; a pure
                          YYYY-M-D covers the whole local day (next local
                          00:00 minus 1ms, DST-safe)
                          The ISO form YYYY-M-D[T|t| ]HH:MM[:SS[.f+]]
                          accepts an optional Z/z or ±HH:MM/±HHMM offset.
                          Fractional seconds use 1+ digits, truncated/padded
                          to milliseconds (.5 = 500ms, .1234 = 123ms), and
                          24:00:00 (zero minutes/seconds/milliseconds) means
                          the next day's 00:00. A value with an offset uses
                          it; a value without one is read in --timezone
                          (default: process local zone). Month, day, hour,
                          minute and second accept 1-2 digits.
                          Invalid dates, times and offsets are rejected with
                          a clear reason. Other Date-parsable values keep
                          their previous behavior. --since/--until are
                          inclusive and combine with the other filters using
                          AND; no match still writes an empty JSONL and
                          exits 0
  --timezone <IANA>       IANA time zone for pure-date boundaries and
                          offset-less date-times (default: process local)
  --force                 Overwrite the destination if it already exists
                          The output contains secret records and is always
                          written with mode 0600, including after --force
                          overwrites an existing, more permissive file

import options:
  --in <path>             Source JSONL file (required)
  --force                 Overwrite records whose id already exists with a
                          different checksum
                          Before writing, every record is compared by id with
                          the target store. A matching checksum is a duplicate
                          and is skipped; a different checksum is a conflict.
                          Without --force, any conflict aborts the whole import
                          without writing anything and exits 1. An invalid line
                          also aborts the import without writing.

Examples:
  agent-rag mcp --owner user_me --project ~/projects/agent-rag
  agent-rag mcp --remote http://127.0.0.1:8787 --project ~/projects/agent-rag
  agent-rag serve --owner user_me --port 8787
  agent-rag inject --owner user_me --project . --goal "修复登录超时"
  agent-rag compact --owner user_me --project . --max-chars 1200
  agent-rag recall --owner user_me --project . 发布 --kind convention --tag release
  agent-rag recall --owner user_me --include-sensitive --include-expired
  agent-rag resolve --remote-url git@github.com:owner/repo.git
  agent-rag forget --owner user_me --project . --yes
  agent-rag forget --source wfxm --yes
  agent-rag forget --id mem_abc123 --yes
  agent-rag expire --owner user_me --project . --ttl-days 180
  agent-rag stats --by-kind --by-source
  agent-rag purge --expired --dry-run
  agent-rag purge --expired --yes
  agent-rag export --out ~/agent-rag-backup.jsonl
  agent-rag export --out ~/agent-rag-backup.jsonl --scope project \\
    --source dsh-wfxm --since 2026-01-01 --until 2026-12-31
  agent-rag import --in ~/agent-rag-backup.jsonl
`

function requireOwner(values: CliValues): string {
  const ownerId = values.owner ?? values.user ?? process.env["AGENT_RAG_OWNER_ID"]
  if (!ownerId) {
    throw new Error("owner is required: pass --owner <id> or set AGENT_RAG_OWNER_ID")
  }
  return ownerId
}

function storeKind(values: CliValues): StoreKind {
  const kind = values.store ?? "json"
  if (kind !== "json" && kind !== "sqlite" && kind !== "memory") {
    throw new Error(`unknown store: ${kind} (expected json, sqlite or memory)`)
  }
  return kind
}

function conflictStrategy(values: CliValues): ConflictStrategy | undefined {
  const raw = values["conflict-strategy"]
  if (raw === undefined) return undefined
  if (raw !== "prefer-user" && raw !== "prefer-newer" && raw !== "prefer-confidence") {
    throw new Error(
      `unknown conflict strategy: ${raw} (expected prefer-user, prefer-newer or prefer-confidence)`,
    )
  }
  return raw
}

async function loadStores(values: CliValues): Promise<OpenedStores> {
  const strategy = conflictStrategy(values)
  return openStores({
    store: storeKind(values),
    ...(values["data-dir"] === undefined ? {} : { dataDir: values["data-dir"] }),
    ...(strategy === undefined ? {} : { conflictStrategy: strategy }),
  })
}

function parseProjectRoots(values: CliValues): readonly string[] | undefined {
  const raw = values["project-root"]
  if (raw === undefined) return undefined
  // Keep an explicitly empty list: it means "no root is allowed", which is
  // different from the option being absent.
  return raw.map((root) => root.trim()).filter(Boolean)
}

async function resolveProjectId(
  stores: OpenedStores,
  values: CliValues,
  projectRoots?: readonly string[],
): Promise<string | undefined> {
  if (values["project-id"]) return values["project-id"]
  const localPath = values.project ?? values.path
  if (!localPath) return undefined
  return (
    await stores.registry.resolve(
      await enrichProjectLocator({ localPath }, projectRoots),
    )
  ).projectId
}

function createService(
  stores: OpenedStores,
  values: CliValues,
  projectId: string | undefined,
  projectRoots?: readonly string[],
  mirror: AgentMemoryMirror | null = createAgentMemoryMirrorFromEnv(),
): AgentRagService {
  const ownerId = values.owner ?? values.user ?? process.env["AGENT_RAG_OWNER_ID"]
  // POC dry-run (Slice CA): mirror confirmed writes into agentmemory and log
  // shadow recalls. Unset URL keeps the previous behaviour exactly.
  return new AgentRagService({
    store: withAgentMemoryMirror(stores.store, mirror),
    registry: stores.registry,
    ...(ownerId === undefined ? {} : { defaultOwnerId: ownerId }),
    defaultClient: values.client ?? process.env["AGENT_RAG_CLIENT"] ?? "cli",
    ...(projectId === undefined ? {} : { defaultProjectId: projectId }),
    ...(projectRoots === undefined ? {} : { projectRoots }),
  })
}

function resolveToken(values: CliValues): string | undefined {
  return values.token ?? process.env["AGENT_RAG_TOKEN"]
}

async function commandMigrate(values: CliValues): Promise<void> {
  const to = values.to ?? "sqlite"
  if (to !== "sqlite") {
    throw new Error(`unsupported migration target: ${to} (expected sqlite)`)
  }
  const result = await migrateJsonToSqlite({
    dataDir: values["data-dir"] ?? defaultDataDir(),
    force: values.force === true,
    dryRun: values["dry-run"] === true,
  })
  console.log(JSON.stringify(result, null, 2))
}

async function commandServe(values: CliValues): Promise<void> {
  const stores = await loadStores(values)
  const projectRoots = parseProjectRoots(values)
  const projectId = await resolveProjectId(stores, values, projectRoots)
  const mirror = createAgentMemoryMirrorFromEnv()
  const service = createService(stores, values, projectId, projectRoots, mirror)
  const host = values.host ?? "127.0.0.1"
  const port = Number(values.port ?? 8787)
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`invalid port: ${values.port}`)
  }

  const token = resolveToken(values)
  const ownerId = values.owner ?? values.user ?? process.env["AGENT_RAG_OWNER_ID"]
  const server = createHttpServer({
    service,
    name: "agent-rag",
    version: VERSION,
    ...(token === undefined ? {} : { token }),
    ...(ownerId === undefined ? {} : { ownerId }),
    ...(projectId === undefined ? {} : { projectId }),
    ...(values.client === undefined ? {} : { defaultClient: values.client }),
    ...(values.mcp === true ? { mcp: true } : {}),
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, host, resolve)
  })
  console.log(`agent-rag ${VERSION} listening on http://${host}:${port}`)
  if (values.mcp === true) console.log(`mcp: http://${host}:${port}/mcp`)
  if (stores.memoryFile) console.log(`memory: ${stores.memoryFile}`)
  if (stores.sqliteFile) console.log(`sqlite: ${stores.sqliteFile}`)
  if (projectId) console.log(`default project: ${projectId}`)
  if (!projectRoots) {
    console.warn(NO_PROJECT_ROOT_WARNING)
  }
  if (mirror !== null) {
    // Seed agentmemory with records that predate the mirror or were missed
    // while it was down; local store stays authoritative.
    void stores.store.listAll()
      .then((records) => mirror.reconcile(records))
      .then(() => {
        console.log(`agentmemory mirror: ${JSON.stringify(mirror.stats())}`)
      })
      .catch((error: unknown) => {
        console.warn(
          `agentmemory mirror reconcile failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      })
  }

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      server.close(() => process.exit(0))
    })
  }
}

async function commandMcp(values: CliValues): Promise<void> {
  const ownerId = requireOwner(values)
  const clientName = values.client ?? process.env["AGENT_RAG_CLIENT"] ?? "mcp"
  const remote = values.remote ?? process.env["AGENT_RAG_REMOTE"]
  const projectRoots = parseProjectRoots(values)

  if (remote) {
    const token = resolveToken(values)
    const http = new AgentRagHttpClient({
      baseUrl: remote,
      ownerId,
      client: clientName,
      ...(token === undefined ? {} : { token }),
    })
    let projectId = values["project-id"]
    const localPath = values.project ?? values.path
    if (projectId === undefined && localPath !== undefined) {
      const locator = await enrichProjectLocator({ localPath }, projectRoots)
      projectId = (await http.resolveProject(locator)).projectId
    }
    console.error(
      `[agent-rag] mcp remote=${remote} owner=${ownerId}${projectId ? ` project=${projectId}` : ""}`,
    )
    await runMcpServer({
      service: http,
      defaultOwnerId: ownerId,
      ...(projectId === undefined ? {} : { defaultProjectId: projectId }),
      defaultClient: clientName,
      version: VERSION,
    })
    return
  }

  const stores = await loadStores(values)
  const projectId = await resolveProjectId(stores, values, projectRoots)
  const service = createService(stores, values, projectId, projectRoots)
  // MCP uses stdout for the protocol; logs must go to stderr.
  console.error(
    `[agent-rag] mcp ready owner=${ownerId}${projectId ? ` project=${projectId}` : ""}`,
  )
  if (!projectRoots) {
    console.error(NO_PROJECT_ROOT_WARNING)
  }
  await runMcpServer({
    service,
    defaultOwnerId: ownerId,
    ...(projectId === undefined ? {} : { defaultProjectId: projectId }),
    defaultClient: clientName,
    version: VERSION,
  })
}

async function commandResolve(values: CliValues): Promise<void> {
  const stores = await loadStores(values)
  const projectRoots = parseProjectRoots(values)
  const localPath = values.path ?? values.project
  const identity = await stores.registry.resolve(
    await enrichProjectLocator(
      {
        ...(values["remote-url"] === undefined ? {} : { remoteUrl: values["remote-url"] }),
        ...(localPath === undefined ? {} : { localPath }),
        ...(values.name === undefined ? {} : { name: values.name }),
      },
      projectRoots,
    ),
  )
  console.log(JSON.stringify(identity, null, 2))
}

async function commandStats(values: CliValues): Promise<void> {
  const stores = await loadStores(values)
  const stats = await stores.store.stats()
  const output: {
    total: number
    byScope: Readonly<Record<string, number>>
    byKind?: Readonly<Record<string, number>>
    bySource?: Readonly<Record<string, number>>
  } = { total: stats.total, byScope: stats.byScope }
  if (values["by-kind"]) output.byKind = stats.byKind ?? {}
  if (values["by-source"]) output.bySource = stats.bySource ?? {}
  console.log(JSON.stringify(output, null, 2))
}

function parseFeedbackAction(raw: string | undefined): MemoryFeedbackAction | undefined {
  if (raw === undefined) return undefined
  if (!MEMORY_FEEDBACK_ACTIONS.includes(raw as MemoryFeedbackAction)) {
    throw new Error(
      `invalid --action: ${raw} (expected ${MEMORY_FEEDBACK_ACTIONS.join("|")})`,
    )
  }
  return raw as MemoryFeedbackAction
}

function parseFeedbackSurface(raw: string | undefined): MemoryFeedbackSurface | undefined {
  if (raw === undefined) return undefined
  if (!MEMORY_FEEDBACK_SURFACES.includes(raw as MemoryFeedbackSurface)) {
    throw new Error(
      `invalid --surface: ${raw} (expected ${MEMORY_FEEDBACK_SURFACES.join("|")})`,
    )
  }
  return raw as MemoryFeedbackSurface
}

async function commandFeedback(
  values: CliValues,
  positionals: readonly string[],
): Promise<void> {
  const subcommand = positionals[0] ?? (values.stats === true ? "stats" : "list")
  if (subcommand !== "add" && subcommand !== "list" && subcommand !== "stats") {
    throw new Error(`unknown feedback subcommand: ${subcommand} (expected add, list or stats)`)
  }
  const stores = await loadStores(values)
  const projectId = await resolveProjectId(stores, values)
  const service = createService(stores, values, projectId)
  const ownerId = requireOwner(values)
  const since = values.since
  const until = values.until
  const window = {
    ...(since === undefined ? {} : { since }),
    ...(until === undefined ? {} : { until }),
    ...(projectId === undefined ? {} : { projectId }),
  }
  const surface = parseFeedbackSurface(values.surface)
  const action = parseFeedbackAction(values.action)

  if (subcommand === "add") {
    const recordId = values.record
    if (!recordId) throw new Error("feedback add requires --record <id>")
    if (!action) throw new Error("feedback add requires --action <action>")
    const result = await service.recordFeedback({
      ownerId,
      ...window,
      recordId,
      surface: surface ?? "recall",
      action,
      ...(values.query === undefined ? {} : { query: values.query }),
      ...(values.reason === undefined ? {} : { reason: values.reason }),
      ...(values["occurred-at"] === undefined ? {} : { occurredAt: values["occurred-at"] }),
      client: values.client ?? process.env["AGENT_RAG_CLIENT"] ?? "cli",
    })
    console.log(JSON.stringify(result, null, 2))
    return
  }

  if (subcommand === "stats") {
    const stats = await service.feedbackStats({
      ownerId,
      ...(since === undefined ? {} : { since }),
      ...(until === undefined ? {} : { until }),
      ...(projectId === undefined ? {} : { projectId }),
    })
    console.log(JSON.stringify(stats, null, 2))
    return
  }

  const limit = values.limit === undefined ? undefined : Number(values.limit)
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
    throw new Error("invalid --limit: expected a positive integer")
  }
  const events = await service.listFeedback({
    ownerId,
    ...window,
    ...(values.record === undefined ? {} : { recordId: values.record }),
    ...(surface === undefined ? {} : { surface }),
    ...(action === undefined ? {} : { action }),
    ...(limit === undefined ? {} : { limit }),
  })
  console.log(JSON.stringify({ events }, null, 2))
}

function parseExportScope(raw: string | undefined): MemoryScope | undefined {
  if (raw === undefined) return undefined
  if (raw !== "user" && raw !== "project") {
    throw new Error(`invalid --scope: ${raw} (expected user or project)`)
  }
  return raw
}

function parseExportSource(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const source = raw.trim()
  if (!source) {
    throw new Error("invalid --source: client name must be a non-empty string")
  }
  return source
}

interface DateParts {
  readonly year: number
  readonly month: number
  readonly day: number
}

interface WallClockParts extends DateParts {
  readonly hour: number
  readonly minute: number
  readonly second: number
  readonly millisecond: number
}

const DATE_PREFIX_PATTERN = /^(\d{4})-(\d{1,2})-(\d{1,2})(?=[Tt ]|$)/
const ISO_DATE_TIME_PATTERN =
  /^(\d{4})-(\d{1,2})-(\d{1,2})[Tt ](\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.(\d+))?)?(.*)$/
const ISO_OFFSET_PATTERN = /^([+-])(\d{2}):?(\d{2})$/

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
    return leap ? 29 : 28
  }
  return [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0
}

/**
 * Validate the leading `YYYY-M-D` of a value followed by `T`, `t`, a space or
 * the end of the string. Returns undefined for other formats so callers keep
 * the original Date.parse behavior.
 */
function parseDatePrefix(
  name: "--since" | "--until",
  value: string,
): (DateParts & { readonly pure: boolean }) | undefined {
  const match = DATE_PREFIX_PATTERN.exec(value)
  if (!match) return undefined
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    throw new Error(`invalid ${name}: ${value} (not a valid calendar date)`)
  }
  return { year, month, day, pure: match[0].length === value.length }
}

/** UTC timestamp for a wall-clock reading out of a calendar's local time. */
function utcTimestampFromParts(parts: WallClockParts): number {
  // setUTCFullYear/setUTCHours avoid the Date constructor's 1900 offset for
  // years 0-99 and normalize overflowing day numbers (for example day 32).
  const value = new Date(0)
  value.setUTCFullYear(parts.year, parts.month - 1, parts.day)
  value.setUTCHours(parts.hour, parts.minute, parts.second, parts.millisecond)
  return value.getTime()
}

/** Local timestamp for a wall-clock reading in the process's own time zone. */
function localTimestampFromParts(parts: WallClockParts): number {
  const value = new Date(0)
  value.setFullYear(parts.year, parts.month - 1, parts.day)
  value.setHours(parts.hour, parts.minute, parts.second, parts.millisecond)
  return value.getTime()
}

/**
 * Convert a validated pure date to the local start of that day. The end is the
 * next day's start minus 1ms, so a DST day whose 23:59:59.999 does not exist
 * still covers exactly the local day.
 */
function localDateBoundary(date: DateParts, boundary: "start" | "end"): number {
  const start = localTimestampFromParts({
    ...date,
    hour: 0,
    minute: 0,
    second: 0,
    millisecond: 0,
  })
  if (boundary === "start") return start
  return (
    localTimestampFromParts({
      ...date,
      day: date.day + 1,
      hour: 0,
      minute: 0,
      second: 0,
      millisecond: 0,
    }) - 1
  )
}

/** Validate --timezone early so a bad zone never writes an export file. */
function parseExportTimeZone(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const value = raw.trim()
  if (!value) {
    throw new Error(`invalid --timezone: ${raw} (expected an IANA time zone)`)
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value })
  } catch {
    throw new Error(`invalid --timezone: ${raw} (expected an IANA time zone)`)
  }
  return value
}

/** Wall-clock reading of `timestamp` in an IANA time zone. */
function zonedWallClockParts(timestamp: number, timeZone: string): WallClockParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    calendar: "gregory",
    numberingSystem: "latn",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(timestamp))
  const part = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((item) => item.type === type)?.value)
  return {
    year: part("year"),
    month: part("month"),
    day: part("day"),
    hour: part("hour") % 24,
    minute: part("minute"),
    second: part("second"),
    millisecond: new Date(timestamp).getUTCMilliseconds(),
  }
}

/** Offset of `timeZone` at `timestamp`, in milliseconds east of UTC. */
function timeZoneOffsetMs(timestamp: number, timeZone: string): number {
  const parts = zonedWallClockParts(timestamp, timeZone)
  const wholeSecond = Math.floor(timestamp / 1000) * 1000
  return utcTimestampFromParts({ ...parts, millisecond: 0 }) - wholeSecond
}

function sameWallClock(left: WallClockParts, right: WallClockParts): boolean {
  return (
    left.year === right.year &&
    left.month === right.month &&
    left.day === right.day &&
    left.hour === right.hour &&
    left.minute === right.minute &&
    left.second === right.second &&
    left.millisecond === right.millisecond
  )
}

/**
 * Convert a wall-clock reading in an IANA time zone to a UTC timestamp.
 *
 * The offset is probed around the naive UTC reading so the result does not
 * depend on the process's own TZ. Ambiguous fall-back readings resolve to the
 * earliest matching instant. A spring-forward gap has no matching instant; the
 * largest candidate is the gap start (pre-transition offset), which shifts the
 * reading forward by the size of the gap, matching the local Date behavior.
 */
function zonedTimestampFromParts(parts: WallClockParts, timeZone: string): number {
  const day = 86_400_000
  const utcGuess = utcTimestampFromParts(parts)
  const offsets = new Set<number>()
  for (const probe of [
    utcGuess - 2 * day,
    utcGuess - day,
    utcGuess,
    utcGuess + day,
    utcGuess + 2 * day,
  ]) {
    offsets.add(timeZoneOffsetMs(probe, timeZone))
  }
  const candidates = [...offsets].map((offset) => utcGuess - offset)
  const matching = candidates
    .filter((candidate) => sameWallClock(zonedWallClockParts(candidate, timeZone), parts))
    .sort((left, right) => left - right)
  const earliest = matching[0]
  if (earliest !== undefined) return earliest
  return Math.max(...candidates)
}

/**
 * Convert a validated pure date to the start or end of that day in an IANA
 * time zone. The end is the next local day's start minus 1ms, which stays
 * correct on DST days where 23:59 does not exist or clocks skip midnight.
 */
function zonedDateBoundary(
  date: DateParts,
  boundary: "start" | "end",
  timeZone: string,
): number {
  const start = zonedTimestampFromParts(
    { ...date, hour: 0, minute: 0, second: 0, millisecond: 0 },
    timeZone,
  )
  if (boundary === "start") return start
  return (
    zonedTimestampFromParts(
      { ...date, day: date.day + 1, hour: 0, minute: 0, second: 0, millisecond: 0 },
      timeZone,
    ) - 1
  )
}

/** Truncate/pad 1+ fractional-second digits to milliseconds, like Date.parse. */
function fractionToMilliseconds(fraction: string): number {
  return Number(fraction.slice(0, 3).padEnd(3, "0"))
}

/**
 * Parse the ISO-style `YYYY-M-D[T|t| ]HH:MM[:SS[.f+]][Z|z|±HH:MM|±HHMM]` form.
 * Fractional seconds accept 1+ digits and are truncated/padded to milliseconds;
 * `24:00:00` (zero minutes, seconds and milliseconds) rolls over to the next
 * day. An explicit offset wins; without one the value is interpreted in
 * `timeZone` or, when omitted, in the process's local time zone.
 */
function parseIsoTimestamp(
  name: "--since" | "--until",
  value: string,
  date: DateParts,
  timeZone: string | undefined,
): number {
  const match = ISO_DATE_TIME_PATTERN.exec(value)
  if (!match) {
    throw new Error(`invalid ${name}: ${value} (not a valid time)`)
  }
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6] ?? "0")
  const fraction = match[7]
  const millisecond = fraction === undefined ? 0 : fractionToMilliseconds(fraction)
  if (minute > 59 || second > 59) {
    throw new Error(`invalid ${name}: ${value} (not a valid time)`)
  }
  const nextDay = hour === 24
  if (hour > 24 || (nextDay && (minute !== 0 || second !== 0 || millisecond !== 0))) {
    throw new Error(`invalid ${name}: ${value} (not a valid time)`)
  }
  const wall: WallClockParts = {
    ...date,
    day: nextDay ? date.day + 1 : date.day,
    hour: nextDay ? 0 : hour,
    minute,
    second,
    millisecond,
  }
  const offsetText = match[8] ?? ""
  if (offsetText === "") {
    return timeZone === undefined
      ? localTimestampFromParts(wall)
      : zonedTimestampFromParts(wall, timeZone)
  }

  let offsetMs: number
  if (offsetText === "Z" || offsetText === "z") {
    offsetMs = 0
  } else {
    const offset = ISO_OFFSET_PATTERN.exec(offsetText)
    if (!offset) {
      throw new Error(`invalid ${name}: ${value} (not a valid time offset)`)
    }
    const offsetHour = Number(offset[2])
    const offsetMinute = Number(offset[3])
    if (offsetHour > 23 || offsetMinute > 59) {
      throw new Error(`invalid ${name}: ${value} (not a valid time offset)`)
    }
    const sign = offset[1] === "+" ? 1 : -1
    offsetMs = sign * (offsetHour * 60 + offsetMinute) * 60_000
  }
  return utcTimestampFromParts(wall) - offsetMs
}

function parseExportTime(
  name: "--since" | "--until",
  raw: string | undefined,
  boundary: "start" | "end",
  timeZone: string | undefined,
): number | undefined {
  if (raw === undefined) return undefined
  const value = raw.trim()
  if (!value) {
    throw new Error(`invalid ${name}: ${raw} (expected a Date-parsable value)`)
  }
  const prefix = parseDatePrefix(name, value)
  if (prefix === undefined) {
    const timestamp = Date.parse(value)
    if (!Number.isFinite(timestamp)) {
      throw new Error(`invalid ${name}: ${raw} (expected a Date-parsable value)`)
    }
    return timestamp
  }
  if (prefix.pure) {
    return timeZone === undefined
      ? localDateBoundary(prefix, boundary)
      : zonedDateBoundary(prefix, boundary, timeZone)
  }
  return parseIsoTimestamp(name, value, prefix, timeZone)
}

interface ExportFilters {
  readonly scope?: MemoryScope
  readonly source?: string
  readonly since?: number
  readonly until?: number
}

function filterExportRecords(
  records: readonly MemoryRecord[],
  filters: ExportFilters,
): readonly MemoryRecord[] {
  return records.filter((record) => {
    if (filters.scope !== undefined && record.scope !== filters.scope) return false
    if (filters.source !== undefined && record.source.client !== filters.source) return false
    if (filters.since !== undefined || filters.until !== undefined) {
      const createdAt = Date.parse(record.createdAt)
      if (!Number.isFinite(createdAt)) return false
      if (filters.since !== undefined && createdAt < filters.since) return false
      if (filters.until !== undefined && createdAt > filters.until) return false
    }
    return true
  })
}

async function commandExport(values: CliValues): Promise<void> {
  if (!values.out) {
    throw new Error("export requires --out <path>")
  }
  const scope = parseExportScope(values.scope)
  const source = parseExportSource(values.source)
  const timeZone = parseExportTimeZone(values.timezone)
  const since = parseExportTime("--since", values.since, "start", timeZone)
  const until = parseExportTime("--until", values.until, "end", timeZone)
  if (since !== undefined && until !== undefined && since > until) {
    throw new Error(
      `--since must not be later than --until (${values.since} > ${values.until})`,
    )
  }

  const stores = await loadStores(values)
  const allRecords = await stores.store.listAll()
  const records = filterExportRecords(allRecords, {
    ...(scope === undefined ? {} : { scope }),
    ...(source === undefined ? {} : { source }),
    ...(since === undefined ? {} : { since }),
    ...(until === undefined ? {} : { until }),
  })
  const content = serializeMemoryJsonl(records)

  if (values.force) {
    await writeFile(values.out, content, { encoding: "utf8", mode: 0o600 })
  } else {
    try {
      const handle = await open(values.out, "wx", 0o600)
      try {
        await handle.writeFile(content, "utf8")
      } finally {
        await handle.close()
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new Error(`refusing to overwrite existing file: ${values.out} (use --force)`)
      }
      throw error
    }
  }
  // Exports can contain secret records, so the file is always owner-only.
  // The explicit chmod also tightens a pre-existing file overwritten by
  // --force, whose wider mode writeFile would otherwise preserve.
  await chmod(values.out, 0o600)

  console.log(JSON.stringify({ exported: records.length, out: values.out }, null, 2))
}

/** Content checksum, falling back to a computed one for legacy records. */
function contentChecksum(record: MemoryRecord): string {
  return (
    record.checksum ??
    memoryChecksum({
      title: record.title.trim(),
      text: record.text.trim(),
      ...(record.facts === undefined ? {} : { facts: record.facts }),
    })
  )
}

async function commandImport(values: CliValues): Promise<void> {
  if (!values.in) {
    throw new Error("import requires --in <path>")
  }
  const content = await readFile(values.in, "utf8")
  // Parse and validate the whole file before opening the store or writing
  // anything, so a bad line leaves the target store untouched.
  const records = parseMemoryJsonl(content)
  const stores = await loadStores(values)

  // A later line for the same id wins, matching the previous upsert behavior.
  const byId = new Map<string, MemoryRecord>()
  for (const record of records) byId.set(record.id, record)

  const conflicts: {
    readonly id: string
    readonly existingChecksum: string
    readonly incomingChecksum: string
  }[] = []
  const toWrite: MemoryRecord[] = []
  let skipped = 0

  // Compare against the target before writing anything: equal checksums are a
  // duplicate import (skip), different checksums are a conflict (abort or, with
  // --force, overwrite).
  for (const record of byId.values()) {
    const existing = await stores.store.get(record.id)
    if (!existing) {
      toWrite.push(record)
      continue
    }
    const existingChecksum = contentChecksum(existing)
    const incomingChecksum = contentChecksum(record)
    if (existingChecksum === incomingChecksum) {
      skipped += 1
      continue
    }
    conflicts.push({ id: record.id, existingChecksum, incomingChecksum })
    if (values.force) toWrite.push(record)
  }

  if (conflicts.length > 0 && !values.force) {
    const sample = conflicts[0]!
    throw new Error(
      `import conflict: ${conflicts.length} record(s) already exist with a different checksum; ` +
        `example: ${sample.id} (existing ${sample.existingChecksum}, ` +
        `incoming ${sample.incomingChecksum}); use --force to overwrite`,
    )
  }

  if (toWrite.length > 0) await stores.store.upsertMany(toWrite)

  console.log(
    JSON.stringify(
      {
        imported: byId.size - skipped - conflicts.length,
        skipped,
        overwritten: values.force ? conflicts.length : 0,
      },
      null,
      2,
    ),
  )
}

const RECALL_KINDS: ReadonlySet<string> = new Set(MEMORY_KINDS)

function parseRecallKinds(
  raw: string | readonly string[] | undefined,
): readonly MemoryKind[] | undefined {
  if (raw === undefined) return undefined
  const values = Array.isArray(raw) ? raw : [raw]
  const kinds: MemoryKind[] = []
  for (const value of values) {
    const kind = value.trim()
    if (!RECALL_KINDS.has(kind as MemoryKind)) {
      throw new Error(
        `invalid --kind: ${value} (expected one of ${[...RECALL_KINDS].join("|")})`,
      )
    }
    // service.recall trims and deduplicates the final query for every transport.
    kinds.push(kind as MemoryKind)
  }
  return kinds
}

function parseRecallTags(raw: readonly string[] | undefined): readonly string[] | undefined {
  if (raw === undefined) return undefined
  const tags: string[] = []
  for (const value of raw) {
    const tag = value.trim()
    if (!tag) throw new Error("invalid --tag: tag must be a non-empty string")
    // service.recall trims and deduplicates the final query for every transport.
    tags.push(tag)
  }
  return tags
}

function parseMinConfidence(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  const value = Number(raw.trim())
  if (!raw.trim() || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`invalid --min-confidence: ${raw} (expected a number between 0 and 1)`)
  }
  return value
}

function parseLimit(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  const value = Number(trimmed)
  if (!trimmed || !Number.isInteger(value) || value < 1 || value > 50) {
    throw new Error(`invalid --limit: ${raw} (expected an integer between 1 and 50)`)
  }
  return value
}

function parseMaxChars(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  const value = Number(trimmed)
  if (!trimmed || !Number.isInteger(value) || value < MIN_CONTEXT_MAX_CHARS) {
    throw new Error(
      `invalid --max-chars: ${raw} (expected an integer >= ${MIN_CONTEXT_MAX_CHARS})`,
    )
  }
  return value
}

function parseCompactMaxChars(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  const value = Number(trimmed)
  if (!trimmed || !Number.isInteger(value) || value < 0) {
    throw new Error(`invalid --max-chars: ${raw} (expected an integer >= 0)`)
  }
  return value
}

function parseRememberKind(raw: string): MemoryKind {
  const kind = raw.trim()
  if (!RECALL_KINDS.has(kind as MemoryKind)) {
    throw new Error(
      `invalid --kind: ${raw} (expected one of ${[...RECALL_KINDS].join("|")})`,
    )
  }
  return kind as MemoryKind
}

const REMEMBER_SENSITIVITIES: ReadonlySet<string> = new Set([
  "normal",
  "private",
  "secret",
])

function parseRememberSensitivity(raw: string | undefined): MemorySensitivity | undefined {
  if (raw === undefined) return undefined
  const sensitivity = raw.trim()
  if (!REMEMBER_SENSITIVITIES.has(sensitivity)) {
    throw new Error(
      `invalid --sensitivity: ${raw} (expected one of normal|private|secret)`,
    )
  }
  return sensitivity as MemorySensitivity
}

function parseRememberConfidence(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  const value = Number(raw.trim())
  if (!raw.trim() || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`invalid --confidence: ${raw} (expected a number between 0 and 1)`)
  }
  return value
}

function parseRememberIsoDate(
  name: "--valid-from" | "--valid-to",
  raw: string | undefined,
): string | undefined {
  if (raw === undefined) return undefined
  const value = raw.trim()
  if (!value || !Number.isFinite(Date.parse(value))) {
    throw new Error(`invalid ${name}: ${raw} (expected an ISO date)`)
  }
  return value
}

function parseRememberFacts(raw: string | undefined): MemoryFacts | undefined {
  if (raw === undefined) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`invalid --facts: ${raw} (expected a JSON object)`)
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`invalid --facts: ${raw} (expected a JSON object)`)
  }
  const facts: Record<string, string | number | boolean | null> = {}
  for (const [key, value] of Object.entries(parsed)) {
    if (
      value !== null &&
      typeof value !== "string" &&
      typeof value !== "number" &&
      typeof value !== "boolean"
    ) {
      throw new Error(
        `invalid --facts: fact ${key} must be a string, number, boolean, or null`,
      )
    }
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw new Error(
        `invalid --facts: fact ${key} must be a string, number, boolean, or null`,
      )
    }
    facts[key] = value
  }
  return facts
}

async function commandRecall(values: CliValues, positionals: readonly string[]): Promise<void> {
  const ownerId = requireOwner(values)
  const kinds = parseRecallKinds(values.kind)
  const tags = parseRecallTags(values.tag)
  const minConfidence = parseMinConfidence(values["min-confidence"])
  const limit = parseLimit(values.limit)
  const stores = await loadStores(values)
  const projectId = await resolveProjectId(stores, values, parseProjectRoots(values))
  const service = createService(stores, values, projectId)
  const hits = await service.recall({
    ownerId,
    text: values.text ?? positionals.join(" "),
    ...(projectId === undefined ? {} : { projectId }),
    ...(limit === undefined ? {} : { limit }),
    ...(kinds === undefined ? {} : { kinds }),
    ...(tags === undefined ? {} : { tags }),
    ...(minConfidence === undefined ? {} : { minConfidence }),
    ...(values["include-expired"] ? { includeExpired: true } : {}),
    ...(values["include-sensitive"] ? { includeSensitive: true } : {}),
    ...(values["include-candidates"] ? { includeCandidates: true } : {}),
  })
  console.log(JSON.stringify(hits, null, 2))
}

async function commandInject(values: CliValues, positionals: readonly string[]): Promise<void> {
  const maxChars = parseMaxChars(values["max-chars"])
  const ownerId = requireOwner(values)
  const stores = await loadStores(values)
  const projectId = await resolveProjectId(stores, values, parseProjectRoots(values))
  const result = await collectInjection(stores.store, {
    ownerId,
    goal: values.goal ?? positionals.join(" "),
    ...(projectId === undefined ? {} : { projectId }),
    ...(maxChars === undefined ? {} : { maxChars }),
    ...(values["include-sensitive"] ? { includeSensitive: true } : {}),
  })
  if (result.text) console.log(result.text)
  console.error(
    `[agent-rag] entries=${result.entries.length} chars=${result.usedChars}${result.truncated ? " truncated" : ""}`,
  )
}

async function commandCompact(values: CliValues): Promise<void> {
  const maxChars = parseCompactMaxChars(values["max-chars"])
  const ownerId = requireOwner(values)
  const stores = await loadStores(values)
  const projectRoots = parseProjectRoots(values)
  const projectId = await resolveProjectId(stores, values, projectRoots)
  const service = createService(stores, values, projectId, projectRoots)
  const result = await service.compact({
    ownerId,
    ...(projectId === undefined ? {} : { projectId }),
    ...(maxChars === undefined ? {} : { maxChars }),
    ...(values.apply ? { apply: true } : {}),
  })
  console.log(JSON.stringify(result, null, 2))
}

async function commandRemember(values: CliValues): Promise<void> {
  // remember's --kind is parsed as a single string (repeated flags keep the
  // last value, as before); recall is the only command with an array.
  const rawKind = Array.isArray(values.kind) ? values.kind.at(-1) : values.kind
  const kind = rawKind === undefined ? undefined : parseRememberKind(rawKind)
  const sensitivity = parseRememberSensitivity(values.sensitivity)
  const confidence = parseRememberConfidence(values.confidence)
  const validFrom = parseRememberIsoDate("--valid-from", values["valid-from"])
  const validTo = parseRememberIsoDate("--valid-to", values["valid-to"])
  const facts = parseRememberFacts(values.facts)
  if (
    validFrom !== undefined &&
    validTo !== undefined &&
    Date.parse(validTo) <= Date.parse(validFrom)
  ) {
    throw new Error(
      `invalid --valid-to: ${values["valid-to"]} (must be later than --valid-from)`,
    )
  }
  if (!kind || !values.title || !values.text) {
    throw new Error("remember requires --kind, --title and --text")
  }
  const ownerId = requireOwner(values)
  const stores = await loadStores(values)
  const projectId = await resolveProjectId(stores, values, parseProjectRoots(values))
  const service = createService(stores, values, projectId)
  const scope = values.scope ?? (projectId ? "project" : "user")
  if (scope !== "user" && scope !== "project") {
    throw new Error(`invalid scope: ${scope}`)
  }
  const record = await service.remember({
    ownerId,
    scope,
    ...(scope === "project" && projectId ? { projectId } : {}),
    kind,
    title: values.title,
    text: values.text,
    ...(values.tag === undefined ? {} : { tags: values.tag }),
    ...(values.supersedes === undefined ? {} : { supersedes: values.supersedes }),
    ...(sensitivity === undefined ? {} : { sensitivity }),
    ...(confidence === undefined ? {} : { confidence }),
    ...(validFrom === undefined ? {} : { validFrom }),
    ...(validTo === undefined ? {} : { validTo }),
    ...(facts === undefined ? {} : { facts }),
  })
  console.log(JSON.stringify(record, null, 2))
}

async function commandForgetById(values: CliValues, rawId: string): Promise<void> {
  const id = rawId.trim()
  if (!id) {
    throw new Error("forget --id requires a non-empty id")
  }

  const stores = await loadStores(values)
  const record = await stores.store.get(id)
  if (!record) {
    console.error(`[agent-rag] memory not found: ${id}`)
    process.exitCode = 1
    return
  }

  // Like the other forget modes: preview unless --yes is present, and
  // --dry-run always wins so an explicit dry-run can never write.
  const dryRun = values["dry-run"] === true || values.yes !== true
  let deleted = 0
  if (!dryRun) {
    await stores.store.delete(id)
    deleted = 1
  }

  console.log(JSON.stringify({ id, matched: 1, deleted, dryRun }, null, 2))
}

async function commandForgetBySource(values: CliValues, source: string): Promise<void> {
  const client = source.trim()
  if (!client) {
    throw new Error("forget --source requires a non-empty client name")
  }

  const stores = await loadStores(values)
  const records = await stores.store.listAll()
  const matches = records.filter((record) => record.source?.client === client)
  // Without --yes this is a preview; --dry-run makes that explicit even when
  // --yes is present.
  const dryRun = values["dry-run"] === true || values.yes !== true

  let deleted = 0
  if (!dryRun) {
    for (const record of matches) {
      await stores.store.delete(record.id)
      deleted += 1
    }
  }

  console.log(
    JSON.stringify({ source: client, matched: matches.length, deleted, dryRun }, null, 2),
  )
}

async function commandPurge(values: CliValues): Promise<void> {
  if (values.expired !== true) {
    throw new Error("purge requires --expired")
  }

  const stores = await loadStores(values)
  const now = new Date().toISOString()
  const records = await stores.store.listAll()
  const matches = records.filter((record) => isExpired(record, now))
  // Like forget --source: preview unless --yes is present, and --dry-run always
  // wins so an explicit dry-run can never write even with --yes.
  const dryRun = values["dry-run"] === true || values.yes !== true

  let deleted = 0
  if (!dryRun) {
    for (const record of matches) {
      await stores.store.delete(record.id)
      deleted += 1
    }
  }

  console.log(JSON.stringify({ matched: matches.length, deleted, dryRun }, null, 2))
}

async function commandForget(values: CliValues): Promise<void> {
  if (values.id !== undefined && values.source !== undefined) {
    throw new Error("forget accepts either --id or --source, not both")
  }
  if (values.id !== undefined) {
    await commandForgetById(values, values.id)
    return
  }
  if (values.source !== undefined) {
    await commandForgetBySource(values, values.source)
    return
  }

  const ownerId = requireOwner(values)
  const stores = await loadStores(values)
  const projectId = await resolveProjectId(stores, values, parseProjectRoots(values))
  if (values["dry-run"]) {
    const scope = projectId
      ? { scope: "project" as const, ownerId, projectId }
      : { scope: "user" as const, ownerId }
    const records = await stores.store.listAll()
    const matched = records.filter((record) => recordMatchesScope(record, scope)).length
    console.log(
      JSON.stringify(
        { matched, deleted: 0, scope: projectId ? "project" : "user", dryRun: true },
        null,
        2,
      ),
    )
    return
  }
  if (!values.yes) {
    throw new Error("refusing to delete memory without --yes")
  }
  const service = createService(stores, values, projectId)
  const deleted = await service.forget({
    ownerId,
    ...(projectId === undefined ? {} : { projectId }),
  })
  console.log(JSON.stringify({ deleted, scope: projectId ? "project" : "user" }, null, 2))
}

async function commandExpire(values: CliValues): Promise<void> {
  const ownerId = requireOwner(values)
  const stores = await loadStores(values)
  const projectRoots = parseProjectRoots(values)
  const projectId = await resolveProjectId(stores, values, projectRoots)
  let ttlDays: number | undefined
  if (values["ttl-days"] !== undefined) {
    ttlDays = Number(values["ttl-days"])
  }
  const service = createService(stores, values, projectId, projectRoots)
  const expired = await service.markExpired({
    ownerId,
    ...(projectId === undefined ? {} : { projectId }),
    ...(ttlDays === undefined ? {} : { ttlDays }),
    ...(values.now === undefined ? {} : { now: values.now }),
  })
  console.log(JSON.stringify({ expired }, null, 2))
}

async function commandShadowReport(values: CliValues): Promise<void> {
  const logPath = values.in ?? process.env["AGENT_RAG_AGENTMEMORY_LOG"]
  if (logPath === undefined || logPath.trim() === "") {
    throw new Error(
      "shadow-report requires --in <path> or AGENT_RAG_AGENTMEMORY_LOG pointing to a JSONL file",
    )
  }
  let content: string
  try {
    content = await readFile(logPath, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`shadow-report log file not found: ${logPath}`)
    }
    throw new Error(
      `shadow-report failed to read ${logPath}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const report = buildShadowReportFromJsonl(content)
  console.log(JSON.stringify(report, null, 2))
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const command = argv[0]
  if (!command || command === "help" || command === "--help" || command === "-h") {
    console.log(USAGE)
    return
  }

  if (command === "version" || command === "--version") {
    if (argv.slice(1).includes("--json")) {
      console.log(JSON.stringify({ name: "agent-rag", version: VERSION }))
    } else {
      console.log(VERSION)
    }
    return
  }

  const commonOptions = {
    "data-dir": { type: "string" as const },
    store: { type: "string" as const },
    "conflict-strategy": { type: "string" as const },
    owner: { type: "string" as const },
    user: { type: "string" as const },
    project: { type: "string" as const },
    "project-id": { type: "string" as const },
    client: { type: "string" as const },
    host: { type: "string" as const },
    port: { type: "string" as const },
    token: { type: "string" as const },
    "project-root": { type: "string" as const, multiple: true as const },
    remote: { type: "string" as const },
    "remote-url": { type: "string" as const },
    path: { type: "string" as const },
    name: { type: "string" as const },
    goal: { type: "string" as const },
    text: { type: "string" as const },
    title: { type: "string" as const },
    scope: { type: "string" as const },
    limit: { type: "string" as const },
    "max-chars": { type: "string" as const },
    "min-confidence": { type: "string" as const },
    confidence: { type: "string" as const },
    supersedes: { type: "string" as const, multiple: true as const },
    "valid-from": { type: "string" as const },
    "valid-to": { type: "string" as const },
    "ttl-days": { type: "string" as const },
    now: { type: "string" as const },
    facts: { type: "string" as const },
    sensitivity: { type: "string" as const },
    tag: { type: "string" as const, multiple: true as const },
    "include-expired": { type: "boolean" as const },
    "include-sensitive": { type: "boolean" as const },
    "by-kind": { type: "boolean" as const },
    "by-source": { type: "boolean" as const },
    record: { type: "string" as const },
    action: { type: "string" as const },
    surface: { type: "string" as const },
    query: { type: "string" as const },
    reason: { type: "string" as const },
    "occurred-at": { type: "string" as const },
    stats: { type: "boolean" as const },
    out: { type: "string" as const },
    in: { type: "string" as const },
    id: { type: "string" as const },
    source: { type: "string" as const },
    force: { type: "boolean" as const },
    to: { type: "string" as const },
    expired: { type: "boolean" as const },
    "dry-run": { type: "boolean" as const },
    yes: { type: "boolean" as const },
    apply: { type: "boolean" as const },
    mcp: { type: "boolean" as const },
    help: { type: "boolean" as const },
  }

  // --since/--until/--timezone belong to export only. Every other command
  // lets parseArgs reject them as unknown options (exit 1) instead of silently
  // accepting a filter it will never apply.
  const commandOptions =
    command === "export"
      ? {
          ...commonOptions,
          since: { type: "string" as const },
          until: { type: "string" as const },
          timezone: { type: "string" as const },
        }
      : command === "feedback"
        ? {
            ...commonOptions,
            since: { type: "string" as const },
            until: { type: "string" as const },
          }
        : commonOptions

  // recall accepts repeatable --kind filters; remember keeps its single value
  // (repeating it still resolves to the last value, as before).
  const options =
    command === "recall"
      ? { ...commandOptions, kind: { type: "string" as const, multiple: true as const } }
      : { ...commandOptions, kind: { type: "string" as const } }

  const { values, positionals } = parseArgs({
    args: argv.slice(1),
    allowPositionals: true,
    options,
  })

  if (values.help) {
    console.log(USAGE)
    return
  }

  const cliValues = values as CliValues
  switch (command) {
    case "serve":
      await commandServe(cliValues)
      return
    case "mcp":
      await commandMcp(cliValues)
      return
    case "resolve":
      await commandResolve(cliValues)
      return
    case "stats":
      await commandStats(cliValues)
      return
    case "feedback":
      await commandFeedback(cliValues, positionals)
      return
    case "export":
      await commandExport(cliValues)
      return
    case "import":
      await commandImport(cliValues)
      return
    case "shadow-report":
      await commandShadowReport(cliValues)
      return
    case "migrate":
      await commandMigrate(cliValues)
      return
    case "recall":
      await commandRecall(cliValues, positionals)
      return
    case "inject":
      await commandInject(cliValues, positionals)
      return
    case "compact":
      await commandCompact(cliValues)
      return
    case "remember":
      await commandRemember(cliValues)
      return
    case "expire":
      await commandExpire(cliValues)
      return
    case "forget":
      await commandForget(cliValues)
      return
    case "purge":
      await commandPurge(cliValues)
      return
    default:
      throw new Error(`unknown command: ${command}\n\n${USAGE}`)
  }
}

main().catch((error: unknown) => {
  console.error(`[agent-rag] ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
