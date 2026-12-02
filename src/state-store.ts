import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ApprovalRecord, EventEnvelope, JsonObject, RunRecord, WorkspaceConfig } from './contracts.js'
import type { TokenUsageInput, TokenUsageRecord, VisionCacheEntry } from './token-management/types.js'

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
      CREATE TABLE IF NOT EXISTS token_usage (
        id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL, run_id TEXT NOT NULL, trace_id TEXT NOT NULL,
        request_id TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 1, agent_role TEXT NOT NULL, provider TEXT NOT NULL,
        model TEXT NOT NULL, input_tokens INTEGER, output_tokens INTEGER, cached_input_tokens INTEGER,
        reasoning_tokens INTEGER, total_tokens INTEGER, usage_source TEXT NOT NULL, duration_ms INTEGER NOT NULL,
        estimated_cost_usd REAL, created_at TEXT NOT NULL,
        UNIQUE(workspace_id, run_id, request_id, attempt)
      );
      CREATE INDEX IF NOT EXISTS idx_token_usage_run ON token_usage(workspace_id, run_id, id);
      CREATE TABLE IF NOT EXISTS token_budget_reservations (
        reservation_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, run_id TEXT NOT NULL, agent_role TEXT NOT NULL,
        reserved_tokens INTEGER NOT NULL, actual_tokens INTEGER, status TEXT NOT NULL, created_at TEXT NOT NULL, settled_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_budget_res_run ON token_budget_reservations(workspace_id, run_id, status);
      CREATE TABLE IF NOT EXISTS token_budget_grants (
        grant_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, run_id TEXT NOT NULL, approval_id TEXT NOT NULL UNIQUE,
        extra_tokens INTEGER NOT NULL, granted_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS vision_cache (
        cache_key TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, image_sha256 TEXT NOT NULL, decision TEXT NOT NULL,
        reason TEXT NOT NULL, confidence REAL, source TEXT NOT NULL, model TEXT, policy_hash TEXT NOT NULL,
        prompt_version TEXT NOT NULL, preprocessing_version TEXT NOT NULL, expires_at TEXT, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_vision_cache_ws ON vision_cache(workspace_id, image_sha256);
      CREATE TABLE IF NOT EXISTS tool_artifacts (
        artifact_ref TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, run_id TEXT NOT NULL, tool TEXT NOT NULL,
        payload_json TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tool_artifacts_run ON tool_artifacts(workspace_id, run_id, created_at);
    `)
  }

  runInTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const value = fn()
      this.db.exec('COMMIT')
      return value
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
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

  recordTokenUsage(entry: TokenUsageInput): { inserted: boolean; record: TokenUsageRecord } {
    const attempt = entry.attempt ?? 1
    const createdAt = new Date().toISOString()
    const result = this.db.prepare(`INSERT OR IGNORE INTO token_usage(
      workspace_id,run_id,trace_id,request_id,attempt,agent_role,provider,model,
      input_tokens,output_tokens,cached_input_tokens,reasoning_tokens,total_tokens,
      usage_source,duration_ms,estimated_cost_usd,created_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      entry.workspaceId, entry.runId, entry.traceId, entry.requestId, attempt, entry.agentRole,
      entry.provider, entry.model, entry.inputTokens, entry.outputTokens, entry.cachedInputTokens ?? null,
      entry.reasoningTokens ?? null, entry.totalTokens, entry.usageSource, entry.durationMs,
      entry.estimatedCostUsd ?? null, createdAt,
    )
    const row = this.db.prepare('SELECT * FROM token_usage WHERE workspace_id=? AND run_id=? AND request_id=? AND attempt=?')
      .get(entry.workspaceId, entry.runId, entry.requestId, attempt) as Record<string, unknown>
    return { inserted: Number(result.changes) === 1, record: rowToTokenUsage(row) }
  }

  listTokenUsage(workspaceId: string, runId?: string): TokenUsageRecord[] {
    const rows = runId
      ? this.db.prepare('SELECT * FROM token_usage WHERE workspace_id=? AND run_id=? ORDER BY id').all(workspaceId, runId)
      : this.db.prepare('SELECT * FROM token_usage WHERE workspace_id=? ORDER BY id').all(workspaceId)
    return (rows as Record<string, unknown>[]).map(rowToTokenUsage)
  }

  insertBudgetReservation(reservationId: string, workspaceId: string, runId: string, agentRole: string, reservedTokens: number): void {
    this.db.prepare(`INSERT INTO token_budget_reservations(reservation_id,workspace_id,run_id,agent_role,reserved_tokens,status,created_at)
      VALUES(?,?,?,?,?,'RESERVED',?)`).run(reservationId, workspaceId, runId, agentRole, reservedTokens, new Date().toISOString())
  }

  settleBudgetReservation(reservationId: string, actualTokens: number | null): boolean {
    const result = this.db.prepare(`UPDATE token_budget_reservations SET status='SETTLED', actual_tokens=?, settled_at=?
      WHERE reservation_id=? AND status='RESERVED'`).run(actualTokens, new Date().toISOString(), reservationId)
    return Number(result.changes) === 1
  }

  releaseBudgetReservation(reservationId: string): boolean {
    const result = this.db.prepare(`UPDATE token_budget_reservations SET status='RELEASED', settled_at=?
      WHERE reservation_id=? AND status='RESERVED'`).run(new Date().toISOString(), reservationId)
    return Number(result.changes) === 1
  }

  sumActiveBudgetReservations(workspaceId: string, runId: string, agentRole?: string): number {
    const row = agentRole
      ? this.db.prepare(`SELECT COALESCE(SUM(reserved_tokens), 0) AS total FROM token_budget_reservations WHERE workspace_id=? AND run_id=? AND agent_role=? AND status='RESERVED'`)
        .get(workspaceId, runId, agentRole) as Record<string, unknown>
      : this.db.prepare(`SELECT COALESCE(SUM(reserved_tokens), 0) AS total FROM token_budget_reservations WHERE workspace_id=? AND run_id=? AND status='RESERVED'`)
        .get(workspaceId, runId) as Record<string, unknown>
    return Number(row.total ?? 0)
  }

  recordBudgetGrant(grantId: string, workspaceId: string, runId: string, approvalId: string, extraTokens: number): void {
    this.db.prepare(`INSERT INTO token_budget_grants(grant_id,workspace_id,run_id,approval_id,extra_tokens,granted_at)
      VALUES(?,?,?,?,?,?)`).run(grantId, workspaceId, runId, approvalId, extraTokens, new Date().toISOString())
  }

  sumBudgetGrants(workspaceId: string, runId: string): number {
    const row = this.db.prepare('SELECT COALESCE(SUM(extra_tokens), 0) AS total FROM token_budget_grants WHERE workspace_id=? AND run_id=?')
      .get(workspaceId, runId) as Record<string, unknown>
    return Number(row.total ?? 0)
  }

  getVisionCache(cacheKey: string, nowIso = new Date().toISOString()): VisionCacheEntry | undefined {
    const row = this.db.prepare(`SELECT * FROM vision_cache WHERE cache_key=? AND (expires_at IS NULL OR expires_at>?)`)
      .get(cacheKey, nowIso) as Record<string, unknown> | undefined
    return row ? rowToVisionCache(row) : undefined
  }

  putVisionCache(entry: Omit<VisionCacheEntry, 'createdAt'>): void {
    this.db.prepare(`INSERT INTO vision_cache(
      cache_key,workspace_id,image_sha256,decision,reason,confidence,source,model,
      policy_hash,prompt_version,preprocessing_version,expires_at,created_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(cache_key) DO UPDATE SET decision=excluded.decision, reason=excluded.reason,
      confidence=excluded.confidence, source=excluded.source, model=excluded.model,
      expires_at=excluded.expires_at, created_at=excluded.created_at`).run(
      entry.cacheKey, entry.workspaceId, entry.imageSha256, entry.decision, entry.reason,
      entry.confidence, entry.source, entry.model, entry.policyHash, entry.promptVersion,
      entry.preprocessingVersion, entry.expiresAt, new Date().toISOString(),
    )
  }

  saveToolArtifact(artifactRef: string, workspaceId: string, runId: string, tool: string, payload: JsonObject): void {
    this.db.prepare(`INSERT OR REPLACE INTO tool_artifacts(artifact_ref,workspace_id,run_id,tool,payload_json,created_at)
      VALUES(?,?,?,?,?,?)`).run(artifactRef, workspaceId, runId, tool, JSON.stringify(payload), new Date().toISOString())
  }

  getToolArtifact(workspaceId: string, artifactRef: string): { artifactRef: string; workspaceId: string; runId: string; tool: string; payload: JsonObject; createdAt: string } | undefined {
    const row = this.db.prepare('SELECT * FROM tool_artifacts WHERE workspace_id=? AND artifact_ref=?')
      .get(workspaceId, artifactRef) as Record<string, unknown> | undefined
    if (!row) return undefined
    return {
      artifactRef: String(row.artifact_ref),
      workspaceId: String(row.workspace_id),
      runId: String(row.run_id),
      tool: String(row.tool),
      payload: JSON.parse(String(row.payload_json)) as JsonObject,
      createdAt: String(row.created_at),
    }
  }
}

function rowToTokenUsage(row: Record<string, unknown>): TokenUsageRecord {
  return {
    id: Number(row.id),
    workspaceId: String(row.workspace_id),
    runId: String(row.run_id),
    traceId: String(row.trace_id),
    requestId: String(row.request_id),
    attempt: Number(row.attempt),
    agentRole: String(row.agent_role) as TokenUsageRecord['agentRole'],
    provider: String(row.provider),
    model: String(row.model),
    inputTokens: row.input_tokens === null ? null : Number(row.input_tokens),
    outputTokens: row.output_tokens === null ? null : Number(row.output_tokens),
    cachedInputTokens: row.cached_input_tokens === null ? null : Number(row.cached_input_tokens),
    reasoningTokens: row.reasoning_tokens === null ? null : Number(row.reasoning_tokens),
    totalTokens: row.total_tokens === null ? null : Number(row.total_tokens),
    usageSource: String(row.usage_source) as TokenUsageRecord['usageSource'],
    durationMs: Number(row.duration_ms),
    estimatedCostUsd: row.estimated_cost_usd === null ? null : Number(row.estimated_cost_usd),
    createdAt: String(row.created_at),
  }
}

function rowToVisionCache(row: Record<string, unknown>): VisionCacheEntry {
  return {
    cacheKey: String(row.cache_key),
    workspaceId: String(row.workspace_id),
    imageSha256: String(row.image_sha256),
    decision: String(row.decision) as VisionCacheEntry['decision'],
    reason: String(row.reason),
    confidence: row.confidence === null ? null : Number(row.confidence),
    source: String(row.source),
    model: row.model === null ? null : String(row.model),
    policyHash: String(row.policy_hash),
    promptVersion: String(row.prompt_version),
    preprocessingVersion: String(row.preprocessing_version),
    expiresAt: row.expires_at === null ? null : String(row.expires_at),
    createdAt: String(row.created_at),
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
