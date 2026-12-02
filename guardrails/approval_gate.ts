import { createHash, randomUUID } from 'node:crypto'
import type { ApprovalBinding, ApprovalRecord, JsonValue } from '../src/contracts.js'
import { ApprovalError } from '../src/errors.js'
import { StateStore } from '../src/state-store.js'

export class ApprovalGate {
  constructor(private readonly store: StateStore) {}

  grant(binding: ApprovalBinding, grantedBy: string, ttlMs = 15 * 60_000): ApprovalRecord {
    if (!grantedBy.trim()) throw new ApprovalError('INVALID_APPROVER', 'A trusted approver identity is required')
    const now = new Date()
    const record: ApprovalRecord = {
      ...binding,
      approvalId: randomUUID(),
      grantedBy,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
    }
    this.store.saveApproval(record)
    return record
  }

  consume(approvalId: string | undefined, expected: ApprovalBinding): ApprovalRecord {
    if (!approvalId) throw new ApprovalError('APPROVAL_REQUIRED', `Approval is required for ${expected.action}`)
    const record = this.store.getApproval(approvalId)
    if (!record) throw new ApprovalError('APPROVAL_NOT_FOUND', 'Approval does not exist')
    if (record.workspaceId !== expected.workspaceId || record.runId !== expected.runId || record.action !== expected.action || record.configHash !== expected.configHash) {
      throw new ApprovalError('APPROVAL_BINDING_MISMATCH', 'Approval is not bound to this exact workspace, run, action and configuration')
    }
    if (record.consumedAt) throw new ApprovalError('APPROVAL_REPLAY', 'Approval was already consumed')
    if (record.deniedAt) throw new ApprovalError('APPROVAL_DENIED', 'Approval was denied')
    if (Date.parse(record.expiresAt) <= Date.now()) throw new ApprovalError('APPROVAL_EXPIRED', 'Approval has expired')
    const consumedAt = new Date().toISOString()
    if (!this.store.consumeApproval(approvalId, consumedAt)) throw new ApprovalError('APPROVAL_REPLAY', 'Approval could not be consumed atomically')
    return { ...record, consumedAt }
  }

  deny(approvalId: string): ApprovalRecord {
    const record = this.store.getApproval(approvalId)
    if (!record) throw new ApprovalError('APPROVAL_NOT_FOUND', 'Approval does not exist')
    const deniedAt = new Date().toISOString()
    if (!this.store.denyApproval(approvalId, deniedAt)) throw new ApprovalError('APPROVAL_ALREADY_SETTLED', 'Approval was already consumed or denied')
    return { ...record, deniedAt }
  }
}

export function hashApprovalConfig(value: JsonValue): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex')
}

function stableStringify(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key]!)}`).join(',')}}`
  }
  return JSON.stringify(value)
}
