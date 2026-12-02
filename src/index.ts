import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Schema from '@deepseek-ai/schemastery'
import { ApprovalGate } from '../guardrails/approval_gate.js'
import { EventBus } from './events.js'
import { Orchestrator } from './orchestrator.js'
import { PythonRunner } from './python-runner.js'
import { ToolRegistry } from './registry.js'
import { StateStore } from './state-store.js'
import { WorkspaceRegistry } from './workspace.js'
import type { DshContext } from './adapters/dsh.js'
import type { AgentId } from './contracts.js'

export const name = 'mlops-pipeline'
export const inject = ['tools']
export const integrationStatus = 'CORE_READY_DSH_RUNTIME_UNVERIFIED' as const

export interface PluginConfig {
  workspaceRoot: string
  statePath?: string
  pythonExecutable?: string
  pluginRoot?: string
  runtimeAgentRole: AgentId
}

export const Config: Schema<PluginConfig> = Schema.object({
  workspaceRoot: Schema.string().required(),
  statePath: Schema.string(),
  pythonExecutable: Schema.string(),
  pluginRoot: Schema.string(),
  runtimeAgentRole: Schema.union(['data-agent', 'trainer-agent', 'evaluator-agent']).required(),
})

export interface PluginCore {
  workspaces: WorkspaceRegistry
  store: StateStore
  events: EventBus
  approvals: ApprovalGate
  runner: PythonRunner
  registry: ToolRegistry
  orchestrator: Orchestrator
  close(): void
}

export async function createPluginCore(config: PluginConfig): Promise<PluginCore> {
  if (!config || typeof config.workspaceRoot !== 'string' || config.workspaceRoot.length === 0) {
    throw new Error('mlops-pipeline requires config.workspaceRoot; it is never inferred from a hardcoded path')
  }
  const workspaces = await WorkspaceRegistry.create(config.workspaceRoot)
  const configuredState = config.statePath ?? path.join(workspaces.root, '.mlops', 'state.sqlite')
  const statePath = configuredState === ':memory:' ? configuredState : path.resolve(configuredState)
  const pluginRoot = path.resolve(config.pluginRoot ?? defaultPluginRoot())
  const store = new StateStore(statePath)
  const events = new EventBus(store)
  const approvals = new ApprovalGate(store)
  const runner = new PythonRunner({ pluginRoot, ...(config.pythonExecutable ? { executable: config.pythonExecutable } : {}) })
  const registry = new ToolRegistry(workspaces, runner, approvals, events, store)
  const orchestrator = new Orchestrator(store, events, registry, workspaces)
  return { workspaces, store, events, approvals, runner, registry, orchestrator, close: () => store.close() }
}

export async function apply(ctx: DshContext, config: PluginConfig): Promise<void> {
  const { mountDshTools } = await import('./adapters/dsh.js')
  await mountDshTools(ctx, config)
}

function defaultPluginRoot(): string {
  return fileURLToPath(new URL('../..', import.meta.url))
}

export * from './contracts.js'
export * from './errors.js'
export * from './tool-catalog.js'
