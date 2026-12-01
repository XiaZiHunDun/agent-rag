import { readFileSync } from "node:fs"
import {
  matched,
  ragForgetSource,
  ragHealth,
  ragRecall,
  ragRemember,
  readEvalConfig,
  remoteRecall,
  sleep,
  type EvalQuery,
  type EvalRecord,
} from "./agentmemory-eval-lib.ts"

interface Fixture {
  readonly projectId?: string
  readonly records?: readonly EvalRecord[]
  readonly queries?: readonly EvalQuery[]
}

function argValue(name: string): string | undefined {
  const index = process.argv.indexOf(name)
  return index === -1 ? undefined : process.argv[index + 1]
}

const fixturePath = argValue("--fixture") ?? "bench/agentmemory-golden.zh.json"
const limit = Number(argValue("--limit") ?? 5)
const waitMs = Number(argValue("--wait-ms") ?? 2_000)
const mirrorTimeoutMs = Number(argValue("--mirror-timeout-ms") ?? 60_000)
const keep = process.argv.includes("--keep")
const asJson = process.argv.includes("--json")

const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as Fixture
const records = fixture.records ?? []
const queries = fixture.queries ?? []
const projectId = fixture.projectId ?? "agentmemory-eval"
if (records.length === 0 || queries.length === 0) {
  console.error(`${fixturePath} must contain records and queries`)
  process.exit(1)
}

const config = readEvalConfig()
await ragHealth(config)

async function waitForMirror(
  pending: readonly EvalRecord[],
  targetProject: string,
  timeoutMs: number,
): Promise<readonly string[]> {
  const missing = new Set(pending.map((record) => record.title))
  const deadline = Date.now() + timeoutMs
  while (missing.size > 0 && Date.now() < deadline) {
    for (const record of pending) {
      if (!missing.has(record.title)) continue
      const titles = await remoteRecall(
        config,
        { text: record.title, scope: record.scope, expect: [record.title] },
        targetProject,
        10,
      )
      if (matched([record.title], titles).length === 1) missing.delete(record.title)
    }
    if (missing.size > 0) await sleep(1_000)
  }
  return [...missing]
}

try {
  for (const record of records) await ragRemember(config, record, projectId)
  await sleep(waitMs)
  const missing = await waitForMirror(records, projectId, mirrorTimeoutMs)
  if (missing.length > 0) {
    console.error(`warning: ${missing.length} fixtures not visible remotely: ${missing.join(", ")}`)
  }

  const results = []
  for (const query of queries) {
    const localTitles = await ragRecall(config, query, projectId, limit)
    const remoteTitles = await remoteRecall(config, query, projectId, limit)
    const localMatched = matched(query.expect, localTitles)
    const remoteMatched = matched(query.expect, remoteTitles)
    results.push({
      text: query.text,
      scope: query.scope,
      expect: query.expect,
      local: localMatched.length === query.expect.length,
      remote: remoteMatched.length === query.expect.length,
      localTitles,
      remoteTitles: remoteTitles.slice(0, limit),
    })
  }

  const localHits = results.filter((item) => item.local).length
  const remoteHits = results.filter((item) => item.remote).length
  const summary = {
    fixture: fixturePath,
    projectId,
    queries: queries.length,
    limit,
    localHits,
    remoteHits,
    localRecall: localHits / queries.length,
    remoteRecall: remoteHits / queries.length,
  }

  if (asJson) {
    console.log(JSON.stringify({ summary, results }, null, 2))
  } else {
    console.log(
      `queries=${summary.queries} local=${summary.localHits}/${summary.queries} remote=${summary.remoteHits}/${summary.queries}`,
    )
    for (const item of results) {
      const mark = item.local && item.remote ? "PASS" : item.local ? "LOCAL" : item.remote ? "REMOTE" : "FAIL"
      console.log(`[${mark}] ${item.scope} ${item.text}`)
    }
  }
} finally {
  if (!keep) {
    const deleted = await ragForgetSource(config, config.source)
    if (!asJson) console.log(`cleanup: removed ${deleted} fixture records`)
  }
}
