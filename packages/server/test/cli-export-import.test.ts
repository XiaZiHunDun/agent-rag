import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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

function remember(dataDir: string, args: readonly string[]): MemoryRecord {
  const result = runCli("remember", "--data-dir", dataDir, ...args)
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout) as MemoryRecord
}

function readJsonl(path: string): MemoryRecord[] {
  const raw = readFileSync(path, "utf8")
  if (raw.length === 0) return []
  return raw
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as MemoryRecord)
}

function seed(dataDir: string): { user: MemoryRecord; project: MemoryRecord } {
  const user = remember(dataDir, [
    "--owner",
    "user-1",
    "--scope",
    "user",
    "--kind",
    "preference",
    "--title",
    "回复风格",
    "--text",
    "先结论，后细节。",
    "--sensitivity",
    "secret",
  ])
  const project = remember(dataDir, [
    "--owner",
    "user-1",
    "--scope",
    "project",
    "--project-id",
    "proj-1",
    "--kind",
    "convention",
    "--title",
    "发布分支",
    "--text",
    "固定使用 release 分支。",
  ])
  return { user, project }
}

interface TimedSeed {
  readonly oldUser: MemoryRecord
  readonly midProject: MemoryRecord
  readonly newUser: MemoryRecord
}

/** Import records with fixed createdAt values so time filters are deterministic. */
function seedTimed(dir: string, dataDir: string): TimedSeed {
  const oldUser = createMemoryRecord({
    id: "mem-old-user",
    scope: "user",
    ownerId: "user-1",
    kind: "note",
    title: "old user",
    text: "old user note",
    source: { kind: "manual", ref: "seed", client: "wfxm" },
    createdAt: "2026-01-01T00:00:00.000Z",
  })
  const midProject = createMemoryRecord({
    id: "mem-mid-project",
    scope: "project",
    ownerId: "user-1",
    projectId: "proj-1",
    kind: "convention",
    title: "mid project",
    text: "mid project note",
    source: { kind: "manual", ref: "seed", client: "dsh-wfxm" },
    createdAt: "2026-02-01T00:00:00.000Z",
  })
  const newUser = createMemoryRecord({
    id: "mem-new-user",
    scope: "user",
    ownerId: "user-1",
    kind: "note",
    title: "new user",
    text: "new user note",
    source: { kind: "manual", ref: "seed", client: "dsh-wfxm" },
    createdAt: "2026-03-01T00:00:00.000Z",
  })

  const seedFile = join(dir, "timed-seed.jsonl")
  writeFileSync(
    seedFile,
    `${[oldUser, midProject, newUser].map((record) => JSON.stringify(record)).join("\n")}\n`,
    "utf8",
  )
  const imported = runCli("import", "--data-dir", dataDir, "--in", seedFile)
  assert.equal(imported.status, 0, imported.stderr)
  return { oldUser, midProject, newUser }
}

function exportIds(dataDir: string, out: string, args: readonly string[]): string[] {
  const result = runCli("export", "--data-dir", dataDir, "--out", out, ...args)
  assert.equal(result.status, 0, result.stderr)
  const payload = JSON.parse(result.stdout) as { exported: number; out: string }
  assert.equal(payload.out, out)
  const ids = readJsonl(out).map((record) => record.id)
  assert.equal(payload.exported, ids.length)
  return ids
}

test("export writes user and project records as one-record-per-line JSONL", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-export-"))
  try {
    const dataDir = join(dir, "data")
    const { user, project } = seed(dataDir)
    const out = join(dir, "memory.jsonl")

    const result = runCli("export", "--data-dir", dataDir, "--out", out)
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), { exported: 2, out })

    const raw = readFileSync(out, "utf8")
    assert.ok(raw.endsWith("\n"), "JSONL file should end with a newline")
    const lines = raw.trimEnd().split("\n")
    assert.equal(lines.length, 2, "each record must occupy exactly one line")

    const records = lines.map((line) => JSON.parse(line) as MemoryRecord)
    assert.deepEqual(
      records.map((record) => record.scope).sort(),
      ["project", "user"],
    )
    assert.equal(records.find((record) => record.id === user.id)?.sensitivity, "secret")
    assert.equal(records.find((record) => record.id === project.id)?.projectId, "proj-1")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("export filters by a single scope, source, since or until condition", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-export-filter-"))
  try {
    const dataDir = join(dir, "data")
    const { oldUser, midProject, newUser } = seedTimed(dir, dataDir)
    const cases = [
      { name: "scope", args: ["--scope", "project"], expected: [midProject.id] },
      { name: "source", args: ["--source", "wfxm"], expected: [oldUser.id] },
      {
        name: "since",
        args: ["--since", "2026-02-01"],
        expected: [midProject.id, newUser.id],
      },
      {
        name: "until",
        args: ["--until", "2026-02-01T00:00:00.000Z"],
        expected: [oldUser.id, midProject.id],
      },
      {
        // --since/--until are inclusive on both ends.
        name: "closed-boundary",
        args: ["--since", "2026-02-01T00:00:00.000Z", "--until", "2026-02-01T00:00:00.000Z"],
        expected: [midProject.id],
      },
    ] as const

    for (const { name, args, expected } of cases) {
      const ids = exportIds(dataDir, join(dir, `${name}.jsonl`), args)
      assert.deepEqual(ids.sort(), [...expected].sort(), `single condition: ${name}`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("export combines scope, source, since and until with AND", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-export-and-"))
  try {
    const dataDir = join(dir, "data")
    const { newUser } = seedTimed(dir, dataDir)
    const out = join(dir, "combined.jsonl")
    const ids = exportIds(dataDir, out, [
      "--scope",
      "user",
      "--source",
      "dsh-wfxm",
      "--since",
      "2026-02-15",
      "--until",
      "2026-03-15",
    ])
    assert.deepEqual(ids, [newUser.id])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("export writes an empty JSONL and exits 0 when filters match nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-export-empty-"))
  try {
    const dataDir = join(dir, "data")
    seedTimed(dir, dataDir)
    const out = join(dir, "empty.jsonl")
    const result = runCli(
      "export",
      "--data-dir",
      dataDir,
      "--out",
      out,
      "--scope",
      "project",
      "--source",
      "wfxm",
    )
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), { exported: 0, out })
    assert.equal(existsSync(out), true)
    assert.equal(readFileSync(out, "utf8"), "")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("export rejects invalid scope, invalid time and since later than until", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-export-invalid-"))
  try {
    const dataDir = join(dir, "data")
    seedTimed(dir, dataDir)
    const cases = [
      { name: "scope", args: ["--scope", "team"], message: /invalid --scope/ },
      { name: "since", args: ["--since", "not-a-date"], message: /invalid --since/ },
      { name: "until", args: ["--until", "not-a-date"], message: /invalid --until/ },
      {
        name: "range",
        args: ["--since", "2026-03-01", "--until", "2026-02-01"],
        message: /--since must not be later than --until/,
      },
    ] as const

    for (const { name, args, message } of cases) {
      const out = join(dir, `${name}.jsonl`)
      const result = runCli("export", "--data-dir", dataDir, "--out", out, ...args)
      assert.notEqual(result.status, 0, `${name} should fail`)
      assert.match(result.stderr, message)
      assert.equal(existsSync(out), false, `${name} must not create the output file`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("import is idempotent by id and round-trips the exact export", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-import-"))
  try {
    const sourceDir = join(dir, "source")
    seed(sourceDir)
    const sourceFile = join(dir, "source.jsonl")
    const exported = runCli("export", "--data-dir", sourceDir, "--out", sourceFile)
    assert.equal(exported.status, 0, exported.stderr)
    const original = readFileSync(sourceFile, "utf8")

    const targetDir = join(dir, "target")
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const imported = runCli("import", "--data-dir", targetDir, "--in", sourceFile)
      assert.equal(imported.status, 0, imported.stderr)
      assert.deepEqual(JSON.parse(imported.stdout), { imported: 2, in: sourceFile })
    }

    const stats = runCli("stats", "--data-dir", targetDir)
    assert.equal(stats.status, 0, stats.stderr)
    assert.equal((JSON.parse(stats.stdout) as { total: number }).total, 2)

    const reExportedFile = join(dir, "target.jsonl")
    const reExported = runCli("export", "--data-dir", targetDir, "--out", reExportedFile)
    assert.equal(reExported.status, 0, reExported.stderr)
    assert.equal(readFileSync(reExportedFile, "utf8"), original)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("invalid JSONL aborts the whole import and reports the line number", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-import-invalid-"))
  try {
    const sourceDir = join(dir, "source")
    seed(sourceDir)
    const sourceFile = join(dir, "source.jsonl")
    const exported = runCli("export", "--data-dir", sourceDir, "--out", sourceFile)
    assert.equal(exported.status, 0, exported.stderr)
    const [validLine] = readFileSync(sourceFile, "utf8").trimEnd().split("\n")

    const malformedFile = join(dir, "malformed.jsonl")
    writeFileSync(malformedFile, `${validLine}\n{not json}\n`, "utf8")
    const malformedDir = join(dir, "malformed-target")
    remember(malformedDir, [
      "--owner",
      "user-1",
      "--kind",
      "note",
      "--title",
      "baseline",
      "--text",
      "keep me",
    ])
    const malformed = runCli("import", "--data-dir", malformedDir, "--in", malformedFile)
    assert.notEqual(malformed.status, 0)
    assert.match(malformed.stderr, /第 2 行: /)

    const invalidRecordFile = join(dir, "invalid-record.jsonl")
    writeFileSync(invalidRecordFile, `${validLine}\n{"id":"broken"}\n`, "utf8")
    const invalidDir = join(dir, "invalid-target")
    remember(invalidDir, [
      "--owner",
      "user-1",
      "--kind",
      "note",
      "--title",
      "baseline",
      "--text",
      "keep me",
    ])
    const invalid = runCli("import", "--data-dir", invalidDir, "--in", invalidRecordFile)
    assert.notEqual(invalid.status, 0)
    assert.match(invalid.stderr, /第 2 行: /)

    for (const dataDir of [malformedDir, invalidDir]) {
      const stats = runCli("stats", "--data-dir", dataDir)
      assert.equal(stats.status, 0, stats.stderr)
      assert.equal((JSON.parse(stats.stdout) as { total: number }).total, 1)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("export refuses to overwrite unless --force is passed", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-force-"))
  try {
    const dataDir = join(dir, "data")
    remember(dataDir, [
      "--owner",
      "user-1",
      "--kind",
      "note",
      "--title",
      "first",
      "--text",
      "first record",
    ])
    const out = join(dir, "memory.jsonl")
    const first = runCli("export", "--data-dir", dataDir, "--out", out)
    assert.equal(first.status, 0, first.stderr)
    const original = readFileSync(out, "utf8")
    assert.equal(original.trimEnd().split("\n").length, 1)

    remember(dataDir, [
      "--owner",
      "user-1",
      "--kind",
      "note",
      "--title",
      "second",
      "--text",
      "second record",
    ])

    const refused = runCli("export", "--data-dir", dataDir, "--out", out)
    assert.notEqual(refused.status, 0)
    assert.match(refused.stderr, /refusing to overwrite existing file/)
    assert.equal(readFileSync(out, "utf8"), original, "existing file must stay untouched")

    const forced = runCli("export", "--data-dir", dataDir, "--out", out, "--force")
    assert.equal(forced.status, 0, forced.stderr)
    assert.equal(readJsonl(out).length, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
