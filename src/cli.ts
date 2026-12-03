import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPluginCore, createWorkspaceWithReadiness, type InitWorkspaceOptions, type PythonBootstrapProfile } from './index.js'
import { hashApprovalConfig } from '../guardrails/approval_gate.js'
import type { JsonValue, WorkspaceMode } from './contracts.js'

const [command, ...rest] = process.argv.slice(2)
const args = parseArgs(rest)

async function main(): Promise<void> {
  const workspaceRoot = required('workspace-root')
  if (command === 'init-workspace') {
    const profileRaw = args.get('python-profile')
    if (profileRaw !== undefined && profileRaw !== 'core' && profileRaw !== 'full' && profileRaw !== 'gpu') {
      throw new Error('--python-profile must be core, full, or gpu')
    }
    const result = await createWorkspaceWithReadiness({
      pluginRoot: path.resolve(fileURLToPath(new URL('../..', import.meta.url))),
      workspaceRoot,
      initOptions: parseInitOptions(),
      ...(process.env.PYTHON_EXECUTABLE ? { directPythonExecutable: process.env.PYTHON_EXECUTABLE } : {}),
      ...(args.get('confirm-python-bootstrap') !== undefined
        ? { confirmPythonBootstrap: parseBooleanArg('confirm-python-bootstrap') }
        : {}),
      ...(profileRaw ? { pythonProfile: profileRaw as PythonBootstrapProfile } : {}),
    })
    const core = await createPluginCore({
      workspaceRoot,
      runtimeAgentRole: 'data-agent',
      ...(args.get('state') ? { statePath: args.get('state')! } : {}),
      ...(process.env.PYTHON_EXECUTABLE ? { pythonExecutable: process.env.PYTHON_EXECUTABLE } : {}),
    })
    try {
      core.store.upsertWorkspace(result.workspace.id, result.workspace.root, result.workspace.config)
    } finally {
      core.close()
    }
    console.log(JSON.stringify({
      workspaceId: result.workspace.id,
      root: result.workspace.root,
      domain: result.workspace.config.domain,
      classes: result.workspace.config.classes,
      mode: result.workspace.config.mode,
      createdDirectories: result.createdDirectories,
      createdFiles: result.createdFiles,
      skippedFiles: result.skippedFiles,
      ready: result.ready,
      status: result.status,
      rootCheck: result.rootCheck,
      pythonEnv: result.pythonEnv,
      dependencies: result.dependencies,
      hardware: result.hardware,
      nextSteps: result.nextSteps,
    }, null, 2))
    return
  }

  const core = await createPluginCore({
    workspaceRoot,
    runtimeAgentRole: 'data-agent',
    ...(args.get('state') ? { statePath: args.get('state')! } : {}),
    ...(process.env.PYTHON_EXECUTABLE ? { pythonExecutable: process.env.PYTHON_EXECUTABLE } : {}),
  })
  try {
    if (command === 'create-run') {
      const run = core.orchestrator.createRun(required('workspace'), { ...(args.get('run') ? { runId: args.get('run')! } : {}) })
      console.log(JSON.stringify(run, null, 2))
      return
    }
    if (command === 'approve') {
      const config = JSON.parse(await readFile(required('config-file'), 'utf8')) as JsonValue
      const ttlSeconds = Number(args.get('ttl-seconds') ?? '900')
      if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) throw new Error('--ttl-seconds must be positive')
      const approval = core.approvals.grant({
        workspaceId: required('workspace'), runId: required('run'), action: required('action'), configHash: hashApprovalConfig(config),
      }, required('approver'), ttlSeconds * 1000)
      console.log(JSON.stringify(approval, null, 2))
      return
    }
    if (command === 'transition') {
      const run = core.orchestrator.transition(required('workspace'), required('run'), required('stage') as import('./contracts.js').RunStage, required('summary'))
      console.log(JSON.stringify(run, null, 2)); return
    }
    if (command === 'deny') {
      console.log(JSON.stringify(core.approvals.deny(required('approval')), null, 2)); return
    }
    if (command === 'status') {
      console.log(JSON.stringify(core.store.listRuns(required('workspace')), null, 2)); return
    }
    if (command === 'usage') {
      const workspaceId = required('workspace')
      const runId = args.get('run')
      const summary = core.tokenManagement.usage.summarize(workspaceId, runId)
      const grants = runId ? core.store.sumBudgetGrants(workspaceId, runId) : 0
      const activeReservations = runId ? core.store.sumActiveBudgetReservations(workspaceId, runId) : 0
      console.log(JSON.stringify({ summary, extraBudgetGrants: grants, activeReservations }, null, 2))
      return
    }
    if (command === 'grant-budget') {
      const workspaceId = required('workspace')
      const runId = required('run')
      const approvalId = required('approval')
      const extraTokens = parseNumberArg('extra-tokens', true)
      const traceId = args.get('trace') ?? `cli_${runId}`
      const granted = core.tokenManagement.budget.approveBudgetIncrease(workspaceId, runId, traceId, approvalId, extraTokens)
      console.log(JSON.stringify(granted, null, 2))
      return
    }
    throw new Error('Usage: init-workspace | create-run | transition | approve | deny | status | usage | grant-budget')
  } finally { core.close() }
}

function parseInitOptions(): InitWorkspaceOptions {
  const modeRaw = args.get('mode')
  if (modeRaw !== undefined && modeRaw !== 'local' && modeRaw !== 'cloud') {
    throw new Error('--mode must be local or cloud')
  }
  const classesRaw = args.get('classes')
  const classes = classesRaw ? classesRaw.split(',').map((item) => item.trim()).filter(Boolean) : undefined
  const minRecallRaw = args.get('min-recall')
  const minRecallByClass = minRecallRaw ? parseRecallTargets(minRecallRaw) : undefined
  return {
    workspaceId: required('workspace'),
    ...(args.get('domain') ? { domain: args.get('domain')! } : {}),
    ...(classes ? { classes } : {}),
    ...(modeRaw ? { mode: modeRaw as WorkspaceMode } : {}),
    ...(args.get('automation') !== undefined ? { automationEnabled: parseBooleanArg('automation') } : {}),
    ...(args.get('drive-folder-id') ? { driveFolderId: args.get('drive-folder-id')! } : {}),
    ...(args.get('roboflow-workspace') ? { roboflowWorkspaceId: args.get('roboflow-workspace')! } : {}),
    ...(args.get('roboflow-project') ? { roboflowProjectId: args.get('roboflow-project')! } : {}),
    ...(args.get('allow-cpu') !== undefined ? { allowCpu: parseBooleanArg('allow-cpu') } : {}),
    ...(args.get('max-epochs') !== undefined ? { maxEpochs: parseNumberArg('max-epochs', true) } : {}),
    ...(args.get('max-batch') !== undefined ? { maxBatch: parseNumberArg('max-batch', true) } : {}),
    ...(args.get('max-image-size') !== undefined ? { maxImageSize: parseNumberArg('max-image-size', true) } : {}),
    ...(args.get('max-retries') !== undefined ? { maxRetries: parseNumberArg('max-retries', true) } : {}),
    ...(args.get('min-map50') !== undefined ? { minMap50: parseNumberArg('min-map50', false) } : {}),
    ...(minRecallByClass ? { minRecallByClass } : {}),
    ...(args.get('polling-interval') !== undefined ? { pollingIntervalSeconds: parseNumberArg('polling-interval', true) } : {}),
    ...(args.get('negative-images') !== undefined ? { negativeImagesAllowed: parseBooleanArg('negative-images') } : {}),
    ...(args.get('min-samples') !== undefined ? { minSamplesPerClass: parseNumberArg('min-samples', true) } : {}),
  }
}

function parseRecallTargets(raw: string): Record<string, number> {
  const result: Record<string, number> = {}
  for (const entry of raw.split(',').map((item) => item.trim()).filter(Boolean)) {
    const colon = entry.lastIndexOf(':')
    if (colon <= 0 || colon === entry.length - 1) throw new Error(`Invalid --min-recall entry "${entry}"; expected class:score`)
    const className = entry.slice(0, colon).trim()
    const score = Number(entry.slice(colon + 1).trim())
    if (!Number.isFinite(score) || score < 0 || score > 1) throw new Error(`Invalid recall threshold for ${className}`)
    result[className] = score
  }
  return result
}

function parseBooleanArg(key: string): boolean {
  const raw = args.get(key)
  if (raw === 'true') return true
  if (raw === 'false') return false
  throw new Error(`--${key} must be true or false`)
}

function parseNumberArg(key: string, integer: boolean): number {
  const value = Number(args.get(key))
  if (!Number.isFinite(value) || (integer && !Number.isInteger(value))) {
    throw new Error(`--${key} must be a valid ${integer ? 'integer' : 'number'}`)
  }
  return value
}

function parseArgs(values: string[]): Map<string, string> {
  const result = new Map<string, string>()
  for (let index = 0; index < values.length; index += 2) {
    const key = values[index]; const value = values[index + 1]
    if (!key?.startsWith('--') || value === undefined) throw new Error(`Invalid argument near ${key ?? '<end>'}`)
    result.set(key.slice(2), value)
  }
  return result
}
function required(key: string): string {
  const value = args.get(key)
  if (!value) throw new Error(`--${key} is required`)
  return value
}

main().catch((error) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1 })
