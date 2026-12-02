import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Schema from '@deepseek-ai/schemastery'
import { ApprovalGate } from '../guardrails/approval_gate.js'
import { resolvePythonExecutableInfo } from './bootstrap.js'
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
import type { AgentId, RuntimeRoleMode } from './contracts.js'

export const name = 'mlops-pipeline'
export const inject = ['tools']
export const integrationStatus = 'CORE_READY_DSH_RUNTIME_UNVERIFIED' as const

export interface PluginConfig {
  workspaceRoot?: string
  statePath?: string
  pythonExecutable?: string
  pluginRoot?: string
  runtimeAgentRole?: RuntimeRoleMode
  lockAgentRole?: boolean
  bootstrapPath?: string
}

export const Config: Schema<PluginConfig> = Schema.object({
  workspaceRoot: Schema.string().description('Root folder containing MLOps workspaces (optional at install; can be set via MLOPS_WORKSPACE_ROOT or onboarding tool)'),
  statePath: Schema.string().description('SQLite state path relative to workspaceRoot (default: .mlops/state.sqlite)'),
  pythonExecutable: Schema.string().description('Python >= 3.11 executable path (auto-detects .venv or py if omitted)'),
  pluginRoot: Schema.string().description('Override plugin root directory (optional)'),
  runtimeAgentRole: Schema.union(['data-agent', 'trainer-agent', 'evaluator-agent', 'all']).description('Active agent role or "all" to mount data, trainer, and evaluator tools together without restarting DSH (defaults to MLOPS_RUNTIME_AGENT_ROLE or data-agent)'),
  lockAgentRole: Schema.boolean().description('Lock runtimeAgentRole so switch_agent_role cannot switch roles dynamically (for dedicated single-role subagent mounts)'),
  bootstrapPath: Schema.string().description('Optional bootstrap config path override'),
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
  const configuredRoot = nonEmpty(config?.workspaceRoot) ?? nonEmpty(process.env.MLOPS_WORKSPACE_ROOT) ?? nonEmpty(process.env.WORKSPACE_ROOT)
  if (!configuredRoot) {
    throw new Error('mlops-pipeline requires config.workspaceRoot; it is never inferred from a hardcoded path')
  }
  const workspaceRoot = path.resolve(configuredRoot)
  const workspaces = await WorkspaceRegistry.create(workspaceRoot)
  const rootEnv = resolveEnvPaths(filterNonEmptyEnv(await loadEnvFile(path.join(workspaces.root, '.env'))), workspaces.root)
  const environment = { ...rootEnv, ...process.env }
  const configuredState = nonEmpty(config.statePath) ?? nonEmpty(environment.MLOPS_STATE_PATH) ?? path.join('.mlops', 'state.sqlite')
  const statePath = configuredState === ':memory:' ? configuredState : path.resolve(workspaces.root, configuredState)
  const pluginRoot = path.resolve(config.pluginRoot ?? defaultPluginRoot())
  const directExecutable = nonEmpty(config.pythonExecutable)
  const resolvedPython = resolvePythonExecutableInfo({
    pluginRoot,
    workspaceRoot: workspaces.root,
    ...(directExecutable ? { directExecutable: resolveEnvPath(directExecutable, workspaces.root) } : {}),
    ...(nonEmpty(process.env.PYTHON_EXECUTABLE) ? { processEnvExecutable: resolveEnvPath(process.env.PYTHON_EXECUTABLE!, workspaces.root) } : {}),
    ...(nonEmpty(rootEnv.PYTHON_EXECUTABLE) ? { workspaceEnvExecutable: rootEnv.PYTHON_EXECUTABLE } : {}),
    healthEnvironment: { ...process.env, ...rootEnv },
  })
  const pythonExecutable = resolvedPython.executable
  const rawRole = config.runtimeAgentRole ?? nonEmpty(environment.MLOPS_RUNTIME_AGENT_ROLE) ?? 'data-agent'
  const runtimeAgentRole = rawRole === 'all' ? 'data-agent' : parseAgentRole(rawRole)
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

export async function apply(ctx: DshContext, config: PluginConfig = {}): Promise<void> {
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
export * from './bootstrap.js'
export { initWorkspace, resolveTokenManagementConfig, DEFAULT_TOKEN_MANAGEMENT_CONFIG, type InitWorkspaceOptions, type InitWorkspaceResult } from './workspace.js'
