import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import type { MemoryRecord } from "@agent-rag/core"

const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url))

function runCli(...args: readonly string[]) {
  return spawnSync(process.execPath, ["--experimental-strip-types", cliPath, ...args], {
    encoding: "utf8",
  })
}

function baseArgs(dataDir: string): readonly string[] {
  return [
    "remember",
    "--data-dir",
    dataDir,
    "--owner",
    "user-1",
    "--kind",
    "note",
    "--title",
    "field test",
    "--text",
    "field test body",
  ]
}

/** In-memory variant so validation failures never touch the filesystem. */
function invalidBaseArgs(): readonly string[] {
  return [
    "remember",
    "--store",
    "memory",
    "--owner",
    "user-1",
    "--kind",
    "note",
    "--title",
    "field test",
    "--text",
    "field test body",
  ]
}

test("remember persists confidence, validFrom, validTo and facts into export", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-remember-fields-"))
  try {
    const dataDir = join(dir, "data")
    const result = runCli(
      ...baseArgs(dataDir),
      "--confidence",
      "0.42",
      "--valid-from",
      "2026-01-01T00:00:00.000Z",
      "--valid-to",
      "2026-12-31T23:59:59.999Z",
      "--facts",
      '{"source":"manual","priority":2,"active":true,"note":null}',
    )
    assert.equal(result.status, 0, result.stderr)
    const written = JSON.parse(result.stdout) as MemoryRecord
    assert.equal(written.confidence, 0.42)
    assert.equal(written.validFrom, "2026-01-01T00:00:00.000Z")
    assert.equal(written.validTo, "2026-12-31T23:59:59.999Z")
    assert.deepEqual(written.facts, {
      source: "manual",
      priority: 2,
      active: true,
      note: null,
    })

    const out = join(dir, "export.jsonl")
    const exported = runCli("export", "--data-dir", dataDir, "--out", out)
    assert.equal(exported.status, 0, exported.stderr)
    const lines = readFileSync(out, "utf8").trimEnd().split("\n")
    assert.equal(lines.length, 1)
    const record = JSON.parse(lines[0] ?? "") as MemoryRecord
    assert.equal(record.id, written.id)
    assert.equal(record.confidence, 0.42)
    assert.equal(record.validFrom, "2026-01-01T00:00:00.000Z")
    assert.equal(record.validTo, "2026-12-31T23:59:59.999Z")
    assert.deepEqual(record.facts, {
      source: "manual",
      priority: 2,
      active: true,
      note: null,
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("remember rejects confidence outside 0..1", () => {
  for (const value of ["2", "-0.1", "not-a-number", ""]) {
    const result = runCli(...invalidBaseArgs(), `--confidence=${value}`)
    assert.equal(result.status, 1, `--confidence ${JSON.stringify(value)} must exit 1`)
    assert.match(result.stderr, /invalid --confidence/)
  }
})

test("remember rejects --facts that is not an object of primitive values", () => {
  for (const value of ["[]", "null", '"text"', "1", '{"nested":{"x":1}}', '{"list":[1]}']) {
    const result = runCli(...invalidBaseArgs(), "--facts", value)
    assert.equal(result.status, 1, `--facts ${value} must exit 1`)
    assert.match(result.stderr, /invalid --facts/)
  }
})

test("remember rejects validTo earlier than validFrom before writing", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-remember-range-"))
  try {
    const dataDir = join(dir, "data")
    const result = runCli(
      ...baseArgs(dataDir),
      "--valid-from",
      "2026-12-31T23:59:59.999Z",
      "--valid-to",
      "2026-01-01T00:00:00.000Z",
    )
    assert.equal(result.status, 1)
    assert.match(result.stderr, /invalid --valid-to/)

    const stats = runCli("stats", "--data-dir", dataDir)
    assert.equal(stats.status, 0, stats.stderr)
    assert.equal((JSON.parse(stats.stdout) as { total: number }).total, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
