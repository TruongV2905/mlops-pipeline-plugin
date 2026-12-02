import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ApprovalRecord, EventEnvelope, JsonObject, RunRecord, WorkspaceConfig } from './contracts.js'

export class StateStore {
  private readonly db: DatabaseSync
  private closed = false

  constructor(filename: string) {
    if (filename !== ':memory:') mkdirSync(path.dirname(path.resolve(filename)), { recursive: true })
    this.db = new DatabaseSync(filename)
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;')
    this.migrate()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS workspaces (
        workspace_id TEXT PRIMARY KEY, root TEXT NOT NULL, config_json TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS manifests (
        id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL, source_type TEXT NOT NULL,
        source_id TEXT NOT NULL DEFAULT '', sha256 TEXT NOT NULL, path TEXT, created_at TEXT NOT NULL,
        UNIQUE(workspace_id, source_type, source_id, sha256)
      );
      CREATE TABLE IF NOT EXISTS runs (
        workspace_id TEXT NOT NULL, run_id TEXT NOT NULL, trace_id TEXT NOT NULL, stage TEXT NOT NULL,
        status TEXT NOT NULL, attempts INTEGER NOT NULL, artifacts_json TEXT NOT NULL,
        decision_summary TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        PRIMARY KEY(workspace_id, run_id)
      );
      CREATE INDEX IF NOT EXISTS idx_runs_workspace_status ON runs(workspace_id, status);
      CREATE TABLE IF NOT EXISTS approvals (
        approval_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, run_id TEXT NOT NULL, action TEXT NOT NULL,
        config_hash TEXT NOT NULL, granted_by TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
        consumed_at TEXT, denied_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_approvals_binding ON approvals(workspace_id, run_id, action, config_hash);
      CREATE TABLE IF NOT EXISTS events (
        event_id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL, run_id TEXT NOT NULL,
        trace_id TEXT NOT NULL, type TEXT NOT NULL, timestamp TEXT NOT NULL, data_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_stream ON events(workspace_id, run_id, event_id);
      CREATE TABLE IF NOT EXISTS evaluations (
        id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL, run_id TEXT NOT NULL,
        model_role TEXT NOT NULL, golden_checksum TEXT NOT NULL, metrics_json TEXT NOT NULL, created_at TEXT NOT NULL,
        UNIQUE(workspace_id, run_id, model_role)
      );
    `)
  }

  upsertWorkspace(workspaceId: string, root: string, config: WorkspaceConfig): void {
    this.db.prepare(`INSERT INTO workspaces(workspace_id, root, config_json, updated_at) VALUES(?,?,?,?)
      ON CONFLICT(workspace_id) DO UPDATE SET root=excluded.root, config_json=excluded.config_json, updated_at=excluded.updated_at`)
      .run(workspaceId, root, JSON.stringify(config), new Date().toISOString())
  }

  insertManifest(workspaceId: string, sourceType: string, sourceId: string, sha256: string, filePath?: string): boolean {
    const result = this.db.prepare(`INSERT OR IGNORE INTO manifests(workspace_id, source_type, source_id, sha256, path, created_at)
      VALUES(?,?,?,?,?,?)`).run(workspaceId, sourceType, sourceId, sha256, filePath ?? null, new Date().toISOString())
    return Number(result.changes) === 1
  }

  saveRun(run: RunRecord): void {
    this.db.prepare(`INSERT INTO runs(workspace_id,run_id,trace_id,stage,status,attempts,artifacts_json,decision_summary,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(workspace_id,run_id) DO UPDATE SET trace_id=excluded.trace_id, stage=excluded.stage,
      status=excluded.status, attempts=excluded.attempts, artifacts_json=excluded.artifacts_json,
      decision_summary=excluded.decision_summary, updated_at=excluded.updated_at`)
      .run(run.workspaceId, run.runId, run.traceId, run.stage, run.status, run.attempts, JSON.stringify(run.artifacts),
        run.decisionSummary ?? null, run.createdAt, run.updatedAt)
  }

  getRun(workspaceId: string, runId: string): RunRecord | undefined {
    const row = this.db.prepare('SELECT * FROM runs WHERE workspace_id=? AND run_id=?').get(workspaceId, runId) as Record<string, unknown> | undefined
    return row ? rowToRun(row) : undefined
  }

  listRuns(workspaceId: string, limit = 100): RunRecord[] {
    const rows = this.db.prepare('SELECT * FROM runs WHERE workspace_id=? ORDER BY updated_at DESC LIMIT ?').all(workspaceId, limit) as Record<string, unknown>[]
    return rows.map(rowToRun)
  }

  activeTrainingRun(workspaceId: string): RunRecord | undefined {
    const row = this.db.prepare("SELECT * FROM runs WHERE workspace_id=? AND stage='TRAINING' AND status='ACTIVE' LIMIT 1").get(workspaceId) as Record<string, unknown> | undefined
    return row ? rowToRun(row) : undefined
  }

  saveApproval(record: ApprovalRecord): void {
    this.db.prepare(`INSERT INTO approvals(approval_id,workspace_id,run_id,action,config_hash,granted_by,created_at,expires_at,consumed_at,denied_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(record.approvalId, record.workspaceId, record.runId, record.action, record.configHash,
      record.grantedBy, record.createdAt, record.expiresAt, record.consumedAt ?? null, record.deniedAt ?? null)
  }

  getApproval(approvalId: string): ApprovalRecord | undefined {
    const row = this.db.prepare('SELECT * FROM approvals WHERE approval_id=?').get(approvalId) as Record<string, unknown> | undefined
    if (!row) return undefined
    return {
      approvalId: String(row.approval_id), workspaceId: String(row.workspace_id), runId: String(row.run_id),
      action: String(row.action), configHash: String(row.config_hash), grantedBy: String(row.granted_by),
      createdAt: String(row.created_at), expiresAt: String(row.expires_at),
      ...(row.consumed_at ? { consumedAt: String(row.consumed_at) } : {}),
      ...(row.denied_at ? { deniedAt: String(row.denied_at) } : {}),
    }
  }

  consumeApproval(approvalId: string, consumedAt: string): boolean {
    const result = this.db.prepare(`UPDATE approvals SET consumed_at=? WHERE approval_id=? AND consumed_at IS NULL AND denied_at IS NULL AND expires_at>?`)
      .run(consumedAt, approvalId, consumedAt)
    return Number(result.changes) === 1
  }

  denyApproval(approvalId: string, deniedAt: string): boolean {
    const result = this.db.prepare('UPDATE approvals SET denied_at=? WHERE approval_id=? AND consumed_at IS NULL AND denied_at IS NULL')
      .run(deniedAt, approvalId)
    return Number(result.changes) === 1
  }

  appendEvent(event: EventEnvelope): EventEnvelope {
    const result = this.db.prepare('INSERT INTO events(workspace_id,run_id,trace_id,type,timestamp,data_json) VALUES(?,?,?,?,?,?)')
      .run(event.workspaceId, event.runId, event.traceId, event.type, event.timestamp, JSON.stringify(event.data))
    const eventId = Number(result.lastInsertRowid)
    return { ...event, eventId, sequence: eventId }
  }

  listEvents(workspaceId: string, runId: string, afterEventId = 0): EventEnvelope[] {
    const rows = this.db.prepare('SELECT * FROM events WHERE workspace_id=? AND run_id=? AND event_id>? ORDER BY event_id')
      .all(workspaceId, runId, afterEventId) as Record<string, unknown>[]
    return rows.map((row) => ({
      schemaVersion: '1.0', eventId: Number(row.event_id), sequence: Number(row.event_id), type: row.type as EventEnvelope['type'],
      workspaceId: String(row.workspace_id), runId: String(row.run_id), traceId: String(row.trace_id),
      timestamp: String(row.timestamp), data: JSON.parse(String(row.data_json)) as JsonObject,
    }))
  }

  saveEvaluation(workspaceId: string, runId: string, role: string, goldenChecksum: string, metrics: JsonObject): void {
    this.db.prepare(`INSERT INTO evaluations(workspace_id,run_id,model_role,golden_checksum,metrics_json,created_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(workspace_id,run_id,model_role) DO UPDATE SET golden_checksum=excluded.golden_checksum, metrics_json=excluded.metrics_json,
      created_at=excluded.created_at`).run(workspaceId, runId, role, goldenChecksum, JSON.stringify(metrics), new Date().toISOString())
  }

  getEvaluation(workspaceId: string, runId: string, role: string): JsonObject | undefined {
    const row = this.db.prepare('SELECT model_role,golden_checksum,metrics_json FROM evaluations WHERE workspace_id=? AND run_id=? AND model_role=?')
      .get(workspaceId, runId, role) as Record<string, unknown> | undefined
    if (!row) return undefined
    return { modelRole: String(row.model_role), goldenChecksum: String(row.golden_checksum), metrics: JSON.parse(String(row.metrics_json)) as JsonObject }
  }
}

function rowToRun(row: Record<string, unknown>): RunRecord {
  return {
    workspaceId: String(row.workspace_id), runId: String(row.run_id), traceId: String(row.trace_id),
    stage: String(row.stage) as RunRecord['stage'], status: String(row.status) as RunRecord['status'], attempts: Number(row.attempts),
    artifacts: JSON.parse(String(row.artifacts_json)) as RunRecord['artifacts'], createdAt: String(row.created_at),
    updatedAt: String(row.updated_at), ...(row.decision_summary ? { decisionSummary: String(row.decision_summary) } : {}),
  }
}
