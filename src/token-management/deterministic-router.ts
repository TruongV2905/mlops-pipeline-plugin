import type { EventEnvelope, RunRecord } from '../contracts.js'
import type { RoutingDecision } from './types.js'

export interface RoutingContext {
  latestEvent?: EventEnvelope
  ambiguousCount?: number
  errorCode?: string
  lowestClassRecall?: number | null
  maxRetries?: number
  requiresPlanningJudgment?: boolean
}

export function evaluateStageRouting(run: RunRecord, context: RoutingContext = {}): RoutingDecision {
  if (run.status === 'RECOVERY_REQUIRED') {
    return {
      stage: run.stage,
      nextStage: null,
      requiresLLM: false,
      targetAgent: null,
      reason: 'Run requires human/operator reconciliation after host restart',
      action: 'PAUSE_FOR_RECOVERY',
    }
  }
  if (context.requiresPlanningJudgment) {
    const targetAgent = run.stage === 'TRAINING' || run.stage === 'WAITING_RETRY_APPROVAL'
      ? 'trainer-agent'
      : run.stage === 'EVALUATING'
        ? 'evaluator-agent'
        : 'data-agent'
    return {
      stage: run.stage,
      nextStage: null,
      requiresLLM: true,
      targetAgent,
      reason: 'Task explicitly requires judgment or planning beyond deterministic rules',
      action: 'INVOKE_AGENT',
    }
  }

  switch (run.stage) {
    case 'DISCOVERED':
      return {
        stage: run.stage,
        nextStage: 'PREPROCESSING',
        requiresLLM: false,
        targetAgent: null,
        reason: 'Scanning and SHA-256 deduplication are deterministic',
        action: 'RUN_SCAN_AND_PROCESS',
      }
    case 'PREPROCESSING':
      return {
        stage: run.stage,
        nextStage: 'TRIAGING',
        requiresLLM: false,
        targetAgent: null,
        reason: 'Image normalization and local quality gating run deterministically',
        action: 'RUN_LOCAL_TRIAGE_GATE',
      }
    case 'TRIAGING':
      if ((context.ambiguousCount ?? 0) > 0) {
        return {
          stage: run.stage,
          nextStage: 'WAITING_ANNOTATION',
          requiresLLM: true,
          targetAgent: 'data-agent',
          reason: `${context.ambiguousCount} ambiguous images require Vision or borderline judgment`,
          action: 'TRIAGE_UNCERTAIN_IMAGES',
        }
      }
      return {
        stage: run.stage,
        nextStage: 'WAITING_ANNOTATION',
        requiresLLM: false,
        targetAgent: null,
        reason: 'All triaged items resolved deterministically with zero ambiguous items',
        action: 'ADVANCE_TO_ANNOTATION',
      }
    case 'WAITING_ANNOTATION':
      return {
        stage: run.stage,
        nextStage: 'EXPORTING',
        requiresLLM: false,
        targetAgent: null,
        reason: 'User annotates and creates dataset version on Roboflow; export latest YOLO dataset deterministically',
        action: 'EXPORT_LATEST_DATASET',
      }
    case 'WAITING_DATASET_APPROVAL':
      return {
        stage: run.stage,
        nextStage: 'EXPORTING',
        requiresLLM: false,
        targetAgent: null,
        reason: 'Waiting for trusted human approval before immutable dataset export',
        action: 'WAIT_DATASET_APPROVAL',
      }
    case 'EXPORTING':
      return {
        stage: run.stage,
        nextStage: 'AUDITING',
        requiresLLM: false,
        targetAgent: null,
        reason: 'Dataset export and data.yaml checks are deterministic',
        action: 'RUN_DATASET_AUDIT',
      }
    case 'AUDITING':
      if (context.errorCode || context.latestEvent?.data.passed === false) {
        return {
          stage: run.stage,
          nextStage: 'FAILED',
          requiresLLM: true,
          targetAgent: 'data-agent',
          reason: 'Dataset audit failed and requires agent/operator diagnosis',
          action: 'DIAGNOSE_DATASET_AUDIT_FAILURE',
        }
      }
      return {
        stage: run.stage,
        nextStage: 'WAITING_TRAIN_APPROVAL',
        requiresLLM: false,
        targetAgent: null,
        reason: 'Passing dataset audit proceeds deterministically to training approval gate',
        action: 'HANDOFF_TO_TRAINER_APPROVAL',
      }
    case 'WAITING_TRAIN_APPROVAL':
      return {
        stage: run.stage,
        nextStage: 'TRAINING',
        requiresLLM: false,
        targetAgent: null,
        reason: 'Hardware probe and approval validation are deterministic',
        action: 'WAIT_TRAIN_APPROVAL',
      }
    case 'TRAINING': {
      const errorCode = context.errorCode ?? (typeof context.latestEvent?.data.code === 'string' ? context.latestEvent.data.code : undefined)
      const maxRetries = context.maxRetries ?? 2
      if (errorCode === 'CUDA_OOM' && run.attempts < maxRetries) {
        return {
          stage: run.stage,
          nextStage: 'WAITING_RETRY_APPROVAL',
          requiresLLM: false,
          targetAgent: null,
          reason: 'Known CUDA_OOM handled by deterministic bounded heal config and fresh approval gate',
          action: 'PROPOSE_DETERMINISTIC_OOM_HEAL',
        }
      }
      if (errorCode) {
        return {
          stage: run.stage,
          nextStage: 'FAILED',
          requiresLLM: true,
          targetAgent: 'trainer-agent',
          reason: `Training error ${errorCode} cannot be auto-healed deterministically`,
          action: 'DIAGNOSE_TRAINING_FAILURE',
        }
      }
      return {
        stage: run.stage,
        nextStage: 'EVALUATING',
        requiresLLM: false,
        targetAgent: null,
        reason: 'Completed training hands off deterministically to golden-set evaluation',
        action: 'HANDOFF_TO_EVALUATION',
      }
    }
    case 'WAITING_RETRY_APPROVAL':
      return {
        stage: run.stage,
        nextStage: 'TRAINING',
        requiresLLM: false,
        targetAgent: null,
        reason: 'Waiting for trusted human retry-training approval bound to new config hash',
        action: 'WAIT_RETRY_APPROVAL',
      }
    case 'EVALUATING':
      if (typeof context.lowestClassRecall === 'number' && context.lowestClassRecall < 0.65) {
        return {
          stage: run.stage,
          nextStage: 'COMPLETED',
          requiresLLM: true,
          targetAgent: 'evaluator-agent',
          reason: `Class recall ${context.lowestClassRecall.toFixed(2)} < 0.65 requires model/data diagnosis`,
          action: 'DIAGNOSE_LOW_RECALL',
        }
      }
      return {
        stage: run.stage,
        nextStage: 'COMPLETED',
        requiresLLM: false,
        targetAgent: null,
        reason: 'Golden-set evaluation, comparison, and report generation are deterministic',
        action: 'RUN_EVALUATE_AND_REPORT',
      }
    case 'COMPLETED':
    case 'FAILED':
    case 'CANCELLED':
      return {
        stage: run.stage,
        nextStage: null,
        requiresLLM: false,
        targetAgent: null,
        reason: `Run is in terminal stage ${run.stage}`,
        action: 'NO_OP',
      }
  }
}
