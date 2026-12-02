import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createPluginCore, initWorkspace } from '../../src/index.js'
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

test('compare_models enforces workspace minRecallByClass for non-ganoderma classes', { skip: probe.status !== 0 ? 'BLOCKED: Python launcher is not installed' : false }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mlops-compare-smoke-'))
  await initWorkspace(root, {
    workspaceId: 'oyster-v1',
    domain: 'oyster-mushroom',
    classes: ['pinhead', 'mature'],
    minRecallByClass: { mature: 0.85 },
  })
  const core = await createPluginCore({ workspaceRoot: root, statePath: ':memory:', pluginRoot: process.cwd(), pythonExecutable: process.env.PYTHON_EXECUTABLE || 'py', runtimeAgentRole: 'evaluator-agent' })
  core.orchestrator.createRun('oyster-v1', { runId: 'cmp', traceId: 'trace' })
  core.store.saveEvaluation('oyster-v1', 'cmp', 'baseline', 'abc123', {
    map50: 0.70, map50_95: 0.50, precision: 0.72, recall: 0.75, perClass: { mature: { recall: 0.80 } },
  })
  core.store.saveEvaluation('oyster-v1', 'cmp', 'candidate', 'abc123', {
    map50: 0.76, map50_95: 0.54, precision: 0.78, recall: 0.79, perClass: { mature: { recall: 0.82 } },
  })
  const result = await core.orchestrator.callTool('oyster-v1', 'cmp', 'evaluator-agent', 'compare_models', { baseline: {}, candidate: {} })
  assert.equal(result.terminal.data.recommendation, 'KEEP_BASELINE')
  assert.deepEqual(result.terminal.data.checkedClasses, ['mature'])
  core.close()
})
