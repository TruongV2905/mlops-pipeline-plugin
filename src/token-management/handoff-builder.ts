import path from 'node:path'
import type { AgentId, RunRecord } from '../contracts.js'
import { GuardrailError, PluginError } from '../errors.js'
import { StateStore } from '../state-store.js'
import { WorkspaceRegistry } from '../workspace.js'
import type { StructuredHandoff } from './types.js'

export async function buildStructuredHandoff(
  store: StateStore,
  workspaces: WorkspaceRegistry,
  run: RunRecord,
  from: AgentId,
  to: AgentId,
  nextAction: string,
  decisionSummary: string,
): Promise<StructuredHandoff> {
  const results = store.listEvents(run.workspaceId, run.runId).filter((event) => event.type === 'TOOL_RESULT')
  const latest = (tool: string) => [...results].reverse().find((event) => event.data.tool === tool)

  const artifactRefs: string[] = []
  let datasetVersion: string | undefined
  let datasetRef: string | undefined
  let auditStatus: 'PASSED' | undefined
  let candidatePath: string | undefined
  let goldenChecksum: string | undefined

  if (from === 'data-agent' && to === 'trainer-agent') {
    const audit = latest('audit_dataset')
    if (!audit || audit.data.passed !== true || typeof audit.data.dataYaml !== 'string') {
      throw new PluginError('AUDIT_EVIDENCE_REQUIRED', 'Cannot hand off to trainer-agent without a passing audit_dataset result')
    }
    const guarded = await workspaces.guard(run.workspaceId, audit.data.dataYaml, 'read')
    datasetRef = guarded.relativePath.replace(/\\/g, '/')
    auditStatus = 'PASSED'
    const versionEvent = latest('generate_version')
    if (versionEvent && typeof versionEvent.data.versionId === 'string') {
      datasetVersion = versionEvent.data.versionId
    } else {
      datasetVersion = path.basename(path.dirname(guarded.absolutePath))
    }
    if (typeof audit.data.artifactRef === 'string') artifactRefs.push(audit.data.artifactRef)
  }

  if (from === 'trainer-agent' && to === 'evaluator-agent') {
    const training = latest('start_training')
    if (!training || training.data.status !== 'COMPLETED' || typeof training.data.candidatePath !== 'string') {
      throw new PluginError('TRAINING_EVIDENCE_REQUIRED', 'Cannot hand off to evaluator-agent without a completed training candidate')
    }
    const guarded = await workspaces.guard(run.workspaceId, training.data.candidatePath, 'read')
    candidatePath = guarded.relativePath.replace(/\\/g, '/')
    if (typeof training.data.artifactRef === 'string') artifactRefs.push(training.data.artifactRef)
    const evalBaseline = store.getEvaluation(run.workspaceId, run.runId, 'baseline')
    if (evalBaseline && typeof evalBaseline.goldenChecksum === 'string') {
      goldenChecksum = evalBaseline.goldenChecksum
    }
  }

  for (const ref of run.artifacts) {
    const guarded = await workspaces.guard(run.workspaceId, ref.path, 'read').catch(() => undefined)
    if (!guarded) {
      throw new GuardrailError('WORKSPACE_ESCAPE', `Handoff artifact escapes workspace ${run.workspaceId}`)
    }
    const rel = guarded.relativePath.replace(/\\/g, '/')
    if (!artifactRefs.includes(rel)) artifactRefs.push(rel)
  }

  return {
    schemaVersion: '1.0',
    from,
    to,
    workspaceId: run.workspaceId,
    runId: run.runId,
    traceId: run.traceId,
    nextAction,
    decisionSummary,
    ...(datasetVersion ? { datasetVersion } : {}),
    ...(datasetRef ? { datasetRef } : {}),
    ...(auditStatus ? { auditStatus } : {}),
    ...(candidatePath ? { candidatePath } : {}),
    ...(goldenChecksum ? { goldenChecksum } : {}),
    artifactRefs: artifactRefs.slice(0, 10),
  }
}
