import { lstat, readFile, realpath } from "node:fs/promises"
import { join, resolve as resolvePath, sep } from "node:path"
import type { ProjectLocator } from "@agent-rag/core"

export interface ProjectDiscoveryOptions {
  /**
   * Directories that may contain repositories. When omitted, discovery is
   * unrestricted; an empty array forbids discovery entirely.
   */
  readonly projectRoots?: readonly string[]
}

/** Accept either a roots array or a full options object. */
export type ProjectRootsInput = readonly string[] | ProjectDiscoveryOptions

/**
 * An omitted input means "no restriction"; an explicitly empty (or
 * all-blank) array is a real allow list with no entries and must not be
 * collapsed back to the unrestricted case.
 */
function projectRootsOf(input: ProjectRootsInput | undefined): readonly string[] | undefined {
  const raw = Array.isArray(input)
    ? (input as readonly string[])
    : (input as ProjectDiscoveryOptions | undefined)?.projectRoots
  if (raw === undefined) return undefined
  return raw.map((root) => root.trim()).filter(Boolean)
}

async function realpathOrNull(path: string): Promise<string | null> {
  return realpath(path).catch(() => null)
}

async function realProjectRoots(rawRoots: readonly string[]): Promise<readonly string[]> {
  const roots: string[] = []
  for (const raw of rawRoots) {
    const resolved = await realpathOrNull(resolvePath(raw))
    if (resolved) roots.push(resolved)
  }
  return roots
}

/** Prefix check on path-component boundaries, not a raw string prefix. */
function isInsideRoot(candidate: string, root: string): boolean {
  if (candidate === root) return true
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`
  return candidate.startsWith(prefix)
}

function isAllowed(candidate: string, roots: readonly string[]): boolean {
  return roots.some((root) => isInsideRoot(candidate, root))
}

function remoteFromConfig(config: string): string | undefined {
  const sections = config.matchAll(/\[remote\s+"([^"]+)"\]([\s\S]*?)(?=\n\[|$)/g)
  let first: string | undefined
  for (const [, name, body] of sections) {
    const url = /^\s*url\s*=\s*(.+)$/m.exec(body ?? "")
    if (!url) continue
    const value = (url[1] as string).trim()
    if (!value) continue
    if (name === "origin") return value
    first ??= value
  }
  return first
}

/**
 * A linked worktree's gitdir has no `config` of its own; the repository config
 * lives in the common dir referenced by `commondir` (normally `<gitdir>/../..`).
 */
async function configOf(gitDir: string): Promise<string> {
  if (await lstat(join(gitDir, "config")).catch(() => null)) return join(gitDir, "config")
  const common = (await readFile(join(gitDir, "commondir"), "utf8").catch(() => "")).trim()
  return common ? resolvePath(gitDir, common, "config") : join(gitDir, "config")
}

/**
 * Read the git remote URL of a local working tree.
 *
 * Supports regular repositories and `git worktree` (where `.git` is a file
 * pointing at the real git dir). Returns undefined for non-repositories.
 *
 * When `projectRoots` is configured, the local path, the git dir and the
 * config file must all resolve (via realpath) inside one of those roots.
 * Anything outside is treated as a non-repository and is never read.
 *
 * The second argument distinguishes omission from an empty allow list:
 * `undefined` leaves discovery unrestricted, while `[]` (or an options object
 * with `projectRoots: []`) forbids it entirely.
 */
export async function discoverGitRemote(
  localPath: string,
  rootsInput?: ProjectRootsInput,
): Promise<string | undefined> {
  const configuredRoots = projectRootsOf(rootsInput)
  const roots =
    configuredRoots === undefined ? undefined : await realProjectRoots(configuredRoots)

  let base = resolvePath(localPath)
  if (roots) {
    const realBase = await realpathOrNull(base)
    if (!realBase || !isAllowed(realBase, roots)) return undefined
    base = realBase
  }

  let gitDir = join(base, ".git")
  const entry = await lstat(gitDir).catch(() => null)
  if (!entry) return undefined

  if (entry.isFile()) {
    if (roots) {
      const realEntry = await realpathOrNull(gitDir)
      if (!realEntry || !isAllowed(realEntry, roots)) return undefined
    }
    const pointer = await readFile(gitDir, "utf8").catch(() => "")
    const match = /^gitdir:\s*(.+)$/m.exec(pointer)
    if (!match) return undefined
    gitDir = resolvePath(base, match[1]!.trim())
  }

  if (roots) {
    const realGitDir = await realpathOrNull(gitDir)
    if (!realGitDir || !isAllowed(realGitDir, roots)) return undefined
    gitDir = realGitDir
  }

  let config = await configOf(gitDir)
  if (roots) {
    const realConfig = await realpathOrNull(config)
    if (!realConfig || !isAllowed(realConfig, roots)) return undefined
    config = realConfig
  }

  const content = await readFile(config, "utf8").catch(() => "")
  return remoteFromConfig(content)
}

/**
 * Fill in the git remote when only a local path is given, so a repository is
 * resolved to the same projectId regardless of which clone the assistant uses.
 */
export async function enrichProjectLocator(
  locator: ProjectLocator,
  rootsInput?: ProjectRootsInput,
): Promise<ProjectLocator> {
  if (locator.remoteUrl?.trim() || !locator.localPath?.trim()) return locator
  const remoteUrl = await discoverGitRemote(locator.localPath, rootsInput)
  return remoteUrl === undefined ? locator : { ...locator, remoteUrl }
}
