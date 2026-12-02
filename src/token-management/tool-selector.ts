import type { AgentId, JsonSchema, RunStage, ToolDefinition } from '../contracts.js'
import { estimateJsonTokens } from './estimation.js'
import type { SelectedToolDescriptor, ToolSelectionResult } from './types.js'

const STAGE_TOOLS: Record<RunStage, readonly string[]> = {
  DISCOVERED: ['mlops_onboarding_status', 'list_workspaces', 'init_workspace', 'create_run', 'scan_images', 'drive_list', 'drive_download', 'hello_world'],
  PREPROCESSING: ['scan_images', 'process_images', 'drive_download', 'hello_world'],
  TRIAGING: ['vision_triage', 'process_images', 'read_tool_artifact', 'hello_world'],
  WAITING_ANNOTATION: ['roboflow_upload', 'verify_batch', 'drive_upload', 'read_tool_artifact'],
  WAITING_DATASET_APPROVAL: ['verify_batch', 'generate_version', 'read_tool_artifact'],
  EXPORTING: ['export_yolo', 'audit_dataset', 'read_tool_artifact'],
  AUDITING: ['audit_dataset', 'read_tool_artifact'],
  WAITING_TRAIN_APPROVAL: ['probe_hardware', 'start_training', 'read_tool_artifact'],
  TRAINING: ['start_training', 'stop_training', 'read_stderr', 'propose_heal_config', 'read_tool_artifact'],
  WAITING_RETRY_APPROVAL: ['propose_heal_config', 'read_stderr', 'start_training', 'stop_training', 'read_tool_artifact'],
  EVALUATING: ['eval_golden_set', 'compare_models', 'query_run_stats', 'generate_report', 'read_tool_artifact'],
  COMPLETED: ['query_run_stats', 'read_tool_artifact'],
  FAILED: ['read_stderr', 'propose_heal_config', 'query_run_stats', 'read_tool_artifact'],
  CANCELLED: ['stop_training', 'query_run_stats', 'read_tool_artifact'],
}

export function selectToolsForStage(
  role: AgentId,
  stage: RunStage,
  definitions: readonly ToolDefinition[],
): ToolSelectionResult {
  const authorized = definitions.filter((definition) => definition.allowedAgents.includes(role))
  const stageAllow = new Set(STAGE_TOOLS[stage])
  const selectedDefs = authorized.filter((definition) => stageAllow.has(definition.name))
  const omittedTools = authorized
    .filter((definition) => !stageAllow.has(definition.name))
    .map((definition) => definition.name)

  const fullSchemaTokens = authorized.reduce(
    (sum, item) => sum + estimateJsonTokens({ name: item.name, description: item.description, parameters: item.inputSchema }),
    0,
  )

  const tools: SelectedToolDescriptor[] = selectedDefs.map((definition) => ({
    name: definition.name,
    description: compactDescription(definition.description),
    parameters: compactSchema(definition.inputSchema),
    requiredFields: [...(definition.inputSchema.required ?? [])],
  }))

  const selectedSchemaTokens = tools.reduce(
    (sum, item) => sum + estimateJsonTokens({ name: item.name, description: item.description, parameters: item.parameters }),
    0,
  )

  return {
    role,
    stage,
    tools,
    omittedTools,
    selectionReason: `Selected ${tools.length}/${authorized.length} authorized tools for role=${role} stage=${stage}`,
    fullSchemaTokens,
    selectedSchemaTokens,
  }
}

function compactDescription(value: string): string {
  const firstSentence = value.split('. ')[0] ?? value
  return firstSentence.length > 120 ? `${firstSentence.slice(0, 117)}...` : firstSentence
}

function compactSchema(schema: JsonSchema): JsonSchema {
  if (schema.type !== 'object' || !schema.properties) return schema
  const compactedProps: Record<string, JsonSchema> = {}
  for (const [key, prop] of Object.entries(schema.properties)) {
    const { description: _omitted, ...rest } = prop
    compactedProps[key] = rest.type === 'object' ? compactSchema(rest) : rest
  }
  return {
    ...schema,
    properties: compactedProps,
  }
}
