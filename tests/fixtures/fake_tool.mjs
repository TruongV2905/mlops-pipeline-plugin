let raw = ''
for await (const chunk of process.stdin) raw += chunk
const request = JSON.parse(raw)
const envelope = (type, data) => ({
  schemaVersion: '1.0', type, workspaceId: request.workspaceId, runId: request.runId,
  traceId: request.traceId, timestamp: new Date().toISOString(), data,
})
if (request.data.action === 'invalid-json') {
  process.stdout.write('not-json\n')
} else if (request.data.action === 'no-terminal') {
  process.stdout.write(`${JSON.stringify(envelope('STAGE_PROGRESS', { ok: true }))}\n`)
} else if (request.data.action === 'error') {
  process.stdout.write(`${JSON.stringify(envelope('TOOL_ERROR', { code: 'SIMULATED', simulated: true }))}\n`)
  process.exitCode = 2
} else if (request.data.action === 'env') {
  process.stdout.write(`${JSON.stringify(envelope('TOOL_RESULT', {
    value: process.env.MLOPS_TEST_WORKSPACE_VALUE,
    googleAuthPath: process.env.GOOGLE_APPLICATION_CREDENTIALS,
    temp: process.env.TEMP,
    tmp: process.env.TMP,
    tmpdir: process.env.TMPDIR,
    mplConfigDir: process.env.MPLCONFIGDIR,
    yoloConfigDir: process.env.YOLO_CONFIG_DIR,
    serialDatasetScan: process.env.MLOPS_SERIAL_DATASET_SCAN,
  }))}\n`)
} else {
  process.stdout.write(`${JSON.stringify(envelope('STAGE_PROGRESS', { step: 1 }))}\n`)
  process.stdout.write(`${JSON.stringify(envelope('TOOL_RESULT', { ok: true, source: 'test-fixture' }))}\n`)
}
