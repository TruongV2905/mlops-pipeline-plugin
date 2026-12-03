import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { ApprovalGate } from '../../guardrails/approval_gate.js'
import type { ToolDefinition } from '../../src/contracts.js'
import { loadEnvFile } from '../../src/env-file.js'
import { ValidationError } from '../../src/errors.js'
import { EventBus } from '../../src/events.js'
import { createPluginCore, initWorkspace } from '../../src/index.js'
import { PythonRunner } from '../../src/python-runner.js'
import { ToolRegistry } from '../../src/registry.js'
import { StateStore } from '../../src/state-store.js'
import { WorkspaceRegistry } from '../../src/workspace.js'
import { createWorkspace } from '../helpers.js'

test('workspace dotenv loader supports comments, export, quotes, and missing files', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mlops-env-'))
  const envPath = path.join(root, '.env')
  await writeFile(envPath, [
    '# workspace configuration',
    'PLAIN=value',
    'export WITH_SPACES="two words"',
    "LITERAL='a # b'",
    'INLINE=value # comment',
    'EMPTY=',
  ].join('\n'), 'utf8')

  assert.deepEqual(await loadEnvFile(envPath), {
    PLAIN: 'value',
    WITH_SPACES: 'two words',
    LITERAL: 'a # b',
    INLINE: 'value',
    EMPTY: '',
  })
  assert.deepEqual(await loadEnvFile(path.join(root, 'missing.env')), {})
})

test('workspace dotenv loader rejects malformed syntax without exposing values', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mlops-env-invalid-'))
  const envPath = path.join(root, '.env')
  await writeFile(envPath, 'INVALID LINE', 'utf8')
  await assert.rejects(loadEnvFile(envPath), (error: unknown) => (
    error instanceof ValidationError
    && error.message === 'Invalid dotenv syntax at line 1'
  ))
})

test('plugin configuration precedence is direct config, process environment, then workspace dotenv', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mlops-env-precedence-'))
  await createWorkspace(root)
  await writeFile(path.join(root, '.env'), 'MLOPS_RUNTIME_AGENT_ROLE=evaluator-agent\n', 'utf8')
  const previousRole = process.env.MLOPS_RUNTIME_AGENT_ROLE
  process.env.MLOPS_RUNTIME_AGENT_ROLE = 'trainer-agent'
  try {
    const direct = await createPluginCore({ workspaceRoot: root, statePath: ':memory:', runtimeAgentRole: 'data-agent' })
    assert.equal(direct.runtimeAgentRole, 'data-agent')
    direct.close()

    const inherited = await createPluginCore({ workspaceRoot: root, statePath: ':memory:' })
    assert.equal(inherited.runtimeAgentRole, 'trainer-agent')
    inherited.close()

    delete process.env.MLOPS_RUNTIME_AGENT_ROLE
    const workspace = await createPluginCore({ workspaceRoot: root, statePath: ':memory:' })
    assert.equal(workspace.runtimeAgentRole, 'evaluator-agent')
    workspace.close()
  } finally {
    if (previousRole === undefined) delete process.env.MLOPS_RUNTIME_AGENT_ROLE
    else process.env.MLOPS_RUNTIME_AGENT_ROLE = previousRole
  }
})

test('tool execution loads per-workspace .env without leaking across workspaces', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mlops-per-ws-env-'))
  const wsA = (await initWorkspace(root, { workspaceId: 'alpha' })).workspace.root
  const wsB = (await initWorkspace(root, { workspaceId: 'beta' })).workspace.root
  await writeFile(path.join(root, '.env'), 'MLOPS_TEST_WORKSPACE_VALUE=from-root\n', 'utf8')
  await writeFile(path.join(wsA, '.env'), [
    'MLOPS_TEST_WORKSPACE_VALUE=from-alpha',
    'GOOGLE_APPLICATION_CREDENTIALS=secrets/alpha-sa.json',
  ].join('\n'), 'utf8')
  await writeFile(path.join(wsB, '.env'), [
    'MLOPS_TEST_WORKSPACE_VALUE=',
    'GEMINI_API_KEY=beta-key',
  ].join('\n'), 'utf8')

  const store = new StateStore(':memory:')
  const events = new EventBus(store)
  const definition: ToolDefinition = {
    name: 'env_probe',
    description: 'Reads environment values in subprocess',
    script: 'tests/fixtures/fake_tool.mjs',
    action: 'env',
    inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
    allowedAgents: ['data-agent'],
    approvalPolicy: 'never',
    timeoutMs: 5_000,
  }
  const workspaces = await WorkspaceRegistry.create(root)
  const rootEnv = await loadEnvFile(path.join(root, '.env'))
  const registry = new ToolRegistry(
    workspaces,
    new PythonRunner({ executable: process.execPath, pluginRoot: process.cwd(), environment: rootEnv }),
    new ApprovalGate(store),
    events,
    store,
    [definition],
  )

  const resA = await registry.execute({ tool: 'env_probe', agent: 'data-agent', workspaceId: 'alpha', runId: 'r1', traceId: 't1', input: {} })
  assert.equal(resA.terminal.data.value, 'from-alpha')
  assert.equal(resA.terminal.data.googleAuthPath, path.join((await workspaces.resolve('alpha')).root, 'secrets', 'alpha-sa.json'))
  const alphaRuntime = path.join(wsA, '.runtime')
  assert.equal(resA.terminal.data.temp, path.join(alphaRuntime, 'tmp'))
  assert.equal(resA.terminal.data.tmp, path.join(alphaRuntime, 'tmp'))
  assert.equal(resA.terminal.data.tmpdir, path.join(alphaRuntime, 'tmp'))
  assert.equal(resA.terminal.data.mplConfigDir, path.join(alphaRuntime, 'matplotlib'))
  assert.equal(resA.terminal.data.yoloConfigDir, path.join(alphaRuntime, 'ultralytics'))
  assert.equal(resA.terminal.data.serialDatasetScan, '1')
  assert.equal(existsSync(path.join(alphaRuntime, 'tmp')), true)

  const resB = await registry.execute({ tool: 'env_probe', agent: 'data-agent', workspaceId: 'beta', runId: 'r1', traceId: 't2', input: {} })
  assert.equal(resB.terminal.data.value, 'from-root')
  assert.equal(resB.terminal.data.googleAuthPath, undefined)
  store.close()
})
