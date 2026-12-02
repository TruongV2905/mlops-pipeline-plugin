import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { StateStore } from '../../src/state-store.js'
import { WorkspaceRegistry } from '../../src/workspace.js'
import { LocalWatcher } from '../../watchers/local_watcher.js'
import { DriveWatcher } from '../../watchers/drive_watcher.js'
import { createWorkspace } from '../helpers.js'

test('local watcher has lifecycle, stable-file check, and SHA-256 deduplication', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mlops-watcher-'))
  const workspace = await createWorkspace(root)
  const incoming = path.join(workspace, 'images', 'incoming')
  await writeFile(path.join(incoming, 'a.jpg'), 'same bytes')
  await writeFile(path.join(incoming, 'b.jpg'), 'same bytes')
  const store = new StateStore(':memory:')
  const discovered: string[] = []
  const watcher = new LocalWatcher(await WorkspaceRegistry.create(root), store, {
    workspaceId: 'ganoderma-v1', intervalMs: 20, stableMs: 0,
    onDiscovered: async (item) => { discovered.push(item.sha256) },
  })
  watcher.start()
  await new Promise((resolve) => setTimeout(resolve, 150))
  watcher.stop()
  assert.equal(discovered.length, 1)
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(discovered.length, 1)
  store.close()
})

test('drive watcher paginates and deduplicates Drive file identity', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mlops-drive-watcher-'))
  const workspace = await createWorkspace(root)
  const configPath = path.join(workspace, 'config.yaml')
  const localConfig = await readFile(configPath, 'utf8')
  await writeFile(configPath, localConfig.replace('mode: local', `mode: cloud
drive: { folderId: folder-1 }
roboflow: { workspaceId: workspace-1, projectId: project-1 }`))
  const store = new StateStore(':memory:'); const discovered: string[] = []; let calls = 0
  const watcher = new DriveWatcher(await WorkspaceRegistry.create(root), store, {
    workspaceId: 'ganoderma-v1', intervalMs: 50,
    listPage: async (_folder, token) => {
      calls += 1
      return token ? { files: [{ fileId: 'b', name: 'b.jpg', checksum: 'hash-b' }] } : { files: [{ fileId: 'a', name: 'a.jpg', checksum: 'hash-a' }], nextPageToken: 'page-2' }
    },
    onDiscovered: async (file) => { discovered.push(file.fileId) },
  })
  watcher.start(); await new Promise((resolve) => setTimeout(resolve, 130)); watcher.stop()
  assert.deepEqual(discovered.sort(), ['a', 'b'])
  assert.ok(calls >= 2)
  store.close()
})
