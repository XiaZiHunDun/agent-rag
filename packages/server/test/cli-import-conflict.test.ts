import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { createMemoryRecord, type MemoryRecord } from "@agent-rag/core"

const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url))

function runCli(...args: readonly string[]) {
  return spawnSync(process.execPath, ["--experimental-strip-types", cliPath, ...args], {
    encoding: "utf8",
  })
}

function remember(dataDir: string, title: string, text: string): MemoryRecord {
  const result = runCli(
    "remember",
    "--data-dir",
    dataDir,
    "--owner",
    "user-1",
    "--scope",
    "user",
    "--kind",
    "note",
    "--title",
    title,
    "--text",
    text,
  )
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout) as MemoryRecord
}

function writeJsonl(path: string, records: readonly MemoryRecord[]): void {
  writeFileSync(path, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8")
}

function readJsonl(path: string): MemoryRecord[] {
  return readFileSync(path, "utf8")
    .trimEnd()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as MemoryRecord)
}

function exportRecords(dataDir: string, out: string): MemoryRecord[] {
  const result = runCli("export", "--data-dir", dataDir, "--out", out)
  assert.equal(result.status, 0, result.stderr)
  return readJsonl(out)
}

function importedRecord(
  id: string,
  title: string,
  text: string,
  createdAt = "2026-01-01T00:00:00.000Z",
): MemoryRecord {
  return createMemoryRecord({
    id,
    scope: "user",
    ownerId: "user-1",
    kind: "note",
    title,
    text,
    source: { kind: "manual", ref: "backup" },
    createdAt,
  })
}

test("same id with different checksum aborts without --force and leaves the store unchanged", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-import-conflict-"))
  try {
    const dataDir = join(dir, "data")
    const baseline = remember(dataDir, "baseline", "keep me")

    const beforeFile = join(dir, "before.jsonl")
    exportRecords(dataDir, beforeFile)
    const before = readFileSync(beforeFile, "utf8")

    const conflicting = importedRecord(baseline.id, "changed title", "different body")
    const fresh = importedRecord("mem-import-fresh", "fresh", "fresh body")
    const importFile = join(dir, "conflict.jsonl")
    writeJsonl(importFile, [conflicting, fresh])

    const imported = runCli("import", "--data-dir", dataDir, "--in", importFile)
    assert.equal(imported.status, 1, imported.stderr)
    assert.match(imported.stderr, /import conflict: 1 record\(s\)/)
    assert.match(imported.stderr, new RegExp(baseline.id))
    assert.match(imported.stderr, /use --force to overwrite/)

    const afterFile = join(dir, "after.jsonl")
    exportRecords(dataDir, afterFile)
    assert.equal(readFileSync(afterFile, "utf8"), before, "failed import must not write anything")
    assert.deepEqual(
      readJsonl(afterFile).map((record) => record.id),
      [baseline.id],
      "the fresh id from the aborted batch must not be written",
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("--force overwrites conflicts and reports imported/skipped/overwritten", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-import-force-"))
  try {
    const dataDir = join(dir, "data")
    const conflicting = remember(dataDir, "original", "original body")
    const duplicate = remember(dataDir, "duplicate", "duplicate body")

    const replacement = importedRecord(conflicting.id, "replaced", "replaced body")
    const fresh = importedRecord("mem-import-new", "new", "new body")
    const importFile = join(dir, "import.jsonl")
    writeJsonl(importFile, [replacement, duplicate, fresh])

    const imported = runCli("import", "--data-dir", dataDir, "--in", importFile, "--force")
    assert.equal(imported.status, 0, imported.stderr)
    assert.deepEqual(JSON.parse(imported.stdout), {
      imported: 1,
      skipped: 1,
      overwritten: 1,
    })

    const records = exportRecords(dataDir, join(dir, "export.jsonl"))
    const byId = new Map(records.map((record) => [record.id, record]))
    assert.equal(byId.size, 3)
    assert.equal(byId.get(conflicting.id)?.title, "replaced")
    assert.equal(byId.get(conflicting.id)?.text, "replaced body")
    assert.equal(byId.get(duplicate.id)?.title, "duplicate")
    assert.equal(byId.get(fresh.id)?.title, "new")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("re-importing identical checksums is skipped instead of reported as a conflict", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-import-idempotent-"))
  try {
    const dataDir = join(dir, "data")
    const records = [
      importedRecord("mem-dup-a", "first", "first body"),
      importedRecord("mem-dup-b", "second", "second body"),
    ]
    const importFile = join(dir, "records.jsonl")
    writeJsonl(importFile, records)

    const first = runCli("import", "--data-dir", dataDir, "--in", importFile)
    assert.equal(first.status, 0, first.stderr)
    assert.deepEqual(JSON.parse(first.stdout), { imported: 2, skipped: 0, overwritten: 0 })

    const second = runCli("import", "--data-dir", dataDir, "--in", importFile)
    assert.equal(second.status, 0, second.stderr)
    assert.deepEqual(JSON.parse(second.stdout), { imported: 0, skipped: 2, overwritten: 0 })
    assert.equal(second.stderr, "")

    const stats = runCli("stats", "--data-dir", dataDir)
    assert.equal(stats.status, 0, stats.stderr)
    assert.equal((JSON.parse(stats.stdout) as { total: number }).total, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("new ids import normally and count as imported", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-import-new-"))
  try {
    const dataDir = join(dir, "data")
    const importFile = join(dir, "new.jsonl")
    const records = [
      importedRecord("mem-new-a", "new a", "new a body"),
      importedRecord("mem-new-b", "new b", "new b body"),
    ]
    writeJsonl(importFile, records)

    const imported = runCli("import", "--data-dir", dataDir, "--in", importFile)
    assert.equal(imported.status, 0, imported.stderr)
    assert.deepEqual(JSON.parse(imported.stdout), { imported: 2, skipped: 0, overwritten: 0 })

    const stats = runCli("stats", "--data-dir", dataDir)
    assert.equal(stats.status, 0, stats.stderr)
    assert.equal((JSON.parse(stats.stdout) as { total: number }).total, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
