import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url))

function runCli(
  args: readonly string[],
  envOverrides: Readonly<Record<string, string | undefined>> = {},
) {
  const env = { ...process.env, ...envOverrides }
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) delete env[key]
  }
  return spawnSync(process.execPath, ["--experimental-strip-types", cliPath, ...args], {
    encoding: "utf8",
    env,
  })
}

const JSONL = [
  JSON.stringify({ event: "agentmemory-upsert", project: "project:u:p", id: "r1" }),
  "",
  JSON.stringify({
    event: "agentmemory-shadow-recall",
    project: "project:u:p",
    local: 2,
    remote: 3,
    overlap: 2,
    latencyMs: 10,
  }),
  "not-json",
  JSON.stringify({ event: "agentmemory-error", message: "boom" }),
  "   ",
  JSON.stringify({
    event: "agentmemory-shadow-recall",
    project: "project:u:p",
    local: 1,
    remote: 1,
    overlap: 1,
    latencyMs: 30,
  }),
  JSON.stringify({
    event: "agentmemory-shadow-recall",
    project: "user:u",
    local: 0,
    remote: 2,
    overlap: 0,
    latencyMs: 20,
  }),
  "",
].join("\n")

test("shadow-report prints mixed, malformed and blank lines as JSON", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-shadow-report-"))
  try {
    const logPath = join(dir, "shadow.jsonl")
    writeFileSync(logPath, JSONL, "utf8")
    const result = runCli(["shadow-report", "--in", logPath])
    assert.equal(result.status, 0, result.stderr)
    const report = JSON.parse(result.stdout) as {
      events: number
      recalls: number
      upserts: number
      errors: number
      localHits: number
      remoteHits: number
      overlap: number
      coverage: number
      remoteOnly: number
      localOnly: number
      latencyMs: { p50: number; p95: number; max: number }
      byProject: Record<string, { recalls: number; local: number; remote: number; overlap: number }>
    }
    assert.equal(report.events, 5)
    assert.equal(report.recalls, 3)
    assert.equal(report.upserts, 1)
    assert.equal(report.errors, 1)
    assert.equal(report.localHits, 3)
    assert.equal(report.remoteHits, 6)
    assert.equal(report.overlap, 3)
    assert.equal(report.coverage, 1)
    assert.equal(report.remoteOnly, 3)
    assert.equal(report.localOnly, 0)
    assert.deepEqual(report.latencyMs, { p50: 20, p95: 30, max: 30 })
    assert.deepEqual(report.byProject["project:u:p"], {
      recalls: 2,
      local: 3,
      remote: 4,
      overlap: 3,
    })
    assert.deepEqual(report.byProject["user:u"], {
      recalls: 1,
      local: 0,
      remote: 2,
      overlap: 0,
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("shadow-report defaults to AGENT_RAG_AGENTMEMORY_LOG", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-shadow-report-env-"))
  try {
    const logPath = join(dir, "shadow.jsonl")
    writeFileSync(logPath, JSONL, "utf8")
    const result = runCli(["shadow-report"], {
      AGENT_RAG_AGENTMEMORY_LOG: logPath,
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal((JSON.parse(result.stdout) as { recalls: number }).recalls, 3)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("shadow-report fails when configured path is missing or absent", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-shadow-report-missing-"))
  try {
    const missingPath = join(dir, "does-not-exist.jsonl")
    const missingFile = runCli(["shadow-report", "--in", missingPath])
    assert.notEqual(missingFile.status, 0)
    assert.match(missingFile.stderr, /not found/)

    const missingConfig = runCli(["shadow-report"], {
      AGENT_RAG_AGENTMEMORY_LOG: undefined,
    })
    assert.notEqual(missingConfig.status, 0)
    assert.match(missingConfig.stderr, /requires --in/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
