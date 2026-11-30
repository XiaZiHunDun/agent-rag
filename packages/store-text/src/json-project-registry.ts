import { randomUUID } from "node:crypto"
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import {
  InMemoryProjectRegistry,
  type ProjectIdentity,
  type ProjectLocator,
  type ProjectRegistryOptions,
} from "@agent-rag/core"
import {
  fileSignature,
  resolveFileLockOptions,
  withFileLock,
  type FileLockOptions,
} from "./file-lock.ts"

interface RegistryFile {
  readonly version: 1
  readonly identities: readonly ProjectIdentity[]
}

export interface JsonProjectRegistryOptions extends ProjectRegistryOptions {
  /** Cross-process lock tuning for resolve/write cycles. */
  readonly lock?: FileLockOptions
}

async function readRegistryFile(filePath: string): Promise<readonly ProjectIdentity[]> {
  let raw: string
  try {
    raw = await readFile(filePath, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
  const parsed = JSON.parse(raw) as Partial<RegistryFile>
  const issues = InMemoryProjectRegistry.validateSnapshot(parsed)
  if (issues.length > 0) {
    throw new Error(`invalid project registry: ${issues.join("; ")}`)
  }
  return parsed.identities as readonly ProjectIdentity[]
}

/**
 * JSON-file backed project registry.
 *
 * Kept separate from the memory snapshot so project identities survive store
 * migrations and can be inspected or edited by hand. Resolve/write cycles hold
 * the same cross-process `<file>.lock` as {@link JsonTextStore} and reload the
 * on-disk snapshot first, so two processes (serve + CLI) cannot lose a newly
 * registered alias. Lookups notice external writes by inode/size/mtime.
 */
export class JsonProjectRegistry extends InMemoryProjectRegistry {
  private readonly filePath: string
  private readonly lockPath: string
  private readonly lock: Required<FileLockOptions>
  private signature: string | null = null

  private constructor(filePath: string, options: JsonProjectRegistryOptions) {
    super(options)
    this.filePath = filePath
    this.lockPath = `${filePath}.lock`
    this.lock = resolveFileLockOptions(options.lock)
  }

  static async open(
    filePath: string,
    options: JsonProjectRegistryOptions = {},
  ): Promise<JsonProjectRegistry> {
    const registry = new JsonProjectRegistry(filePath, options)
    await registry.reloadFromDisk()
    return registry
  }

  override async resolve(locator: ProjectLocator): Promise<ProjectIdentity> {
    return withFileLock(this.lockPath, this.lock, async () => {
      await this.reloadFromDisk()
      return super.resolve(locator)
    })
  }

  override async get(projectId: string): Promise<ProjectIdentity | null> {
    await this.ensureFresh()
    return super.get(projectId)
  }

  override async list(): Promise<readonly ProjectIdentity[]> {
    await this.ensureFresh()
    return super.list()
  }

  /** Reload when another process replaced the registry since the last read. */
  private async ensureFresh(): Promise<void> {
    if ((await fileSignature(this.filePath)) === this.signature) return
    await this.reloadFromDisk()
  }

  private async reloadFromDisk(): Promise<void> {
    const identities = await readRegistryFile(this.filePath)
    this.identities.clear()
    this.aliasIndex.clear()
    this.load(identities)
    this.signature = await fileSignature(this.filePath)
  }

  // Caller (resolve) holds the lock; writing directly avoids re-entering it.
  protected override async persist(): Promise<void> {
    const snapshot: RegistryFile = { version: 1, identities: this.snapshot() }
    await mkdir(dirname(this.filePath), { recursive: true })
    const tempPath = `${this.filePath}.${randomUUID()}.tmp`
    await writeFile(tempPath, `${JSON.stringify(snapshot, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    })
    await rename(tempPath, this.filePath)
    // Registry entries expose local paths, so the file is always owner-only.
    // The explicit chmod also tightens a pre-existing file whose wider mode
    // rename would otherwise preserve.
    await chmod(this.filePath, 0o600)
    this.signature = await fileSignature(this.filePath)
  }
}
