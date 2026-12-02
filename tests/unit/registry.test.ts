import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { ApprovalGate } from '../../guardrails/approval_gate.js'
import type { ToolDefinition } from '../../src/contracts.js'
import { EventBus } from '../../src/events.js'
import { GuardrailError, ValidationError } from '../../src/errors.js'
import { PythonRunner } from '../../src/python-runner.js'
import { ToolRegistry } from '../../src/registry.js'
import { StateStore } from '../../src/state-store.js'
import { WorkspaceRegistry } from '../../src/workspace.js'
import { createWorkspace } from '../helpers.js'

test('registry enforces known tool, schema, and agent permissions before execution', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mlops-registry-')); await createWorkspace(root)
  const store = new StateStore(':memory:'); const events = new EventBus(store)
  const definition: ToolDefinition = { name: 'fixture', description: 'fixture', script: 'tests/fixtures/fake_tool.mjs', action: 'ok', inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false }, allowedAgents: ['data-agent'], approvalPolicy: 'never', timeoutMs: 5_000 }
  const registry = new ToolRegistry(await WorkspaceRegistry.create(root), new PythonRunner({ executable: process.execPath, pluginRoot: process.cwd() }), new ApprovalGate(store), events, store, [definition])
  const base = { workspaceId: 'ganoderma-v1', runId: 'r1', traceId: 't1', input: { value: 'ok' } }
  await assert.rejects(registry.execute({ ...base, tool: 'missing', agent: 'data-agent' }), (error: unknown) => error instanceof GuardrailError && error.code === 'UNKNOWN_TOOL')
  await assert.rejects(registry.execute({ ...base, tool: 'fixture', agent: 'trainer-agent' }), (error: unknown) => error instanceof GuardrailError && error.code === 'AGENT_PERMISSION_DENIED')
  await assert.rejects(registry.execute({ ...base, tool: 'fixture', agent: 'data-agent', input: {} }), (error: unknown) => error instanceof ValidationError)
  const result = await registry.execute({ ...base, tool: 'fixture', agent: 'data-agent' })
  assert.equal(result.terminal.type, 'TOOL_RESULT')
  store.close()
})

test('registry forbids golden-set training and requires a matching passing audit', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mlops-training-guard-')); const workspace = await createWorkspace(root)
  const store = new StateStore(':memory:'); const events = new EventBus(store)
  const registry = new ToolRegistry(await WorkspaceRegistry.create(root), new PythonRunner({ executable: process.execPath, pluginRoot: process.cwd() }), new ApprovalGate(store), events, store)
  const config = { modelPath: 'models/v1/yolo11n.pt', imgsz: 640, batch: 8, epochs: 5, workers: 0, device: 'cpu' }
  const base = { tool: 'start_training', agent: 'trainer-agent' as const, workspaceId: 'ganoderma-v1', runId: 'r1', traceId: 't1' }
  await assert.rejects(registry.execute({ ...base, input: { datasetPath: 'golden_test_set', config, attempt: 0 } }), (error: unknown) => error instanceof GuardrailError && error.code === 'GOLDEN_SET_TRAINING_FORBIDDEN')
  const audited = path.join(workspace, 'datasets', 'v1'); await mkdir(audited); await writeFile(path.join(audited, 'data.yaml'), 'names: []')
  events.emit('TOOL_RESULT', base, { tool: 'audit_dataset', passed: true, dataYaml: path.join(audited, 'data.yaml') })
  await assert.rejects(registry.execute({ ...base, input: { datasetPath: 'datasets/v2', config, attempt: 0 } }), (error: unknown) => error instanceof GuardrailError && error.code === 'AUDIT_DATASET_MISMATCH')
  store.close()
})
