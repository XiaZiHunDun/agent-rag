import { toAgentMemoryQuery } from "../packages/store-text/src/index.ts"

const DEFAULT_RAG_URL = "http://127.0.0.1:8787"
const DEFAULT_AGENTMEMORY_URL = "http://127.0.0.1:3111/agentmemory"

export interface EvalConfig {
  readonly ragUrl: string
  readonly ragToken?: string
  readonly ownerId: string
  readonly agentMemoryUrl: string
  readonly agentMemoryToken?: string
  readonly source: string
  readonly timeoutMs: number
}

export interface EvalRecord {
  readonly key: string
  readonly scope: "project" | "user"
  readonly kind: string
  readonly title: string
  readonly text: string
  readonly tags?: readonly string[]
  readonly validTo?: string
}

export interface EvalQuery {
  readonly text: string
  readonly scope: "project" | "user"
  readonly expect: readonly string[]
}

export function readEvalConfig(env: NodeJS.ProcessEnv = process.env): EvalConfig {
  const ownerId = env["AGENT_RAG_OWNER"] ?? env["AGENT_RAG_OWNER_ID"]
  if (ownerId === undefined || ownerId.trim() === "") {
    throw new Error("AGENT_RAG_OWNER (or AGENT_RAG_OWNER_ID) is required")
  }
  const ragToken = env["AGENT_RAG_TOKEN"]
  const agentMemoryToken = env["AGENTMEMORY_TOKEN"] ?? env["AGENT_RAG_AGENTMEMORY_TOKEN"]
  const timeout = Number(env["AGENT_RAG_EVAL_TIMEOUT_MS"] ?? "")
  return {
    ragUrl: (env["AGENT_RAG_URL"] ?? DEFAULT_RAG_URL).replace(/\/+$/, ""),
    ...(ragToken === undefined ? {} : { ragToken }),
    ownerId,
    agentMemoryUrl: (env["AGENTMEMORY_URL"] ?? env["AGENT_RAG_AGENTMEMORY_URL"] ?? DEFAULT_AGENTMEMORY_URL)
      .replace(/\/+$/, ""),
    ...(agentMemoryToken === undefined ? {} : { agentMemoryToken }),
    source: env["AGENT_RAG_EVAL_SOURCE"] ?? "agentmemory-eval",
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : 5_000,
  }
}

function authHeaders(token: string | undefined): Record<string, string> {
  return {
    "content-type": "application/json",
    ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
  }
}

async function postJson(
  url: string,
  body: unknown,
  token: string | undefined,
  timeoutMs: number,
): Promise<unknown> {
  const response = await fetch(url, {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await response.text()
  if (!response.ok) {
    throw new Error(`${url} returned HTTP ${response.status}: ${text.slice(0, 200)}`)
  }
  return text === "" ? null : JSON.parse(text) as unknown
}

export async function ragHealth(config: EvalConfig): Promise<void> {
  const response = await fetch(`${config.ragUrl}/health`, {
    signal: AbortSignal.timeout(config.timeoutMs),
  })
  if (!response.ok) throw new Error(`agent-rag /health returned HTTP ${response.status}`)
}

export async function ragRemember(
  config: EvalConfig,
  record: EvalRecord,
  projectId: string,
): Promise<string> {
  const payload: Record<string, unknown> = {
    ownerId: config.ownerId,
    scope: record.scope,
    kind: record.kind,
    title: record.title,
    text: record.text,
    client: config.source,
    ...(record.tags === undefined ? {} : { tags: record.tags }),
    ...(record.validTo === undefined ? {} : { validTo: record.validTo }),
  }
  if (record.scope === "project") payload["projectId"] = projectId
  const result = await postJson(`${config.ragUrl}/v1/remember`, payload, config.ragToken, config.timeoutMs) as {
    record?: { id?: unknown }
  } | null
  return typeof result?.record?.id === "string" ? result.record.id : ""
}

export async function ragRecall(
  config: EvalConfig,
  query: EvalQuery,
  projectId: string,
  limit: number,
): Promise<readonly string[]> {
  const payload: Record<string, unknown> = {
    ownerId: config.ownerId,
    text: query.text,
    limit,
  }
  if (query.scope === "project") payload["projectId"] = projectId
  const result = await postJson(`${config.ragUrl}/v1/recall`, payload, config.ragToken, config.timeoutMs) as {
    hits?: readonly { record?: { title?: unknown } }[]
  } | null
  return (result?.hits ?? [])
    .map((hit) => hit.record?.title)
    .filter((title): title is string => typeof title === "string" && title !== "")
}

export async function ragForgetSource(config: EvalConfig, source: string): Promise<number> {
  const result = await postJson(
    `${config.ragUrl}/v1/forget`,
    { confirm: true, source },
    config.ragToken,
    config.timeoutMs,
  ) as { deleted?: unknown } | null
  return typeof result?.deleted === "number" ? result.deleted : 0
}

export function remoteProject(config: EvalConfig, scope: "project" | "user", projectId: string): string {
  return scope === "project" ? `project:${config.ownerId}:${projectId}` : `user:${config.ownerId}`
}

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

export async function remoteRecall(
  config: EvalConfig,
  query: EvalQuery,
  projectId: string,
  limit: number,
): Promise<readonly string[]> {
  const payload = await postJson(
    `${config.agentMemoryUrl}/mcp`,
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "memory_recall",
        arguments: {
          query: toAgentMemoryQuery(query.text),
          project: remoteProject(config, query.scope, projectId),
          limit,
          agentId: "*",
          targetLayer: "memory",
        },
      },
    },
    config.agentMemoryToken,
    config.timeoutMs,
  ) as {
    result?: { content?: readonly { type?: string; text?: string }[] }
    error?: unknown
  } | null
  if (payload?.error !== undefined) {
    throw new Error(`memory_recall failed: ${JSON.stringify(payload.error)}`)
  }
  const text = payload?.result?.content?.find((item) => item.type === "text")?.text
  if (typeof text !== "string" || text === "") return []
  const parsed = JSON.parse(text) as { results?: readonly unknown[] }
  return (parsed.results ?? [])
    .map(remoteTitle)
    .filter((title): title is string => title !== null)
}

export function normalize(text: string): string {
  return text.replace(/\s+/g, "").trim().toLowerCase()
}

/** Expected titles are matched against returned titles by containment. */
export function matched(expected: readonly string[], titles: readonly string[]): readonly string[] {
  const blob = normalize(titles.join("\n"))
  return expected.filter((title) => {
    const needle = normalize(title)
    return needle !== "" && blob.includes(needle)
  })
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
