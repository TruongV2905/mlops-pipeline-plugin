import { readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { parse } from 'yaml'
import type { WorkspaceConfig } from './contracts.js'
import { ValidationError } from './errors.js'
import { guardWorkspacePath, type GuardedPath } from '../guardrails/workspace_guard.js'
import type { MutationOperation } from '../guardrails/protected_paths.js'

const REQUIRED_DIRS = [
  'images/incoming',
  'images/processed',
  'images/borderline',
  'images/rejected',
  'datasets',
  'models/production',
  'golden_test_set/images',
  'golden_test_set/labels',
  'runs',
  'artifacts',
] as const

export interface ResolvedWorkspace {
  id: string
  root: string
  config: WorkspaceConfig
  agentsFile: string
}

export class WorkspaceRegistry {
  readonly root: string
  private readonly cache = new Map<string, ResolvedWorkspace>()

  private constructor(root: string) {
    this.root = root
  }

  static async create(root: string): Promise<WorkspaceRegistry> {
    if (!root) throw new ValidationError('WORKSPACE_ROOT is required')
    return new WorkspaceRegistry(await realpath(path.resolve(root)))
  }

  async resolve(workspaceId: string, refresh = false): Promise<ResolvedWorkspace> {
    validateWorkspaceId(workspaceId)
    if (!refresh) {
      const cached = this.cache.get(workspaceId)
      if (cached) return cached
    }
    const guarded = await guardWorkspacePath(this.root, workspaceId, 'read')
    const configPath = path.join(guarded.absolutePath, 'config.yaml')
    const agentsFile = path.join(guarded.absolutePath, 'AGENTS.md')
    let raw: unknown
    try {
      raw = parse(await readFile(configPath, 'utf8'))
      await readFile(agentsFile, 'utf8')
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new ValidationError(`Workspace ${workspaceId} is missing a readable config.yaml or AGENTS.md`, { reason })
    }
    const config = validateWorkspaceConfig(raw, workspaceId)
    const requiredLayout = [
      path.join(config.paths.images, 'incoming'), path.join(config.paths.images, 'processed'),
      path.join(config.paths.images, 'borderline'), path.join(config.paths.images, 'rejected'),
      config.paths.datasets, path.join(config.paths.models, 'production'),
      path.join(config.paths.goldenTestSet, 'images'), path.join(config.paths.goldenTestSet, 'labels'),
      config.paths.runs, config.paths.artifacts,
    ]
    for (const relative of requiredLayout) {
      try {
        const item = await guardWorkspacePath(guarded.absolutePath, relative, 'read')
        if (!(await stat(item.absolutePath)).isDirectory()) throw new Error('not a directory')
      } catch (error) {
        throw new ValidationError(`Workspace ${workspaceId} is missing required directory ${relative}`, { reason: error instanceof Error ? error.message : String(error) })
      }
    }
    const result = { id: workspaceId, root: guarded.absolutePath, config, agentsFile }
    this.cache.set(workspaceId, result)
    return result
  }

  async guard(workspaceId: string, candidate: string, operation: MutationOperation = 'read'): Promise<GuardedPath> {
    const workspace = await this.resolve(workspaceId)
    return guardWorkspacePath(workspace.root, candidate, operation)
  }

  expectedDirectories(): readonly string[] {
    return REQUIRED_DIRS
  }
}

function validateWorkspaceId(value: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value)) {
    throw new ValidationError('workspaceId must be a simple identifier without path separators')
  }
}

function validateWorkspaceConfig(value: unknown, expectedId: string): WorkspaceConfig {
  if (!isRecord(value)) throw new ValidationError('config.yaml must contain an object')
  const requiredStrings = ['workspaceId', 'domain', 'mode'] as const
  for (const key of requiredStrings) if (typeof value[key] !== 'string' || value[key].length === 0) throw new ValidationError(`config.${key} is required`)
  if (value.workspaceId !== expectedId) throw new ValidationError('config.workspaceId does not match the registered directory')
  if (value.mode !== 'local' && value.mode !== 'cloud') throw new ValidationError('config.mode must be local or cloud')
  if (!Array.isArray(value.classes) || value.classes.length === 0 || value.classes.some((item) => typeof item !== 'string' || !item)) {
    throw new ValidationError('config.classes must be a non-empty string array')
  }
  const automation = objectAt(value, 'automation')
  const paths = objectAt(value, 'paths')
  const training = objectAt(value, 'training')
  const evaluation = objectAt(value, 'evaluation')
  const minRecallByClass = objectAt(evaluation, 'minRecallByClass')
  const requiredPaths = ['images', 'datasets', 'models', 'goldenTestSet', 'runs', 'artifacts'] as const
  for (const key of requiredPaths) {
    if (typeof paths[key] !== 'string' || path.isAbsolute(paths[key]) || paths[key].includes('..')) {
      throw new ValidationError(`config.paths.${key} must be a workspace-relative path`)
    }
  }
  const config: WorkspaceConfig = {
    workspaceId: value.workspaceId as string,
    domain: value.domain as string,
    classes: value.classes as string[],
    mode: value.mode as 'local' | 'cloud',
    automation: { enabled: booleanAt(automation, 'enabled') },
    paths: Object.fromEntries(requiredPaths.map((key) => [key, paths[key]])) as unknown as WorkspaceConfig['paths'],
    training: {
      allowCpu: booleanAt(training, 'allowCpu'),
      maxEpochs: integerAt(training, 'maxEpochs', 1),
      maxBatch: integerAt(training, 'maxBatch', 1),
      maxImageSize: integerAt(training, 'maxImageSize', 64),
      maxRetries: integerAt(training, 'maxRetries', 0, 2),
    },
    evaluation: {
      minMap50: numberAt(evaluation, 'minMap50', 0, 1),
      minRecallByClass: Object.fromEntries(Object.entries(minRecallByClass).map(([key, item]) => {
        if (typeof item !== 'number' || item < 0 || item > 1) throw new ValidationError(`config.evaluation.minRecallByClass.${key} must be 0..1`)
        return [key, item]
      })),
    },
    pollingIntervalSeconds: integerAt(value, 'pollingIntervalSeconds', 1),
    negativeImagesAllowed: booleanAt(value, 'negativeImagesAllowed'),
    minSamplesPerClass: integerAt(value, 'minSamplesPerClass', 0),
  }
  if (isRecord(value.drive)) {
    const folderId = optionalString(value.drive.folderId)
    config.drive = { ...(folderId ? { folderId } : {}) }
  }
  if (isRecord(value.roboflow)) {
    const workspaceId = optionalString(value.roboflow.workspaceId)
    const projectId = optionalString(value.roboflow.projectId)
    config.roboflow = { ...(workspaceId ? { workspaceId } : {}), ...(projectId ? { projectId } : {}) }
  }
  for (const className of Object.keys(config.evaluation.minRecallByClass)) {
    if (!config.classes.includes(className)) throw new ValidationError(`Evaluation threshold references unknown class ${className}`)
  }
  if (config.mode === 'cloud' && (!config.drive?.folderId || !config.roboflow?.workspaceId || !config.roboflow?.projectId)) {
    throw new ValidationError('Cloud workspace requires drive.folderId and roboflow workspaceId/projectId')
  }
  return config
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function objectAt(value: Record<string, unknown>, key: string): Record<string, unknown> {
  if (!isRecord(value[key])) throw new ValidationError(`config.${key} is required`)
  return value[key]
}
function booleanAt(value: Record<string, unknown>, key: string): boolean {
  if (typeof value[key] !== 'boolean') throw new ValidationError(`${key} must be boolean`)
  return value[key]
}
function numberAt(value: Record<string, unknown>, key: string, minimum: number, maximum = Number.POSITIVE_INFINITY): number {
  const item = value[key]
  if (typeof item !== 'number' || !Number.isFinite(item) || item < minimum || item > maximum) throw new ValidationError(`${key} must be between ${minimum} and ${maximum}`)
  return item
}
function integerAt(value: Record<string, unknown>, key: string, minimum: number, maximum = Number.MAX_SAFE_INTEGER): number {
  const item = numberAt(value, key, minimum, maximum)
  if (!Number.isInteger(item)) throw new ValidationError(`${key} must be an integer`)
  return item
}
function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}
