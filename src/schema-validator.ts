import type { JsonSchema, JsonValue } from './contracts.js'
import { ValidationError } from './errors.js'

export function validateSchema(schema: JsonSchema, value: unknown, path = '$'): asserts value is JsonValue {
  if (schema.enum && !schema.enum.some((item) => deepEqual(item, value))) {
    throw new ValidationError(`${path} must be one of the allowed values`)
  }
  if (!schema.type) return

  if (schema.type === 'object') {
    if (!isObject(value)) throw new ValidationError(`${path} must be an object`)
    for (const key of schema.required ?? []) {
      if (!(key in value)) throw new ValidationError(`${path}.${key} is required`)
    }
    for (const [key, child] of Object.entries(schema.properties ?? {})) {
      if (key in value) validateSchema(child, value[key], `${path}.${key}`)
    }
    if (schema.additionalProperties === false) {
      const allowed = new Set(Object.keys(schema.properties ?? {}))
      const unknown = Object.keys(value).find((key) => !allowed.has(key))
      if (unknown) throw new ValidationError(`${path}.${unknown} is not allowed`)
    }
    return
  }
  if (schema.type === 'array') {
    if (!Array.isArray(value)) throw new ValidationError(`${path} must be an array`)
    if (schema.items) value.forEach((item, index) => validateSchema(schema.items!, item, `${path}[${index}]`))
    return
  }
  if (schema.type === 'string') {
    if (typeof value !== 'string') throw new ValidationError(`${path} must be a string`)
    if (schema.minLength !== undefined && value.length < schema.minLength) throw new ValidationError(`${path} is too short`)
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) throw new ValidationError(`${path} has an invalid format`)
    return
  }
  if (schema.type === 'number' || schema.type === 'integer') {
    if (typeof value !== 'number' || !Number.isFinite(value) || (schema.type === 'integer' && !Number.isInteger(value))) {
      throw new ValidationError(`${path} must be a ${schema.type}`)
    }
    if (schema.minimum !== undefined && value < schema.minimum) throw new ValidationError(`${path} is below the minimum`)
    if (schema.maximum !== undefined && value > schema.maximum) throw new ValidationError(`${path} is above the maximum`)
    return
  }
  if (schema.type === 'boolean' && typeof value !== 'boolean') throw new ValidationError(`${path} must be a boolean`)
  if (schema.type === 'null' && value !== null) throw new ValidationError(`${path} must be null`)
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function deepEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}
