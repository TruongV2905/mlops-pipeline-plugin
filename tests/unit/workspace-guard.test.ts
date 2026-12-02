import assert from 'node:assert/strict'
import { mkdtemp, mkdir, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { guardWorkspacePath } from '../../guardrails/workspace_guard.js'
import { GuardrailError } from '../../src/errors.js'

test('workspace guard accepts in-root future path and blocks traversal/protected mutation', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mlops-guard-'))
  await mkdir(path.join(root, 'artifacts'))
  const future = await guardWorkspacePath(root, 'artifacts/new/report.json', 'write')
  assert.ok(future.absolutePath.startsWith(root))
  await assert.rejects(guardWorkspacePath(root, '../escape.txt', 'read'), (error: unknown) => error instanceof GuardrailError && error.code === 'WORKSPACE_ESCAPE')
  await assert.rejects(guardWorkspacePath(root, 'golden_test_set/images/a.jpg', 'write'), (error: unknown) => error instanceof GuardrailError && error.code === 'PROTECTED_PATH')
  await assert.rejects(guardWorkspacePath(root, 'models/production', 'delete'), (error: unknown) => error instanceof GuardrailError && error.code === 'PROTECTED_PATH')
})

test('workspace guard blocks a symlink escape when OS permits creating it', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mlops-link-root-'))
  const outside = await mkdtemp(path.join(os.tmpdir(), 'mlops-link-out-'))
  await writeFile(path.join(outside, 'secret.txt'), 'x')
  try { await symlink(outside, path.join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir') }
  catch { t.skip('OS policy does not permit symlink/junction creation'); return }
  await assert.rejects(guardWorkspacePath(root, 'link/secret.txt', 'read'), (error: unknown) => error instanceof GuardrailError && error.code === 'WORKSPACE_ESCAPE')
})
