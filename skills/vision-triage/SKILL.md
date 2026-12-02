---
name: vision-triage
description: >-
  Assess whether a processed image is suitable for annotation and training
  (KEPT, REJECTED, or BORDERLINE) while distinguishing foreground blur from
  background bokeh. Use when triaging processed images in data-agent.
---

# Vision Triage

Use this skill when the Data Agent must assess whether a processed image is suitable for annotation/training.

1. Read the active workspace domain/classes and its `AGENTS.md` before assessing the image.
2. Prefer configured Gemini only when the model and credentials pass health checks. Validate structured JSON at the boundary.
3. A sharp target with a soft background is acceptable: compare foreground detail with background bokeh. Reject a blurred target, severe glare, an absent target, or an unrecognizable subject according to the active workspace `AGENTS.md`.
4. Return exactly `KEPT`, `REJECTED`, or `BORDERLINE`, plus a short evidence-based reason, confidence from 0 to 1 when automated, and `source=gemini|local_rule|manual`.
5. Put uncertainty in `BORDERLINE`. A provider/API failure is an error, never implicit acceptance.
6. Do not expose private model reasoning; retain only the decision summary and observable evidence.
