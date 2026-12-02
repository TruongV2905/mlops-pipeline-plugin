import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { ValidationError } from './errors.js'

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/

export function filterNonEmptyEnv(values: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(values)) {
    if (value.trim().length > 0) result[key] = value.trim()
  }
  return result
}

export function resolveEnvPath(value: string, baseDir: string): string {
  if (path.isAbsolute(value)) return value
  return value.includes('/') || value.includes('\\') || value.startsWith('.')
    ? path.resolve(baseDir, value)
    : value
}

export function resolveEnvPaths(values: Record<string, string>, baseDir: string): Record<string, string> {
  const result = { ...values }
  if (result.GOOGLE_APPLICATION_CREDENTIALS && !path.isAbsolute(result.GOOGLE_APPLICATION_CREDENTIALS)) {
    result.GOOGLE_APPLICATION_CREDENTIALS = path.resolve(baseDir, result.GOOGLE_APPLICATION_CREDENTIALS)
  }
  if (result.PYTHON_EXECUTABLE) {
    result.PYTHON_EXECUTABLE = resolveEnvPath(result.PYTHON_EXECUTABLE, baseDir)
  }
  return result
}

/**
 * Reads a dotenv file without mutating process.env.
 * Missing files are optional; malformed files fail closed with a line number.
 */
export async function loadEnvFile(filePath: string): Promise<Record<string, string>> {
  let source: string
  try {
    source = await readFile(filePath, 'utf8')
  } catch (error) {
    if (isMissingFile(error)) return {}
    throw error
  }

  const values: Record<string, string> = {}
  const lines = source.replace(/^\uFEFF/, '').split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    let line = lines[index]!.trim()
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('export ')) line = line.slice(7).trimStart()

    const separator = line.indexOf('=')
    if (separator <= 0) throw invalidLine(filePath, index + 1)
    const key = line.slice(0, separator).trim()
    if (!ENV_KEY.test(key)) throw invalidLine(filePath, index + 1)

    values[key] = parseValue(line.slice(separator + 1), filePath, index + 1)
  }
  return values
}

function parseValue(raw: string, filePath: string, lineNumber: number): string {
  const value = raw.trim()
  if (!value) return ''

  if (value.startsWith("'")) {
    const end = value.indexOf("'", 1)
    if (end < 0 || !isEmptyOrComment(value.slice(end + 1))) throw invalidLine(filePath, lineNumber)
    return value.slice(1, end)
  }

  if (value.startsWith('"')) {
    const end = findClosingDoubleQuote(value)
    if (end < 0 || !isEmptyOrComment(value.slice(end + 1))) throw invalidLine(filePath, lineNumber)
    return value.slice(1, end).replace(/\\([\\"nrt])/g, (_match, character: string) => {
      if (character === 'n') return '\n'
      if (character === 'r') return '\r'
      if (character === 't') return '\t'
      return character
    })
  }

  return value.replace(/\s+#.*$/, '').trimEnd()
}

function findClosingDoubleQuote(value: string): number {
  let escaped = false
  for (let index = 1; index < value.length; index += 1) {
    const character = value[index]!
    if (character === '"' && !escaped) return index
    if (character === '\\' && !escaped) escaped = true
    else escaped = false
  }
  return -1
}

function isEmptyOrComment(value: string): boolean {
  const remainder = value.trim()
  return remainder.length === 0 || remainder.startsWith('#')
}

function invalidLine(filePath: string, lineNumber: number): ValidationError {
  return new ValidationError(`Invalid dotenv syntax at line ${lineNumber}`, { filePath, lineNumber })
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}
