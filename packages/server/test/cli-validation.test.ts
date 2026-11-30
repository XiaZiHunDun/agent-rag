import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import type { MemoryRecord } from "@agent-rag/core"

const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url))

function runCli(...args: readonly string[]) {
  return spawnSync(process.execPath, ["--experimental-strip-types", cliPath, ...args], {
    encoding: "utf8",
  })
}

test("inject validates --max-chars as an integer >= 200", () => {
  for (const value of ["199", "0", "-1", "1.5", "not-a-number", ""]) {
    const result = runCli(
      "inject",
      "--store",
      "memory",
      "--owner",
      "user-1",
      "--goal",
      "release",
      `--max-chars=${value}`,
    )
    assert.equal(result.status, 1, `--max-chars ${JSON.stringify(value)} must exit 1`)
    assert.match(result.stderr, /invalid --max-chars/)
  }

  const boundary = runCli(
    "inject",
    "--store",
    "memory",
    "--owner",
    "user-1",
    "--goal",
    "release",
    "--max-chars",
    "200",
  )
  assert.equal(boundary.status, 0, boundary.stderr)
  assert.match(boundary.stderr, /entries=0 chars=0/)
})

test("remember rejects invalid --kind and --sensitivity", () => {
  for (const value of ["not-a-kind", "NOTE", ""]) {
    const result = runCli(
      "remember",
      "--store",
      "memory",
      "--owner",
      "user-1",
      `--kind=${value}`,
      "--title",
      "title",
      "--text",
      "text",
    )
    assert.equal(result.status, 1, `--kind ${JSON.stringify(value)} must exit 1`)
    assert.match(result.stderr, /invalid --kind/)
  }

  for (const value of ["top-secret", "Normal", ""]) {
    const result = runCli(
      "remember",
      "--store",
      "memory",
      "--owner",
      "user-1",
      "--kind",
      "note",
      "--title",
      "title",
      "--text",
      "text",
      `--sensitivity=${value}`,
    )
    assert.equal(result.status, 1, `--sensitivity ${JSON.stringify(value)} must exit 1`)
    assert.match(result.stderr, /invalid --sensitivity/)
  }
})

test("remember accepts kind and sensitivity boundary values", () => {
  const result = runCli(
    "remember",
    "--store",
    "memory",
    "--owner",
    "user-1",
    "--kind",
    "note",
    "--title",
    "title",
    "--text",
    "text",
    "--sensitivity",
    "secret",
  )
  assert.equal(result.status, 0, result.stderr)
  const record = JSON.parse(result.stdout) as MemoryRecord
  assert.equal(record.kind, "note")
  assert.equal(record.sensitivity, "secret")
})
