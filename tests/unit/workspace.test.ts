import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { ValidationError } from '../../src/errors.js'
import { initWorkspace, WorkspaceRegistry } from '../../src/workspace.js'
import { createWorkspace } from '../helpers.js'

const execFileAsync = promisify(execFile)

test('workspace registry switches config without cross-workspace path access', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mlops-workspaces-'))
  await createWorkspace(root, 'first'); await createWorkspace(root, 'second')
  const registry = await WorkspaceRegistry.create(root)
  assert.equal((await registry.resolve('first')).config.workspaceId, 'first')
  assert.equal((await registry.resolve('second')).config.workspaceId, 'second')
  await assert.rejects(registry.guard('first', path.join(root, 'second', 'artifacts'), 'read'), /outside/)
})

test('workspace registry reports missing config clearly', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mlops-missing-config-'))
  const workspace = await createWorkspace(root, 'broken')
  await writeFile(path.join(workspace, 'config.yaml'), 'workspaceId: broken\n')
  const registry = await WorkspaceRegistry.create(root)
  await assert.rejects(registry.resolve('broken'), (error: unknown) => error instanceof ValidationError)
})

test('workspace registry reuses unchanged config and reloads edits without restart', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mlops-config-refresh-'))
  const workspace = await createWorkspace(root, 'refreshable')
  const registry = await WorkspaceRegistry.create(root)
  const first = await registry.resolve('refreshable')
  const cached = await registry.resolve('refreshable')
  assert.equal(cached, first)

  const configPath = path.join(workspace, 'config.yaml')
  const source = await readFile(configPath, 'utf8')
  await writeFile(configPath, source.replace('pollingIntervalSeconds: 30', 'pollingIntervalSeconds: 45'), 'utf8')
  const refreshed = await registry.resolve('refreshable')
  assert.notEqual(refreshed, first)
  assert.equal(refreshed.config.pollingIntervalSeconds, 45)
})

test('initWorkspace scaffolds domain-agnostic workspace without overwriting existing files', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mlops-init-ws-'))
  const targetRoot = path.join(root, 'workspaces')
  const first = await initWorkspace(targetRoot, {
    workspaceId: 'oyster-v1',
    domain: 'oyster-mushroom',
    classes: ['pinhead', 'young', 'mature'],
    minRecallByClass: { mature: 0.85 },
  })
  assert.equal(first.workspace.id, 'oyster-v1')
  assert.equal(first.workspace.config.domain, 'oyster-mushroom')
  assert.deepEqual(first.workspace.config.classes, ['pinhead', 'young', 'mature'])
  assert.deepEqual(first.workspace.config.evaluation.minRecallByClass, { mature: 0.85 })
  assert.deepEqual(first.createdFiles.sort(), ['.env', 'AGENTS.md', 'config.yaml'])
  assert.equal((await stat(path.join(first.workspace.root, 'golden_test_set', 'images'))).isDirectory(), true)

  await writeFile(path.join(first.workspace.root, '.env'), 'GEMINI_API_KEY=custom-keep\n', 'utf8')
  const second = await initWorkspace(targetRoot, { workspaceId: 'oyster-v1', domain: 'ignored-on-reinit' })
  assert.deepEqual(second.createdDirectories, [])
  assert.deepEqual(second.createdFiles, [])
  assert.deepEqual(second.skippedFiles.sort(), ['.env', 'AGENTS.md', 'config.yaml'])
  assert.match(await readFile(path.join(first.workspace.root, '.env'), 'utf8'), /GEMINI_API_KEY=custom-keep/)
})

test('cli init-workspace creates a usable workspace for any domain', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mlops-cli-init-'))
  const { stdout } = await execFileAsync(process.execPath, [
    path.join(process.cwd(), 'dist', 'src', 'cli.js'),
    'init-workspace',
    '--workspace-root', root,
    '--workspace', 'pcb-defect-v1',
    '--domain', 'pcb-inspection',
    '--classes', 'solder_bridge,missing_pad',
    '--min-recall', 'solder_bridge:0.9,missing_pad:0.85',
  ])
  const parsed = JSON.parse(stdout) as { workspaceId: string; classes: string[]; domain: string }
  assert.equal(parsed.workspaceId, 'pcb-defect-v1')
  assert.equal(parsed.domain, 'pcb-inspection')
  assert.deepEqual(parsed.classes, ['solder_bridge', 'missing_pad'])
  const registry = await WorkspaceRegistry.create(root)
  const resolved = await registry.resolve('pcb-defect-v1')
  assert.deepEqual(resolved.config.evaluation.minRecallByClass, { solder_bridge: 0.9, missing_pad: 0.85 })
})
