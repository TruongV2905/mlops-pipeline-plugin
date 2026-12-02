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
  const registered: Array<{ name: string; render: (args: unknown, value: unknown) => Array<{ type: 'text'; text: string }> }> = []
  let disposer: (() => void) | undefined
  const ctx = {
    tools: {
      register(definition: { name: string; output: { render: (args: unknown, value: unknown) => Array<{ type: 'text'; text: string }> } }) {
        registered.push({ name: definition.name, render: definition.output.render })
        return () => {
          const idx = registered.findIndex((item) => item.name === definition.name)
          if (idx >= 0) registered.splice(idx, 1)
        }
      },
    },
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
    const evalTool = registered.find((item) => item.name === 'eval_golden_set')
    assert.ok(evalTool)
    const rendered = evalTool.render({ workspaceId: 'ganoderma-v1', runId: 'r1' }, {
      modelRole: 'candidate',
      goldenChecksum: 'abc',
      artifactRef: 'art_1',
      metrics: { map50: 0.8, confusionMatrix: Array.from({ length: 20 }, () => Array(20).fill(1)) },
    })
    assert.equal(rendered[0]?.text.includes('confusionMatrix'), false)
    assert.equal(rendered[0]?.text.includes('art_1'), true)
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
