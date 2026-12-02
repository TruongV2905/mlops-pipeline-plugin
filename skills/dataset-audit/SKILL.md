---
name: dataset-audit
description: >-
  Read-only YOLO dataset verification for class mapping, split integrity,
  label bounds, corrupt images, and golden-set leakage before training. Use
  before every training approval and handoff to trainer-agent.
---

# Dataset Audit

Use this skill before every training approval.

Verify `data.yaml`, contiguous class IDs, `nc`/`names`, workspace class mapping, train/val (and test when configured), corresponding labels, decodable images, normalized positive YOLO boxes, negative-image policy, class distribution, and configured minimum samples. Hash images to detect cross-split leakage and any overlap with the Golden Test Set. Confirm the golden set is not referenced by train/val paths.

Audit is read-only. Never repair, delete, relabel, or move files automatically. Return pass/fail, counts, precise finding codes, affected paths, class distribution, and leakage hashes. A version is eligible for handoff only when no failing finding remains and required older project data is independently confirmed as retained. When running in single-mount DSH without `lockAgentRole`, call `switch_agent_role({ role: "trainer-agent" })` (or `"all"`) upon handoff instead of asking the user to restart DSH.
