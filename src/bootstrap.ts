import { spawnSync } from 'node:child_process'
import { accessSync, constants as fsConstants, existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { loadEnvFile } from './env-file.js'
import { GuardrailError, PluginError, ValidationError } from './errors.js'
import { WorkspaceRegistry } from './workspace.js'

export interface BootstrapConfigRecord {
  workspaceRoot: string
  updatedAt: string
}

export interface DiscoveredWorkspaceSummary {
  workspaceId: string
  valid: boolean
  domain?: string
  classes?: string[]
  mode?: 'local' | 'cloud'
  error?: string
  envConfigured: {
    hasEnvFile: boolean
    geminiConfigured: boolean
    roboflowConfigured: boolean
    driveCredentialsConfigured: boolean
  }
}

export interface PythonProbeResult {
  executable: string
  source: 'direct-config' | 'process-env' | 'workspace-env' | 'workspace-venv' | 'plugin-venv' | 'system-probe' | 'fallback'
  available: boolean
  version?: string
  healthCheck?: Record<string, unknown>
}

export interface OnboardingStatusReport {
  ready: boolean
  status: 'READY' | 'NEEDS_WORKSPACE_ROOT' | 'NEEDS_WORKSPACE_INIT' | 'NEEDS_PYTHON'
  workspaceRoot: string | null
  workspaceRootLocked: boolean
  python: PythonProbeResult
  workspaces: DiscoveredWorkspaceSummary[]
  nextSteps: string[]
}

export function defaultBootstrapPath(): string {
  return process.env.MLOPS_BOOTSTRAP_PATH?.trim() || path.join(os.homedir(), '.mlops-pipeline', 'bootstrap.json')
}

export async function loadBootstrapConfig(bootstrapPath = defaultBootstrapPath()): Promise<BootstrapConfigRecord | undefined> {
  try {
    const raw = await readFile(bootstrapPath, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const rec = parsed as Record<string, unknown>
    if (typeof rec.workspaceRoot !== 'string' || !rec.workspaceRoot.trim()) return undefined
    return {
      workspaceRoot: path.resolve(rec.workspaceRoot.trim()),
      updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : new Date().toISOString(),
    }
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
}

export async function saveBootstrapWorkspaceRoot(
  workspaceRoot: string,
  pluginRoot: string,
  bootstrapPath = defaultBootstrapPath(),
): Promise<BootstrapConfigRecord> {
  const resolved = validateBootstrapWorkspaceRoot(workspaceRoot, pluginRoot)
  await mkdir(resolved, { recursive: true })
  await mkdir(path.dirname(bootstrapPath), { recursive: true })
  const record: BootstrapConfigRecord = { workspaceRoot: resolved, updatedAt: new Date().toISOString() }
  const tmpPath = `${bootstrapPath}.tmp`
  await writeFile(tmpPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
  await rename(tmpPath, bootstrapPath)
  return record
}

export function validateBootstrapWorkspaceRoot(candidate: string, pluginRoot: string): string {
  if (!candidate || typeof candidate !== 'string' || !candidate.trim() || candidate.includes('\0')) {
    throw new ValidationError('workspaceRoot must be a non-empty directory path')
  }
  const resolved = path.resolve(candidate.trim())
  if (!path.isAbsolute(resolved)) {
    throw new ValidationError('workspaceRoot must be an absolute path')
  }
  const parsed = path.parse(resolved)
  if (resolved === parsed.root) {
    throw new GuardrailError('INVALID_WORKSPACE_ROOT', 'workspaceRoot cannot be a filesystem drive root')
  }
  const resolvedPlugin = path.resolve(pluginRoot)
  if (normalizedPath(resolved) === normalizedPath(resolvedPlugin) || isSubPath(resolvedPlugin, resolved)) {
    throw new GuardrailError('INVALID_WORKSPACE_ROOT', 'workspaceRoot cannot be inside the plugin installation directory')
  }
  const forbiddenNames = process.platform === 'win32'
    ? [process.env.WINDIR ?? 'C:\\Windows', process.env.ProgramFiles ?? 'C:\\Program Files', process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)']
    : ['/usr', '/etc', '/bin', '/sbin', '/var', '/System']
  for (const forbidden of forbiddenNames) {
    const absForbidden = path.resolve(forbidden)
    if (normalizedPath(resolved) === normalizedPath(absForbidden) || isSubPath(absForbidden, resolved)) {
      throw new GuardrailError('INVALID_WORKSPACE_ROOT', 'workspaceRoot cannot target a system directory')
    }
  }
  return resolved
}

export function resolvePythonExecutableInfo(options: {
  pluginRoot: string
  workspaceRoot?: string
  directExecutable?: string
  processEnvExecutable?: string
  workspaceEnvExecutable?: string
}): PythonProbeResult {
  const candidates: Array<{ executable: string; source: PythonProbeResult['source'] }> = []
  if (options.directExecutable?.trim()) {
    candidates.push({ executable: options.directExecutable.trim(), source: 'direct-config' })
  }
  if (options.processEnvExecutable?.trim()) {
    candidates.push({ executable: options.processEnvExecutable.trim(), source: 'process-env' })
  }
  if (options.workspaceEnvExecutable?.trim()) {
    candidates.push({ executable: options.workspaceEnvExecutable.trim(), source: 'workspace-env' })
  }
  if (options.workspaceRoot) {
    const wsVenv = venvPythonPath(options.workspaceRoot)
    if (existsSync(wsVenv)) candidates.push({ executable: wsVenv, source: 'workspace-venv' })
  }
  const pluginVenv = venvPythonPath(options.pluginRoot)
  if (existsSync(pluginVenv)) candidates.push({ executable: pluginVenv, source: 'plugin-venv' })

  if (candidates.length === 0) {
    const systemCandidates = process.platform === 'win32' ? ['py', 'python', 'python3'] : ['python3', 'python']
    for (const cmd of systemCandidates) {
      const probe = probePython(cmd, options.pluginRoot)
      if (probe.available) return { ...probe, source: 'system-probe' }
    }
    return {
      executable: process.platform === 'win32' ? 'py' : 'python3',
      source: 'fallback',
      available: false,
    }
  }

  const chosen = candidates[0]!
  const probe = probePython(chosen.executable, options.pluginRoot)
  return { ...probe, source: chosen.source }
}

export function probePython(executable: string, pluginRoot: string): Omit<PythonProbeResult, 'source'> {
  const ver = spawnSync(executable, ['--version'], { encoding: 'utf8', shell: false, windowsHide: true, timeout: 5_000 })
  if (ver.status !== 0) {
    return { executable, available: false }
  }
  const version = (ver.stdout || ver.stderr || '').trim()
  const healthScript = path.join(pluginRoot, 'scripts', 'health_check.py')
  if (!existsSync(healthScript)) {
    return { executable, available: true, version }
  }
  const hc = spawnSync(executable, [healthScript], { encoding: 'utf8', shell: false, windowsHide: true, timeout: 10_000 })
  if (hc.status === 0 && hc.stdout) {
    try {
      const healthCheck = JSON.parse(hc.stdout) as Record<string, unknown>
      return { executable, available: true, version, healthCheck }
    } catch {
      return { executable, available: true, version }
    }
  }
  return { executable, available: true, version }
}

export async function listDiscoveredWorkspaces(workspaceRoot: string): Promise<DiscoveredWorkspaceSummary[]> {
  if (!existsSync(workspaceRoot)) return []
  const registry = await WorkspaceRegistry.create(workspaceRoot)
  const entries = await readdir(registry.root, { withFileTypes: true })
  const summaries: DiscoveredWorkspaceSummary[] = []

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const wsPath = path.join(registry.root, entry.name)
    const envPath = path.join(wsPath, '.env')
    const hasEnvFile = existsSync(envPath)
    let envValues: Record<string, string> = {}
    if (hasEnvFile) {
      try {
        envValues = await loadEnvFile(envPath)
      } catch {
        envValues = {}
      }
    }
    const envConfigured = {
      hasEnvFile,
      geminiConfigured: Boolean(envValues.GEMINI_API_KEY?.trim() && envValues.GEMINI_MODEL?.trim()),
      roboflowConfigured: Boolean(envValues.ROBOFLOW_API_KEY?.trim()),
      driveCredentialsConfigured: Boolean(envValues.GOOGLE_APPLICATION_CREDENTIALS?.trim()),
    }

    try {
      const resolved = await registry.resolve(entry.name, true)
      summaries.push({
        workspaceId: resolved.id,
        valid: true,
        domain: resolved.config.domain,
        classes: resolved.config.classes,
        mode: resolved.config.mode,
        envConfigured,
      })
    } catch (error) {
      summaries.push({
        workspaceId: entry.name,
        valid: false,
        error: error instanceof Error ? error.message : String(error),
        envConfigured,
      })
    }
  }
  return summaries.sort((a, b) => a.workspaceId.localeCompare(b.workspaceId))
}

export async function getOnboardingStatus(options: {
  pluginRoot: string
  workspaceRoot?: string
  workspaceRootLocked: boolean
  directPythonExecutable?: string
}): Promise<OnboardingStatusReport> {
  const python = resolvePythonExecutableInfo({
    pluginRoot: options.pluginRoot,
    ...(options.workspaceRoot ? { workspaceRoot: options.workspaceRoot } : {}),
    ...(options.directPythonExecutable ? { directExecutable: options.directPythonExecutable } : {}),
    ...(process.env.PYTHON_EXECUTABLE ? { processEnvExecutable: process.env.PYTHON_EXECUTABLE } : {}),
  })

  if (!options.workspaceRoot) {
    return {
      ready: false,
      status: 'NEEDS_WORKSPACE_ROOT',
      workspaceRoot: null,
      workspaceRootLocked: options.workspaceRootLocked,
      python,
      workspaces: [],
      nextSteps: [
        'Call configure_workspace_root with an absolute directory path (e.g. D:\\AI_Thuc_Chien) or set workspaceRoot in DSH config.',
        'Then call init_workspace to scaffold your first project workspace without using a developer CLI.',
      ],
    }
  }

  const workspaces = await listDiscoveredWorkspaces(options.workspaceRoot)
  const validWorkspaces = workspaces.filter((item) => item.valid)
  if (validWorkspaces.length === 0) {
    return {
      ready: false,
      status: 'NEEDS_WORKSPACE_INIT',
      workspaceRoot: options.workspaceRoot,
      workspaceRootLocked: options.workspaceRootLocked,
      python,
      workspaces,
      nextSteps: [
        'Call init_workspace with workspaceId, domain, and classes to create your first workspace.',
        ...(!python.available ? ['Call bootstrap_python_env({ confirm: true }) or configure Python >= 3.11.'] : []),
      ],
    }
  }

  if (!python.available) {
    return {
      ready: false,
      status: 'NEEDS_PYTHON',
      workspaceRoot: options.workspaceRoot,
      workspaceRootLocked: options.workspaceRootLocked,
      python,
      workspaces,
      nextSteps: [
        'Install Python >= 3.11 and run bootstrap_python_env({ confirm: true }) or set pythonExecutable.',
      ],
    }
  }

  return {
    ready: true,
    status: 'READY',
    workspaceRoot: options.workspaceRoot,
    workspaceRootLocked: options.workspaceRootLocked,
    python,
    workspaces,
    nextSteps: [
      'Call create_run({ workspaceId }) to start a pipeline run, then invoke tools like hello_world or scan_images.',
    ],
  }
}

export function bootstrapPythonVirtualEnv(options: {
  pluginRoot: string
  workspaceRoot: string
  basePython?: string
}): PythonProbeResult {
  const targetVenv = path.join(options.workspaceRoot, '.venv')
  const venvPython = venvPythonPath(options.workspaceRoot)
  const reqPath = path.join(options.pluginRoot, 'requirements.txt')
  if (!existsSync(reqPath)) {
    throw new PluginError('REQUIREMENTS_MISSING', 'Plugin requirements.txt was not found')
  }

  const base = options.basePython
    ?? resolvePythonExecutableInfo({
      pluginRoot: options.pluginRoot,
      ...(process.env.PYTHON_EXECUTABLE ? { processEnvExecutable: process.env.PYTHON_EXECUTABLE } : {}),
    })
  const baseExec = typeof base === 'string' ? base : base.executable

  if (!existsSync(venvPython)) {
    const createVenv = spawnSync(baseExec, ['-m', 'venv', targetVenv], {
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 120_000,
    })
    if (createVenv.status !== 0) {
      throw new PluginError('PYTHON_BOOTSTRAP_FAILED', `Failed to create virtualenv: ${(createVenv.stderr || createVenv.stdout || '').trim()}`)
    }
  }

  const install = spawnSync(venvPython, ['-m', 'pip', 'install', '-r', reqPath], {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 600_000,
  })
  if (install.status !== 0) {
    throw new PluginError('PYTHON_BOOTSTRAP_FAILED', `Failed to install requirements: ${(install.stderr || install.stdout || '').trim()}`)
  }

  const probe = probePython(venvPython, options.pluginRoot)
  return { ...probe, source: 'workspace-venv' }
}

export function isWritableDirectory(dirPath: string): boolean {
  try {
    accessSync(dirPath, fsConstants.W_OK)
    return true
  } catch {
    return false
  }
}

function venvPythonPath(baseDir: string): string {
  return process.platform === 'win32'
    ? path.join(baseDir, '.venv', 'Scripts', 'python.exe')
    : path.join(baseDir, '.venv', 'bin', 'python')
}

function normalizedPath(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value
}

function isSubPath(parent: string, target: string): boolean {
  const rel = path.relative(parent, target)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}
