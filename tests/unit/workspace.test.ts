import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { ValidationError } from '../../src/errors.js'
import { WorkspaceRegistry } from '../../src/workspace.js'
import { createWorkspace } from '../helpers.js'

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
