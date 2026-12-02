import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { mountDshTools, type DshContext } from '../../src/adapters/dsh.js'
import { TOOL_DEFINITIONS } from '../../src/tool-catalog.js'
import { createWorkspace } from '../helpers.js'

test('DSH adapter registers the public catalog through ctx.tools.register and disposes it', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mlops-dsh-')); await createWorkspace(root)
  const registered: string[] = []; let disposer: (() => void) | undefined
  const ctx = {
    tools: { register(definition: { name: string }) { registered.push(definition.name); return () => { registered.splice(registered.indexOf(definition.name), 1) } } },
    effect(factory: () => void | (() => void)) { disposer = factory() || undefined },
  } as unknown as DshContext
  const core = await mountDshTools(ctx, { workspaceRoot: root, statePath: ':memory:', pluginRoot: process.cwd(), pythonExecutable: process.execPath, runtimeAgentRole: 'data-agent' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(registered.length, TOOL_DEFINITIONS.filter((item) => item.allowedAgents.includes('data-agent')).length)
  disposer?.()
  assert.equal(registered.length, 0)
  core.close()
})
