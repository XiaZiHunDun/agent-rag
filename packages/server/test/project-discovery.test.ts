import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { InMemoryProjectRegistry } from "@agent-rag/core"
import { InMemoryTextStore } from "@agent-rag/store-text"
import { discoverGitRemote, enrichProjectLocator } from "../src/project-discovery.ts"
import { AgentRagService } from "../src/service.ts"

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-rag-git-"))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function makeRepo(path: string, remote: string): void {
  mkdirSync(join(path, ".git"), { recursive: true })
  writeFileSync(
    join(path, ".git", "config"),
    `[core]\n\trepositoryformatversion = 0\n[remote "upstream"]\n\turl = ${remote}\n[remote "origin"]\n\turl = ${remote}\n`,
  )
}

test("reads the origin remote from a local repository", async () => {
  const repo = join(dir, "clone")
  makeRepo(repo, "git@github.com:XiaZiHunDun/agent-rag.git")
  assert.equal(await discoverGitRemote(repo), "git@github.com:XiaZiHunDun/agent-rag.git")
  assert.equal(await discoverGitRemote(join(dir, "missing")), undefined)
})

test("resolves a path-only locator to the same project as its remote", async () => {
  const repo = join(dir, "clone")
  makeRepo(repo, "git@github.com:XiaZiHunDun/agent-rag.git")

  const service = makeService([dir])
  const byPath = await service.resolveProject({ localPath: repo })
  const byRemote = await service.resolveProject({
    remoteUrl: "https://github.com/xiazihundun/agent-rag",
  })
  assert.equal(byPath.projectId, byRemote.projectId)
  assert.ok(byPath.aliases.some((alias) => alias.startsWith("git:")))
})

test("enrichment leaves explicit remotes and non-repositories untouched", async () => {
  const explicit = { remoteUrl: "git@github.com:o/r.git", localPath: dir }
  assert.equal(await enrichProjectLocator(explicit), explicit)

  const plain = { localPath: dir }
  const enriched = await enrichProjectLocator(plain)
  assert.equal(enriched.remoteUrl, undefined)
})

function makeService(projectRoots?: readonly string[]): AgentRagService {
  return new AgentRagService({
    store: new InMemoryTextStore(),
    registry: new InMemoryProjectRegistry(),
    defaultOwnerId: "user-1",
    ...(projectRoots === undefined ? {} : { projectRoots }),
  })
}

test("discovers repositories inside configured project roots", async () => {
  const root = join(dir, "roots")
  const repo = join(root, "clone")
  mkdirSync(root, { recursive: true })
  makeRepo(repo, "git@github.com:XiaZiHunDun/agent-rag.git")

  assert.equal(
    await discoverGitRemote(repo, [root]),
    "git@github.com:XiaZiHunDun/agent-rag.git",
  )
  const byPath = await makeService([root]).resolveProject({ localPath: repo })
  assert.equal(byPath.remoteUrl, "git@github.com:XiaZiHunDun/agent-rag.git")
  assert.ok(byPath.aliases.some((alias) => alias === "git:github.com/xiazihundun/agent-rag"))
})

test("treats repositories outside configured project roots as non-repositories", async () => {
  const root = join(dir, "roots")
  const outside = join(dir, "outside")
  const prefixSibling = join(dir, "roots-other")
  mkdirSync(root, { recursive: true })
  makeRepo(outside, "git@github.com:XiaZiHunDun/agent-rag.git")
  makeRepo(prefixSibling, "git@github.com:XiaZiHunDun/agent-rag.git")

  assert.equal(await discoverGitRemote(outside, [root]), undefined)
  assert.equal(await discoverGitRemote(prefixSibling, [root]), undefined)

  const service = makeService([root])
  const byPath = await service.resolveProject({ localPath: outside })
  assert.equal(byPath.remoteUrl, undefined)
  assert.ok(byPath.aliases.every((alias) => !alias.startsWith("git:")))

  // Identity still resolves through the path alias instead of failing.
  assert.equal(
    byPath.projectId,
    (await service.registry.resolve({ localPath: outside })).projectId,
  )
})

test("treats a .git pointer that resolves outside configured roots as a non-repository", async () => {
  const root = join(dir, "roots")
  const repo = join(root, "clone")
  const outsideGit = join(dir, "outside-git")
  mkdirSync(repo, { recursive: true })
  mkdirSync(outsideGit, { recursive: true })
  writeFileSync(
    join(outsideGit, "config"),
    `[remote "origin"]\n\turl = git@github.com:XiaZiHunDun/agent-rag.git\n`,
  )
  writeFileSync(join(repo, ".git"), `gitdir: ${outsideGit}\n`)

  assert.equal(await discoverGitRemote(repo, [root]), undefined)
  const byPath = await makeService([root]).resolveProject({ localPath: repo })
  assert.equal(byPath.remoteUrl, undefined)
})

test("keeps unrestricted discovery when discoverGitRemote gets no roots", async () => {
  const repo = join(dir, "clone")
  makeRepo(repo, "git@github.com:XiaZiHunDun/agent-rag.git")

  assert.equal(
    await discoverGitRemote(repo),
    "git@github.com:XiaZiHunDun/agent-rag.git",
  )
})

test("a service without project roots never discovers .git", async () => {
  const repo = join(dir, "clone")
  makeRepo(repo, "git@github.com:XiaZiHunDun/agent-rag.git")

  const service = makeService()
  const byPath = await service.resolveProject({ localPath: repo })
  assert.equal(byPath.remoteUrl, undefined)
  assert.ok(byPath.aliases.every((alias) => !alias.startsWith("git:")))
  // Identity still resolves through the path alias instead of failing.
  assert.equal(
    byPath.projectId,
    (await service.registry.resolve({ localPath: repo })).projectId,
  )
})

test("an empty project roots array forbids git discovery", async () => {
  const repo = join(dir, "clone")
  makeRepo(repo, "git@github.com:XiaZiHunDun/agent-rag.git")

  assert.equal(await discoverGitRemote(repo, []), undefined)
  assert.equal(await discoverGitRemote(repo, { projectRoots: [] }), undefined)

  const byPath = await makeService([]).resolveProject({ localPath: repo })
  assert.equal(byPath.remoteUrl, undefined)
  assert.ok(byPath.aliases.every((alias) => !alias.startsWith("git:")))
})

test("supports git worktree pointer files", async () => {
  const commonGit = join(dir, "main", ".git")
  mkdirSync(commonGit, { recursive: true })
  writeFileSync(
    join(commonGit, "config"),
    `[remote "origin"]\n\turl = https://github.com/o/worktree-repo.git\n`,
  )
  // A linked worktree keeps HEAD/index in its own gitdir and points at the
  // shared config through `commondir`.
  const worktreeGitDir = join(commonGit, "worktrees", "wt")
  mkdirSync(worktreeGitDir, { recursive: true })
  writeFileSync(join(worktreeGitDir, "commondir"), "../..\n")
  const worktree = join(dir, "worktree")
  mkdirSync(worktree, { recursive: true })
  writeFileSync(join(worktree, ".git"), `gitdir: ${worktreeGitDir}\n`)

  assert.equal(
    await discoverGitRemote(worktree),
    "https://github.com/o/worktree-repo.git",
  )
})
