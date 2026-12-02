export class PluginError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'PluginError'
  }
}

export class ValidationError extends PluginError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('INVALID_INPUT', message, details)
    this.name = 'ValidationError'
  }
}

export class GuardrailError extends PluginError {
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(code, message, details)
    this.name = 'GuardrailError'
  }
}

export class ApprovalError extends PluginError {
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(code, message, details)
    this.name = 'ApprovalError'
  }
}
