const SECRET_KEY = /(api[_-]?key|token|secret|authorization|credential|password)/i
const BEARER = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi

export function redact(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(BEARER, 'Bearer [REDACTED]')
  if (Array.isArray(value)) return value.map(redact)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, SECRET_KEY.test(key) ? '[REDACTED]' : redact(child)]))
  }
  return value
}

export function redactText(value: string): string {
  return value.replace(BEARER, 'Bearer [REDACTED]').replace(/((?:api[_-]?key|token|secret|password)\s*[=:]\s*)\S+/gi, '$1[REDACTED]')
}
