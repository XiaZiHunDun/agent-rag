import { mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { performance } from "node:perf_hooks"
import { createMemoryRecord, type MemoryRecord } from "../packages/core/src/index.ts"
import { JsonTextStore, SqliteTextStore } from "../packages/store-text/src/index.ts"

interface Options {
  readonly records: number
  readonly pointWrites: number
  readonly iterations: number
}

function parseOptions(): Options {
  const args = process.argv.slice(2)
  const value = (name: string, fallback: number): number => {
    const index = args.indexOf(name)
    if (index === -1) return fallback
    const parsed = Number(args[index + 1])
    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
  }
  return {
    records: value("--records", 5_000),
    pointWrites: value("--point-writes", 100),
    iterations: value("--iterations", 30),
  }
}

function seeded(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0
    return state / 2 ** 32
  }
}

const TOPICS = [
  "端口配置",
  "部署流程",
  "构建命令",
  "缓存策略",
  "鉴权 token",
  "数据库迁移",
  "日志采集",
  "发布分支",
  "超时重试",
  "回滚步骤",
]

const DETAILS = [
  "来自环境变量，默认值见仓库配置。",
  "先跑 typecheck，再跑全量测试。",
  "固定使用 release 分支，禁止直接推 main。",
  "失败后按指数退避重试，最多三次。",
  "使用 pnpm 管理依赖，锁文件必须提交。",
  "线上变更前先在预发环境验证。",
  "日志按天切分，保留 14 天。",
  "迁移脚本需要可重复执行。",
]

const PROJECTS = ["proj-alpha", "proj-beta", "proj-gamma", "proj-delta", "proj-epsilon"]
const BASE_TIME = Date.parse("2026-01-01T00:00:00.000Z")

function makeRecords(count: number): MemoryRecord[] {
  const random = seeded(42)
  const records: MemoryRecord[] = []
  for (let index = 0; index < count; index += 1) {
    const topic = TOPICS[index % TOPICS.length] as string
    const detail = DETAILS[Math.floor(random() * DETAILS.length)] as string
    const projectId = PROJECTS[index % PROJECTS.length] as string
    const userScope = index % 10 === 0
    const updatedAt = new Date(BASE_TIME + index * 1_000).toISOString()
    records.push(
      createMemoryRecord({
        id: `mem-${String(index).padStart(6, "0")}`,
        scope: userScope ? "user" : "project",
        ownerId: "bench-owner",
        ...(userScope ? {} : { projectId }),
        kind: index % 7 === 0 ? "decision" : index % 3 === 0 ? "convention" : "note",
        title: `${topic} #${index}`,
        text: `${topic}：${detail} 编号 ${index} 使用 ${projectId}。`,
        tags: [topic, index % 2 === 0 ? "runbook" : "reference"],
        facts: { index, verified: index % 2 === 0 },
        source: { kind: "manual", ref: `bench:${index}`, client: "bench" },
        createdAt: updatedAt,
        updatedAt,
      }),
    )
  }
  return records
}

interface Latency {
  readonly count: number
  readonly p50: number
  readonly p95: number
  readonly mean: number
  readonly max: number
}

function summarize(samples: readonly number[]): Latency {
  const sorted = [...samples].sort((left, right) => left - right)
  const at = (ratio: number): number =>
    sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * ratio))] ?? 0
  const mean = sorted.reduce((total, value) => total + value, 0) / sorted.length
  return {
    count: sorted.length,
    p50: at(0.5),
    p95: at(0.95),
    mean,
    max: sorted[sorted.length - 1] ?? 0,
  }
}

interface RecallCase {
  readonly label: string
  readonly text: string
  readonly tags?: readonly string[]
}

const RECALL_CASES: readonly RecallCase[] = [
  { label: "中文双字", text: "端口" },
  { label: "中文多词", text: "部署 流程 回滚" },
  { label: "中英混合", text: "构建 pnpm typecheck" },
  { label: "长查询", text: "端口 配置 环境变量 默认值 部署 流程 回滚 日志 重试" },
  { label: "tag 过滤", text: "部署流程", tags: ["部署流程"] },
  { label: "空查询（最近）", text: "" },
]

interface StoreRun {
  readonly name: string
  readonly bulkMs: number
  readonly pointLatency: Latency
  readonly recall: Readonly<Record<string, Latency>>
  readonly topIds: Readonly<Record<string, readonly string[]>>
  readonly fileBytes: number
}

async function directorySize(paths: readonly string[]): Promise<number> {
  let total = 0
  for (const path of paths) {
    try {
      total += (await stat(path)).size
    } catch {
      // WAL/SHM files may not exist after close.
    }
  }
  return total
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size))
  }
  return chunks
}

async function runJson(
  filePath: string,
  records: readonly MemoryRecord[],
  options: Options,
): Promise<StoreRun> {
  const store = await JsonTextStore.open(filePath)
  const recall: Record<string, Latency> = {}
  const topIds: Record<string, readonly string[]> = {}

  const bulkStart = performance.now()
  for (const batch of chunk(records, 250)) await store.upsertMany(batch)
  const bulkMs = performance.now() - bulkStart

  const pointSamples: number[] = []
  for (let index = 0; index < options.pointWrites; index += 1) {
    const source = records[(index * 97) % records.length] as MemoryRecord
    const updated = createMemoryRecord({
      ...source,
      text: `${source.text} 更新 ${index}`,
      updatedAt: new Date(BASE_TIME + records.length * 1_000 + index * 1_000).toISOString(),
    })
    const start = performance.now()
    await store.upsert(updated)
    pointSamples.push(performance.now() - start)
  }

  for (const recallCase of RECALL_CASES) {
    const samples: number[] = []
    let ids: readonly string[] = []
    for (let index = 0; index < options.iterations; index += 1) {
      const start = performance.now()
      const hits = await store.search({
        scope: { scope: "project", ownerId: "bench-owner", projectId: "proj-alpha" },
        text: recallCase.text,
        ...(recallCase.tags === undefined ? {} : { tags: recallCase.tags }),
        limit: 10,
      })
      samples.push(performance.now() - start)
      ids = hits.map((hit) => hit.record.id)
    }
    recall[recallCase.label] = summarize(samples)
    topIds[recallCase.label] = ids
  }

  const memory = await stat(filePath)
  return {
    name: "JSON",
    bulkMs,
    pointLatency: summarize(pointSamples),
    recall,
    topIds,
    fileBytes: memory.size,
  }
}

async function runSqlite(
  filePath: string,
  records: readonly MemoryRecord[],
  options: Options,
): Promise<StoreRun> {
  const store = await SqliteTextStore.open(filePath)
  const recall: Record<string, Latency> = {}
  const topIds: Record<string, readonly string[]> = {}
  let bulkMs = 0
  const pointSamples: number[] = []

  try {
    const bulkStart = performance.now()
    for (const batch of chunk(records, 250)) await store.upsertMany(batch)
    bulkMs = performance.now() - bulkStart

    for (let index = 0; index < options.pointWrites; index += 1) {
      const source = records[(index * 97) % records.length] as MemoryRecord
      const updated = createMemoryRecord({
        ...source,
        text: `${source.text} 更新 ${index}`,
        updatedAt: new Date(BASE_TIME + records.length * 1_000 + index * 1_000).toISOString(),
      })
      const start = performance.now()
      await store.upsert(updated)
      pointSamples.push(performance.now() - start)
    }

    for (const recallCase of RECALL_CASES) {
      const samples: number[] = []
      let ids: readonly string[] = []
      for (let index = 0; index < options.iterations; index += 1) {
        const start = performance.now()
        const hits = await store.search({
          scope: { scope: "project", ownerId: "bench-owner", projectId: "proj-alpha" },
          text: recallCase.text,
          ...(recallCase.tags === undefined ? {} : { tags: recallCase.tags }),
          limit: 10,
        })
        samples.push(performance.now() - start)
        ids = hits.map((hit) => hit.record.id)
      }
      recall[recallCase.label] = summarize(samples)
      topIds[recallCase.label] = ids
    }
  } finally {
    store.close()
  }

  return {
    name: "SQLite",
    bulkMs,
    pointLatency: summarize(pointSamples),
    recall,
    topIds,
    fileBytes: await directorySize([filePath, `${filePath}-wal`, `${filePath}-shm`]),
  }
}

function fmt(value: number, digits = 2): string {
  return value.toFixed(digits)
}

function printReport(records: number, json: StoreRun, sqlite: StoreRun): void {
  console.log(`\n### ${records.toLocaleString("en-US")} 条记录\n`)
  console.log("| 指标 | JSON | SQLite |")
  console.log("| --- | ---: | ---: |")
  console.log(`| 批量写入 ${records.toLocaleString("en-US")} 条（ms） | ${fmt(json.bulkMs)} | ${fmt(sqlite.bulkMs)} |`)
  console.log(
    `| 单条写入 p50 / p95（ms） | ${fmt(json.pointLatency.p50)} / ${fmt(json.pointLatency.p95)} | ${fmt(sqlite.pointLatency.p50)} / ${fmt(sqlite.pointLatency.p95)} |`,
  )
  for (const recallCase of RECALL_CASES) {
    const left = json.recall[recallCase.label] as Latency
    const right = sqlite.recall[recallCase.label] as Latency
    console.log(
      `| 召回「${recallCase.label}」p50 / p95（ms） | ${fmt(left.p50)} / ${fmt(left.p95)} | ${fmt(right.p50)} / ${fmt(right.p95)} |`,
    )
  }
  console.log(`| 数据文件（MB） | ${fmt(json.fileBytes / 1024 / 1024)} | ${fmt(sqlite.fileBytes / 1024 / 1024)} |`)

  let matches = 0
  for (const recallCase of RECALL_CASES) {
    const left = json.topIds[recallCase.label] ?? []
    const right = sqlite.topIds[recallCase.label] ?? []
    if (left.length === right.length && left.every((id, index) => id === right[index])) matches += 1
  }
  console.log(`\nTop-10 结果完全一致：${matches}/${RECALL_CASES.length}`)
  for (const recallCase of RECALL_CASES) {
    const left = json.topIds[recallCase.label] ?? []
    const right = sqlite.topIds[recallCase.label] ?? []
    if (left.length !== right.length || !left.every((id, index) => id === right[index])) {
      console.log(`- 「${recallCase.label}」JSON ${left.length} 条 / SQLite ${right.length} 条，顺序不同`)
    }
  }
}

async function main(): Promise<void> {
  const options = parseOptions()
  const records = makeRecords(options.records)
  const dir = await mkdtemp(join(tmpdir(), "agent-rag-bench-"))
  try {
    console.log(
      `records=${options.records} pointWrites=${options.pointWrites} iterations=${options.iterations}`,
    )
    const json = await runJson(join(dir, "memory.json"), records, options)
    const sqlite = await runSqlite(join(dir, "memory.sqlite"), records, options)
    printReport(options.records, json, sqlite)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

void main()
