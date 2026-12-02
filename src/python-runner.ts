import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import path from 'node:path'
import { SCHEMA_VERSION, EVENT_TYPES, type EventEnvelope, type JsonObject, type ToolExecutionResult } from './contracts.js'
import { PluginError } from './errors.js'
import { redactText } from './redaction.js'

export interface PythonRunnerOptions {
  executable?: string
  executableLocked?: boolean
  pluginRoot: string
  environment?: NodeJS.ProcessEnv
  maxStdoutBytes?: number
  maxStderrBytes?: number
}

export interface PythonRunOverrides {
  environment?: NodeJS.ProcessEnv
  executable?: string
}

export interface PythonToolRequest {
  schemaVersion: typeof SCHEMA_VERSION
  type: 'TOOL_REQUEST'
  tool: string
  workspaceId: string
  runId: string
  traceId: string
  timestamp: string
  data: JsonObject
}

export class PythonRunner {
  private readonly executable: string
  private readonly maxStdoutBytes: number
  private readonly maxStderrBytes: number

  constructor(private readonly options: PythonRunnerOptions) {
    this.executable = options.executable || process.env.PYTHON_EXECUTABLE || 'py'
    this.maxStdoutBytes = options.maxStdoutBytes ?? 10 * 1024 * 1024
    this.maxStderrBytes = options.maxStderrBytes ?? 1024 * 1024
  }

  run(
    scriptRelativePath: string,
    request: PythonToolRequest,
    timeoutMs: number,
    signal?: AbortSignal,
    onEvent?: (event: EventEnvelope) => void,
    overrides?: PythonRunOverrides,
  ): Promise<ToolExecutionResult> {
    const script = path.resolve(this.options.pluginRoot, scriptRelativePath)
    const executable = !this.options.executableLocked && overrides?.executable ? overrides.executable : this.executable
    return new Promise((resolve, reject) => {
      const started = Date.now()
      let child: ChildProcessWithoutNullStreams
      try {
        child = spawn(executable, [script], {
          cwd: this.options.pluginRoot,
          shell: false,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: {
            ...process.env,
            ...this.options.environment,
            ...overrides?.environment,
            PYTHONIOENCODING: 'utf-8',
            PYTHONUNBUFFERED: '1',
          },
        })
      } catch (error) {
        reject(new PluginError('SUBPROCESS_SPAWN_FAILED', error instanceof Error ? error.message : String(error)))
        return
      }

      const events: EventEnvelope[] = []
      let stdoutBuffer = ''
      let stdoutBytes = 0
      let stderr = ''
      let settled = false
      let timedOut = false

      const finishError = (error: PluginError) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', abortHandler)
        reject(error)
      }
      const terminate = () => killProcessTree(child)
      const timer = setTimeout(() => {
        timedOut = true
        terminate()
      }, timeoutMs)
      const abortHandler = () => terminate()
      signal?.addEventListener('abort', abortHandler, { once: true })

      child.on('error', (error) => finishError(new PluginError('SUBPROCESS_SPAWN_FAILED', error.message)))
      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBytes += chunk.length
        if (stdoutBytes > this.maxStdoutBytes) {
          terminate()
          finishError(new PluginError('OUTPUT_LIMIT_EXCEEDED', 'Python stdout exceeded the configured limit'))
          return
        }
        stdoutBuffer += chunk.toString('utf8')
        const lines = stdoutBuffer.split(/\r?\n/)
        stdoutBuffer = lines.pop() ?? ''
        for (const line of lines) {
          if (!line.trim()) continue
          try {
            const event = parseEvent(line, request)
            events.push(event)
            onEvent?.(event)
          }
          catch (error) {
            terminate()
            finishError(error instanceof PluginError ? error : new PluginError('INVALID_TOOL_OUTPUT', String(error)))
            return
          }
        }
      })
      child.stderr.on('data', (chunk: Buffer) => {
        if (Buffer.byteLength(stderr) < this.maxStderrBytes) stderr += chunk.toString('utf8')
      })
      child.on('close', (exitCode) => {
        if (settled) return
        clearTimeout(timer)
        signal?.removeEventListener('abort', abortHandler)
        if (stdoutBuffer.trim()) {
          try {
            const event = parseEvent(stdoutBuffer, request)
            events.push(event)
            onEvent?.(event)
          }
          catch (error) { finishError(error instanceof PluginError ? error : new PluginError('INVALID_TOOL_OUTPUT', String(error))); return }
        }
        if (timedOut) { finishError(new PluginError('TOOL_TIMEOUT', `Tool exceeded ${timeoutMs} ms`)); return }
        if (signal?.aborted) { finishError(new PluginError('TOOL_CANCELLED', 'Tool execution was cancelled')); return }
        const terminals = events.filter((event) => event.type === 'TOOL_RESULT' || event.type === 'TOOL_ERROR')
        if (terminals.length !== 1 || events.at(-1) !== terminals[0]) {
          finishError(new PluginError('INVALID_TOOL_OUTPUT', 'Tool must emit exactly one terminal JSONL event as its final line'))
          return
        }
        if (exitCode !== 0 && terminals[0]?.type !== 'TOOL_ERROR') {
          finishError(new PluginError('SUBPROCESS_FAILED', `Python exited with code ${exitCode}`, { stderr: redactText(stderr) }))
          return
        }
        settled = true
        resolve({ terminal: terminals[0]!, events, stderr: redactText(stderr), durationMs: Date.now() - started, exitCode })
      })

      child.stdin.on('error', () => undefined)
      child.stdin.end(`${JSON.stringify(request)}\n`, 'utf8')
    })
  }
}

function parseEvent(line: string, expected: PythonToolRequest): EventEnvelope {
  let raw: unknown
  try { raw = JSON.parse(line) }
  catch { throw new PluginError('INVALID_TOOL_OUTPUT', 'Python stdout contained a non-JSON line') }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new PluginError('INVALID_TOOL_OUTPUT', 'JSONL event must be an object')
  const item = raw as Record<string, unknown>
  if (item.schemaVersion !== SCHEMA_VERSION || !EVENT_TYPES.includes(item.type as EventEnvelope['type'])) {
    throw new PluginError('INVALID_TOOL_OUTPUT', 'JSONL event has an unsupported schemaVersion or type')
  }
  for (const key of ['workspaceId', 'runId', 'traceId'] as const) {
    if (item[key] !== expected[key]) throw new PluginError('INVALID_TOOL_OUTPUT', `JSONL event ${key} does not match its request`)
  }
  if (typeof item.timestamp !== 'string' || Number.isNaN(Date.parse(item.timestamp))) throw new PluginError('INVALID_TOOL_OUTPUT', 'Invalid event timestamp')
  if (!item.data || typeof item.data !== 'object' || Array.isArray(item.data)) throw new PluginError('INVALID_TOOL_OUTPUT', 'Event data must be an object')
  return item as unknown as EventEnvelope
}

export function killProcessTree(child: { pid?: number | undefined; killed?: boolean; kill: (signal?: NodeJS.Signals) => boolean }): void {
  if (!child.pid || child.killed) return
  if (process.platform === 'win32') {
    let killer: ReturnType<typeof spawn> | undefined
    try {
      killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' })
      killer.on('error', () => {
        try { child.kill('SIGKILL') } catch {}
      })
      killer.on('close', (code) => {
        if (code !== 0 && !child.killed) {
          try { child.kill('SIGKILL') } catch {}
        }
      })
      killer.unref()
    } catch {
      try { child.kill('SIGKILL') } catch {}
    }
  } else {
    try { process.kill(-child.pid, 'SIGTERM') } catch { child.kill('SIGTERM') }
  }
}
