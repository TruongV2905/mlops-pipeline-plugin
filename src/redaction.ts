const SECRET_KEY = /(api[_-]?key|token|secret|authorization|credential|password)/i
const NON_SECRET_TOKEN_TELEMETRY_KEY = /^(tokenUsage|.*Tokens)$/i
const BEARER = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi

function isSecretKey(key: string, child: unknown): boolean {
  if (!SECRET_KEY.test(key)) return false
  if (NON_SECRET_TOKEN_TELEMETRY_KEY.test(key) && typeof child !== 'string') return false
  return true
}

export function redact(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(BEARER, 'Bearer [REDACTED]')
  if (Array.isArray(value)) return value.map(redact)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, isSecretKey(key, child) ? '[REDACTED]' : redact(child)]))
  }
  return value
}

export function redactText(value: string): string {
  return value.replace(BEARER, 'Bearer [REDACTED]').replace(/((?:api[_-]?key|token|secret|password)\s*[=:]\s*)\S+/gi, '$1[REDACTED]')
}
