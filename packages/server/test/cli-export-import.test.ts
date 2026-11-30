import assert from "node:assert/strict"
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { createMemoryRecord, type MemoryRecord } from "@agent-rag/core"

const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url))

function runCli(...args: readonly string[]) {
  return runCliInTz("Asia/Shanghai", ...args)
}

function runCliInTz(timeZone: string, ...args: readonly string[]) {
  return spawnSync(process.execPath, ["--experimental-strip-types", cliPath, ...args], {
    encoding: "utf8",
    // Pin the timezone so pure-date local-day semantics are deterministic.
    env: { ...process.env, TZ: timeZone },
  })
}

/** Run the CLI with an explicit umask, independent of the test process's own. */
function runCliWithUmask(umask: string, ...args: readonly string[]) {
  return spawnSync(
    "/bin/sh",
    [
      "-c",
      'umask "$1"; shift; exec "$@"',
      "sh",
      umask,
      process.execPath,
      "--experimental-strip-types",
      cliPath,
      ...args,
    ],
    { encoding: "utf8", env: { ...process.env, TZ: "Asia/Shanghai" } },
  )
}

function fileMode(path: string): number {
  return statSync(path).mode & 0o777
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

interface LocalDaySeed {
  readonly prevDayLast: MemoryRecord
  readonly dayStart: MemoryRecord
  readonly dayNoon: MemoryRecord
  readonly dayEnd: MemoryRecord
  readonly nextStart: MemoryRecord
}

/**
 * Seed records around local 2026-02-01 in Asia/Shanghai (UTC+8).
 * UTC instants are chosen so the local-day boundaries are exact.
 */
function seedLocalDay(dir: string, dataDir: string): LocalDaySeed {
  const make = (id: string, title: string, createdAt: string): MemoryRecord =>
    createMemoryRecord({
      id,
      scope: "user",
      ownerId: "user-1",
      kind: "note",
      title,
      text: `${title} note`,
      source: { kind: "manual", ref: "seed", client: "wfxm" },
      createdAt,
    })
  const prevDayLast = make("mem-local-prev-last", "prev day last", "2026-01-31T15:59:59.999Z")
  const dayStart = make("mem-local-day-start", "day start", "2026-01-31T16:00:00.000Z")
  const dayNoon = make("mem-local-day-noon", "day noon", "2026-02-01T04:00:00.000Z")
  const dayEnd = make("mem-local-day-end", "day end", "2026-02-01T15:59:59.999Z")
  const nextStart = make("mem-local-next-start", "next day start", "2026-02-01T16:00:00.000Z")

  const seedFile = join(dir, "local-day-seed.jsonl")
  writeFileSync(
    seedFile,
    `${[prevDayLast, dayStart, dayNoon, dayEnd, nextStart]
      .map((record) => JSON.stringify(record))
      .join("\n")}\n`,
    "utf8",
  )
  const imported = runCli("import", "--data-dir", dataDir, "--in", seedFile)
  assert.equal(imported.status, 0, imported.stderr)
  return { prevDayLast, dayStart, dayNoon, dayEnd, nextStart }
}

interface InstantSeed {
  readonly id: string
  readonly createdAt: string
}

/** Import records with exact createdAt instants for date/time boundary tests. */
function seedInstants(
  dir: string,
  dataDir: string,
  fileName: string,
  instants: readonly InstantSeed[],
): MemoryRecord[] {
  const records = instants.map(({ id, createdAt }) =>
    createMemoryRecord({
      id,
      scope: "user",
      ownerId: "user-1",
      kind: "note",
      title: id,
      text: `${id} note`,
      source: { kind: "manual", ref: "seed", client: "wfxm" },
      createdAt,
    }),
  )
  const seedFile = join(dir, fileName)
  writeFileSync(
    seedFile,
    `${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
    "utf8",
  )
  const imported = runCli("import", "--data-dir", dataDir, "--in", seedFile)
  assert.equal(imported.status, 0, imported.stderr)
  return records
}

function exportIds(dataDir: string, out: string, args: readonly string[]): string[] {
  return exportIdsInTz("Asia/Shanghai", dataDir, out, args)
}

function exportIdsInTz(
  timeZone: string,
  dataDir: string,
  out: string,
  args: readonly string[],
): string[] {
  const result = runCliInTz(timeZone, "export", "--data-dir", dataDir, "--out", out, ...args)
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

test("export --until <pure date> includes the local day's noon and excludes next midnight", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-export-until-day-"))
  try {
    const dataDir = join(dir, "data")
    const { prevDayLast, dayStart, dayNoon, dayEnd, nextStart } = seedLocalDay(dir, dataDir)
    const ids = exportIds(dataDir, join(dir, "until.jsonl"), ["--until", "2026-02-01"])

    assert.deepEqual(
      ids.sort(),
      [prevDayLast.id, dayStart.id, dayNoon.id, dayEnd.id].sort(),
      "--until 2026-02-01 must include the whole local day and the previous day",
    )
    assert.ok(ids.includes(dayNoon.id), "noon on the same local day must be included")
    assert.ok(!ids.includes(nextStart.id), "next local midnight must be excluded")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("export --since <pure date> includes the whole local day from midnight", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-export-since-day-"))
  try {
    const dataDir = join(dir, "data")
    const { prevDayLast, dayStart, dayNoon, dayEnd, nextStart } = seedLocalDay(dir, dataDir)

    const bounded = exportIds(dataDir, join(dir, "bounded.jsonl"), [
      "--since",
      "2026-02-01",
      "--until",
      "2026-02-01",
    ])
    assert.deepEqual(
      bounded.sort(),
      [dayStart.id, dayNoon.id, dayEnd.id].sort(),
      "a pure-date range must cover local 00:00:00.000 through 23:59:59.999",
    )
    assert.ok(!bounded.includes(prevDayLast.id), "previous local day must be excluded")

    const sinceOnly = exportIds(dataDir, join(dir, "since.jsonl"), ["--since", "2026-02-01"])
    assert.deepEqual(
      sinceOnly.sort(),
      [dayStart.id, dayNoon.id, dayEnd.id, nextStart.id].sort(),
      "--since 2026-02-01 must start at local midnight, not UTC midnight",
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("export rejects invalid calendar dates in pure-date form", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-export-bad-date-"))
  try {
    const dataDir = join(dir, "data")
    seedLocalDay(dir, dataDir)
    const cases = ["2026-02-30", "2026-13-01", "2026-00-10", "2026-01-00", "2026-04-31", "2025-02-29"]

    for (const value of cases) {
      for (const flag of ["--since", "--until"] as const) {
        const out = join(dir, `${value}-${flag.slice(2)}.jsonl`)
        const result = runCli("export", "--data-dir", dataDir, "--out", out, flag, value)
        assert.notEqual(result.status, 0, `${flag} ${value} should fail`)
        assert.match(result.stderr, new RegExp(`invalid ${flag}`))
        assert.match(result.stderr, /not a valid calendar date/)
        assert.equal(existsSync(out), false, `${flag} ${value} must not create the output file`)
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("export validates the calendar date before parsing date-time values", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-export-bad-datetime-"))
  try {
    const dataDir = join(dir, "data")
    const { newUser } = seedTimed(dir, dataDir)
    const invalidValues = [
      "2026-02-30T00:00:00Z",
      "2026-02-29T12:00:00+08:00",
      "2026-04-31T00:00:00Z",
      // Lower-case t must reach the same calendar validation.
      "2026-02-30t00:00:00Z",
      "2026-04-31t12:00:00+08:00",
      // Single-digit month/day prefixes must be validated too.
      "2026-2-30T00:00:00Z",
      "2026-2-30t00:00:00Z",
      "2026-4-31t00:00:00Z",
    ]

    for (const value of invalidValues) {
      for (const flag of ["--since", "--until"] as const) {
        const out = join(dir, `${value.replaceAll(/[:+]/g, "-")}-${flag.slice(2)}.jsonl`)
        const result = runCli("export", "--data-dir", dataDir, "--out", out, flag, value)
        assert.equal(result.status, 1, `${flag} ${value} should exit 1`)
        assert.ok(
          result.stderr.includes(`invalid ${flag}: ${value} (not a valid calendar date)`),
          result.stderr,
        )
        assert.equal(existsSync(out), false, `${flag} ${value} must not create the output file`)
      }
    }

    const out = join(dir, "valid.jsonl")
    const valid = runCli(
      "export",
      "--data-dir",
      dataDir,
      "--out",
      out,
      "--since",
      "2026-02-28T23:00:00+08:00",
    )
    assert.equal(valid.status, 0, valid.stderr)
    assert.deepEqual(
      readJsonl(out).map((record) => record.id),
      [newUser.id],
      "a valid date-time value must still be parsed and exported normally",
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("export accepts single-digit pure dates with the same whole-day bounds", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-export-single-digit-"))
  try {
    const dataDir = join(dir, "data")
    const { prevDayLast, dayStart, dayNoon, dayEnd, nextStart } = seedLocalDay(dir, dataDir)
    const args = ["--since", "2026-2-1", "--until", "2026-2-1", "--timezone", "Asia/Shanghai"]
    const ids = exportIds(dataDir, join(dir, "single-digit.jsonl"), args)

    assert.deepEqual(
      ids.sort(),
      [dayStart.id, dayNoon.id, dayEnd.id].sort(),
      "2026-2-1 must cover the whole day in the requested time zone",
    )
    assert.ok(!ids.includes(prevDayLast.id), "previous local day must be excluded")
    assert.ok(!ids.includes(nextStart.id), "next local day must be excluded")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("export --timezone changes pure-date boundaries independently of process TZ", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-export-timezone-"))
  try {
    const dataDir = join(dir, "data")
    const { prevDayLast, dayStart, dayNoon, dayEnd, nextStart } = seedLocalDay(dir, dataDir)
    const range = ["--since", "2026-02-01", "--until", "2026-02-01"]

    // The explicit zone wins regardless of the CLI process's own TZ.
    const shanghaiFromUtc = exportIdsInTz("UTC", dataDir, join(dir, "shanghai-utc.jsonl"), [
      ...range,
      "--timezone",
      "Asia/Shanghai",
    ])
    const shanghaiFromNewYork = exportIdsInTz(
      "America/New_York",
      dataDir,
      join(dir, "shanghai-new-york.jsonl"),
      [...range, "--timezone", "Asia/Shanghai"],
    )
    assert.deepEqual(
      shanghaiFromUtc.sort(),
      [dayStart.id, dayNoon.id, dayEnd.id].sort(),
      "Asia/Shanghai must start at 2026-01-31T16:00:00.000Z",
    )
    assert.deepEqual(
      shanghaiFromNewYork.sort(),
      shanghaiFromUtc,
      "process TZ must not affect an explicit --timezone",
    )

    const utc = exportIdsInTz("Asia/Shanghai", dataDir, join(dir, "utc.jsonl"), [
      ...range,
      "--timezone",
      "UTC",
    ])
    assert.deepEqual(
      utc.sort(),
      [dayNoon.id, dayEnd.id, nextStart.id].sort(),
      "UTC must start at 2026-02-01T00:00:00.000Z",
    )
    assert.notDeepEqual(
      utc,
      shanghaiFromUtc,
      "UTC and Asia/Shanghai must produce different day boundaries",
    )
    assert.ok(!utc.includes(prevDayLast.id))
    assert.ok(!utc.includes(dayStart.id))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("export rejects an invalid --timezone without writing the output file", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-export-bad-timezone-"))
  try {
    const dataDir = join(dir, "data")
    seedLocalDay(dir, dataDir)

    for (const value of ["Mars/Olympus", "Not/AZone", ""]) {
      const out = join(dir, `bad-${value.replaceAll("/", "-") || "empty"}.jsonl`)
      const result = runCli(
        "export",
        "--data-dir",
        dataDir,
        "--out",
        out,
        "--since",
        "2026-02-01",
        "--timezone",
        value,
      )
      assert.equal(result.status, 1, `--timezone ${value || "<empty>"} should exit 1`)
      assert.match(result.stderr, /invalid --timezone/)
      assert.match(result.stderr, /expected an IANA time zone/)
      assert.equal(existsSync(out), false, "an invalid time zone must not create the file")
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("export interprets offset-less date-times in --timezone", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-export-datetime-zone-"))
  try {
    const dataDir = join(dir, "data")
    seedInstants(dir, dataDir, "datetime-seed.jsonl", [
      { id: "mem-dt-before", createdAt: "2026-02-03T03:59:59.999Z" },
      { id: "mem-dt-shanghai-start", createdAt: "2026-02-03T04:00:00.000Z" },
      { id: "mem-dt-utc-start", createdAt: "2026-02-03T12:00:00.000Z" },
      { id: "mem-dt-after", createdAt: "2026-02-03T12:00:00.001Z" },
    ])
    const since = "2026-2-3T12:00:00"

    const shanghai = exportIdsInTz("UTC", dataDir, join(dir, "shanghai.jsonl"), [
      "--since",
      since,
      "--timezone",
      "Asia/Shanghai",
    ])
    assert.deepEqual(
      shanghai.sort(),
      ["mem-dt-shanghai-start", "mem-dt-utc-start", "mem-dt-after"].sort(),
      "an offset-less time must be read in the explicit --timezone",
    )

    const utc = exportIdsInTz("Asia/Shanghai", dataDir, join(dir, "utc.jsonl"), [
      "--since",
      since,
      "--timezone",
      "UTC",
    ])
    assert.deepEqual(
      utc.sort(),
      ["mem-dt-utc-start", "mem-dt-after"].sort(),
      "the same value in UTC must exclude the earlier Shanghai instant",
    )

    const processLocal = exportIdsInTz("Asia/Shanghai", dataDir, join(dir, "local.jsonl"), [
      "--since",
      since,
    ])
    assert.deepEqual(
      processLocal.sort(),
      shanghai,
      "without --timezone an offset-less time must use the process local zone",
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("export parses ISO date-times with an explicit offset and single-digit parts", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-export-offset-"))
  try {
    const dataDir = join(dir, "data")
    seedInstants(dir, dataDir, "offset-seed.jsonl", [
      { id: "mem-offset-before", createdAt: "2026-02-03T03:59:59.999Z" },
      { id: "mem-offset-exact", createdAt: "2026-02-03T04:00:00.000Z" },
      { id: "mem-offset-after", createdAt: "2026-02-03T04:00:00.001Z" },
    ])
    const value = "2026-2-3T12:00:00+08:00"

    const since = exportIdsInTz("UTC", dataDir, join(dir, "since.jsonl"), ["--since", value])
    assert.deepEqual(
      since.sort(),
      ["mem-offset-exact", "mem-offset-after"].sort(),
      "+08:00 must be subtracted from the wall clock to get the UTC instant",
    )

    const until = exportIdsInTz("UTC", dataDir, join(dir, "until.jsonl"), ["--until", value])
    assert.deepEqual(
      until.sort(),
      ["mem-offset-before", "mem-offset-exact"].sort(),
      "the explicit offset must also define the inclusive upper bound",
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("export treats extended ISO forms the same as their canonical spelling", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-export-iso-variants-"))
  try {
    const dataDir = join(dir, "data")
    const cases = [
      {
        name: "compact-offset",
        variant: "2026-02-03T12:00:00+0800",
        canonical: "2026-02-03T04:00:00.000Z",
      },
      {
        name: "lowercase-z",
        variant: "2026-02-03T12:00:00z",
        canonical: "2026-02-03T12:00:00.000Z",
      },
      {
        name: "short-fraction",
        variant: "2026-02-03T12:00:00.5Z",
        canonical: "2026-02-03T12:00:00.500Z",
      },
      {
        name: "long-fraction",
        variant: "2026-02-03T12:00:00.1234Z",
        canonical: "2026-02-03T12:00:00.123Z",
      },
      {
        name: "end-of-day",
        variant: "2026-02-03T24:00:00Z",
        canonical: "2026-02-04T00:00:00.000Z",
      },
    ] as const

    // A record 1ms before/after each canonical instant makes the inclusive
    // bounds sensitive to a one-millisecond parsing difference.
    const records = cases.flatMap(({ name, canonical }) => {
      const instant = Date.parse(canonical)
      return [
        { id: `mem-${name}-before`, createdAt: new Date(instant - 1).toISOString() },
        { id: `mem-${name}-exact`, createdAt: new Date(instant).toISOString() },
        { id: `mem-${name}-after`, createdAt: new Date(instant + 1).toISOString() },
      ]
    })
    seedInstants(dir, dataDir, "iso-variants-seed.jsonl", records)

    for (const { name, variant, canonical } of cases) {
      const sinceVariant = exportIdsInTz("UTC", dataDir, join(dir, `${name}-since-variant.jsonl`), [
        "--since",
        variant,
      ])
      const sinceCanonical = exportIdsInTz(
        "UTC",
        dataDir,
        join(dir, `${name}-since-canonical.jsonl`),
        ["--since", canonical],
      )
      assert.deepEqual(
        sinceVariant.sort(),
        sinceCanonical.sort(),
        `${variant} --since must match ${canonical}`,
      )
      assert.ok(sinceVariant.includes(`mem-${name}-exact`), `${variant} must include its instant`)
      assert.ok(sinceVariant.includes(`mem-${name}-after`), `${variant} must include after`)
      assert.ok(!sinceVariant.includes(`mem-${name}-before`), `${variant} must exclude before`)

      const untilVariant = exportIdsInTz("UTC", dataDir, join(dir, `${name}-until-variant.jsonl`), [
        "--until",
        variant,
      ])
      const untilCanonical = exportIdsInTz(
        "UTC",
        dataDir,
        join(dir, `${name}-until-canonical.jsonl`),
        ["--until", canonical],
      )
      assert.deepEqual(
        untilVariant.sort(),
        untilCanonical.sort(),
        `${variant} --until must match ${canonical}`,
      )
      assert.ok(untilVariant.includes(`mem-${name}-exact`), `${variant} must include its instant`)
      assert.ok(untilVariant.includes(`mem-${name}-before`), `${variant} must include before`)
      assert.ok(!untilVariant.includes(`mem-${name}-after`), `${variant} must exclude after`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("export rejects invalid ISO times and time offsets", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-export-bad-datetime-"))
  try {
    const dataDir = join(dir, "data")
    seedInstants(dir, dataDir, "bad-datetime-seed.jsonl", [
      { id: "mem-bad-datetime", createdAt: "2026-02-03T04:00:00.000Z" },
    ])

    const invalidTimes = [
      "2026-02-03T25:00:00Z",
      "2026-02-03T24:00:01Z",
      "2026-02-03T24:01:00Z",
      "2026-02-03T24:00:00.001Z",
      "2026-02-03T12:60:00Z",
      "2026-02-03T12:00:60Z",
      "2026-02-03 12",
    ]
    for (const [index, value] of invalidTimes.entries()) {
      for (const flag of ["--since", "--until"] as const) {
        const out = join(dir, `bad-time-${index}-${flag.slice(2)}.jsonl`)
        const result = runCli("export", "--data-dir", dataDir, "--out", out, flag, value)
        assert.equal(result.status, 1, `${flag} ${value} should exit 1`)
        assert.ok(
          result.stderr.includes(`invalid ${flag}: ${value} (not a valid time)`),
          result.stderr,
        )
        assert.equal(existsSync(out), false, `${flag} ${value} must not create the file`)
      }
    }

    const invalidOffsets = [
      "2026-02-03T12:00:00+24:00",
      "2026-02-03T12:00:00+25:00",
      "2026-02-03T12:00:00+08:60",
      "2026-02-03T12:00:00+8:00",
      "2026-02-03T12:00:00+08",
      "2026-02-03T12:00:00+08000",
    ]
    for (const [index, value] of invalidOffsets.entries()) {
      for (const flag of ["--since", "--until"] as const) {
        const out = join(dir, `bad-offset-${index}-${flag.slice(2)}.jsonl`)
        const result = runCli("export", "--data-dir", dataDir, "--out", out, flag, value)
        assert.equal(result.status, 1, `${flag} ${value} should exit 1`)
        assert.ok(
          result.stderr.includes(`invalid ${flag}: ${value} (not a valid time offset)`),
          result.stderr,
        )
        assert.equal(existsSync(out), false, `${flag} ${value} must not create the file`)
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("export covers the whole America/Santiago spring-forward day", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-export-santiago-dst-"))
  try {
    const dataDir = join(dir, "data")
    seedInstants(dir, dataDir, "santiago-seed.jsonl", [
      // 2026-09-05 23:59:59.999 local (UTC-04).
      { id: "mem-santiago-prev", createdAt: "2026-09-06T03:59:59.999Z" },
      // 2026-09-06 has no local midnight: clocks jump 00:00 -> 01:00 (UTC-03).
      { id: "mem-santiago-first", createdAt: "2026-09-06T04:00:00.000Z" },
      { id: "mem-santiago-noon", createdAt: "2026-09-06T15:00:00.000Z" },
      { id: "mem-santiago-last", createdAt: "2026-09-07T02:59:59.999Z" },
      // 2026-09-07 00:00 local (UTC-03), the first instant after the day.
      { id: "mem-santiago-next", createdAt: "2026-09-07T03:00:00.000Z" },
    ])

    const ids = exportIdsInTz("UTC", dataDir, join(dir, "santiago.jsonl"), [
      "--since",
      "2026-9-6",
      "--until",
      "2026-9-6",
      "--timezone",
      "America/Santiago",
    ])
    assert.deepEqual(
      ids.sort(),
      ["mem-santiago-first", "mem-santiago-noon", "mem-santiago-last"].sort(),
      "the missing midnight must not drop records and next midnight must be excluded",
    )
    assert.ok(!ids.includes("mem-santiago-prev"), "previous local day must be excluded")
    assert.ok(!ids.includes("mem-santiago-next"), "next local day must be excluded")

    const gapSince = exportIdsInTz("UTC", dataDir, join(dir, "santiago-gap.jsonl"), [
      "--since",
      "2026-9-6T00:00:00",
      "--timezone",
      "America/Santiago",
    ])
    assert.deepEqual(
      gapSince.sort(),
      ["mem-santiago-first", "mem-santiago-noon", "mem-santiago-last", "mem-santiago-next"].sort(),
      "an offset-less time in the missing-midnight gap must resolve to the first real instant",
    )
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
    const first = runCli("import", "--data-dir", targetDir, "--in", sourceFile)
    assert.equal(first.status, 0, first.stderr)
    assert.deepEqual(JSON.parse(first.stdout), { imported: 2, skipped: 0, overwritten: 0 })

    // Same ids and checksums: a duplicate import is skipped rather than a conflict.
    const second = runCli("import", "--data-dir", targetDir, "--in", sourceFile)
    assert.equal(second.status, 0, second.stderr)
    assert.deepEqual(JSON.parse(second.stdout), { imported: 0, skipped: 2, overwritten: 0 })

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

test("export creates the JSONL with mode 0600 under umask 022", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-export-mode-"))
  try {
    const dataDir = join(dir, "data")
    const { user } = seed(dataDir)
    const out = join(dir, "memory.jsonl")

    const result = runCliWithUmask("022", "export", "--data-dir", dataDir, "--out", out)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(fileMode(out), 0o600)

    // Tight permissions must not change the backup contents: secret is kept.
    assert.equal(
      readJsonl(out).find((record) => record.id === user.id)?.sensitivity,
      "secret",
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("export --force overwrites an existing wider-mode file and tightens it to 0600", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-rag-cli-export-force-mode-"))
  try {
    const dataDir = join(dir, "data")
    seed(dataDir)
    const out = join(dir, "memory.jsonl")
    writeFileSync(out, "stale\n", "utf8")
    chmodSync(out, 0o644)
    assert.equal(fileMode(out), 0o644, "precondition: existing file is group/world readable")

    const result = runCliWithUmask(
      "022",
      "export",
      "--data-dir",
      dataDir,
      "--out",
      out,
      "--force",
    )
    assert.equal(result.status, 0, result.stderr)
    assert.equal(fileMode(out), 0o600)
    assert.equal(readJsonl(out).length, 2, "--force must replace the stale content")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

