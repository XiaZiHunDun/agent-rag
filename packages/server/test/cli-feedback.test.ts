import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { createMemoryRecord, type MemoryRecord } from "@agent-rag/core"
import { JsonTextStore } from "@agent-rag/store-text"

const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url))

function runCli(...args: readonly string[]) {
  return spawnSync(process.execPath, ["--experimental-strip-types", cliPath, ...args], {
    encoding: "utf8",
  })
}

async function seed(dataDir: string): Promise<{ confirmed: MemoryRecord; candidate: MemoryRecord }> {
  const store = await JsonTextStore.open(join(dataDir, "memory.json"))
  const confirmed = createMemoryRecord({
    scope: "user",
    ownerId: "user-1",
    kind: "convention",
    title: "发布分支",
    text: "发布固定使用 release 分支",
    source: { kind: "manual", ref: "manual:user-1:seed" },
  })
  const candidate = createMemoryRecord({
    scope: "user",
    ownerId: "user-1",
    kind: "preference",
    title: "回复偏好",
    text: "用户喜欢中文回复",
    status: "candidate",
    source: { kind: "assistant_session", ref: "session-1" },
  })
  await store.upsertMany([confirmed, candidate])
  return { confirmed, candidate }
}

test("cli feedback add/list/stats round-trip", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-feedback-"))
  try {
    const dataDir = join(dir, "data")
    const { confirmed } = await seed(dataDir)

    const added = runCli(
      "feedback",
      "add",
      "--data-dir",
      dataDir,
      "--owner",
      "user-1",
      "--record",
      confirmed.id,
      "--action",
      "adopted",
      "--query",
      "发布分支",
      "--occurred-at",
      "2026-11-30T10:00:00.000Z",
    )
    assert.equal(added.status, 0, added.stderr)
    assert.deepEqual(JSON.parse(added.stdout), { accepted: 1, duplicates: 0 })

    const retried = runCli(
      "feedback",
      "add",
      "--data-dir",
      dataDir,
      "--owner",
      "user-1",
      "--record",
      confirmed.id,
      "--action",
      "adopted",
      "--query",
      "发布分支",
      "--occurred-at",
      "2026-11-30T10:00:00.000Z",
    )
    assert.equal(retried.status, 0, retried.stderr)
    assert.deepEqual(JSON.parse(retried.stdout), { accepted: 0, duplicates: 1 })

    const listed = runCli("feedback", "list", "--data-dir", dataDir, "--owner", "user-1")
    assert.equal(listed.status, 0, listed.stderr)
    const events = (JSON.parse(listed.stdout) as { events: { action: string; query?: string }[] })
      .events
    assert.equal(events.length, 1)
    assert.equal(events[0]?.action, "adopted")
    assert.equal(events[0]?.query, "发布分支")

    const stats = runCli(
      "feedback",
      "stats",
      "--data-dir",
      dataDir,
      "--owner",
      "user-1",
      "--since",
      "2026-11-30T00:00:00.000Z",
    )
    assert.equal(stats.status, 0, stats.stderr)
    assert.deepEqual(JSON.parse(stats.stdout), {
      total: 1,
      byAction: { adopted: 1 },
      bySurface: { recall: 1 },
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("cli feedback rejects unknown actions and candidate records", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-feedback-bad-"))
  try {
    const dataDir = join(dir, "data")
    const { confirmed, candidate } = await seed(dataDir)

    const badAction = runCli(
      "feedback",
      "add",
      "--data-dir",
      dataDir,
      "--owner",
      "user-1",
      "--record",
      confirmed.id,
      "--action",
      "liked",
    )
    assert.equal(badAction.status, 1)
    assert.match(badAction.stderr, /invalid --action/)

    const candidateWrite = runCli(
      "feedback",
      "add",
      "--data-dir",
      dataDir,
      "--owner",
      "user-1",
      "--record",
      candidate.id,
      "--action",
      "shown",
    )
    assert.equal(candidateWrite.status, 1)
    assert.match(candidateWrite.stderr, /candidate and cannot receive feedback/)

    const stats = runCli("feedback", "stats", "--data-dir", dataDir, "--owner", "user-1")
    assert.equal(stats.status, 0, stats.stderr)
    assert.deepEqual(JSON.parse(stats.stdout), { total: 0, byAction: {}, bySurface: {} })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
