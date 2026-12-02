import type { JsonObject, JsonSchema } from '../contracts.js'
import type { PluginCore, PluginConfig } from '../index.js'
import { createPluginCore } from '../index.js'

interface DshToolExecution { signal?: AbortSignal }
interface DshToolsService {
  register(definition: {
    name: string
    description: string
    parameters: JsonSchema
    output: { schema: JsonSchema; render: (args: unknown, value: unknown) => Array<{ type: 'text'; text: string }> }
    execute: (args: Record<string, unknown>, exec: DshToolExecution) => Promise<unknown>
  }): () => void
}
export interface DshContext {
  tools: DshToolsService
  effect?: (factory: () => void | (() => void) | Promise<() => void>) => void
}

export async function mountDshTools(ctx: DshContext, config: PluginConfig): Promise<PluginCore> {
  const core = await createPluginCore(config)
  const disposers: Array<() => void> = []
  try {
    for (const definition of core.registry.list()) {
      if (!definition.allowedAgents.includes(config.runtimeAgentRole)) continue
      const parameters: JsonSchema = {
        type: 'object',
        properties: {
          workspaceId: { type: 'string', minLength: 1, description: 'Registered workspace identifier' },
          runId: { type: 'string', minLength: 1, description: 'Existing run identifier' },
          approvalId: { type: 'string', minLength: 1, description: 'One-time approval from a trusted interface, when required' },
          ...(definition.inputSchema.properties ?? {}),
        },
        required: ['workspaceId', 'runId', ...(definition.inputSchema.required ?? [])],
        additionalProperties: false,
      }
      disposers.push(ctx.tools.register({
        name: definition.name,
        description: definition.description,
        parameters,
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        async execute(args, exec) {
          const { workspaceId, runId, approvalId, ...input } = args
          if (typeof workspaceId !== 'string' || typeof runId !== 'string') throw new Error('workspaceId and runId are required')
          const run = core.store.getRun(workspaceId, runId)
          if (!run) throw new Error(`Run ${runId} was not created by the MLOps orchestrator`)
          const result = await core.orchestrator.callTool(
            workspaceId, runId, config.runtimeAgentRole, definition.name, input as JsonObject,
            typeof approvalId === 'string' ? approvalId : undefined, exec.signal,
          )
          return result.terminal.data
        },
      }))
    }
  } catch (error) {
    for (const dispose of disposers.splice(0)) dispose()
    core.close()
    throw error
  }
  ctx.effect?.(() => () => {
    for (const dispose of disposers.splice(0)) dispose()
    core.close()
  })
  return core
}
