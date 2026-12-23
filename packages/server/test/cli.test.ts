import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url))

function runCli(...args: readonly string[]) {
  return spawnSync(process.execPath, ["--experimental-strip-types", cliPath, ...args], {
    encoding: "utf8",
  })
}

test("version subcommand prints the package version", () => {
  const result = runCli("version")
  assert.equal(result.status, 0)
  assert.match(result.stdout, /\b0\.1\.0\b/)
})

test("--version prints the package version", () => {
  const result = runCli("--version")
  assert.equal(result.status, 0)
  assert.match(result.stdout, /\b0\.1\.0\b/)
})

test("version --json prints name and version as JSON", () => {
  const result = runCli("version", "--json")
  assert.equal(result.status, 0)
  assert.deepEqual(JSON.parse(result.stdout), { name: "agent-rag", version: "0.1.0" })
})

test("unknown command exits non-zero", () => {
  const result = runCli("definitely-not-a-command")
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /unknown command/)
})

test("stats rejects export-only time options as unknown", () => {
  for (const [flag, value] of [
    ["--since", "2026-01-01"],
    ["--until", "2026-01-01"],
    ["--timezone", "UTC"],
  ] as const) {
    const result = runCli("stats", flag, value)
    assert.equal(result.status, 1, `${flag} must exit 1`)
    assert.match(result.stderr, /Unknown option/)
    assert.match(result.stderr, new RegExp(flag))
  }
})

test("recall rejects export-only time options as unknown", () => {
  const result = runCli("recall", "--since", "2026-01-01")
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Unknown option/)
  assert.match(result.stderr, /--since/)
})

test("stats includes byKind only when --by-kind is passed", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-stats-"))
  try {
    const dataDir = join(dir, "data")
    const seeds = [
      ["note", "A", "alpha"],
      ["note", "B", "beta"],
      ["decision", "C", "gamma"],
    ] as const
    for (const [kind, title, text] of seeds) {
      const result = runCli(
        "remember",
        "--data-dir",
        dataDir,
        "--owner",
        "user-1",
        "--kind",
        kind,
        "--title",
        title,
        "--text",
        text,
      )
      assert.equal(result.status, 0, result.stderr)
    }

    const plain = runCli("stats", "--data-dir", dataDir)
    assert.equal(plain.status, 0, plain.stderr)
    const plainStats = JSON.parse(plain.stdout) as {
      total: number
      byScope: Record<string, number>
      byKind?: unknown
    }
    assert.equal(plainStats.total, 3)
    assert.equal(plainStats.byKind, undefined)
    assert.ok(Object.keys(plainStats.byScope).length > 0)

    const detailed = runCli("stats", "--data-dir", dataDir, "--by-kind")
    assert.equal(detailed.status, 0, detailed.stderr)
    const detailedStats = JSON.parse(detailed.stdout) as {
      total: number
      byKind?: Record<string, number>
    }
    assert.equal(detailedStats.total, 3)
    assert.deepEqual(detailedStats.byKind, { note: 2, decision: 1 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("resolve --path reuses the project identity of its git remote", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-resolve-"))
  try {
    const repo = join(dir, "repo")
    mkdirSync(join(repo, ".git"), { recursive: true })
    writeFileSync(
      join(repo, ".git", "config"),
      `[remote "origin"]\n\turl = git@github.com:owner/repo.git\n`,
    )
    const dataDir = join(dir, "data")
    const byPath = runCli("resolve", "--path", repo, "--data-dir", dataDir)
    const byRemote = runCli(
      "resolve",
      "--remote-url",
      "https://github.com/owner/repo",
      "--data-dir",
      dataDir,
    )

    assert.equal(byPath.status, 0)
    assert.equal(byRemote.status, 0)
    const pathIdentity = JSON.parse(byPath.stdout) as { projectId: string; key: string }
    const remoteIdentity = JSON.parse(byRemote.stdout) as { projectId: string }
    assert.equal(pathIdentity.key, "git:github.com/owner/repo")
    assert.equal(pathIdentity.projectId, remoteIdentity.projectId)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("resolve honors --project-root for local .git discovery", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-root-"))
  try {
    const repo = join(dir, "repo")
    mkdirSync(join(repo, ".git"), { recursive: true })
    writeFileSync(
      join(repo, ".git", "config"),
      '[remote "origin"]\n\turl = git@github.com:acme/rooted.git\n',
    )

    const unrestricted = runCli("resolve", "--data-dir", join(dir, "data-1"), "--path", repo)
    assert.equal(unrestricted.status, 0)
    assert.equal(
      (JSON.parse(unrestricted.stdout) as { remoteUrl?: string }).remoteUrl,
      "git@github.com:acme/rooted.git",
    )

    const emptyRoot = join(dir, "empty-root")
    mkdirSync(emptyRoot)
    const restricted = runCli(
      "resolve",
      "--data-dir",
      join(dir, "data-2"),
      "--path",
      repo,
      "--project-root",
      emptyRoot,
    )
    assert.equal(restricted.status, 0)
    assert.equal(
      (JSON.parse(restricted.stdout) as { remoteUrl?: string }).remoteUrl,
      undefined,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("remember supports --supersedes and rejects cross-scope ids", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-supersedes-"))
  try {
    const dataDir = join(dir, "data")
    const remember = (...args: readonly string[]) =>
      runCli("remember", "--data-dir", dataDir, ...args)
    const recall = (...args: readonly string[]) =>
      runCli("recall", "--data-dir", dataDir, ...args)

    const previous = remember(
      "--owner", "user-1",
      "--kind", "convention",
      "--title", "旧约定",
      "--text", "旧值",
    )
    assert.equal(previous.status, 0)
    const previousId = (JSON.parse(previous.stdout) as { id: string }).id

    const replacement = remember(
      "--owner", "user-1",
      "--kind", "convention",
      "--title", "新约定",
      "--text", "新值",
      "--supersedes", previousId,
    )
    assert.equal(replacement.status, 0)

    const hits = JSON.parse(
      recall("--owner", "user-1", "--include-expired", "--text", "约定").stdout,
    ) as { record: { title: string; validTo?: string } }[]
    assert.equal(hits.length, 2)
    assert.ok(hits.some((hit) => hit.record.title === "旧约定" && hit.record.validTo !== undefined))
    assert.ok(hits.some((hit) => hit.record.title === "新约定" && hit.record.validTo === undefined))

    const foreign = remember(
      "--owner", "user-2",
      "--kind", "note",
      "--title", "别人的记录",
      "--text", "不应被跨 scope 取代",
    )
    assert.equal(foreign.status, 0)
    const foreignId = (JSON.parse(foreign.stdout) as { id: string }).id

    const cross = remember(
      "--owner", "user-1",
      "--kind", "note",
      "--title", "不应落库",
      "--text", "跨 scope 应失败",
      "--supersedes", foreignId,
    )
    assert.equal(cross.status, 1)
    assert.match(cross.stderr, /outside scope/)

    const after = JSON.parse(recall("--owner", "user-1", "--text", "不应落库").stdout) as unknown[]
    assert.equal(after.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("CLI can use the experimental sqlite store", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-sqlite-"))
  try {
    const dataDir = join(dir, "data")
    const remember = runCli(
      "remember", "--store", "sqlite", "--data-dir", dataDir,
      "--owner", "user-1", "--kind", "note",
      "--title", "SQLite 原型", "--text", "SQLite FTS5 可以检索这段文字。",
    )
    assert.equal(remember.status, 0)
    assert.equal(existsSync(join(dataDir, "memory.sqlite")), true)

    const recall = runCli(
      "recall", "--store", "sqlite", "--data-dir", dataDir,
      "--owner", "user-1", "--text", "检索",
    )
    assert.equal(recall.status, 0)
    const hits = JSON.parse(recall.stdout) as { record: { title: string } }[]
    assert.equal(hits.length, 1)
    assert.equal(hits[0]?.record.title, "SQLite 原型")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("migrate copies the JSON snapshot into SQLite and refuses unsafe targets", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-migrate-"))
  try {
    const dataDir = join(dir, "data")
    const remember = (...args: readonly string[]) =>
      runCli("remember", "--data-dir", dataDir, ...args)

    assert.equal(
      remember(
        "--owner", "user-1", "--scope", "user", "--kind", "preference",
        "--title", "迁移用户偏好", "--text", "偏好中文回复",
        "--tag", "pref", "--facts", '{"level":"high"}',
      ).status,
      0,
    )
    assert.equal(
      remember(
        "--owner", "user-1", "--project-id", "proj-migrate", "--kind", "decision",
        "--title", "迁移决策", "--text", "使用 SQLite FTS5",
        "--tag", "deploy", "--sensitivity", "secret",
        "--valid-from", "2020-01-01T00:00:00Z", "--valid-to", "2021-01-01T00:00:00Z",
      ).status,
      0,
    )

    const dryRun = runCli("migrate", "--data-dir", dataDir, "--to", "sqlite", "--dry-run")
    assert.equal(dryRun.status, 0)
    const preview = JSON.parse(dryRun.stdout) as {
      sourceRecords: number
      migrated: number
      dryRun: boolean
    }
    assert.equal(preview.sourceRecords, 2)
    assert.equal(preview.migrated, 0)
    assert.equal(preview.dryRun, true)
    assert.equal(existsSync(join(dataDir, "memory.sqlite")), false)

    const migrated = runCli("migrate", "--data-dir", dataDir, "--to", "sqlite")
    assert.equal(migrated.status, 0)
    const result = JSON.parse(migrated.stdout) as {
      sourceRecords: number
      existingRecords: number
      migrated: number
      verified: number
      dryRun: boolean
    }
    assert.equal(result.sourceRecords, 2)
    assert.equal(result.existingRecords, 0)
    assert.equal(result.migrated, 2)
    assert.equal(result.verified, 2)
    assert.equal(result.dryRun, false)
    assert.equal(existsSync(join(dataDir, "memory.sqlite")), true)

    const stats = JSON.parse(
      runCli("stats", "--store", "sqlite", "--data-dir", dataDir).stdout,
    ) as { total: number }
    assert.equal(stats.total, 2)

    const recalled = JSON.parse(
      runCli(
        "recall", "--store", "sqlite", "--data-dir", dataDir,
        "--owner", "user-1", "--project-id", "proj-migrate",
        "--include-expired", "--include-sensitive", "--text", "SQLite",
      ).stdout,
    ) as { record: { title: string; sensitivity: string } }[]
    assert.equal(recalled.length, 1)
    assert.equal(recalled[0]?.record.title, "迁移决策")
    assert.equal(recalled[0]?.record.sensitivity, "secret")

    const refused = runCli("migrate", "--data-dir", dataDir, "--to", "sqlite")
    assert.equal(refused.status, 1)
    assert.match(refused.stderr, /already has 2 records/)

    const forced = runCli("migrate", "--data-dir", dataDir, "--to", "sqlite", "--force")
    assert.equal(forced.status, 0)
    const merged = JSON.parse(forced.stdout) as { existingRecords: number; verified: number }
    assert.equal(merged.existingRecords, 2)
    assert.equal(merged.verified, 2)

    const unsupported = runCli("migrate", "--data-dir", dataDir, "--to", "postgres")
    assert.equal(unsupported.status, 1)
    assert.match(unsupported.stderr, /unsupported migration target/)

    const emptyDir = join(dir, "empty")
    const missing = runCli("migrate", "--data-dir", emptyDir)
    assert.equal(missing.status, 1)
    assert.match(missing.stderr, /JSON snapshot not found/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("CLI --conflict-strategy forwards strategy to store and rejects unknown values", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-conflict-"))
  try {
    const bad = runCli(
      "stats",
      "--data-dir", dir,
      "--conflict-strategy", "unknown",
    )
    assert.equal(bad.status, 1)
    assert.match(bad.stderr, /unknown conflict strategy/)

    const first = runCli(
      "remember",
      "--data-dir", dir,
      "--owner", "user-1",
      "--kind", "preference",
      "--title", "城市-低置信",
      "--text", "居住城市偏好",
      "--facts", JSON.stringify({ city: "北京" }),
      "--confidence", "0.2",
      "--conflict-strategy", "prefer-confidence",
    )
    assert.equal(first.status, 0)

    const second = runCli(
      "remember",
      "--data-dir", dir,
      "--owner", "user-1",
      "--kind", "preference",
      "--title", "城市-高置信",
      "--text", "居住城市偏好",
      "--facts", JSON.stringify({ city: "上海" }),
      "--confidence", "0.95",
      "--conflict-strategy", "prefer-confidence",
    )
    assert.equal(second.status, 0)

    const hits = JSON.parse(
      runCli("recall", "--data-dir", dir, "--owner", "user-1", "--text", "城市").stdout,
    ) as Array<{ record: { title: string; facts?: { city?: string } } }>
    assert.equal(hits.length, 1)
    assert.equal(hits[0]?.record.title, "城市-高置信")
    assert.equal(hits[0]?.record.facts?.city, "上海")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

