import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { StateStore } from '../src/state-store.js'
import { WorkspaceRegistry } from '../src/workspace.js'

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.heic', '.heif'])
export interface LocalWatcherOptions {
  workspaceId: string
  intervalMs: number
  stableMs?: number
  onDiscovered: (item: { path: string; sha256: string }) => Promise<void>
  onError?: (error: Error) => void
}
export class LocalWatcher {
  private timer: NodeJS.Timeout | undefined
  private running = false
  private stopped = true
  constructor(private readonly workspaces: WorkspaceRegistry, private readonly store: StateStore, private readonly options: LocalWatcherOptions) {}
  start(): void {
    if (this.timer) return
    this.stopped = false
    this.timer = setInterval(() => this.invokeTick(), this.options.intervalMs)
    this.timer.unref()
    this.invokeTick()
  }
  private invokeTick(): void {
    void this.tick().catch((error: unknown) => this.options.onError?.(error instanceof Error ? error : new Error(String(error))))
  }
  stop(): void {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }
  private async tick(): Promise<void> {
    if (this.running || this.stopped) return
    this.running = true
    try {
      const workspace = await this.workspaces.resolve(this.options.workspaceId, true)
      if (!workspace.config.automation.enabled) return
      const incoming = (await this.workspaces.guard(workspace.id, path.join(workspace.config.paths.images, 'incoming'), 'read')).absolutePath
      for (const entry of await readdir(incoming, { withFileTypes: true })) {
        if (this.stopped || !entry.isFile() || !IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue
        const file = path.join(incoming, entry.name)
        if (!(await isStable(file, this.options.stableMs ?? 1500))) continue
        const sha256 = await hashFile(file)
        if (!this.store.insertManifest(workspace.id, 'local', '', sha256, file)) continue
        await this.options.onDiscovered({ path: file, sha256 })
      }
    } finally { this.running = false }
  }
}
async function isStable(file: string, stableMs: number): Promise<boolean> {
  const first = await stat(file)
  if (Date.now() - first.mtimeMs < stableMs) return false
  await new Promise((resolve) => setTimeout(resolve, Math.min(stableMs, 1000)))
  const second = await stat(file)
  return first.size === second.size && first.mtimeMs === second.mtimeMs
}
function hashFile(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(file)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}
