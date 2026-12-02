import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { parse, stringify } from "yaml";
import type {
  AgentId,
  TokenManagementConfig,
  WorkspaceConfig,
  WorkspaceMode,
} from "./contracts.js";
import { ValidationError } from "./errors.js";
import {
  guardWorkspacePath,
  type GuardedPath,
} from "../guardrails/workspace_guard.js";
import type { MutationOperation } from "../guardrails/protected_paths.js";

const REQUIRED_DIRS = [
  "images/incoming",
  "images/processed",
  "images/borderline",
  "images/rejected",
  "datasets",
  "models/production",
  "golden_test_set/images",
  "golden_test_set/labels",
  "runs",
  "artifacts",
] as const;

export interface ResolvedWorkspace {
  id: string;
  root: string;
  config: WorkspaceConfig;
  agentsFile: string;
}

interface CachedWorkspace {
  workspace: ResolvedWorkspace;
  configHash: string;
}

export const DEFAULT_TOKEN_MANAGEMENT_CONFIG: TokenManagementConfig = {
  enabled: true,
  mode: "observe",
  run: { softLimit: 20_000, hardLimit: 30_000 },
  agents: {
    orchestrator: 3_000,
    "data-agent": 12_000,
    "trainer-agent": 5_000,
    "evaluator-agent": 10_000,
  },
  execution: {
    maxLlmCalls: 10,
    maxAgentIterations: 5,
    maxOutputTokensPerCall: 1_500,
  },
  context: {
    maxContextTokens: 12_000,
    compactAtTokens: 8_000,
    preserveRecentMessages: 6,
    summaryMaxTokens: 1_000,
  },
  vision: {
    localQualityGate: "shadow",
    cacheEnabled: true,
    uncertainAction: "vision_or_manual_review",
    maxInferenceDim: 1_024,
    inferenceJpegQuality: 85,
    blurRejectThreshold: 20,
    blurUncertainThreshold: 45,
    nearDuplicateHammingThreshold: 6,
    cacheTtlSeconds: 7 * 24 * 3_600,
  },
  overflow: { pauseOnHardLimit: true, requireApprovalForIncrease: true },
  routing: { enabled: false, providerPromptCaching: false },
};

export function resolveTokenManagementConfig(
  config?: WorkspaceConfig,
): TokenManagementConfig {
  return structuredClone(
    config?.tokenManagement ?? DEFAULT_TOKEN_MANAGEMENT_CONFIG,
  );
}

export interface InitWorkspaceOptions {
  workspaceId: string;
  domain?: string;
  classes?: string[];
  mode?: WorkspaceMode;
  automationEnabled?: boolean;
  driveFolderId?: string;
  roboflowWorkspaceId?: string;
  roboflowProjectId?: string;
  allowCpu?: boolean;
  maxEpochs?: number;
  maxBatch?: number;
  maxImageSize?: number;
  maxRetries?: number;
  minMap50?: number;
  minRecallByClass?: Record<string, number>;
  pollingIntervalSeconds?: number;
  negativeImagesAllowed?: boolean;
  minSamplesPerClass?: number;
  tokenManagement?: TokenManagementConfig;
}

export interface InitWorkspaceResult {
  workspace: ResolvedWorkspace;
  createdDirectories: string[];
  createdFiles: string[];
  skippedFiles: string[];
}

export class WorkspaceRegistry {
  readonly root: string;
  private readonly cache = new Map<string, CachedWorkspace>();

  private constructor(root: string) {
    this.root = root;
  }

  static async create(root: string): Promise<WorkspaceRegistry> {
    if (!root) throw new ValidationError("WORKSPACE_ROOT is required");
    return new WorkspaceRegistry(await realpath(path.resolve(root)));
  }

  async resolve(
    workspaceId: string,
    refresh = false,
  ): Promise<ResolvedWorkspace> {
    validateWorkspaceId(workspaceId);
    const guarded = await guardWorkspacePath(this.root, workspaceId, "read");
    const configPath = path.join(guarded.absolutePath, "config.yaml");
    const agentsFile = path.join(guarded.absolutePath, "AGENTS.md");
    let configSource: string;
    let raw: unknown;
    try {
      configSource = await readFile(configPath, "utf8");
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new ValidationError(
        `Workspace ${workspaceId} is missing a readable config.yaml or AGENTS.md`,
        { reason },
      );
    }
    const configHash = createHash("sha256").update(configSource).digest("hex");
    const cached = this.cache.get(workspaceId);
    if (!refresh && cached?.configHash === configHash) return cached.workspace;
    try {
      raw = parse(configSource);
      await readFile(agentsFile, "utf8");
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new ValidationError(
        `Workspace ${workspaceId} is missing a readable config.yaml or AGENTS.md`,
        { reason },
      );
    }
    const config = validateWorkspaceConfig(raw, workspaceId);
    const requiredLayout = [
      path.join(config.paths.images, "incoming"),
      path.join(config.paths.images, "processed"),
      path.join(config.paths.images, "borderline"),
      path.join(config.paths.images, "rejected"),
      config.paths.datasets,
      path.join(config.paths.models, "production"),
      path.join(config.paths.goldenTestSet, "images"),
      path.join(config.paths.goldenTestSet, "labels"),
      config.paths.runs,
      config.paths.artifacts,
    ];
    for (const relative of requiredLayout) {
      try {
        const item = await guardWorkspacePath(
          guarded.absolutePath,
          relative,
          "read",
        );
        if (!(await stat(item.absolutePath)).isDirectory())
          throw new Error("not a directory");
      } catch (error) {
        throw new ValidationError(
          `Workspace ${workspaceId} is missing required directory ${relative}`,
          { reason: error instanceof Error ? error.message : String(error) },
        );
      }
    }
    const result = {
      id: workspaceId,
      root: guarded.absolutePath,
      config,
      agentsFile,
    };
    this.cache.set(workspaceId, { workspace: result, configHash });
    return result;
  }

  async guard(
    workspaceId: string,
    candidate: string,
    operation: MutationOperation = "read",
  ): Promise<GuardedPath> {
    const workspace = await this.resolve(workspaceId);
    return guardWorkspacePath(workspace.root, candidate, operation);
  }

  expectedDirectories(): readonly string[] {
    return REQUIRED_DIRS;
  }
}

export async function initWorkspace(
  workspaceRoot: string,
  options: InitWorkspaceOptions,
): Promise<InitWorkspaceResult> {
  if (!workspaceRoot || !workspaceRoot.trim())
    throw new ValidationError("WORKSPACE_ROOT is required");
  validateWorkspaceId(options.workspaceId);
  const mode: WorkspaceMode = options.mode ?? "local";
  const classes = options.classes?.map((item) => item.trim()).filter(Boolean);
  const rawConfig: Record<string, unknown> = {
    workspaceId: options.workspaceId,
    domain: options.domain?.trim() || "object-detection",
    classes: classes && classes.length > 0 ? classes : ["target"],
    mode,
    automation: { enabled: options.automationEnabled ?? false },
    paths: {
      images: "images",
      datasets: "datasets",
      models: "models",
      goldenTestSet: "golden_test_set",
      runs: "runs",
      artifacts: "artifacts",
    },
    training: {
      allowCpu: options.allowCpu ?? false,
      maxEpochs: options.maxEpochs ?? 5,
      maxBatch: options.maxBatch ?? 16,
      maxImageSize: options.maxImageSize ?? 640,
      maxRetries: options.maxRetries ?? 2,
    },
    evaluation: {
      minMap50: options.minMap50 ?? 0.5,
      minRecallByClass: options.minRecallByClass ?? {},
    },
    pollingIntervalSeconds: options.pollingIntervalSeconds ?? 30,
    negativeImagesAllowed: options.negativeImagesAllowed ?? false,
    minSamplesPerClass: options.minSamplesPerClass ?? 10,
    ...(options.tokenManagement
      ? { tokenManagement: options.tokenManagement }
      : {}),
    ...(options.driveFolderId
      ? { drive: { folderId: options.driveFolderId } }
      : {}),
    ...(options.roboflowWorkspaceId || options.roboflowProjectId
      ? {
          roboflow: {
            ...(options.roboflowWorkspaceId
              ? { workspaceId: options.roboflowWorkspaceId }
              : {}),
            ...(options.roboflowProjectId
              ? { projectId: options.roboflowProjectId }
              : {}),
          },
        }
      : {}),
  };
  const validated = validateWorkspaceConfig(rawConfig, options.workspaceId);

  await mkdir(path.resolve(workspaceRoot), { recursive: true });
  const registry = await WorkspaceRegistry.create(workspaceRoot);
  const workspaceDir = await guardWorkspacePath(
    registry.root,
    options.workspaceId,
    "create",
  );
  await mkdir(workspaceDir.absolutePath, { recursive: true });

  const createdDirectories: string[] = [];
  for (const relativeDir of REQUIRED_DIRS) {
    const guarded = await guardWorkspacePath(
      workspaceDir.absolutePath,
      relativeDir,
      "read",
    );
    try {
      const existing = await stat(guarded.absolutePath);
      if (!existing.isDirectory())
        throw new ValidationError(`Expected ${relativeDir} to be a directory`);
    } catch (error) {
      if (!isMissingEntry(error)) throw error;
      await mkdir(guarded.absolutePath, { recursive: true });
      createdDirectories.push(relativeDir);
    }
  }

  const createdFiles: string[] = [];
  const skippedFiles: string[] = [];
  const templates: Array<[string, string]> = [
    ["config.yaml", stringify(validated)],
    ["AGENTS.md", renderWorkspaceAgentsMarkdown(validated)],
    [".env", renderWorkspaceDotenv(validated.workspaceId)],
  ];
  for (const [relativeFile, content] of templates) {
    const guarded = await guardWorkspacePath(
      workspaceDir.absolutePath,
      relativeFile,
      "create",
    );
    if (await writeFileExclusive(guarded.absolutePath, content))
      createdFiles.push(relativeFile);
    else skippedFiles.push(relativeFile);
  }

  const workspace = await registry.resolve(options.workspaceId, true);
  return { workspace, createdDirectories, createdFiles, skippedFiles };
}

function renderWorkspaceAgentsMarkdown(config: WorkspaceConfig): string {
  const recallTargets = Object.entries(config.evaluation.minRecallByClass);
  const recallLine =
    recallTargets.length > 0
      ? recallTargets
          .map(([name, value]) => `\`${name}\` >= ${value}`)
          .join(", ")
      : "No class-specific recall target configured";
  return [
    `# ${config.workspaceId} workspace context`,
    "",
    `Domain: \`${config.domain}\``,
    `Classes: ${config.classes.map((item) => `\`${item}\``).join(", ")}`,
    "",
    "## Triage rules",
    "",
    "- Accept a sharp target object even when the background is blurred or removed.",
    "- Reject a blurred foreground target, severe glare, or an image without a target object.",
    "- Route uncertain samples to `BORDERLINE` for manual review.",
    "",
    "## Evaluation rules",
    "",
    `- Minimum mAP50 reference: ${config.evaluation.minMap50}.`,
    `- Critical class recall targets: ${recallLine}.`,
    "- Never recommend promotion when candidate mAP50 decreases below baseline.",
    "",
  ].join("\n");
}

function renderWorkspaceDotenv(workspaceId: string): string {
  return [
    `# Workspace-specific environment overrides for ${workspaceId}`,
    "# Non-empty values here override <workspaceRoot>/.env and process env for tools in this workspace.",
    "# Leave empty or remove unused keys to inherit root/process settings.",
    "GEMINI_API_KEY=",
    "GEMINI_MODEL=",
    "ROBOFLOW_API_KEY=",
    "GOOGLE_APPLICATION_CREDENTIALS=",
    "",
  ].join("\n");
}

async function writeFileExclusive(
  filePath: string,
  content: string,
): Promise<boolean> {
  try {
    await writeFile(filePath, content, { encoding: "utf8", flag: "wx" });
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST")
      return false;
    throw error;
  }
}

function isMissingEntry(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function validateWorkspaceId(value: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value)) {
    throw new ValidationError(
      "workspaceId must be a simple identifier without path separators",
    );
  }
}

function validateWorkspaceConfig(
  value: unknown,
  expectedId: string,
): WorkspaceConfig {
  if (!isRecord(value))
    throw new ValidationError("config.yaml must contain an object");
  const requiredStrings = ["workspaceId", "domain", "mode"] as const;
  for (const key of requiredStrings)
    if (typeof value[key] !== "string" || value[key].length === 0)
      throw new ValidationError(`config.${key} is required`);
  if (value.workspaceId !== expectedId)
    throw new ValidationError(
      "config.workspaceId does not match the registered directory",
    );
  if (value.mode !== "local" && value.mode !== "cloud")
    throw new ValidationError("config.mode must be local or cloud");
  if (
    !Array.isArray(value.classes) ||
    value.classes.length === 0 ||
    value.classes.some((item) => typeof item !== "string" || !item)
  ) {
    throw new ValidationError(
      "config.classes must be a non-empty string array",
    );
  }
  const automation = objectAt(value, "automation");
  const paths = objectAt(value, "paths");
  const training = objectAt(value, "training");
  const evaluation = objectAt(value, "evaluation");
  const minRecallByClass = objectAt(evaluation, "minRecallByClass");
  const requiredPaths = [
    "images",
    "datasets",
    "models",
    "goldenTestSet",
    "runs",
    "artifacts",
  ] as const;
  for (const key of requiredPaths) {
    if (
      typeof paths[key] !== "string" ||
      path.isAbsolute(paths[key]) ||
      paths[key].includes("..")
    ) {
      throw new ValidationError(
        `config.paths.${key} must be a workspace-relative path`,
      );
    }
  }
  const config: WorkspaceConfig = {
    workspaceId: value.workspaceId as string,
    domain: value.domain as string,
    classes: value.classes as string[],
    mode: value.mode as "local" | "cloud",
    automation: { enabled: booleanAt(automation, "enabled") },
    paths: Object.fromEntries(
      requiredPaths.map((key) => [key, paths[key]]),
    ) as unknown as WorkspaceConfig["paths"],
    training: {
      allowCpu: booleanAt(training, "allowCpu"),
      maxEpochs: integerAt(training, "maxEpochs", 1),
      maxBatch: integerAt(training, "maxBatch", 1),
      maxImageSize: integerAt(training, "maxImageSize", 64),
      maxRetries: integerAt(training, "maxRetries", 0, 2),
    },
    evaluation: {
      minMap50: numberAt(evaluation, "minMap50", 0, 1),
      minRecallByClass: Object.fromEntries(
        Object.entries(minRecallByClass).map(([key, item]) => {
          if (typeof item !== "number" || item < 0 || item > 1)
            throw new ValidationError(
              `config.evaluation.minRecallByClass.${key} must be 0..1`,
            );
          return [key, item];
        }),
      ),
    },
    pollingIntervalSeconds: integerAt(value, "pollingIntervalSeconds", 1),
    negativeImagesAllowed: booleanAt(value, "negativeImagesAllowed"),
    minSamplesPerClass: integerAt(value, "minSamplesPerClass", 0),
  };
  if (isRecord(value.drive)) {
    const folderId = optionalString(value.drive.folderId);
    config.drive = { ...(folderId ? { folderId } : {}) };
  }
  if (isRecord(value.roboflow)) {
    const workspaceId = optionalString(value.roboflow.workspaceId);
    const projectId = optionalString(value.roboflow.projectId);
    config.roboflow = {
      ...(workspaceId ? { workspaceId } : {}),
      ...(projectId ? { projectId } : {}),
    };
  }
  for (const className of Object.keys(config.evaluation.minRecallByClass)) {
    if (!config.classes.includes(className))
      throw new ValidationError(
        `Evaluation threshold references unknown class ${className}`,
      );
  }
  if (
    config.mode === "cloud" &&
    (!config.drive?.folderId ||
      !config.roboflow?.workspaceId ||
      !config.roboflow?.projectId)
  ) {
    throw new ValidationError(
      "Cloud workspace requires drive.folderId and roboflow workspaceId/projectId",
    );
  }
  const rawTokenMgmt = value.token_management ?? value.tokenManagement;
  if (rawTokenMgmt !== undefined) {
    config.tokenManagement = parseTokenManagementConfig(rawTokenMgmt);
  }
  return config;
}

function parseTokenManagementConfig(raw: unknown): TokenManagementConfig {
  if (!isRecord(raw))
    throw new ValidationError("config.token_management must be an object");
  const defaults = structuredClone(DEFAULT_TOKEN_MANAGEMENT_CONFIG);
  const enabled =
    raw.enabled === undefined ? defaults.enabled : booleanAt(raw, "enabled");
  const modeRaw = raw.mode === undefined ? defaults.mode : raw.mode;
  if (modeRaw !== "observe" && modeRaw !== "enforce") {
    throw new ValidationError(
      "config.token_management.mode must be observe or enforce",
    );
  }

  const runObj = raw.run === undefined ? {} : objectAt(raw, "run");
  const softLimit = readOptionalInt(
    runObj,
    ["soft_limit", "softLimit"],
    1,
    defaults.run.softLimit,
  );
  const hardLimit = readOptionalInt(
    runObj,
    ["hard_limit", "hardLimit"],
    1,
    defaults.run.hardLimit,
  );
  if (softLimit > hardLimit) {
    throw new ValidationError(
      "config.token_management.run.soft_limit must be <= hard_limit",
    );
  }

  const agentsObj = raw.agents === undefined ? {} : objectAt(raw, "agents");
  const agents: Partial<Record<AgentId | "orchestrator", number>> = {
    ...defaults.agents,
  };
  for (const role of [
    "orchestrator",
    "data-agent",
    "trainer-agent",
    "evaluator-agent",
  ] as const) {
    if (agentsObj[role] !== undefined)
      agents[role] = integerAt(agentsObj, role, 1);
  }

  const execObj = raw.execution === undefined ? {} : objectAt(raw, "execution");
  const maxLlmCalls = readOptionalInt(
    execObj,
    ["max_llm_calls", "maxLlmCalls"],
    1,
    defaults.execution.maxLlmCalls,
  );
  const maxAgentIterations = readOptionalInt(
    execObj,
    ["max_agent_iterations", "maxAgentIterations"],
    1,
    defaults.execution.maxAgentIterations,
  );
  const maxOutputTokensPerCall = readOptionalInt(
    execObj,
    ["max_output_tokens_per_call", "maxOutputTokensPerCall"],
    1,
    defaults.execution.maxOutputTokensPerCall,
  );

  const ctxObj = raw.context === undefined ? {} : objectAt(raw, "context");
  const maxContextTokens = readOptionalInt(
    ctxObj,
    ["max_context_tokens", "maxContextTokens"],
    128,
    defaults.context.maxContextTokens,
  );
  const compactAtTokens = readOptionalInt(
    ctxObj,
    ["compact_at_tokens", "compactAtTokens"],
    64,
    defaults.context.compactAtTokens,
  );
  if (compactAtTokens >= maxContextTokens) {
    throw new ValidationError(
      "config.token_management.context.compact_at_tokens must be < max_context_tokens",
    );
  }
  const preserveRecentMessages = readOptionalInt(
    ctxObj,
    ["preserve_recent_messages", "preserveRecentMessages"],
    1,
    defaults.context.preserveRecentMessages,
  );
  const summaryMaxTokens = readOptionalInt(
    ctxObj,
    ["summary_max_tokens", "summaryMaxTokens"],
    64,
    defaults.context.summaryMaxTokens,
  );

  const visionObj = raw.vision === undefined ? {} : objectAt(raw, "vision");
  const gateRaw =
    visionObj.local_quality_gate ??
    visionObj.localQualityGate ??
    defaults.vision.localQualityGate;
  if (gateRaw !== "shadow" && gateRaw !== "enabled" && gateRaw !== "disabled") {
    throw new ValidationError(
      "config.token_management.vision.local_quality_gate must be shadow, enabled, or disabled",
    );
  }
  const cacheEnabled = readOptionalBool(
    visionObj,
    ["cache_enabled", "cacheEnabled"],
    defaults.vision.cacheEnabled,
  );
  const uncertainRaw =
    visionObj.uncertain_action ??
    visionObj.uncertainAction ??
    defaults.vision.uncertainAction;
  if (
    uncertainRaw !== "vision_or_manual_review" &&
    uncertainRaw !== "manual_review"
  ) {
    throw new ValidationError(
      "config.token_management.vision.uncertain_action must be vision_or_manual_review or manual_review",
    );
  }
  const maxInferenceDim = readOptionalInt(
    visionObj,
    ["max_inference_dim", "maxInferenceDim"],
    128,
    defaults.vision.maxInferenceDim,
  );
  const inferenceJpegQuality = readOptionalInt(
    visionObj,
    ["inference_jpeg_quality", "inferenceJpegQuality"],
    30,
    defaults.vision.inferenceJpegQuality,
    100,
  );
  const blurRejectThreshold = readOptionalNumber(
    visionObj,
    ["blur_reject_threshold", "blurRejectThreshold"],
    0,
    defaults.vision.blurRejectThreshold,
  );
  const blurUncertainThreshold = readOptionalNumber(
    visionObj,
    ["blur_uncertain_threshold", "blurUncertainThreshold"],
    0,
    defaults.vision.blurUncertainThreshold,
  );
  if (blurRejectThreshold > blurUncertainThreshold) {
    throw new ValidationError(
      "config.token_management.vision.blur_reject_threshold must be <= blur_uncertain_threshold",
    );
  }
  const nearDuplicateHammingThreshold = readOptionalInt(
    visionObj,
    ["near_duplicate_hamming_threshold", "nearDuplicateHammingThreshold"],
    0,
    defaults.vision.nearDuplicateHammingThreshold,
    64,
  );
  const cacheTtlSeconds = readOptionalInt(
    visionObj,
    ["cache_ttl_seconds", "cacheTtlSeconds"],
    1,
    defaults.vision.cacheTtlSeconds,
  );

  const overflowObj =
    raw.overflow === undefined ? {} : objectAt(raw, "overflow");
  const pauseOnHardLimit = readOptionalBool(
    overflowObj,
    ["pause_on_hard_limit", "pauseOnHardLimit"],
    defaults.overflow.pauseOnHardLimit,
  );
  const requireApprovalForIncrease = readOptionalBool(
    overflowObj,
    ["require_approval_for_increase", "requireApprovalForIncrease"],
    defaults.overflow.requireApprovalForIncrease,
  );

  const routingObj = raw.routing === undefined ? {} : objectAt(raw, "routing");
  const routingEnabled = readOptionalBool(
    routingObj,
    ["enabled"],
    defaults.routing.enabled,
  );
  const lightweightModel = optionalString(
    routingObj.lightweight_model ?? routingObj.lightweightModel,
  );
  const primaryModel = optionalString(
    routingObj.primary_model ?? routingObj.primaryModel,
  );
  const providerPromptCaching = readOptionalBool(
    routingObj,
    ["provider_prompt_caching", "providerPromptCaching"],
    defaults.routing.providerPromptCaching,
  );

  return {
    enabled,
    mode: modeRaw,
    run: { softLimit, hardLimit },
    agents,
    execution: { maxLlmCalls, maxAgentIterations, maxOutputTokensPerCall },
    context: {
      maxContextTokens,
      compactAtTokens,
      preserveRecentMessages,
      summaryMaxTokens,
    },
    vision: {
      localQualityGate: gateRaw,
      cacheEnabled,
      uncertainAction: uncertainRaw,
      maxInferenceDim,
      inferenceJpegQuality,
      blurRejectThreshold,
      blurUncertainThreshold,
      nearDuplicateHammingThreshold,
      cacheTtlSeconds,
    },
    overflow: { pauseOnHardLimit, requireApprovalForIncrease },
    routing: {
      enabled: routingEnabled,
      ...(lightweightModel ? { lightweightModel } : {}),
      ...(primaryModel ? { primaryModel } : {}),
      providerPromptCaching,
    },
  };
}

function readOptionalInt(
  obj: Record<string, unknown>,
  keys: string[],
  min: number,
  fallback: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  for (const key of keys) {
    if (obj[key] !== undefined) return integerAt(obj, key, min, max);
  }
  return fallback;
}

function readOptionalNumber(
  obj: Record<string, unknown>,
  keys: string[],
  min: number,
  fallback: number,
  max = Number.POSITIVE_INFINITY,
): number {
  for (const key of keys) {
    if (obj[key] !== undefined) return numberAt(obj, key, min, max);
  }
  return fallback;
}

function readOptionalBool(
  obj: Record<string, unknown>,
  keys: string[],
  fallback: boolean,
): boolean {
  for (const key of keys) {
    if (obj[key] !== undefined) return booleanAt(obj, key);
  }
  return fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function objectAt(
  value: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  if (!isRecord(value[key]))
    throw new ValidationError(`config.${key} is required`);
  return value[key];
}
function booleanAt(value: Record<string, unknown>, key: string): boolean {
  if (typeof value[key] !== "boolean")
    throw new ValidationError(`${key} must be boolean`);
  return value[key];
}
function numberAt(
  value: Record<string, unknown>,
  key: string,
  minimum: number,
  maximum = Number.POSITIVE_INFINITY,
): number {
  const item = value[key];
  if (
    typeof item !== "number" ||
    !Number.isFinite(item) ||
    item < minimum ||
    item > maximum
  )
    throw new ValidationError(
      `${key} must be between ${minimum} and ${maximum}`,
    );
  return item;
}
function integerAt(
  value: Record<string, unknown>,
  key: string,
  minimum: number,
  maximum = Number.MAX_SAFE_INTEGER,
): number {
  const item = numberAt(value, key, minimum, maximum);
  if (!Number.isInteger(item))
    throw new ValidationError(`${key} must be an integer`);
  return item;
}
function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
