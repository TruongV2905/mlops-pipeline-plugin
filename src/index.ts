import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Schema from '@deepseek-ai/schemastery'
import { ApprovalGate } from '../guardrails/approval_gate.js'
import { EventBus } from './events.js'
import { filterNonEmptyEnv, loadEnvFile, resolveEnvPath, resolveEnvPaths } from './env-file.js'
import { ValidationError } from './errors.js'
import { Orchestrator } from './orchestrator.js'
import { PythonRunner } from './python-runner.js'
import { ToolRegistry } from './registry.js'
import { StateStore } from './state-store.js'
import { createTokenManagementServices, type TokenManagementServices } from './token-management/index.js'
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
  runtimeAgentRole?: AgentId
}

export const Config: Schema<PluginConfig> = Schema.object({
  workspaceRoot: Schema.string().required(),
  statePath: Schema.string(),
  pythonExecutable: Schema.string(),
  pluginRoot: Schema.string(),
  runtimeAgentRole: Schema.union(['data-agent', 'trainer-agent', 'evaluator-agent']),
})

export interface PluginCore {
  workspaces: WorkspaceRegistry
  store: StateStore
  events: EventBus
  approvals: ApprovalGate
  runner: PythonRunner
  registry: ToolRegistry
  orchestrator: Orchestrator
  tokenManagement: TokenManagementServices
  runtimeAgentRole: AgentId
  close(): void
}

export async function createPluginCore(config: PluginConfig): Promise<PluginCore> {
  if (!config || typeof config.workspaceRoot !== 'string' || config.workspaceRoot.trim().length === 0) {
    throw new Error('mlops-pipeline requires config.workspaceRoot; it is never inferred from a hardcoded path')
  }
  const workspaceRoot = path.resolve(config.workspaceRoot.trim())
  const workspaces = await WorkspaceRegistry.create(workspaceRoot)
  const rootEnv = resolveEnvPaths(filterNonEmptyEnv(await loadEnvFile(path.join(workspaces.root, '.env'))), workspaces.root)
  const environment = { ...rootEnv, ...process.env }
  const configuredState = nonEmpty(config.statePath) ?? nonEmpty(environment.MLOPS_STATE_PATH) ?? path.join('.mlops', 'state.sqlite')
  const statePath = configuredState === ':memory:' ? configuredState : path.resolve(workspaces.root, configuredState)
  const pluginRoot = path.resolve(config.pluginRoot ?? defaultPluginRoot())
  const directExecutable = nonEmpty(config.pythonExecutable)
  const configuredExecutable = directExecutable ?? nonEmpty(environment.PYTHON_EXECUTABLE)
  const pythonExecutable = configuredExecutable ? resolveEnvPath(configuredExecutable, workspaces.root) : undefined
  const runtimeAgentRole = parseAgentRole(config.runtimeAgentRole ?? nonEmpty(environment.MLOPS_RUNTIME_AGENT_ROLE) ?? 'data-agent')
  const store = new StateStore(statePath)
  const events = new EventBus(store)
  const approvals = new ApprovalGate(store)
  const tokenManagement = createTokenManagementServices({ pluginRoot, store, events, approvals })
  const runner = new PythonRunner({
    pluginRoot,
    environment,
    executableLocked: Boolean(directExecutable),
    ...(pythonExecutable ? { executable: pythonExecutable } : {}),
  })
  const registry = new ToolRegistry(workspaces, runner, approvals, events, store, undefined, tokenManagement)
  const orchestrator = new Orchestrator(store, events, registry, workspaces)
  return { workspaces, store, events, approvals, runner, registry, orchestrator, tokenManagement, runtimeAgentRole, close: () => store.close() }
}

export async function apply(ctx: DshContext, config: PluginConfig): Promise<void> {
  const { mountDshTools } = await import('./adapters/dsh.js')
  await mountDshTools(ctx, config)
}

function defaultPluginRoot(): string {
  return fileURLToPath(new URL('../..', import.meta.url))
}

function nonEmpty(value: string | undefined): string | undefined {
  return value && value.trim().length > 0 ? value.trim() : undefined
}

function parseAgentRole(value: string): AgentId {
  if (value === 'data-agent' || value === 'trainer-agent' || value === 'evaluator-agent') return value
  throw new ValidationError('MLOPS_RUNTIME_AGENT_ROLE must be data-agent, trainer-agent, or evaluator-agent', { value })
}

export * from './contracts.js'
export * from './errors.js'
export * from './tool-catalog.js'
export * from './token-management/index.js'
export { initWorkspace, resolveTokenManagementConfig, DEFAULT_TOKEN_MANAGEMENT_CONFIG, type InitWorkspaceOptions, type InitWorkspaceResult } from './workspace.js'
