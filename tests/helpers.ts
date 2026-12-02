import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

export async function createWorkspace(
  root: string,
  id = "ganoderma-v1",
): Promise<string> {
  const workspace = path.join(root, id);
  const dirs = [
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
  ];
  await Promise.all(
    dirs.map((dir) => mkdir(path.join(workspace, dir), { recursive: true })),
  );
  await writeFile(
    path.join(workspace, "AGENTS.md"),
    "# Test workspace\n",
    "utf8",
  );
  await writeFile(
    path.join(workspace, "config.yaml"),
    `workspaceId: ${id}
domain: ganoderma
classes: [primordium, fruiting, maturing, harvest_ready]
mode: local
automation: { enabled: true }
paths:
  images: images
  datasets: datasets
  models: models
  goldenTestSet: golden_test_set
  runs: runs
  artifacts: artifacts
training:
  allowCpu: true
  maxEpochs: 5
  maxBatch: 16
  maxImageSize: 640
  maxRetries: 2
evaluation:
  minMap50: 0.5
  minRecallByClass: { harvest_ready: 0.85 }
pollingIntervalSeconds: 30
negativeImagesAllowed: true
minSamplesPerClass: 1
`,
    "utf8",
  );
  return workspace;
}
