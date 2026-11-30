import assert from "node:assert/strict"
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { JsonProjectRegistry } from "../src/index.ts"

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-rag-registry-"))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function fileMode(path: string): number {
  return statSync(path).mode & 0o777
}

async function withUmask<T>(mask: number, run: () => Promise<T>): Promise<T> {
  const previous = process.umask(mask)
  try {
    return await run()
  } finally {
    process.umask(previous)
  }
}

test("creates the registry file with owner-only permissions", async () => {
  const file = join(dir, "projects.json")
  // A permissive umask must not leak local project paths to other users.
  await withUmask(0, async () => {
    const registry = await JsonProjectRegistry.open(file)
    await registry.resolve({ remoteUrl: "https://github.com/example/repo" })
  })

  assert.equal(fileMode(file), 0o600)
})

test("overwriting an existing 0644 registry leaves it at 0600", async () => {
  const file = join(dir, "projects.json")
  writeFileSync(file, `${JSON.stringify({ version: 1, identities: [] })}\n`)
  chmodSync(file, 0o644)

  await withUmask(0, async () => {
    const registry = await JsonProjectRegistry.open(file)
    await registry.resolve({ remoteUrl: "https://github.com/example/repo" })
  })

  assert.equal(fileMode(file), 0o600)
})

test("persists identities and reuses them after reopen", async () => {
  const file = join(dir, "projects.json")
  const registry = await JsonProjectRegistry.open(file)
  const created = await registry.resolve({
    remoteUrl: "git@github.com:XiaZiHunDun/agent-rag.git",
    localPath: "/home/user/wfxm-clone",
  })

  const reopened = await JsonProjectRegistry.open(file)
  const fromPath = await reopened.resolve({ localPath: "/home/user/wfxm-clone" })
  const fromRemote = await reopened.resolve({
    remoteUrl: "https://github.com/xiazihundun/agent-rag",
    localPath: "/home/user/another-clone",
  })

  assert.equal(fromPath.projectId, created.projectId)
  assert.equal(fromRemote.projectId, created.projectId)
  const snapshot = JSON.parse(readFileSync(file, "utf8")) as { version: number; identities: unknown[] }
  assert.equal(snapshot.version, 1)
  assert.equal(snapshot.identities.length, 1)
})

test("rejects an unsupported registry file", async () => {
  const file = join(dir, "projects.json")
  const { writeFileSync } = await import("node:fs")
  writeFileSync(file, JSON.stringify({ version: 2, identities: [] }))
  await assert.rejects(JsonProjectRegistry.open(file), /version must be 1/)
})

test("two instances merge concurrent registrations without losing aliases", async () => {
  const file = join(dir, "projects.json")
  const first = await JsonProjectRegistry.open(file)
  const second = await JsonProjectRegistry.open(file)

  const [alpha, beta] = await Promise.all([
    first.resolve({ remoteUrl: "git@github.com:acme/alpha.git" }),
    second.resolve({ remoteUrl: "git@github.com:acme/beta.git" }),
  ])
  assert.notEqual(alpha.projectId, beta.projectId)

  const list = await second.list()
  assert.equal(list.length, 2)

  const [left, right] = await Promise.all([
    first.resolve({ remoteUrl: "git@github.com:acme/gamma.git" }),
    second.resolve({ remoteUrl: "https://github.com/acme/gamma" }),
  ])
  assert.equal(left.projectId, right.projectId)
  assert.equal((await first.list()).length, 3)
})
