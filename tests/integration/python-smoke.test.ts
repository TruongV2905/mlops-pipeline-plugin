import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createPluginCore } from '../../src/index.js'
import { createWorkspace } from '../helpers.js'

const probe = spawnSync(process.env.PYTHON_EXECUTABLE || 'py', ['--version'], { shell: false, windowsHide: true })

test('real Python hello_world runs through entry point and registry', { skip: probe.status !== 0 ? 'BLOCKED: Python launcher is not installed' : false }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mlops-smoke-')); await createWorkspace(root)
  const core = await createPluginCore({ workspaceRoot: root, statePath: ':memory:', pluginRoot: process.cwd(), pythonExecutable: process.env.PYTHON_EXECUTABLE || 'py', runtimeAgentRole: 'data-agent' })
  core.orchestrator.createRun('ganoderma-v1', { runId: 'smoke', traceId: 'trace' })
  const result = await core.orchestrator.callTool('ganoderma-v1', 'smoke', 'data-agent', 'hello_world', {})
  assert.equal(result.terminal.data.status, 'SUCCESS')
  core.close()
})
