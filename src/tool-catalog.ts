import type { JsonSchema, ToolDefinition } from "./contracts.js";

const object = (
  properties: Record<string, JsonSchema>,
  required: string[] = Object.keys(properties),
): JsonSchema => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const string = (description?: string): JsonSchema => ({
  type: "string",
  minLength: 1,
  ...(description ? { description } : {}),
});
const integer = (minimum = 0, maximum?: number): JsonSchema => ({
  type: "integer",
  minimum,
  ...(maximum === undefined ? {} : { maximum }),
});
const boolean: JsonSchema = { type: "boolean" };
const stringArray: JsonSchema = { type: "array", items: string() };
const freeObject: JsonSchema = { type: "object", additionalProperties: true };

export const TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: "mlops_onboarding_status",
    description:
      "Check workspaceRoot readiness, Python environment, dependencies, and discovered workspaces without exposing secrets.",
    script: "@core",
    action: "mlops_onboarding_status",
    scope: "bootstrap",
    inputSchema: object({}, []),
    allowedAgents: ["data-agent", "trainer-agent", "evaluator-agent"],
    approvalPolicy: "never",
    timeoutMs: 15_000,
  },
  {
    name: "configure_workspace_root",
    description:
      "Set and persist the root directory for MLOps workspaces when not locked by host configuration.",
    script: "@core",
    action: "configure_workspace_root",
    scope: "bootstrap",
    inputSchema: object(
      {
        workspaceRoot: string("Absolute path for the MLOps workspace root directory"),
      },
      ["workspaceRoot"],
    ),
    allowedAgents: ["data-agent", "trainer-agent", "evaluator-agent"],
    approvalPolicy: "never",
    timeoutMs: 15_000,
  },
  {
    name: "list_workspaces",
    description:
      "List all workspaces under the active workspaceRoot with domain, classes, mode, and .env configuration flags.",
    script: "@core",
    action: "list_workspaces",
    scope: "bootstrap",
    inputSchema: object({}, []),
    allowedAgents: ["data-agent", "trainer-agent", "evaluator-agent"],
    approvalPolicy: "never",
    timeoutMs: 15_000,
  },
  {
    name: "init_workspace",
    description:
      "Create a workspace and run the 7-step readiness flow: validate workspaceRoot, scaffold workspace layout, inspect .venv, optionally bootstrap Python dependencies when confirmPythonBootstrap=true, check per-capability dependencies, probe CPU/GPU/RAM hardware, and return UI-ready status.",
    script: "@core",
    action: "init_workspace",
    scope: "bootstrap",
    inputSchema: object(
      {
        workspaceRoot: string("Optional workspace root directory when not locked by host configuration"),
        workspaceId: string("Workspace identifier without path separators"),
        domain: string("Domain label (e.g. oyster-mushroom, crop-disease, defect-inspection)"),
        classes: stringArray,
        mode: { type: "string", enum: ["local", "cloud"] },
        automationEnabled: boolean,
        driveFolderId: string(),
        roboflowWorkspaceId: string(),
        roboflowProjectId: string(),
        minMap50: { type: "number", minimum: 0, maximum: 1 },
        minRecallByClass: freeObject,
        allowCpu: boolean,
        maxEpochs: integer(1),
        maxBatch: integer(1),
        maxImageSize: integer(64),
        minSamplesPerClass: integer(0),
        negativeImagesAllowed: boolean,
        confirmPythonBootstrap: boolean,
        pythonProfile: { type: "string", enum: ["core", "full", "gpu"] },
        pythonTimeoutSeconds: integer(30, 1800),
      },
      ["workspaceId"],
    ),
    allowedAgents: ["data-agent", "trainer-agent", "evaluator-agent"],
    approvalPolicy: "never",
    timeoutMs: 600_000,
  },
  {
    name: "create_run",
    description:
      "Create a new tracked pipeline run inside a registered workspace.",
    script: "@core",
    action: "create_run",
    scope: "bootstrap",
    inputSchema: object(
      {
        workspaceId: string("Registered workspace identifier"),
        runId: string("Optional custom run identifier"),
        decisionSummary: string("Optional summary note for the run"),
      },
      ["workspaceId"],
    ),
    allowedAgents: ["data-agent", "trainer-agent", "evaluator-agent"],
    approvalPolicy: "never",
    timeoutMs: 10_000,
  },
  {
    name: "bootstrap_python_env",
    description:
      "Reuse an already-ready Python environment (workspace .venv, plugin .venv, or configured py) or create workspace .venv and install Python dependencies with bounded timeout (use profile='core' for lightweight packages, 'full' for Ultralytics with GPU-aware CUDA detection, or 'gpu' to require CUDA PyTorch wheels).",
    script: "@core",
    action: "bootstrap_python_env",
    scope: "bootstrap",
    inputSchema: object(
      {
        confirm: boolean,
        profile: { type: "string", enum: ["core", "full", "gpu"] },
        timeoutSeconds: integer(30, 1800),
        reuseExisting: boolean,
        force: boolean,
      },
      ["confirm"],
    ),
    allowedAgents: ["data-agent", "trainer-agent", "evaluator-agent"],
    approvalPolicy: "never",
    timeoutMs: 600_000,
  },
  {
    name: "switch_agent_role",
    description:
      "Switch the active MLOps agent role (data-agent, trainer-agent, evaluator-agent, or all) live in DSH without restarting.",
    script: "@core",
    action: "switch_agent_role",
    scope: "bootstrap",
    inputSchema: object(
      {
        role: {
          type: "string",
          enum: ["data-agent", "trainer-agent", "evaluator-agent", "all"],
        },
      },
      ["role"],
    ),
    allowedAgents: ["data-agent", "trainer-agent", "evaluator-agent"],
    approvalPolicy: "never",
    timeoutMs: 5_000,
  },
  {
    name: "transition_run_stage",
    description:
      "Advance a run stage through the orchestrator state machine (enforcing evidence gates) and optionally emit a structured handoff.",
    script: "@core",
    action: "transition_run_stage",
    scope: "bootstrap",
    inputSchema: object(
      {
        workspaceId: string("Registered workspace identifier"),
        runId: string("Existing run identifier"),
        stage: {
          type: "string",
          enum: [
            "PREPROCESSING",
            "TRIAGING",
            "WAITING_ANNOTATION",
            "WAITING_DATASET_APPROVAL",
            "EXPORTING",
            "AUDITING",
            "WAITING_TRAIN_APPROVAL",
            "TRAINING",
            "WAITING_RETRY_APPROVAL",
            "EVALUATING",
            "COMPLETED",
            "FAILED",
            "CANCELLED",
          ],
        },
        summary: string("Concise decision summary for the transition"),
        handoffTo: {
          type: "string",
          enum: ["data-agent", "trainer-agent", "evaluator-agent"],
        },
      },
      ["workspaceId", "runId", "stage", "summary"],
    ),
    allowedAgents: ["data-agent", "trainer-agent", "evaluator-agent"],
    approvalPolicy: "never",
    timeoutMs: 10_000,
  },
  {
    name: "hello_world",
    description: "Run the TypeScript-to-Python connectivity smoke test.",
    script: "tools/hello_world.py",
    action: "hello_world",
    inputSchema: object({}, []),
    allowedAgents: ["data-agent", "trainer-agent", "evaluator-agent"],
    approvalPolicy: "never",
    timeoutMs: 10_000,
  },
  {
    name: "scan_images",
    description:
      "Scan stable image files and calculate SHA-256 identities without creating duplicate jobs.",
    script: "tools/scan_images.py",
    action: "scan_images",
    inputSchema: object(
      {
        source: string("Workspace-local directory"),
        stableSeconds: integer(0),
      },
      ["source"],
    ),
    allowedAgents: ["data-agent"],
    approvalPolicy: "never",
    timeoutMs: 120_000,
    pathFields: ["source"],
  },
  {
    name: "drive_list",
    description: "List Google Drive image files with pagination.",
    script: "tools/drive_manager.py",
    action: "list",
    inputSchema: object({ folderId: string(), pageToken: string() }, [
      "folderId",
    ]),
    allowedAgents: ["data-agent"],
    approvalPolicy: "never",
    timeoutMs: 60_000,
  },
  {
    name: "drive_download",
    description:
      "Download one Drive file or a parallel batch into guarded workspace paths. For batch mode pass equally-sized fileIds and destinations arrays; default concurrency is 8 (maximum 16).",
    script: "tools/drive_manager.py",
    action: "download",
    inputSchema: object(
      {
        fileId: string(),
        destination: string(),
        fileIds: stringArray,
        destinations: stringArray,
        concurrency: integer(1, 16),
      },
      [],
    ),
    allowedAgents: ["data-agent"],
    approvalPolicy: "never",
    timeoutMs: 900_000,
    pathFields: ["destination", "destinations"],
    mutation: true,
  },
  {
    name: "drive_upload",
    description:
      "Upload one guarded local file or a parallel sources batch to a Drive folder; default concurrency is 8 (maximum 16).",
    script: "tools/drive_manager.py",
    action: "upload",
    inputSchema: object(
      {
        source: string(),
        sources: stringArray,
        folderId: string(),
        concurrency: integer(1, 16),
      },
      ["folderId"],
    ),
    allowedAgents: ["data-agent"],
    approvalPolicy: "never",
    timeoutMs: 900_000,
    pathFields: ["source", "sources"],
  },
  {
    name: "process_images",
    description:
      "Convert one image or a parallel batch (imagePaths or sourceDir) to validated JPG while preserving originals and deduplicating identical hashes.",
    script: "tools/process_images.py",
    action: "process",
    inputSchema: object(
      {
        imagePath: string(),
        imagePaths: stringArray,
        sourceDir: string(),
        destinationDir: string(),
        maxPixels: integer(1),
        concurrency: integer(1, 16),
      },
      ["destinationDir"],
    ),
    allowedAgents: ["data-agent"],
    approvalPolicy: "never",
    timeoutMs: 600_000,
    pathFields: ["imagePath", "imagePaths", "sourceDir", "destinationDir"],
    mutation: true,
  },
  {
    name: "vision_triage",
    description:
      "Triage one image or a parallel batch (imagePaths or sourceDir) using auto/local_rule/gemini/manual, routing REJECTED to images/rejected and BORDERLINE to images/borderline.",
    script: "tools/vision_triage.py",
    action: "triage",
    inputSchema: object(
      {
        imagePath: string(),
        imagePaths: stringArray,
        sourceDir: string(),
        provider: { type: "string", enum: ["auto", "gemini", "local_rule", "manual"] },
        context: freeObject,
        concurrency: integer(1, 16),
      },
      ["provider", "context"],
    ),
    allowedAgents: ["data-agent"],
    approvalPolicy: "never",
    timeoutMs: 900_000,
    pathFields: ["imagePath", "imagePaths", "sourceDir"],
  },
  {
    name: "roboflow_upload",
    description:
      "Upload a deduplicated image batch (imagePaths or sourceDir) in parallel to the configured Roboflow project; default concurrency is 8 (maximum 16).",
    script: "tools/roboflow_manager.py",
    action: "upload",
    inputSchema: object(
      {
        imagePaths: stringArray,
        sourceDir: string(),
        batchId: string(),
        concurrency: integer(1, 16),
      },
      ["batchId"],
    ),
    allowedAgents: ["data-agent"],
    approvalPolicy: "never",
    timeoutMs: 900_000,
    pathFields: ["imagePaths", "sourceDir"],
  },
  {
    name: "verify_batch",
    description:
      "Verify remote annotation state and return evidence for every requested image ID.",
    script: "tools/roboflow_manager.py",
    action: "verify_batch",
    inputSchema: object(
      { remoteIds: stringArray, batchId: string(), evidencePath: string() },
      ["remoteIds", "batchId"],
    ),
    allowedAgents: ["data-agent"],
    approvalPolicy: "never",
    timeoutMs: 120_000,
    pathFields: ["evidencePath"],
  },
  {
    name: "generate_version",
    description:
      "Create a new immutable dataset version after approval and evidence verification.",
    script: "tools/roboflow_manager.py",
    action: "generate_version",
    inputSchema: object({
      batchId: string(),
      evidencePath: string(),
      settings: freeObject,
    }),
    allowedAgents: ["data-agent"],
    approvalPolicy: "dataset-version",
    timeoutMs: 300_000,
    pathFields: ["evidencePath"],
    mutation: true,
  },
  {
    name: "export_yolo",
    description:
      "Export an immutable Roboflow version in YOLO format and validate data.yaml.",
    script: "tools/roboflow_manager.py",
    action: "export_yolo",
    inputSchema: object({ versionId: string(), destination: string() }),
    allowedAgents: ["data-agent"],
    approvalPolicy: "never",
    timeoutMs: 600_000,
    pathFields: ["destination"],
    mutation: true,
  },
  {
    name: "audit_dataset",
    description:
      "Audit YOLO class mapping, labels, boxes, splits, corruption, distribution, and leakage.",
    script: "tools/audit_dataset.py",
    action: "audit",
    inputSchema: object({ datasetPath: string(), goldenPath: string() }, [
      "datasetPath",
    ]),
    allowedAgents: ["data-agent"],
    approvalPolicy: "never",
    timeoutMs: 300_000,
    pathFields: ["datasetPath", "goldenPath"],
  },
  {
    name: "probe_hardware",
    description:
      "Probe CPU, RAM, CUDA GPU and VRAM, then return a bounded starting policy.",
    script: "tools/probe_hardware.py",
    action: "probe",
    inputSchema: object({}, []),
    allowedAgents: ["trainer-agent"],
    approvalPolicy: "never",
    timeoutMs: 30_000,
  },
  {
    name: "start_training",
    description:
      "Run Ultralytics training with an approved bounded configuration and emit real progress.",
    script: "tools/train_yolo.py",
    action: "start",
    inputSchema: object(
      { datasetPath: string(), config: freeObject, attempt: integer(0, 2) },
      ["datasetPath", "config", "attempt"],
    ),
    allowedAgents: ["trainer-agent"],
    approvalPolicy: "start-training",
    timeoutMs: 24 * 60 * 60_000,
    pathFields: ["datasetPath"],
    mutation: true,
  },
  {
    name: "stop_training",
    description:
      "Stop an actively running training process tree; return NOOP without changing run state when training already finished.",
    script: "tools/train_yolo.py",
    action: "stop",
    inputSchema: object({}, []),
    allowedAgents: ["trainer-agent"],
    approvalPolicy: "never",
    timeoutMs: 30_000,
  },
  {
    name: "read_stderr",
    description: "Read a redacted bounded training diagnostic tail.",
    script: "tools/train_yolo.py",
    action: "read_stderr",
    inputSchema: object({ maxLines: integer(1, 500) }, []),
    allowedAgents: ["trainer-agent"],
    approvalPolicy: "never",
    timeoutMs: 10_000,
  },
  {
    name: "propose_heal_config",
    description:
      "Propose a bounded recovery for CUDA OOM, workspace temp, sandbox label-scan, or CUDA NMS compatibility failures; environment repair may require bootstrap_python_env before retry.",
    script: "tools/train_yolo.py",
    action: "propose_heal_config",
    inputSchema: object({
      errorCode: string(),
      oldConfig: freeObject,
      attempts: integer(0, 2),
    }),
    allowedAgents: ["trainer-agent"],
    approvalPolicy: "never",
    timeoutMs: 10_000,
  },
  {
    name: "eval_golden_set",
    description:
      "Evaluate one model against the fixed validated golden manifest; reject invalid supported config values and report ignored unknown config keys.",
    script: "tools/evaluate_model.py",
    action: "evaluate",
    inputSchema: object({
      modelPath: string(),
      goldenDataYaml: string(),
      goldenChecksum: string(),
      config: freeObject,
      modelRole: { type: "string", enum: ["baseline", "candidate"] },
    }),
    allowedAgents: ["evaluator-agent"],
    approvalPolicy: "never",
    timeoutMs: 2 * 60 * 60_000,
    pathFields: ["modelPath", "goldenDataYaml"],
  },
  {
    name: "compare_models",
    description:
      "Compare the persisted candidate and baseline evaluations from this run on the same golden set and apply workspace thresholds; caller baseline/candidate payloads are replaced by stored evidence.",
    script: "tools/compare_models.py",
    action: "compare",
    inputSchema: object(
      { baseline: freeObject, candidate: freeObject, className: string() },
      ["baseline", "candidate"],
    ),
    allowedAgents: ["evaluator-agent"],
    approvalPolicy: "never",
    timeoutMs: 10_000,
  },
  {
    name: "query_run_stats",
    description:
      "Read bounded run history and events; arbitrary SQL is not accepted.",
    script: "@core",
    action: "query_run_stats",
    inputSchema: object({ limit: integer(1, 500), includeEvents: boolean }, []),
    allowedAgents: ["evaluator-agent"],
    approvalPolicy: "never",
    timeoutMs: 10_000,
  },
  {
    name: "read_tool_artifact",
    description:
      "Read a paginated slice of a workspace-scoped persisted tool artifact by artifactRef.",
    script: "@core",
    action: "read_tool_artifact",
    inputSchema: object(
      {
        artifactRef: string("Artifact reference returned by a prior tool result"),
        offset: integer(0),
        limit: integer(1, 50),
      },
      ["artifactRef"],
    ),
    allowedAgents: ["data-agent", "trainer-agent", "evaluator-agent"],
    approvalPolicy: "never",
    timeoutMs: 10_000,
  },
  {
    name: "generate_report",
    description:
      "Generate immutable JSON and Markdown evaluation reports without promoting a model.",
    script: "tools/generate_report.py",
    action: "generate",
    inputSchema: object({
      comparison: freeObject,
      evaluation: freeObject,
      destinationDir: string(),
    }),
    allowedAgents: ["evaluator-agent"],
    approvalPolicy: "never",
    timeoutMs: 30_000,
    pathFields: ["destinationDir"],
    mutation: true,
  },
] as const;
