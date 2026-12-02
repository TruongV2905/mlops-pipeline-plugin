import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { PythonRunner } from '../../src/python-runner.js'
import { PluginError } from '../../src/errors.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const base = { schemaVersion: '1.0' as const, type: 'TOOL_REQUEST' as const, tool: 'fake', workspaceId: 'ws', runId: 'run', traceId: 'trace', timestamp: new Date().toISOString() }

test('runner parses JSONL and requires one final terminal event', async () => {
  const runner = new PythonRunner({ executable: process.execPath, pluginRoot: root })
  const result = await runner.run('tests/fixtures/fake_tool.mjs', { ...base, data: { action: 'ok' } }, 5_000)
  assert.equal(result.terminal.type, 'TOOL_RESULT')
  assert.equal(result.events.length, 2)
  await assert.rejects(runner.run('tests/fixtures/fake_tool.mjs', { ...base, data: { action: 'no-terminal' } }, 5_000), (error: unknown) => error instanceof PluginError && error.code === 'INVALID_TOOL_OUTPUT')
  await assert.rejects(runner.run('tests/fixtures/fake_tool.mjs', { ...base, data: { action: 'invalid-json' } }, 5_000), (error: unknown) => error instanceof PluginError && error.code === 'INVALID_TOOL_OUTPUT')
})

test('runner reports subprocess spawn failure', async () => {
  const runner = new PythonRunner({ executable: path.join(root, 'does-not-exist.exe'), pluginRoot: root })
  await assert.rejects(runner.run('tests/fixtures/fake_tool.mjs', { ...base, data: { action: 'ok' } }, 5_000), (error: unknown) => error instanceof PluginError && error.code === 'SUBPROCESS_SPAWN_FAILED')
})

test('runner passes the resolved workspace environment to a tool subprocess', async () => {
  const runner = new PythonRunner({
    executable: process.execPath,
    pluginRoot: root,
    environment: { MLOPS_TEST_WORKSPACE_VALUE: 'from-workspace-env' },
  })
  const result = await runner.run('tests/fixtures/fake_tool.mjs', { ...base, data: { action: 'env' } }, 5_000)
  assert.equal(result.terminal.data.value, 'from-workspace-env')
})
