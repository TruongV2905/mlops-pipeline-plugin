import { spawn, spawnSync } from 'node:child_process'
import { accessSync, constants as fsConstants, existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { RuntimeRoleMode } from './contracts.js'
import { loadEnvFile } from './env-file.js'
import { GuardrailError, PluginError, ValidationError } from './errors.js'
import { killProcessTree } from './python-runner.js'
import { redactText } from './redaction.js'
import { WorkspaceRegistry } from './workspace.js'

const CORE_PYTHON_PACKAGES = [
  'Pillow==13.0.0',
  'pillow-heif==1.9.0',
  'google-genai==3.6.1',
  'google-api-python-client==2.202.0',
  'google-auth==2.63.1',
  'roboflow==1.7.4',
  'psutil==7.1.3',
  'PyYAML==6.0.3',
] as const

const FULL_PYTHON_PACKAGES = [
  ...CORE_PYTHON_PACKAGES,
  'ultralytics==8.4.224',
] as const

export const CUDA_TORCH_INDEX_URL = 'https://download.pytorch.org/whl/cu130'
export const CUDA_TORCH_PACKAGES = ['torch==2.14.1', 'torchvision==0.29.1'] as const

export type PythonBootstrapProfile = 'core' | 'full' | 'gpu'

const CORE_REQUIRED_MODULES = [
  'PIL',
  'pillow_heif',
  'google.genai',
  'googleapiclient',
  'google.auth',
  'roboflow',
  'psutil',
  'yaml',
] as const

const FULL_REQUIRED_MODULES = [
  ...CORE_REQUIRED_MODULES,
  'ultralytics',
] as const

export interface BootstrapConfigRecord {
  workspaceRoot?: string
  runtimeAgentRole?: RuntimeRoleMode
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
  reused?: boolean
  installer?: 'reused' | 'uv' | 'pip'
  cudaEnabled?: boolean
  warnings?: string[]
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
    const workspaceRoot = typeof rec.workspaceRoot === 'string' && rec.workspaceRoot.trim()
      ? path.resolve(rec.workspaceRoot.trim())
      : undefined
    const runtimeAgentRole = parseRuntimeRoleMode(typeof rec.runtimeAgentRole === 'string' ? rec.runtimeAgentRole : undefined)
    if (!workspaceRoot && !runtimeAgentRole) return undefined
    return {
      ...(workspaceRoot ? { workspaceRoot } : {}),
      ...(runtimeAgentRole ? { runtimeAgentRole } : {}),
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
): Promise<BootstrapConfigRecord & { workspaceRoot: string }> {
  const resolved = validateBootstrapWorkspaceRoot(workspaceRoot, pluginRoot)
  await mkdir(resolved, { recursive: true })
  await mkdir(path.dirname(bootstrapPath), { recursive: true })
  const existing = await loadBootstrapConfig(bootstrapPath)
  const record: BootstrapConfigRecord & { workspaceRoot: string } = {
    workspaceRoot: resolved,
    ...(existing?.runtimeAgentRole ? { runtimeAgentRole: existing.runtimeAgentRole } : {}),
    updatedAt: new Date().toISOString(),
  }
  const tmpPath = `${bootstrapPath}.tmp`
  await writeFile(tmpPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
  await rename(tmpPath, bootstrapPath)
  return record
}

export async function saveBootstrapRuntimeRole(
  runtimeAgentRole: RuntimeRoleMode,
  bootstrapPath = defaultBootstrapPath(),
): Promise<BootstrapConfigRecord & { runtimeAgentRole: RuntimeRoleMode }> {
  await mkdir(path.dirname(bootstrapPath), { recursive: true })
  const existing = await loadBootstrapConfig(bootstrapPath)
  const record: BootstrapConfigRecord & { runtimeAgentRole: RuntimeRoleMode } = {
    ...(existing?.workspaceRoot ? { workspaceRoot: existing.workspaceRoot } : {}),
    runtimeAgentRole,
    updatedAt: new Date().toISOString(),
  }
  const tmpPath = `${bootstrapPath}.tmp`
  await writeFile(tmpPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
  await rename(tmpPath, bootstrapPath)
  return record
}

function parseRuntimeRoleMode(value: string | undefined): RuntimeRoleMode | undefined {
  if (value === 'data-agent' || value === 'trainer-agent' || value === 'evaluator-agent' || value === 'all') {
    return value
  }
  return undefined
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
  healthEnvironment?: NodeJS.ProcessEnv
  profile?: PythonBootstrapProfile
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
      const probe = probePython(cmd, options.pluginRoot, {
        ...(options.healthEnvironment ? { environment: options.healthEnvironment } : {}),
        ...(options.profile ? { profile: options.profile } : {}),
      })
      if (probe.available) return { ...probe, source: 'system-probe' }
    }
    return {
      executable: process.platform === 'win32' ? 'py' : 'python3',
      source: 'fallback',
      available: false,
    }
  }

  const chosen = candidates[0]!
  const probe = probePython(chosen.executable, options.pluginRoot, {
    ...(options.healthEnvironment ? { environment: options.healthEnvironment } : {}),
    ...(options.profile ? { profile: options.profile } : {}),
  })
  return { ...probe, source: chosen.source }
}

export function probePython(
  executable: string,
  pluginRoot: string,
  options: { environment?: NodeJS.ProcessEnv; profile?: PythonBootstrapProfile } = {},
): Omit<PythonProbeResult, 'source'> {
  const environment = { ...process.env, ...options.environment }
  const ver = spawnSync(executable, ['--version'], {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5_000,
    env: environment,
  })
  if (ver.status !== 0) {
    return { executable, available: false }
  }
  const version = (ver.stdout || ver.stderr || '').trim()
  const healthScript = path.join(pluginRoot, 'scripts', 'health_check.py')
  if (!existsSync(healthScript)) {
    return { executable, available: true, version }
  }
  const healthProfile = options.profile === 'core' ? 'core' : 'full'
  const hc = spawnSync(executable, [healthScript, '--profile', healthProfile], {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10_000,
    env: environment,
  })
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
    if (!existsSync(path.join(wsPath, 'config.yaml')) || !existsSync(path.join(wsPath, 'AGENTS.md'))) continue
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
  const healthEnvironment = options.workspaceRoot
    ? await loadHealthEnvironment(options.workspaceRoot)
    : process.env
  const python = resolvePythonExecutableInfo({
    pluginRoot: options.pluginRoot,
    ...(options.workspaceRoot ? { workspaceRoot: options.workspaceRoot } : {}),
    ...(options.directPythonExecutable ? { directExecutable: options.directPythonExecutable } : {}),
    ...(process.env.PYTHON_EXECUTABLE ? { processEnvExecutable: process.env.PYTHON_EXECUTABLE } : {}),
    healthEnvironment,
    profile: 'core',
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

async function loadHealthEnvironment(workspaceRoot: string): Promise<NodeJS.ProcessEnv> {
  const merged: NodeJS.ProcessEnv = { ...process.env }
  const mergeFile = async (filePath: string) => {
    try {
      const values = await loadEnvFile(filePath)
      for (const [key, value] of Object.entries(values)) {
        if (value.trim()) merged[key] = value.trim()
      }
    } catch {
      // Workspace discovery reports malformed/unreadable env files separately.
    }
  }
  await mergeFile(path.join(workspaceRoot, '.env'))
  if (!existsSync(workspaceRoot)) return merged
  const entries = await readdir(workspaceRoot, { withFileTypes: true })
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue
    await mergeFile(path.join(workspaceRoot, entry.name, '.env'))
  }
  return merged
}

export function hasRequiredProfileModules(
  healthCheck: Record<string, unknown> | undefined,
  profile: PythonBootstrapProfile,
): boolean {
  if (!healthCheck || healthCheck.supportedPython !== true) return false
  const modules = healthCheck.modules
  if (!modules || typeof modules !== 'object' || Array.isArray(modules)) return false
  const record = modules as Record<string, unknown>
  const required = profile === 'core' ? CORE_REQUIRED_MODULES : FULL_REQUIRED_MODULES
  if (!required.every((name) => record[name] === true)) return false
  if (profile === 'gpu') {
    const torchInfo = healthCheck.torch
    if (!torchInfo || typeof torchInfo !== 'object' || Array.isArray(torchInfo)) return false
    const torchRecord = torchInfo as Record<string, unknown>
    return torchRecord.cudaAvailable === true && Boolean(torchRecord.cudaBuild)
  }
  return true
}

export function extractProbeWarnings(healthCheck: Record<string, unknown> | undefined, profile: PythonBootstrapProfile): string[] {
  if (!healthCheck) return []
  const warnings = Array.isArray(healthCheck.warnings)
    ? healthCheck.warnings.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : []
  const result = new Set(warnings)
  if (profile !== 'core') {
    const torchInfo = healthCheck.torch
    if (torchInfo && typeof torchInfo === 'object' && !Array.isArray(torchInfo)) {
      const torchRecord = torchInfo as Record<string, unknown>
      if (torchRecord.installed === true && !torchRecord.cudaBuild) {
        result.add('cpu_torch_detected')
      }
    }
  }
  return [...result]
}

export function hasNvidiaGpu(): boolean {
  const res = spawnSync('nvidia-smi', ['--query-gpu=name', '--format=csv,noheader'], {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 2_000,
  })
  return res.status === 0 && (res.stdout || '').trim().length > 0
}

export function buildPythonInstallPlan(options: {
  installer: 'pip' | 'uv'
  profile: PythonBootstrapProfile
  cuda: boolean
  pipCacheDir: string
  venvPython?: string
  reqPath?: string
}): string[][] {
  const { installer, profile, cuda, pipCacheDir, venvPython, reqPath } = options
  const packages = profile === 'core' ? CORE_PYTHON_PACKAGES : FULL_PYTHON_PACKAGES
  const shouldInstallCuda = profile === 'gpu' || (profile === 'full' && cuda)

  if (installer === 'uv') {
    if (!venvPython) throw new Error('venvPython is required for uv install plans')
    const base = ['pip', 'install', '--python', venvPython]
    const steps: string[][] = []
    if (shouldInstallCuda) {
      steps.push([...base, '--index-url', CUDA_TORCH_INDEX_URL, ...CUDA_TORCH_PACKAGES])
    }
    if (!shouldInstallCuda && profile === 'full' && reqPath && existsSync(reqPath)) {
      steps.push([...base, '-r', reqPath])
    } else {
      steps.push([...base, ...packages])
    }
    return steps
  }

  const base = ['-m', 'pip', 'install', '--no-input', '--disable-pip-version-check', '--progress-bar', 'off', '--prefer-binary', '--cache-dir', pipCacheDir]
  const steps: string[][] = []
  if (shouldInstallCuda) {
    steps.push([...base, '--index-url', CUDA_TORCH_INDEX_URL, ...CUDA_TORCH_PACKAGES])
  }
  if (!shouldInstallCuda && profile === 'full' && reqPath && existsSync(reqPath)) {
    steps.push([...base, '-r', reqPath])
  } else {
    steps.push([...base, ...packages])
  }
  return steps
}

export async function bootstrapPythonVirtualEnv(options: {
  pluginRoot: string
  workspaceRoot: string
  basePython?: string
  profile?: PythonBootstrapProfile
  cuda?: boolean
  timeoutMs?: number
  signal?: AbortSignal
  reuseExisting?: boolean
  force?: boolean
  useUv?: boolean
  pipCacheDir?: string
}): Promise<PythonProbeResult> {
  const targetVenv = path.join(options.workspaceRoot, '.venv')
  const venvPython = venvPythonPath(options.workspaceRoot)
  const pluginVenvPython = venvPythonPath(options.pluginRoot)
  const reqPath = path.join(options.pluginRoot, 'requirements.txt')
  const profile: PythonBootstrapProfile = options.profile ?? 'full'
  const cudaEnabled = profile === 'gpu' ? true : profile === 'core' ? false : (options.cuda ?? hasNvidiaGpu())
  const effectiveReuseProfile: PythonBootstrapProfile = profile === 'full' && cudaEnabled ? 'gpu' : profile
  const timeoutMs = Math.max(30_000, Math.min(options.timeoutMs ?? 600_000, 1_800_000))
  const reuseExisting = options.reuseExisting ?? true
  const force = options.force ?? false

  const base = options.basePython
    ?? resolvePythonExecutableInfo({
      pluginRoot: options.pluginRoot,
      ...(process.env.PYTHON_EXECUTABLE ? { processEnvExecutable: process.env.PYTHON_EXECUTABLE } : {}),
    })

  const finalizeProbe = (
    probe: Omit<PythonProbeResult, 'source'>,
    source: PythonProbeResult['source'],
    reused: boolean,
    installer: 'reused' | 'uv' | 'pip',
  ): PythonProbeResult => {
    const warnings = extractProbeWarnings(probe.healthCheck, profile)
    return {
      ...probe,
      source,
      reused,
      installer,
      cudaEnabled,
      ...(warnings.length > 0 ? { warnings } : {}),
    }
  }

  if (!force) {
    if (existsSync(venvPython)) {
      const wsProbe = probePython(venvPython, options.pluginRoot, { profile })
      if (wsProbe.available && hasRequiredProfileModules(wsProbe.healthCheck, effectiveReuseProfile)) {
        return finalizeProbe(wsProbe, 'workspace-venv', true, 'reused')
      }
    }
    if (reuseExisting) {
      const reusableCandidates: Array<{ executable: string; source: PythonProbeResult['source'] }> = []
      const seenExecutables = new Set<string>()
      const addCandidate = (executable: string, source: PythonProbeResult['source']) => {
        const key = normalizedPath(executable)
        if (seenExecutables.has(key)) return
        seenExecutables.add(key)
        reusableCandidates.push({ executable, source })
      }
      if (process.env.PYTHON_EXECUTABLE?.trim()) {
        addCandidate(process.env.PYTHON_EXECUTABLE.trim(), 'process-env')
      }
      if (existsSync(pluginVenvPython)) {
        addCandidate(pluginVenvPython, 'plugin-venv')
      }
      if (typeof base === 'string') {
        addCandidate(base, 'direct-config')
      } else if (base.available && (base.source !== 'system-probe' || !existsSync(pluginVenvPython))) {
        addCandidate(base.executable, base.source)
      }
      for (const candidate of reusableCandidates) {
        const probe = probePython(candidate.executable, options.pluginRoot, { profile })
        if (probe.available && hasRequiredProfileModules(probe.healthCheck, effectiveReuseProfile)) {
          return finalizeProbe(probe, candidate.source, true, 'reused')
        }
      }
    }
  }

  const baseExec = typeof base === 'string' ? base : base.executable
  if (typeof base !== 'string' && !base.available) {
    throw new PluginError('PYTHON_NOT_FOUND', `No Python >= 3.11 interpreter found (probed ${baseExec})`)
  }

  const resolvedBaseExec = resolveActualPythonExecutable(baseExec) ?? baseExec
  const pipCacheDir = options.pipCacheDir?.trim()
    || process.env.PIP_CACHE_DIR?.trim()
    || path.join(os.homedir(), '.mlops-pipeline', 'pip-cache')
  await mkdir(pipCacheDir, { recursive: true })
  const installerEnv: NodeJS.ProcessEnv = { PIP_CACHE_DIR: pipCacheDir }

  const uvAvailable = options.useUv ?? isCommandAvailable('uv', ['--version'])
  if (uvAvailable) {
    const installedWithUv = await tryBootstrapWithUv({
      targetVenv,
      venvPython,
      baseExec: resolvedBaseExec,
      reqPath,
      profile,
      cuda: cudaEnabled,
      pipCacheDir,
      timeoutMs,
      ...(options.signal ? { signal: options.signal } : {}),
      extraEnv: installerEnv,
    })
    if (installedWithUv) {
      const probe = probePython(venvPython, options.pluginRoot, { profile })
      return finalizeProbe(probe, 'workspace-venv', false, 'uv')
    }
  }

  if (!existsSync(venvPython)) {
    const venvRes = await runBoundedCommand(resolvedBaseExec, ['-m', 'venv', targetVenv], 120_000, options.signal, installerEnv)
    if (venvRes.exitCode !== 0) {
      throw new PluginError('PYTHON_BOOTSTRAP_FAILED', formatCommandFailure('Failed to create virtualenv', venvRes))
    }
  }

  const pipCheck = await runBoundedCommand(venvPython, ['-m', 'pip', '--version'], 20_000, options.signal, installerEnv)
  if (pipCheck.exitCode !== 0) {
    const ensure = await runBoundedCommand(venvPython, ['-m', 'ensurepip', '--upgrade'], 120_000, options.signal, installerEnv)
    if (ensure.exitCode !== 0) {
      throw new PluginError('PYTHON_BOOTSTRAP_FAILED', formatCommandFailure('Failed to initialize pip in .venv', ensure))
    }
  }

  const installSteps = buildPythonInstallPlan({
    installer: 'pip',
    profile,
    cuda: cudaEnabled,
    pipCacheDir,
    reqPath,
  })
  for (const installArgs of installSteps) {
    const installRes = await runBoundedCommand(venvPython, installArgs, timeoutMs, options.signal, installerEnv)
    if (installRes.exitCode !== 0) {
      const hint = profile === 'core'
        ? ''
        : ' (Tip: retry with profile="core" for lightweight packages first, install `uv` for faster wheel installs, or increase timeoutSeconds)'
      throw new PluginError('PYTHON_BOOTSTRAP_FAILED', `${formatCommandFailure('Failed to install Python dependencies', installRes)}${hint}`)
    }
  }

  const probe = probePython(venvPython, options.pluginRoot, { profile })
  return finalizeProbe(probe, 'workspace-venv', false, 'pip')
}

async function tryBootstrapWithUv(options: {
  targetVenv: string
  venvPython: string
  baseExec: string
  reqPath: string
  profile: PythonBootstrapProfile
  cuda: boolean
  pipCacheDir: string
  timeoutMs: number
  signal?: AbortSignal
  extraEnv: NodeJS.ProcessEnv
}): Promise<boolean> {
  if (!existsSync(options.venvPython)) {
    const venvRes = await runBoundedCommand(
      'uv',
      ['venv', options.targetVenv, '--python', options.baseExec, '--allow-existing'],
      120_000,
      options.signal,
      options.extraEnv,
    )
    if (venvRes.exitCode !== 0 || !existsSync(options.venvPython)) {
      return false
    }
  }

  const steps = buildPythonInstallPlan({
    installer: 'uv',
    profile: options.profile,
    cuda: options.cuda,
    pipCacheDir: options.pipCacheDir,
    venvPython: options.venvPython,
    reqPath: options.reqPath,
  })
  for (const installArgs of steps) {
    const installRes = await runBoundedCommand('uv', installArgs, options.timeoutMs, options.signal, options.extraEnv)
    if (installRes.exitCode !== 0) return false
  }
  return true
}

function isCommandAvailable(executable: string, args: readonly string[]): boolean {
  const res = spawnSync(executable, [...args], {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore'],
    timeout: 2_000,
  })
  return res.status === 0
}

function resolveActualPythonExecutable(executable: string): string | undefined {
  const res = spawnSync(executable, ['-c', 'import sys; print(sys.executable)'], {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 3_000,
  })
  if (res.status !== 0) return undefined
  const resolved = (res.stdout || '').trim()
  return resolved.length > 0 ? resolved : undefined
}

interface BoundedCommandOutcome {
  exitCode: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  timedOut: boolean
  cancelled: boolean
  errorMessage?: string
}

export async function runBoundedCommand(
  executable: string,
  args: readonly string[],
  timeoutMs: number,
  abortSignal?: AbortSignal,
  extraEnv?: NodeJS.ProcessEnv,
): Promise<BoundedCommandOutcome> {
  if (abortSignal?.aborted) {
    return { exitCode: null, signal: null, stdout: '', stderr: '', timedOut: false, cancelled: true, errorMessage: 'Operation was cancelled' }
  }
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let cancelled = false
    let settled = false
    const maxBytes = 64 * 1024

    let child: ReturnType<typeof spawn>
    try {
      child = spawn(executable, [...args], {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...extraEnv, PIP_DISABLE_PIP_VERSION_CHECK: '1', PYTHONUNBUFFERED: '1' },
      })
    } catch (error) {
      resolve({
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        cancelled: false,
        errorMessage: error instanceof Error ? error.message : String(error),
      })
      return
    }

    const terminate = () => {
      killProcessTree(child)
      const forceTimer = setTimeout(() => {
        if (!settled) {
          try { child.kill('SIGKILL') } catch {}
          child.stdout?.destroy()
          child.stderr?.destroy()
        }
      }, 1_000)
      forceTimer.unref()
    }
    const timer = setTimeout(() => {
      timedOut = true
      terminate()
    }, timeoutMs)
    const onAbort = () => {
      cancelled = true
      terminate()
    }
    abortSignal?.addEventListener('abort', onAbort, { once: true })

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = appendTail(stdout, chunk.toString('utf8'), maxBytes)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = appendTail(stderr, chunk.toString('utf8'), maxBytes)
    })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      abortSignal?.removeEventListener('abort', onAbort)
      resolve({
        exitCode: null,
        signal: null,
        stdout: redactText(stdout),
        stderr: redactText(stderr),
        timedOut,
        cancelled,
        errorMessage: error.message,
      })
    })
    child.on('close', (exitCode, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      abortSignal?.removeEventListener('abort', onAbort)
      resolve({
        exitCode,
        signal,
        stdout: redactText(stdout),
        stderr: redactText(stderr),
        timedOut,
        cancelled,
      })
    })
  })
}

function appendTail(current: string, chunk: string, maxChars: number): string {
  const combined = current + chunk
  return combined.length > maxChars ? combined.slice(-maxChars) : combined
}

function formatCommandFailure(prefix: string, outcome: BoundedCommandOutcome): string {
  if (outcome.timedOut) return `${prefix}: command timed out and process tree was terminated`
  if (outcome.cancelled) return `${prefix}: command was cancelled`
  if (outcome.errorMessage) return `${prefix}: ${outcome.errorMessage}`
  const detail = (outcome.stderr || outcome.stdout).trim().split(/\r?\n/).slice(-12).join(' | ')
  const codePart = `exitCode=${String(outcome.exitCode)}${outcome.signal ? ` signal=${outcome.signal}` : ''}`
  return detail ? `${prefix} (${codePart}): ${detail}` : `${prefix} (${codePart})`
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
