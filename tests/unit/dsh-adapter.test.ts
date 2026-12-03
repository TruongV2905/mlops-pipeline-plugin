import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { evaluateExternalToolGuardrail, mountDshTools, type DshCommandResult, type DshContext } from '../../src/adapters/dsh.js'
import { GuardrailError, PluginError } from '../../src/errors.js'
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
  const registrationCounts = new Map<string, number>()
  const commands = new Map<string, (inv: { rawInput?: string }) => Promise<DshCommandResult> | DshCommandResult>()
  let disposer: (() => void) | undefined
  const ctx = {
    tools: {
      register(def: { name: string; execute: (args: Record<string, unknown>, exec: { signal?: AbortSignal }) => Promise<unknown> }) {
        registrationCounts.set(def.name, (registrationCounts.get(def.name) ?? 0) + 1)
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
    assert.equal(registrationCounts.get('create_run'), 1, 'shared tools must not be disposed and re-registered during live role switches')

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

test('DSH adapter uses ctx.inject for commands and systemPrompt without direct property access on strict Cordis contexts', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mlops-dsh-cordis-'))
  await createWorkspace(root)
  const bootstrapPath = path.join(root, 'bootstrap.json')
  const tools = new Map<string, { execute: (args: Record<string, unknown>, exec: { signal?: AbortSignal }) => Promise<unknown> }>()
  const commands = new Map<string, (inv: { rawInput?: string }) => Promise<DshCommandResult> | DshCommandResult>()
  const sections = new Map<string, string>()
  const preExecuteHooks: Array<(exec: unknown, next: () => unknown) => Promise<unknown>> = []
  let forkDisposes = 0
  let disposer: (() => void) | undefined

  const injectedCtx = {
    tools: { register: () => () => {} },
    commands: {
      register(def: { name: string; handler: (inv: { rawInput?: string }) => Promise<DshCommandResult> | DshCommandResult }) {
        commands.set(def.name, def.handler)
        return () => { commands.delete(def.name) }
      },
    },
    systemPrompt: {
      section(def: { name: string; order: number; text: string; interpolate?: boolean }) {
        assert.equal(typeof def.text, 'string')
        assert.ok(def.text.length > 0)
        assert.equal(def.interpolate, false)
        sections.set(def.name, def.text)
        return () => { sections.delete(def.name) }
      },
    },
  } as unknown as DshContext

  const strictCtx = {
    tools: {
      register(def: { name: string; execute: (args: Record<string, unknown>, exec: { signal?: AbortSignal }) => Promise<unknown> }) {
        tools.set(def.name, { execute: def.execute })
        return () => { tools.delete(def.name) }
      },
    },
    inject(services: string[], callback: (ctx: DshContext) => void) {
      assert.ok(services[0] === 'commands' || services[0] === 'systemPrompt')
      callback(injectedCtx)
      return { dispose: () => { forkDisposes += 1 } }
    },
    on(event: string, listener: (exec: unknown, next: () => unknown) => Promise<unknown>) {
      if (event === 'tools/pre-execute') preExecuteHooks.push(listener)
      return () => {
        const idx = preExecuteHooks.indexOf(listener)
        if (idx >= 0) preExecuteHooks.splice(idx, 1)
      }
    },
    effect(factory: () => void | (() => void)) { disposer = factory() || undefined },
  } as unknown as DshContext

  Object.defineProperty(strictCtx, 'commands', {
    get() {
      throw new Error('cannot get property "commands" without inject')
    },
  })
  Object.defineProperty(strictCtx, 'systemPrompt', {
    get() {
      throw new Error('cannot get property "systemPrompt" without inject')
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
    await new Promise((resolve) => setImmediate(resolve))
    assert.ok(tools.size > 0)
    assert.equal(commands.has('mlops-role'), true)
    assert.match(sections.get('mlops-pipeline-context') ?? '', /MLOps Pipeline Active Context/)

    // create_run + transition_run_stage updates systemPrompt via ContextManager & enforces evidence gates
    await tools.get('create_run')!.execute({ workspaceId: 'ganoderma-v1', runId: 'r_ctx' }, {})
    await new Promise((resolve) => setImmediate(resolve))
    assert.match(sections.get('mlops-pipeline-context') ?? '', /workspace=ganoderma-v1, role=data-agent, stage=DISCOVERED/)
    assert.match(sections.get('mlops-pipeline-context') ?? '', /MLOps Pipeline Flow/)

    await tools.get('transition_run_stage')!.execute({
      workspaceId: 'ganoderma-v1',
      runId: 'r_ctx',
      stage: 'PREPROCESSING',
      summary: 'Start preprocessing',
    }, {})
    await tools.get('transition_run_stage')!.execute({
      workspaceId: 'ganoderma-v1',
      runId: 'r_ctx',
      stage: 'TRIAGING',
      summary: 'Start triaging',
    }, {})
    await tools.get('transition_run_stage')!.execute({
      workspaceId: 'ganoderma-v1',
      runId: 'r_ctx',
      stage: 'WAITING_ANNOTATION',
      summary: 'Waiting annotation',
    }, {})
    await tools.get('transition_run_stage')!.execute({
      workspaceId: 'ganoderma-v1',
      runId: 'r_ctx',
      stage: 'AUDITING',
      summary: 'Auditing dataset',
    }, {})

    // Gate: cannot transition AUDITING -> WAITING_TRAIN_APPROVAL without passing audit_dataset
    await assert.rejects(
      tools.get('transition_run_stage')!.execute({
        workspaceId: 'ganoderma-v1',
        runId: 'r_ctx',
        stage: 'WAITING_TRAIN_APPROVAL',
        summary: 'Attempt bypass',
      }, {}),
      (err: unknown) => err instanceof PluginError && err.code === 'AUDIT_EVIDENCE_REQUIRED',
    )

    // Pre-execute guardrail blocks external DSH tools from mutating protected paths
    assert.equal(preExecuteHooks.length, 1)
    let nextCalled = false
    const deniedWrite = await preExecuteHooks[0]!({
      toolName: 'write_file',
      input: { path: path.join(root, 'ganoderma-v1', 'golden_test_set', 'images', 'leak.jpg') },
    }, () => { nextCalled = true; return 'ok' }) as { kind: string }
    assert.equal(deniedWrite.kind, 'deny')
    assert.equal(nextCalled, false)

    const deniedBash = evaluateExternalToolGuardrail({
      toolName: 'bash',
      input: { command: 'rm -rf ganoderma-v1/models/production/best.pt' },
    }, new Set(TOOL_DEFINITIONS.map((item) => item.name)), root)
    assert.equal(deniedBash?.kind, 'deny')

    const allowedRead = await preExecuteHooks[0]!({
      toolName: 'read_file',
      input: { path: path.join(root, 'ganoderma-v1', 'golden_test_set', 'data.yaml') },
    }, () => { nextCalled = true; return 'allowed' })
    assert.equal(allowedRead, 'allowed')
    assert.equal(nextCalled, true)
  } finally {
    disposer?.()
    assert.equal(forkDisposes, 2)
    assert.equal(commands.size, 0)
    assert.equal(sections.size, 0)
    assert.equal(preExecuteHooks.length, 0)
    core.close()
  }
})

test('catalog removes verify_batch/generate_version/drive_upload, exposes latest export_yolo + audit_dataset to trainer-agent, and supports eval_golden_set both mode', () => {
  const names = new Set(TOOL_DEFINITIONS.map((item) => item.name))
  assert.equal(names.has('verify_batch'), false)
  assert.equal(names.has('generate_version'), false)
  assert.equal(names.has('drive_upload'), false)

  const exportTool = TOOL_DEFINITIONS.find((item) => item.name === 'export_yolo')
  assert.ok(exportTool)
  assert.deepEqual(exportTool.allowedAgents, ['data-agent', 'trainer-agent'])
  assert.deepEqual(exportTool.inputSchema.required ?? [], [])

  const auditTool = TOOL_DEFINITIONS.find((item) => item.name === 'audit_dataset')
  assert.ok(auditTool)
  assert.deepEqual(auditTool.allowedAgents, ['data-agent', 'trainer-agent'])

  const evalTool = TOOL_DEFINITIONS.find((item) => item.name === 'eval_golden_set')
  assert.ok(evalTool)
  assert.deepEqual(evalTool.inputSchema.properties?.modelRole?.enum, ['baseline', 'candidate', 'both'])
  assert.equal(evalTool.inputSchema.required?.includes('goldenChecksum'), false)
  assert.ok(evalTool.pathFields?.includes('baselineModelPath'))
  assert.ok(evalTool.pathFields?.includes('candidateModelPath'))

  const statsTool = TOOL_DEFINITIONS.find((item) => item.name === 'query_run_stats')
  assert.ok(statsTool)
  assert.deepEqual(statsTool.allowedAgents, ['data-agent', 'trainer-agent', 'evaluator-agent'])
})

test('query_run_stats is callable from data-agent and returns tokenUsage, budget, and optimization stats', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mlops-stats-token-'))
  const { initWorkspace } = await import('../../src/workspace.js')
  await initWorkspace(root, { workspaceId: 'ganoderma-v1', domain: 'ganoderma', classes: ['primordium', 'harvest_ready'] })
  const tools = new Map<string, {
    execute: (args: Record<string, unknown>, exec: { signal?: AbortSignal }) => Promise<unknown>
    render: (args: unknown, value: unknown) => Array<{ type: 'text'; text: string }>
  }>()
  let disposer: (() => void) | undefined
  const ctx = {
    tools: {
      register(def: {
        name: string
        execute: (args: Record<string, unknown>, exec: { signal?: AbortSignal }) => Promise<unknown>
        output: { render: (args: unknown, value: unknown) => Array<{ type: 'text'; text: string }> }
      }) {
        tools.set(def.name, { execute: def.execute, render: def.output.render })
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
  })
  try {
    core.orchestrator.createRun('ganoderma-v1', { runId: 'r_stats', traceId: 't_stats' })
    core.tokenManagement.usage.record({
      requestId: 'req_1',
      attempt: 0,
      workspaceId: 'ganoderma-v1',
      runId: 'r_stats',
      traceId: 't_stats',
      agentRole: 'data-agent',
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      inputTokens: 1200,
      outputTokens: 300,
      cachedInputTokens: 400,
      totalTokens: 1500,
      usageSource: 'provider',
      durationMs: 250,
    })
    core.events.emit('LLM_SKIPPED', { workspaceId: 'ganoderma-v1', runId: 'r_stats', traceId: 't_stats' }, {
      tool: 'vision_triage',
      reason: 'Exact version-aware vision cache hit',
    })
    core.events.emit('LLM_SKIPPED', { workspaceId: 'ganoderma-v1', runId: 'r_stats', traceId: 't_stats' }, {
      tool: 'vision_triage',
      reason: 'Resolved via local_rule without calling Gemini',
    })

    const statsTool = tools.get('query_run_stats')!
    assert.ok(statsTool)
    const raw = await statsTool.execute({ workspaceId: 'ganoderma-v1', runId: 'r_stats' }, {}) as {
      tokenUsage: { actualTotalTokens: number; actualCachedInputTokens: number }
      budget: { usedTokens: number; softLimit: number; hardLimit: number; status: string }
      optimization: { llmSkippedCount: number; visionCacheHits: number; localGateSkips: number; llmAvoidanceRatePct: number }
    }
    assert.equal(raw.tokenUsage.actualTotalTokens, 1500)
    assert.equal(raw.tokenUsage.actualCachedInputTokens, 400)
    assert.equal(raw.budget.usedTokens, 1500)
    assert.equal(raw.budget.status, 'OK')
    assert.equal(raw.optimization.llmSkippedCount, 2)
    assert.equal(raw.optimization.visionCacheHits, 1)
    assert.equal(raw.optimization.localGateSkips, 1)
    assert.equal(raw.optimization.llmAvoidanceRatePct, 66.67)

    const rendered = JSON.parse(statsTool.render({ workspaceId: 'ganoderma-v1', runId: 'r_stats' }, raw)[0]!.text) as {
      summary: { tokenUsage?: unknown; budget?: unknown; optimization?: unknown }
    }
    assert.ok(rendered.summary.tokenUsage)
    assert.ok(rendered.summary.budget)
    assert.ok(rendered.summary.optimization)
  } finally {
    disposer?.()
    core.close()
  }
})
