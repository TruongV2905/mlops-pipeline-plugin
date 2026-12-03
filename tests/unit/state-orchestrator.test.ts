import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { ApprovalGate } from '../../guardrails/approval_gate.js'
import { EventBus } from '../../src/events.js'
import { Orchestrator } from '../../src/orchestrator.js'
import { PythonRunner } from '../../src/python-runner.js'
import { ToolRegistry } from '../../src/registry.js'
import { StateStore } from '../../src/state-store.js'
import { WorkspaceRegistry } from '../../src/workspace.js'
import { createWorkspace } from '../helpers.js'

test('state machine persists transitions and marks interrupted training for recovery', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mlops-state-'))
  await createWorkspace(root)
  const workspaces = await WorkspaceRegistry.create(root)
  const store = new StateStore(':memory:')
  const events = new EventBus(store)
  const registry = new ToolRegistry(workspaces, new PythonRunner({ executable: process.execPath, pluginRoot: process.cwd() }), new ApprovalGate(store), events, store)
  const orchestrator = new Orchestrator(store, events, registry, workspaces)
  let run = orchestrator.createRun('ganoderma-v1', { runId: 'r1', traceId: 't1' })
  const route = ['PREPROCESSING', 'TRIAGING', 'WAITING_ANNOTATION', 'AUDITING'] as const
  for (const stage of route) run = orchestrator.transition(run.workspaceId, run.runId, stage, `Move to ${stage}`)
  events.emit('TOOL_RESULT', run, { tool: 'audit_dataset', passed: true })
  run = orchestrator.transition(run.workspaceId, run.runId, 'WAITING_TRAIN_APPROVAL', 'audit passed')
  run = orchestrator.transition(run.workspaceId, run.runId, 'TRAINING', 'approved')
  assert.equal(store.getRun('ganoderma-v1', 'r1')?.stage, 'TRAINING')
  const recovered = await orchestrator.recoverWorkspace('ganoderma-v1')
  assert.equal(recovered[0]?.status, 'RECOVERY_REQUIRED')
  assert.ok(store.listEvents('ganoderma-v1', 'r1').length >= 7)
  store.close()
})

test('state machine rejects illegal stage transition', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mlops-transition-'))
  await createWorkspace(root)
  const workspaces = await WorkspaceRegistry.create(root); const store = new StateStore(':memory:'); const events = new EventBus(store)
  const registry = new ToolRegistry(workspaces, new PythonRunner({ executable: process.execPath, pluginRoot: process.cwd() }), new ApprovalGate(store), events, store)
  const orchestrator = new Orchestrator(store, events, registry, workspaces)
  orchestrator.createRun('ganoderma-v1', { runId: 'r1' })
  assert.throws(() => orchestrator.transition('ganoderma-v1', 'r1', 'TRAINING', 'skip'), /cannot transition/)
  store.close()
})

test('state machine enforces at most two training retries', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mlops-retries-')); await createWorkspace(root)
  const workspaces = await WorkspaceRegistry.create(root); const store = new StateStore(':memory:'); const events = new EventBus(store)
  const registry = new ToolRegistry(workspaces, new PythonRunner({ executable: process.execPath, pluginRoot: process.cwd() }), new ApprovalGate(store), events, store)
  const orchestrator = new Orchestrator(store, events, registry, workspaces)
  let run = orchestrator.createRun('ganoderma-v1', { runId: 'retry' })
  for (const stage of ['PREPROCESSING', 'TRIAGING', 'WAITING_ANNOTATION', 'AUDITING'] as const) run = orchestrator.transition(run.workspaceId, run.runId, stage, stage)
  events.emit('TOOL_RESULT', run, { tool: 'audit_dataset', passed: true })
  run = orchestrator.transition(run.workspaceId, run.runId, 'WAITING_TRAIN_APPROVAL', 'audit passed')
  run = orchestrator.transition(run.workspaceId, run.runId, 'TRAINING', 'approved')
  for (let attempt = 0; attempt < 2; attempt += 1) {
    run = orchestrator.transition(run.workspaceId, run.runId, 'WAITING_RETRY_APPROVAL', 'oom')
    run = orchestrator.transition(run.workspaceId, run.runId, 'TRAINING', 'approved retry')
  }
  run = orchestrator.transition(run.workspaceId, run.runId, 'WAITING_RETRY_APPROVAL', 'oom again')
  assert.throws(() => orchestrator.transition(run.workspaceId, run.runId, 'TRAINING', 'third retry'), /At most two/)
  store.close()
})

test('recoverable training environment errors require fresh approval without terminally failing the run', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mlops-recoverable-training-')); await createWorkspace(root)
  const workspaces = await WorkspaceRegistry.create(root); const store = new StateStore(':memory:'); const events = new EventBus(store)
  const fakeRegistry = {
    async execute(invocation: { workspaceId: string; runId: string; traceId: string }, hooks: { onAuthorized?: () => void }) {
      hooks.onAuthorized?.()
      return {
        terminal: {
          schemaVersion: '1.0', type: 'TOOL_ERROR', workspaceId: invocation.workspaceId, runId: invocation.runId,
          traceId: invocation.traceId, timestamp: new Date().toISOString(), data: { code: 'TEMP_DIR_MISSING' },
        },
        events: [], stderr: '', durationMs: 1, exitCode: 2,
      }
    },
  } as unknown as ToolRegistry
  const orchestrator = new Orchestrator(store, events, fakeRegistry, workspaces)
  let run = orchestrator.createRun('ganoderma-v1', { runId: 'env-retry' })
  for (const stage of ['PREPROCESSING', 'TRIAGING', 'WAITING_ANNOTATION', 'AUDITING'] as const) run = orchestrator.transition(run.workspaceId, run.runId, stage, stage)
  events.emit('TOOL_RESULT', run, { tool: 'audit_dataset', passed: true })
  run = orchestrator.transition(run.workspaceId, run.runId, 'WAITING_TRAIN_APPROVAL', 'audit passed')
  await orchestrator.callTool(run.workspaceId, run.runId, 'trainer-agent', 'start_training', { datasetPath: 'datasets/v1', config: {}, attempt: 0 }, 'approval')
  const recovered = store.getRun(run.workspaceId, run.runId)
  assert.equal(recovered?.stage, 'WAITING_TRAIN_APPROVAL')
  assert.equal(recovered?.status, 'WAITING')
  store.close()
})

test('training input validation errors keep the run recoverable instead of failing terminally', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mlops-validation-training-')); await createWorkspace(root)
  const workspaces = await WorkspaceRegistry.create(root); const store = new StateStore(':memory:'); const events = new EventBus(store)
  const fakeRegistry = {
    async execute(invocation: { workspaceId: string; runId: string; traceId: string }, hooks: { onAuthorized?: () => void }) {
      hooks.onAuthorized?.()
      return {
        terminal: {
          schemaVersion: '1.0', type: 'TOOL_ERROR', workspaceId: invocation.workspaceId, runId: invocation.runId,
          traceId: invocation.traceId, timestamp: new Date().toISOString(), data: { code: 'TRAIN_CONFIG_INVALID', message: 'Unknown training config keys' },
        },
        events: [], stderr: '', durationMs: 1, exitCode: 2,
      }
    },
  } as unknown as ToolRegistry
  const orchestrator = new Orchestrator(store, events, fakeRegistry, workspaces)
  let run = orchestrator.createRun('ganoderma-v1', { runId: 'validation-retry' })
  for (const stage of ['PREPROCESSING', 'TRIAGING', 'WAITING_ANNOTATION', 'AUDITING'] as const) run = orchestrator.transition(run.workspaceId, run.runId, stage, stage)
  events.emit('TOOL_RESULT', run, { tool: 'audit_dataset', passed: true })
  run = orchestrator.transition(run.workspaceId, run.runId, 'WAITING_TRAIN_APPROVAL', 'audit passed')
  await orchestrator.callTool(run.workspaceId, run.runId, 'trainer-agent', 'start_training', { datasetPath: 'datasets/v1', config: { foo: 1 }, attempt: 0 }, 'approval')
  const updated = store.getRun(run.workspaceId, run.runId)
  assert.equal(updated?.stage, 'WAITING_TRAIN_APPROVAL')
  assert.equal(updated?.status, 'WAITING')
  store.close()
})
