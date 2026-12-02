---
name: yolo-self-healing
description: >-
  Diagnose CUDA_OOM training failures and propose bounded batch/workers
  retry configurations (max 2 retries with fresh human approval). Use only
  after a real or explicitly labelled simulated training failure.
---

# YOLO Self-Healing

Use this skill only after a real or explicitly labelled simulated training failure.

- Probe hardware first. Under 6 GiB and from 6 to under 8 GiB VRAM, start at `yolo11n`, image size 640, batch 8, demo epochs 5, bounded by workspace limits. At least 8 GiB may start at batch 16. CPU training requires policy permission and human approval.
- Recognize healing only for `CUDA_OOM`. Dataset, credential, import, and unknown errors stop.
- For CUDA OOM, halve batch with minimum 2 and set workers to 0. If this changes nothing useful, stop.
- Permit no more than two retries after the initial attempt. Every retry needs a new one-time approval bound to the new config hash.
- Record the old/new config, attempt, error code, approval, and short reason. Never manufacture an OOM on production hardware; fixtures must say `simulated=true`.
