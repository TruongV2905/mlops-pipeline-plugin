import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { AgentId, RunStage } from '../contracts.js'
import type { ResolvedWorkspace } from '../workspace.js'
import { estimateTextTokens } from './estimation.js'
import type { ContextBundle, ContextSection } from './types.js'

const ROLE_SKILLS: Record<AgentId, readonly string[]> = {
  'data-agent': ['vision-triage', 'dataset-audit', 'mlops-pipeline-flow'],
  'trainer-agent': ['yolo-self-healing', 'mlops-pipeline-flow'],
  'evaluator-agent': ['model-diagnosis', 'mlops-pipeline-flow'],
}

const STAGE_SKILLS: Partial<Record<RunStage, readonly string[]>> = {
  DISCOVERED: ['mlops-pipeline-flow'],
  PREPROCESSING: [],
  TRIAGING: ['vision-triage'],
  WAITING_ANNOTATION: [],
  WAITING_DATASET_APPROVAL: ['dataset-audit', 'mlops-pipeline-flow'],
  EXPORTING: ['dataset-audit'],
  AUDITING: ['dataset-audit'],
  WAITING_TRAIN_APPROVAL: ['yolo-self-healing', 'mlops-pipeline-flow'],
  TRAINING: ['yolo-self-healing'],
  WAITING_RETRY_APPROVAL: ['yolo-self-healing', 'mlops-pipeline-flow'],
  EVALUATING: ['model-diagnosis'],
  COMPLETED: ['model-diagnosis', 'mlops-pipeline-flow'],
  FAILED: ['yolo-self-healing', 'dataset-audit', 'model-diagnosis'],
  CANCELLED: [],
}

const MANDATORY_HEADINGS = new Set(['role', 'rules', 'termination and handoff'])

export class ContextManager {
  private readonly cache = new Map<string, ContextBundle>()

  constructor(private readonly pluginRoot: string) {}

  async buildContext(workspace: ResolvedWorkspace, role: AgentId, stage: RunStage, maxTokens?: number): Promise<ContextBundle> {
    const allowedSkills = ROLE_SKILLS[role]
    const stageSkills = STAGE_SKILLS[stage] ?? allowedSkills
    const selectedSkills = allowedSkills.filter((skill) => stageSkills.includes(skill))

    const agentPath = path.join(this.pluginRoot, 'agents', role, 'AGENT.md')
    const agentRaw = await readFile(agentPath, 'utf8')
    const workspaceAgentsRaw = await readFile(workspace.agentsFile, 'utf8')

    const skillFiles = await Promise.all(allowedSkills.map(async (skill) => ({
      skill,
      content: await readFile(path.join(this.pluginRoot, 'skills', skill, 'SKILL.md'), 'utf8'),
    })))

    const hashInput = [
      workspace.id,
      role,
      stage,
      String(maxTokens ?? ''),
      JSON.stringify(workspace.config),
      workspaceAgentsRaw,
      agentRaw,
      ...skillFiles.map((item) => `${item.skill}:${item.content}`),
    ].join('\n--\n')
    const policyHash = createHash('sha256').update(hashInput).digest('hex')
    const cacheKey = `${workspace.id}:${role}:${stage}:${policyHash}`
    const cached = this.cache.get(cacheKey)
    if (cached) return structuredClone(cached)

    const rawFullTokens =
      estimateTextTokens(agentRaw)
      + estimateTextTokens(workspaceAgentsRaw)
      + skillFiles.reduce((sum, item) => sum + estimateTextTokens(item.content), 0)

    const systemRules: ContextSection[] = []
    const workspaceContext: ContextSection[] = []
    const skillSections: ContextSection[] = []
    const omittedSections: string[] = []

    for (const section of parseMarkdownSections(agentRaw, `agents/${role}/AGENT.md`)) {
      const headingLower = section.heading.toLowerCase()
      const mandatory = MANDATORY_HEADINGS.has(headingLower)
      if (mandatory || isAgentSectionRelevant(headingLower, stage)) {
        systemRules.push({ ...section, mandatory })
      } else {
        omittedSections.push(`${section.source}#${section.heading}`)
      }
    }

    for (const section of parseMarkdownSections(workspaceAgentsRaw, `${workspace.id}/AGENTS.md`)) {
      const headingLower = section.heading.toLowerCase()
      const mandatory = headingLower === 'root' || headingLower.includes('rule') || headingLower.includes('policy')
      if (mandatory || isWorkspaceSectionRelevant(headingLower, role, stage)) {
        workspaceContext.push({ ...section, mandatory })
      } else {
        omittedSections.push(`${section.source}#${section.heading}`)
      }
    }

    for (const item of skillFiles) {
      if (!selectedSkills.includes(item.skill)) {
        omittedSections.push(`skills/${item.skill}/SKILL.md`)
        continue
      }
      for (const section of parseMarkdownSections(item.content, `skills/${item.skill}/SKILL.md`)) {
        skillSections.push({ ...section, mandatory: false })
      }
    }

    const compactPolicyNote: ContextSection = {
      id: `${workspace.id}:config-summary`,
      source: `${workspace.id}/config.yaml`,
      heading: 'Authoritative Workspace Policy',
      mandatory: true,
      content: `workspaceId=${workspace.id}; domain=${workspace.config.domain}; mode=${workspace.config.mode}; classes=${workspace.config.classes.join(',')}; minMap50=${workspace.config.evaluation.minMap50}; maxRetries=${workspace.config.training.maxRetries}`,
      estimatedTokens: 0,
    }
    compactPolicyNote.estimatedTokens = estimateTextTokens(compactPolicyNote.content)
    workspaceContext.unshift(compactPolicyNote)

    if (maxTokens !== undefined) {
      trimOptionalSections([systemRules, workspaceContext, skillSections], omittedSections, maxTokens)
    }

    const estimatedTokens = [...systemRules, ...workspaceContext, ...skillSections]
      .reduce((sum, item) => sum + item.estimatedTokens, 0)

    const bundle: ContextBundle = {
      workspaceId: workspace.id,
      role,
      stage,
      policyHash,
      selectedSkills,
      systemRules,
      workspaceContext,
      skillSections,
      omittedSections,
      estimatedTokens,
      rawFullTokens,
    }
    this.cache.set(cacheKey, structuredClone(bundle))
    return bundle
  }

  clearWorkspaceCache(workspaceId: string): void {
    for (const key of this.cache.keys()) {
      if (key.startsWith(`${workspaceId}:`)) this.cache.delete(key)
    }
  }
}

export function renderContextBundlePrompt(bundle: ContextBundle): string {
  const parts: string[] = [
    `# MLOps Runtime Context (workspace=${bundle.workspaceId}, role=${bundle.role}, stage=${bundle.stage})`,
  ]
  for (const section of [...bundle.workspaceContext, ...bundle.systemRules, ...bundle.skillSections]) {
    parts.push(section.content)
  }
  return parts.join('\n\n')
}

export function sanitizeUntrustedText(value: string, maxChars = 500): string {
  const collapsed = value.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim()
  const clipped = collapsed.length > maxChars ? `${collapsed.slice(0, maxChars)}...` : collapsed
  return `[UNTRUSTED_DATA: ${clipped}]`
}

function parseMarkdownSections(markdown: string, source: string): ContextSection[] {
  const lines = markdown.split(/\r?\n/)
  const sections: ContextSection[] = []
  let heading = 'root'
  let buffer: string[] = []
  const flush = () => {
    const content = buffer.join('\n').trim()
    if (!content) return
    sections.push({
      id: `${source}#${heading}`,
      source,
      heading,
      mandatory: false,
      content,
      estimatedTokens: estimateTextTokens(content),
    })
  }
  for (const line of lines) {
    const match = /^##+\s+(.+)$/.exec(line)
    if (match) {
      flush()
      heading = match[1]!.trim()
      buffer = [line]
    } else {
      buffer.push(line)
    }
  }
  flush()
  return sections
}

function isAgentSectionRelevant(headingLower: string, stage: RunStage): boolean {
  if (headingLower === 'allowed tools' || headingLower === 'inputs' || headingLower === 'outputs') {
    return stage !== 'COMPLETED' && stage !== 'CANCELLED'
  }
  return true
}

function isWorkspaceSectionRelevant(headingLower: string, role: AgentId, stage: RunStage): boolean {
  if (headingLower.includes('triage')) return role === 'data-agent' && (stage === 'PREPROCESSING' || stage === 'TRIAGING')
  if (headingLower.includes('evaluat')) return role === 'evaluator-agent' || stage === 'EVALUATING' || stage === 'COMPLETED'
  return true
}

function trimOptionalSections(groups: ContextSection[][], omitted: string[], maxTokens: number): void {
  const total = () => groups.flat().reduce((sum, item) => sum + item.estimatedTokens, 0)
  for (let groupIndex = groups.length - 1; groupIndex >= 0 && total() > maxTokens; groupIndex -= 1) {
    const group = groups[groupIndex]!
    for (let idx = group.length - 1; idx >= 0 && total() > maxTokens; idx -= 1) {
      if (group[idx]!.mandatory) continue
      const [removed] = group.splice(idx, 1)
      if (removed) omitted.push(removed.id)
    }
  }
}
