import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { mountDshTools, type DshCommandResult, type DshContext } from '../../src/adapters/dsh.js'
import { GuardrailError } from '../../src/errors.js'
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

test('DSH adapter supports live role switching and /mlops-role command without restarting DSH', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mlops-dsh-switch-'))
  await createWorkspace(root)
  const bootstrapPath = path.join(root, 'bootstrap.json')
  const tools = new Map<string, { execute: (args: Record<string, unknown>, exec: { signal?: AbortSignal }) => Promise<unknown> }>()
  const commands = new Map<string, (inv: { rawInput?: string }) => Promise<DshCommandResult> | DshCommandResult>()
  let disposer: (() => void) | undefined
  const ctx = {
    tools: {
      register(def: { name: string; execute: (args: Record<string, unknown>, exec: { signal?: AbortSignal }) => Promise<unknown> }) {
        tools.set(def.name, { execute: def.execute })
        return () => { tools.delete(def.name) }
      },
    },
    commands: {
      register(def: { name: string; handler: (inv: { rawInput?: string }) => Promise<DshCommandResult> | DshCommandResult }) {
        commands.set(def.name, def.handler)
        return () => { commands.delete(def.name) }
      },
    },
    effect(factory: () => void | (() => void)) { disposer = factory() || undefined },
  } as unknown as DshContext

  const core = await mountDshTools(ctx, {
    workspaceRoot: root,
    statePath: ':memory:',
    pluginRoot: process.cwd(),
    pythonExecutable: process.execPath,
    bootstrapPath,
  })
  try {
    // Starts in data-agent: scan_images is registered, start_training & eval_golden_set are absent
    assert.equal(tools.has('scan_images'), true)
    assert.equal(tools.has('start_training'), false)
    assert.equal(tools.has('eval_golden_set'), false)
    assert.equal(tools.has('switch_agent_role'), true)
    assert.equal(commands.has('mlops-role'), true)

    const status = await tools.get('mlops_onboarding_status')!.execute({}, {}) as {
      activeRole: string
      roleLocked: boolean
      docs: { flow: string; guide: string }
    }
    assert.equal(status.activeRole, 'data-agent')
    assert.equal(status.roleLocked, false)
    assert.match(status.docs.flow, /harness-flow\.md$/)

    // Switch live via switch_agent_role tool -> trainer-agent
    const switched = await tools.get('switch_agent_role')!.execute({ role: 'trainer-agent' }, {}) as {
      previousRole: string
      activeRole: string
      restartRequired: boolean
    }
    assert.equal(switched.previousRole, 'data-agent')
    assert.equal(switched.activeRole, 'trainer-agent')
    assert.equal(switched.restartRequired, false)
    assert.equal(tools.has('scan_images'), false)
    assert.equal(tools.has('start_training'), true)
    assert.equal(tools.has('eval_golden_set'), false)

    // Switch live via /mlops-role slash command -> all
    const cmdRes = await commands.get('mlops-role')!({ rawInput: 'all' })
    assert.equal(cmdRes.kind, 'success')
    assert.equal(tools.size, TOOL_DEFINITIONS.length)
    assert.equal(tools.has('scan_images'), true)
    assert.equal(tools.has('start_training'), true)
    assert.equal(tools.has('eval_golden_set'), true)
    assert.equal(tools.has('compare_models'), true)

    // Preconditions still enforced in 'all' mode
    await tools.get('create_run')!.execute({ workspaceId: 'ganoderma-v1', runId: 'r_all' }, {})
    await assert.rejects(
      tools.get('compare_models')!.execute({ workspaceId: 'ganoderma-v1', runId: 'r_all', baseline: {}, candidate: {} }, {}),
      (err: unknown) => err instanceof GuardrailError && err.code === 'BASELINE_MISSING',
    )

    // Remounting with same bootstrapPath remembers the switched role ('all')
    disposer?.()
    assert.equal(tools.size, 0)
    assert.equal(commands.size, 0)

    const core2 = await mountDshTools(ctx, {
      workspaceRoot: root,
      statePath: ':memory:',
      pluginRoot: process.cwd(),
      pythonExecutable: process.execPath,
      bootstrapPath,
    })
    assert.equal(tools.size, TOOL_DEFINITIONS.length)
    disposer?.()
    core2.close()
  } finally {
    disposer?.()
    core.close()
  }
})

test('DSH adapter blocks role switching when lockAgentRole is true', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mlops-dsh-lock-'))
  await createWorkspace(root)
  const bootstrapPath = path.join(root, 'bootstrap.json')
  const tools = new Map<string, { execute: (args: Record<string, unknown>, exec: { signal?: AbortSignal }) => Promise<unknown> }>()
  let disposer: (() => void) | undefined
  const ctx = {
    tools: {
      register(def: { name: string; execute: (args: Record<string, unknown>, exec: { signal?: AbortSignal }) => Promise<unknown> }) {
        tools.set(def.name, { execute: def.execute })
        return () => { tools.delete(def.name) }
      },
    },
    effect(factory: () => void | (() => void)) { disposer = factory() || undefined },
  } as unknown as DshContext

  const core = await mountDshTools(ctx, {
    workspaceRoot: root,
    statePath: ':memory:',
    pluginRoot: process.cwd(),
    pythonExecutable: process.execPath,
    runtimeAgentRole: 'data-agent',
    lockAgentRole: true,
    bootstrapPath,
  })
  try {
    await assert.rejects(
      tools.get('switch_agent_role')!.execute({ role: 'trainer-agent' }, {}),
      (err: unknown) => err instanceof GuardrailError && err.code === 'ROLE_SWITCH_LOCKED',
    )
  } finally {
    disposer?.()
    core.close()
  }
})

test('DSH adapter uses ctx.inject for commands without accessing ctx.commands directly on strict Cordis contexts', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mlops-dsh-cordis-'))
  await createWorkspace(root)
  const bootstrapPath = path.join(root, 'bootstrap.json')
  const tools = new Map<string, unknown>()
  const commands = new Map<string, (inv: { rawInput?: string }) => Promise<DshCommandResult> | DshCommandResult>()
  let forkDisposed = false
  let disposer: (() => void) | undefined

  const injectedCtx = {
    tools: { register: () => () => {} },
    commands: {
      register(def: { name: string; handler: (inv: { rawInput?: string }) => Promise<DshCommandResult> | DshCommandResult }) {
        commands.set(def.name, def.handler)
        return () => { commands.delete(def.name) }
      },
    },
  } as unknown as DshContext

  const strictCtx = {
    tools: {
      register(def: { name: string }) {
        tools.set(def.name, def)
        return () => { tools.delete(def.name) }
      },
    },
    inject(services: string[], callback: (ctx: DshContext) => void) {
      assert.deepEqual(services, ['commands'])
      callback(injectedCtx)
      return { dispose: () => { forkDisposed = true } }
    },
    effect(factory: () => void | (() => void)) { disposer = factory() || undefined },
  } as unknown as DshContext

  Object.defineProperty(strictCtx, 'commands', {
    get() {
      throw new Error('cannot get property "commands" without inject')
    },
  })

  const core = await mountDshTools(strictCtx, {
    workspaceRoot: root,
    statePath: ':memory:',
    pluginRoot: process.cwd(),
    pythonExecutable: process.execPath,
    bootstrapPath,
  })
  try {
    assert.ok(tools.size > 0)
    assert.equal(commands.has('mlops-role'), true)
  } finally {
    disposer?.()
    assert.equal(forkDisposed, true)
    assert.equal(commands.size, 0)
    core.close()
  }
})
