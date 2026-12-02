import { readFile } from 'node:fs/promises'
import { createPluginCore } from './index.js'
import { hashApprovalConfig } from '../guardrails/approval_gate.js'
import type { JsonValue } from './contracts.js'

const [command, ...rest] = process.argv.slice(2)
const args = parseArgs(rest)

async function main(): Promise<void> {
  const workspaceRoot = required('workspace-root')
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
    throw new Error('Usage: create-run | transition | approve | deny | status')
  } finally { core.close() }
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
