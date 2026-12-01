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

function argValue(name: string): string | undefined {
  const index = process.argv.indexOf(name)
  return index === -1 ? undefined : process.argv[index + 1]
}

const seconds = Number(argValue("--seconds") ?? 90)
const waitMs = Number(argValue("--wait-ms") ?? seconds * 1_000 + 90_000)
const projectId = argValue("--project") ?? "agentmemory-eval-ttl"
const keep = process.argv.includes("--keep")
const asJson = process.argv.includes("--json")

if (!Number.isFinite(seconds) || seconds <= 0) {
  console.error("--seconds must be a positive number")
  process.exit(1)
}

const config = readEvalConfig()
await ragHealth(config)

const title = `TTL 验证记录 ${Date.now()}`
const record: EvalRecord = {
  key: "ttl-probe",
  scope: "project",
  kind: "note",
  title,
  text: "这条记录用于验证 agentmemory 的 TTL 自动清理。",
  validTo: new Date(Date.now() + seconds * 1_000).toISOString(),
}
const query: EvalQuery = { text: title, scope: "project", expect: [title] }

let beforeLocal = false
let beforeRemote = false
let afterLocal = false
let afterRemote = false

try {
  await ragRemember(config, record, projectId)

  // The mirror is asynchronous; retry briefly until the remote copy shows up.
  for (let attempt = 0; attempt < 10 && !beforeRemote; attempt += 1) {
    await sleep(500)
    const titles = await remoteRecall(config, query, projectId, 5)
    beforeRemote = matched([title], titles).length === 1
  }
  const localBefore = await ragRecall(config, query, projectId, 5)
  beforeLocal = matched([title], localBefore).length === 1

  console.log(
    `seeded: local=${beforeLocal ? "present" : "missing"} remote=${beforeRemote ? "present" : "missing"}; waiting ${waitMs}ms`,
  )
  await sleep(waitMs)

  const localAfter = await ragRecall(config, query, projectId, 5)
  afterLocal = matched([title], localAfter).length === 0
  const remoteAfter = await remoteRecall(config, query, projectId, 5)
  afterRemote = matched([title], remoteAfter).length === 0

  const pass = beforeLocal && beforeRemote && afterLocal && afterRemote
  const result = { pass, title, seconds, waitMs, beforeLocal, beforeRemote, afterLocal, afterRemote }
  console.log(
    asJson
      ? JSON.stringify(result, null, 2)
      : `${pass ? "PASS" : "FAIL"} before(local=${beforeLocal},remote=${beforeRemote}) after(localGone=${afterLocal},remoteGone=${afterRemote})`,
  )
  if (!pass) {
    console.error(
      "hint: start agentmemory with AUTO_FORGET_INTERVAL_MS=60000 and wait at least one interval after validTo",
    )
  }
  process.exitCode = pass ? 0 : 1
} finally {
  if (!keep) await ragForgetSource(config, config.source)
}
