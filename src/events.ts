import { EventEmitter } from 'node:events'
import { SCHEMA_VERSION, type EventEnvelope, type EventType, type JsonObject } from './contracts.js'
import { StateStore } from './state-store.js'
import { redact } from './redaction.js'

export class EventBus {
  private readonly emitter = new EventEmitter()
  constructor(private readonly store: StateStore) {}

  emit(type: EventType, identity: { workspaceId: string; runId: string; traceId: string }, data: JsonObject): EventEnvelope {
    const event = this.store.appendEvent({
      schemaVersion: SCHEMA_VERSION,
      type,
      ...identity,
      timestamp: new Date().toISOString(),
      data: redact(data) as JsonObject,
    })
    this.emitter.emit('event', event)
    return event
  }

  ingest(event: EventEnvelope): EventEnvelope {
    const stored = this.store.appendEvent({ ...event, data: redact(event.data) as JsonObject })
    this.emitter.emit('event', stored)
    return stored
  }

  on(listener: (event: EventEnvelope) => void): () => void {
    this.emitter.on('event', listener)
    return () => this.emitter.off('event', listener)
  }
}
