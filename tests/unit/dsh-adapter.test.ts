import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { mountDshTools, type DshContext } from '../../src/adapters/dsh.js'
import { TOOL_DEFINITIONS } from '../../src/tool-catalog.js'
import { createWorkspace } from '../helpers.js'

test('DSH adapter registers the public catalog through ctx.tools.register and disposes it', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mlops-dsh-')); await createWorkspace(root)
  await writeFile(path.join(root, '.env'), 'MLOPS_RUNTIME_AGENT_ROLE=evaluator-agent\nMLOPS_STATE_PATH=:memory:\nMLOPS_TEST_WORKSPACE_VALUE=loaded-by-core\n', 'utf8')
  const registered: string[] = []; let disposer: (() => void) | undefined
  const ctx = {
    tools: { register(definition: { name: string }) { registered.push(definition.name); return () => { registered.splice(registered.indexOf(definition.name), 1) } } },
    effect(factory: () => void | (() => void)) { disposer = factory() || undefined },
  } as unknown as DshContext
  const oldRole = process.env.MLOPS_RUNTIME_AGENT_ROLE
  const oldStatePath = process.env.MLOPS_STATE_PATH
  delete process.env.MLOPS_RUNTIME_AGENT_ROLE
  delete process.env.MLOPS_STATE_PATH
  try {
    const core = await mountDshTools(ctx, { workspaceRoot: root, pluginRoot: process.cwd(), pythonExecutable: process.execPath })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(core.runtimeAgentRole, 'evaluator-agent')
    assert.equal(registered.length, TOOL_DEFINITIONS.filter((item) => item.allowedAgents.includes('evaluator-agent')).length)
    const result = await core.runner.run('tests/fixtures/fake_tool.mjs', {
      schemaVersion: '1.0',
      type: 'TOOL_REQUEST',
      tool: 'fake',
      workspaceId: 'ws',
      runId: 'run',
      traceId: 'trace',
      timestamp: new Date().toISOString(),
      data: { action: 'env' },
    }, 5_000)
    assert.equal(result.terminal.data.value, 'loaded-by-core')
    disposer?.()
    assert.equal(registered.length, 0)
    core.close()
  } finally {
    if (oldRole === undefined) delete process.env.MLOPS_RUNTIME_AGENT_ROLE
    else process.env.MLOPS_RUNTIME_AGENT_ROLE = oldRole
    if (oldStatePath === undefined) delete process.env.MLOPS_STATE_PATH
    else process.env.MLOPS_STATE_PATH = oldStatePath
  }
})
