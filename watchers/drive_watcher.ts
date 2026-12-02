import { StateStore } from '../src/state-store.js'
import { WorkspaceRegistry } from '../src/workspace.js'

export interface DriveFile { fileId: string; name: string; checksum?: string }
export interface DrivePage { files: DriveFile[]; nextPageToken?: string }
export interface DriveWatcherOptions {
  workspaceId: string
  intervalMs: number
  listPage: (folderId: string, pageToken?: string) => Promise<DrivePage>
  onDiscovered: (file: DriveFile) => Promise<void>
  onError?: (error: Error) => void
}
export class DriveWatcher {
  private timer: NodeJS.Timeout | undefined
  private running = false
  private stopped = true
  constructor(private readonly workspaces: WorkspaceRegistry, private readonly store: StateStore, private readonly options: DriveWatcherOptions) {}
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
      if (!workspace.config.automation.enabled || workspace.config.mode !== 'cloud') return
      const folderId = workspace.config.drive?.folderId
      if (!folderId) throw new Error(`Workspace ${workspace.id} has no Drive folderId`)
      let token: string | undefined
      do {
        const page = await this.options.listPage(folderId, token)
        for (const file of page.files) {
          const checksum = file.checksum ?? `drive-id:${file.fileId}`
          if (!this.store.insertManifest(workspace.id, 'drive', file.fileId, checksum)) continue
          await this.options.onDiscovered(file)
        }
        token = page.nextPageToken
      } while (token && !this.stopped)
    } finally { this.running = false }
  }
}
