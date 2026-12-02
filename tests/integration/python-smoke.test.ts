import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createPluginCore, initWorkspace } from '../../src/index.js'
import { createWorkspace } from '../helpers.js'

const probe = spawnSync(process.env.PYTHON_EXECUTABLE || 'py', ['--version'], { shell: false, windowsHide: true })

test('real Python hello_world runs through entry point and registry', { skip: probe.status !== 0 ? 'BLOCKED: Python launcher is not installed' : false }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mlops-smoke-')); await createWorkspace(root)
  const core = await createPluginCore({ workspaceRoot: root, statePath: ':memory:', pluginRoot: process.cwd(), pythonExecutable: process.env.PYTHON_EXECUTABLE || 'py', runtimeAgentRole: 'data-agent' })
  core.orchestrator.createRun('ganoderma-v1', { runId: 'smoke', traceId: 'trace' })
  const result = await core.orchestrator.callTool('ganoderma-v1', 'smoke', 'data-agent', 'hello_world', {})
  assert.equal(result.terminal.data.status, 'SUCCESS')
  core.close()
})

test('compare_models enforces workspace minRecallByClass for non-ganoderma classes', { skip: probe.status !== 0 ? 'BLOCKED: Python launcher is not installed' : false }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mlops-compare-smoke-'))
  await initWorkspace(root, {
    workspaceId: 'oyster-v1',
    domain: 'oyster-mushroom',
    classes: ['pinhead', 'mature'],
    minRecallByClass: { mature: 0.85 },
  })
  const core = await createPluginCore({ workspaceRoot: root, statePath: ':memory:', pluginRoot: process.cwd(), pythonExecutable: process.env.PYTHON_EXECUTABLE || 'py', runtimeAgentRole: 'evaluator-agent' })
  core.orchestrator.createRun('oyster-v1', { runId: 'cmp', traceId: 'trace' })
  core.store.saveEvaluation('oyster-v1', 'cmp', 'baseline', 'abc123', {
    map50: 0.70, map50_95: 0.50, precision: 0.72, recall: 0.75, perClass: { mature: { recall: 0.80 } },
  })
  core.store.saveEvaluation('oyster-v1', 'cmp', 'candidate', 'abc123', {
    map50: 0.76, map50_95: 0.54, precision: 0.78, recall: 0.79, perClass: { mature: { recall: 0.82 } },
  })
  const result = await core.orchestrator.callTool('oyster-v1', 'cmp', 'evaluator-agent', 'compare_models', { baseline: {}, candidate: {} })
  assert.equal(result.terminal.data.recommendation, 'KEEP_BASELINE')
  assert.deepEqual(result.terminal.data.checkedClasses, ['mature'])
  core.close()
})

test('vision_triage auto gate keeps sharp subject with bokeh background and skips Gemini', { skip: probe.status !== 0 ? 'BLOCKED: Python launcher is not installed' : false }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mlops-vision-gate-'))
  const ws = (await initWorkspace(root, { workspaceId: 'oyster-v1', domain: 'oyster-mushroom', classes: ['mature'] })).workspace
  const imgPath = path.join(ws.root, 'images', 'processed', 'sharp_bokeh.jpg')
  const pyCheck = spawnSync(process.env.PYTHON_EXECUTABLE || 'py', ['-c', 'import PIL'], { shell: false, windowsHide: true })
  if (pyCheck.status !== 0) return

  const genScript = `
from PIL import Image, ImageDraw
img = Image.new("RGB", (256, 256), (120, 120, 120))
draw = ImageDraw.Draw(img)
for i in range(96, 160, 4):
    draw.rectangle([i, i, 256-i, 256-i], outline=(255, 255, 255) if (i//4)%2==0 else (0, 0, 0), width=2)
img.save(r"${imgPath}")
`
  spawnSync(process.env.PYTHON_EXECUTABLE || 'py', ['-c', genScript], { shell: false, windowsHide: true })
  const core = await createPluginCore({ workspaceRoot: root, statePath: ':memory:', pluginRoot: process.cwd(), pythonExecutable: process.env.PYTHON_EXECUTABLE || 'py', runtimeAgentRole: 'data-agent' })
  core.orchestrator.createRun('oyster-v1', { runId: 'vis', traceId: 'trace' })
  const res = await core.orchestrator.callTool('oyster-v1', 'vis', 'data-agent', 'vision_triage', {
    imagePath: 'images/processed/sharp_bokeh.jpg',
    provider: 'auto',
    context: { domain: 'oyster-mushroom' },
  })
  assert.equal(res.terminal.data.decision, 'KEPT')
  core.close()
})
