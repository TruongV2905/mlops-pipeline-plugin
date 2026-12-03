import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { mountDshTools, type DshContext } from '../../src/adapters/dsh.js'
import { bootstrapPythonVirtualEnv, Config, getOnboardingStatus, hasRequiredProfileModules, listDiscoveredWorkspaces, resolvePythonExecutableInfo, runBoundedCommand } from '../../src/index.js'
import { buildPythonInstallPlan, CUDA_TORCH_INDEX_URL, CUDA_TORCH_PACKAGES, extractProbeWarnings } from '../../src/bootstrap.js'
import { GuardrailError, ValidationError } from '../../src/errors.js'
import { createWorkspace } from '../helpers.js'

interface RegisteredTool {
  name: string
  execute: (args: Record<string, unknown>, exec: { signal?: AbortSignal }) => Promise<unknown>
}

function createFakeDshContext(): { ctx: DshContext; tools: Map<string, RegisteredTool>; dispose: () => void } {
  const tools = new Map<string, RegisteredTool>()
  let disposer: (() => void) | undefined
  const ctx = {
    tools: {
      register(def: RegisteredTool) {
        tools.set(def.name, def)
        return () => { tools.delete(def.name) }
      },
    },
    effect(factory: () => void | (() => void)) {
      disposer = factory() || undefined
    },
  } as unknown as DshContext
  return { ctx, tools, dispose: () => disposer?.() }
}

test('Config schema accepts empty install-time config without crashing DSH enable', () => {
  const parsed = Config({})
  assert.equal(parsed.runtimeAgentRole, undefined)
  assert.equal(parsed.workspaceRoot, undefined)
})

test('DSH zero-CLI onboarding lifecycle: install -> configure -> init_workspace -> create_run -> run tool', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'mlops-onboard-'))
  const userWorkspaceRoot = path.join(temp, 'AI_Thuc_Chien')
  const bootstrapPath = path.join(temp, 'bootstrap.json')
  const { ctx, tools, dispose } = createFakeDshContext()

  const oldRole = process.env.MLOPS_RUNTIME_AGENT_ROLE
  const oldRoot = process.env.MLOPS_WORKSPACE_ROOT
  const oldCompatRoot = process.env.WORKSPACE_ROOT
  delete process.env.MLOPS_RUNTIME_AGENT_ROLE
  delete process.env.MLOPS_WORKSPACE_ROOT
  delete process.env.WORKSPACE_ROOT

  try {
    // 1) Enable with zero workspaceRoot configured (simulating fresh DSH UI install)
    const initialCore = await mountDshTools(ctx, {
      pluginRoot: process.cwd(),
      pythonExecutable: process.execPath,
      bootstrapPath,
    })
    assert.equal(initialCore, undefined)
    assert.ok(tools.has('mlops_onboarding_status'))
    assert.ok(tools.has('configure_workspace_root'))
    assert.ok(tools.has('init_workspace'))
    assert.ok(tools.has('create_run'))

    // 2) Status reports NEEDS_WORKSPACE_ROOT
    const status1 = await tools.get('mlops_onboarding_status')!.execute({}, {}) as { status: string; ready: boolean }
    assert.equal(status1.status, 'NEEDS_WORKSPACE_ROOT')
    assert.equal(status1.ready, false)

    // Pipeline tool fails clearly before onboarding
    await assert.rejects(
      tools.get('scan_images')!.execute({ workspaceId: 'oyster-v1', runId: 'r1', source: 'images/incoming' }, {}),
      (err: unknown) => err instanceof ValidationError && /onboarding required/i.test(err.message),
    )

    // Drive root or plugin root cannot be chosen as workspaceRoot
    await assert.rejects(
      tools.get('configure_workspace_root')!.execute({ workspaceRoot: path.parse(temp).root }, {}),
      (err: unknown) => err instanceof GuardrailError && err.code === 'INVALID_WORKSPACE_ROOT',
    )
    await assert.rejects(
      tools.get('configure_workspace_root')!.execute({ workspaceRoot: process.cwd() }, {}),
      (err: unknown) => err instanceof GuardrailError && err.code === 'INVALID_WORKSPACE_ROOT',
    )

    // 3) Configure workspaceRoot from DSH UI/chat without CLI or restart
    const status2 = await tools.get('configure_workspace_root')!.execute({ workspaceRoot: userWorkspaceRoot }, {}) as { status: string; workspaceRoot: string }
    assert.equal(status2.status, 'NEEDS_WORKSPACE_INIT')
    assert.equal(status2.workspaceRoot, path.resolve(userWorkspaceRoot))

    // 4) Scaffold workspace directly via tool
    const created = await tools.get('init_workspace')!.execute({
      workspaceId: 'oyster-v1',
      domain: 'oyster-mushroom',
      classes: ['pinhead', 'mature'],
      minRecallByClass: { mature: 0.85 },
    }, {}) as { workspaceId: string; classes: string[] }
    assert.equal(created.workspaceId, 'oyster-v1')
    assert.deepEqual(created.classes, ['pinhead', 'mature'])

    const listed = await tools.get('list_workspaces')!.execute({}, {}) as { workspaces: Array<{ workspaceId: string; valid: boolean }> }
    assert.equal(listed.workspaces.length, 1)
    assert.equal(listed.workspaces[0]?.workspaceId, 'oyster-v1')
    assert.equal(listed.workspaces[0]?.valid, true)

    const status3 = await tools.get('mlops_onboarding_status')!.execute({}, {}) as { status: string; ready: boolean }
    assert.equal(status3.status, 'READY')
    assert.equal(status3.ready, true)

    // 5) Create run directly via tool
    const run = await tools.get('create_run')!.execute({ workspaceId: 'oyster-v1', runId: 'r_ui_01' }, {}) as { runId: string; stage: string }
    assert.equal(run.runId, 'r_ui_01')
    assert.equal(run.stage, 'DISCOVERED')

    dispose()
    assert.equal(tools.size, 0)
  } finally {
    if (oldRole === undefined) delete process.env.MLOPS_RUNTIME_AGENT_ROLE
    else process.env.MLOPS_RUNTIME_AGENT_ROLE = oldRole
    if (oldRoot === undefined) delete process.env.MLOPS_WORKSPACE_ROOT
    else process.env.MLOPS_WORKSPACE_ROOT = oldRoot
    if (oldCompatRoot === undefined) delete process.env.WORKSPACE_ROOT
    else process.env.WORKSPACE_ROOT = oldCompatRoot
  }
})

test('configure_workspace_root rejects changing an admin-locked workspaceRoot', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'mlops-locked-root-'))
  const lockedRoot = path.join(temp, 'locked')
  await mkdir(lockedRoot, { recursive: true })
  const { ctx, tools, dispose } = createFakeDshContext()

  const core = await mountDshTools(ctx, {
    workspaceRoot: lockedRoot,
    pluginRoot: process.cwd(),
    pythonExecutable: process.execPath,
  })
  await assert.rejects(
    tools.get('configure_workspace_root')!.execute({ workspaceRoot: path.join(temp, 'other') }, {}),
    (err: unknown) => err instanceof GuardrailError && err.code === 'WORKSPACE_ROOT_LOCKED',
  )
  dispose()
  core.close()
})

test('resolvePythonExecutableInfo auto-detects workspace .venv before plugin .venv', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'mlops-py-detect-'))
  const wsRoot = path.join(temp, 'ws')
  const venvPy = process.platform === 'win32'
    ? path.join(wsRoot, '.venv', 'Scripts', 'python.exe')
    : path.join(wsRoot, '.venv', 'bin', 'python')
  await mkdir(path.dirname(venvPy), { recursive: true })
  await writeFile(venvPy, 'placeholder', 'utf8')

  const detected = resolvePythonExecutableInfo({
    pluginRoot: temp,
    workspaceRoot: wsRoot,
  })
  assert.equal(detected.executable, venvPy)
  assert.equal(detected.source, 'workspace-venv')
})

test('workspace discovery ignores runtime output directories that are not workspaces', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mlops-discovery-'))
  await createWorkspace(root, 'real-workspace')
  await mkdir(path.join(root, 'runs', 'eval'), { recursive: true })
  await mkdir(path.join(root, 'reports'), { recursive: true })
  const workspaces = await listDiscoveredWorkspaces(root)
  assert.deepEqual(workspaces.map((item) => item.workspaceId), ['real-workspace'])
  assert.equal(workspaces[0]?.valid, true)
})

test('runBoundedCommand terminates hanging subprocesses on timeout and AbortSignal', async () => {
  const timedOut = await runBoundedCommand(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], 150)
  assert.equal(timedOut.timedOut, true)
  assert.equal(timedOut.cancelled, false)

  const controller = new AbortController()
  setTimeout(() => controller.abort(), 80)
  const cancelled = await runBoundedCommand(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], 10_000, controller.signal)
  assert.equal(cancelled.cancelled, true)
})

test('hasRequiredProfileModules distinguishes core vs full requirements', () => {
  const coreOnly = {
    supportedPython: true,
    modules: {
      PIL: true,
      pillow_heif: true,
      'google.genai': true,
      googleapiclient: true,
      'google.auth': true,
      roboflow: true,
      psutil: true,
      yaml: true,
      ultralytics: false,
    },
  }
  assert.equal(hasRequiredProfileModules(coreOnly, 'core'), true)
  assert.equal(hasRequiredProfileModules(coreOnly, 'full'), false)
  assert.equal(hasRequiredProfileModules({ ...coreOnly, modules: { ...coreOnly.modules, ultralytics: true } }, 'full'), true)
  assert.equal(hasRequiredProfileModules({ ...coreOnly, modules: { ...coreOnly.modules, ultralytics: true }, torch: { installed: true, cudaBuild: null, cudaAvailable: false } }, 'gpu'), false)
  assert.equal(hasRequiredProfileModules({ ...coreOnly, modules: { ...coreOnly.modules, ultralytics: true }, torch: { installed: true, cudaBuild: '13.0', cudaAvailable: true } }, 'gpu'), true)
  assert.equal(hasRequiredProfileModules({ ...coreOnly, supportedPython: false }, 'core'), false)
  assert.equal(hasRequiredProfileModules(undefined, 'core'), false)
})

test('buildPythonInstallPlan pins CUDA torch and torchvision before ultralytics for GPU profiles', () => {
  const pipGpuPlan = buildPythonInstallPlan({
    installer: 'pip',
    profile: 'gpu',
    cuda: true,
    pipCacheDir: 'C:\\cache',
  })
  assert.equal(pipGpuPlan.length, 2)
  assert.ok(pipGpuPlan[0]?.includes(CUDA_TORCH_INDEX_URL))
  for (const pkg of CUDA_TORCH_PACKAGES) assert.ok(pipGpuPlan[0]?.includes(pkg))
  assert.ok(pipGpuPlan[1]?.includes('ultralytics==8.4.224'))

  const uvGpuPlan = buildPythonInstallPlan({
    installer: 'uv',
    profile: 'full',
    cuda: true,
    pipCacheDir: 'C:\\cache',
    venvPython: 'C:\\ws\\.venv\\Scripts\\python.exe',
  })
  assert.equal(uvGpuPlan.length, 2)
  assert.ok(uvGpuPlan[0]?.includes(CUDA_TORCH_INDEX_URL))
  assert.ok(uvGpuPlan[1]?.includes('ultralytics==8.4.224'))

  const cpuWarnings = extractProbeWarnings({ torch: { installed: true, cudaBuild: null, cudaAvailable: false } }, 'full')
  assert.deepEqual(cpuWarnings, ['cpu_torch_detected'])
})

test('onboarding health check receives workspace env and core profile', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'mlops-health-env-'))
  const pluginRoot = path.join(temp, 'plugin')
  const workspaceRoot = path.join(temp, 'workspaces')
  await mkdir(path.join(pluginRoot, 'scripts'), { recursive: true })
  const workspace = await createWorkspace(workspaceRoot, 'health')
  await writeFile(path.join(workspace, '.env'), [
    'GEMINI_API_KEY=test-gemini',
    'GEMINI_MODEL=test-model',
    'ROBOFLOW_API_KEY=test-roboflow',
    'GOOGLE_APPLICATION_CREDENTIALS=credentials.json',
    '',
  ].join('\n'), 'utf8')
  await writeFile(
    path.join(pluginRoot, 'scripts', 'health_check.py'),
    `const profileIndex = process.argv.indexOf('--profile')
const profile = profileIndex >= 0 ? process.argv[profileIndex + 1] : 'missing'
console.log(JSON.stringify({
  supportedPython: true,
  profile,
  configuration: {
    GEMINI_API_KEY: Boolean(process.env.GEMINI_API_KEY),
    ROBOFLOW_API_KEY: Boolean(process.env.ROBOFLOW_API_KEY),
    GOOGLE_APPLICATION_CREDENTIALS: Boolean(process.env.GOOGLE_APPLICATION_CREDENTIALS),
  },
  geminiModelConfigured: Boolean(process.env.GEMINI_MODEL),
  modules: { PIL: true, psutil: true, yaml: true, ultralytics: false },
  localReady: profile === 'core',
}))\n`,
    'utf8',
  )

  const status = await getOnboardingStatus({
    pluginRoot,
    workspaceRoot,
    workspaceRootLocked: false,
    directPythonExecutable: process.execPath,
  })
  const health = status.python.healthCheck as {
    profile: string
    configuration: Record<string, boolean>
    geminiModelConfigured: boolean
    localReady: boolean
  }
  assert.equal(health.profile, 'core')
  assert.deepEqual(health.configuration, {
    GEMINI_API_KEY: true,
    ROBOFLOW_API_KEY: true,
    GOOGLE_APPLICATION_CREDENTIALS: true,
  })
  assert.equal(health.geminiModelConfigured, true)
  assert.equal(health.localReady, true)
})

test('bootstrapPythonVirtualEnv reuses an already-ready Python environment without recreating .venv', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'mlops-py-reuse-'))
  const pluginRoot = path.join(temp, 'plugin')
  const workspaceRoot = path.join(temp, 'ws')
  await mkdir(path.join(pluginRoot, 'scripts'), { recursive: true })
  await mkdir(workspaceRoot, { recursive: true })
  await writeFile(
    path.join(pluginRoot, 'scripts', 'health_check.py'),
    `console.log(JSON.stringify({ supportedPython: true, modules: { PIL: true, pillow_heif: true, "google.genai": true, googleapiclient: true, "google.auth": true, roboflow: true, ultralytics: true, psutil: true, yaml: true } }))\n`,
    'utf8',
  )

  const oldPy = process.env.PYTHON_EXECUTABLE
  process.env.PYTHON_EXECUTABLE = process.execPath
  try {
    const result = await bootstrapPythonVirtualEnv({
      pluginRoot,
      workspaceRoot,
      profile: 'full',
      cuda: false,
    })
    assert.equal(result.available, true)
    assert.equal(result.reused, true)
    assert.equal(result.installer, 'reused')
    assert.equal(result.source, 'process-env')
    assert.equal(result.executable, process.execPath)
    assert.equal(existsSync(path.join(workspaceRoot, '.venv')), false)
  } finally {
    if (oldPy === undefined) delete process.env.PYTHON_EXECUTABLE
    else process.env.PYTHON_EXECUTABLE = oldPy
  }
})
