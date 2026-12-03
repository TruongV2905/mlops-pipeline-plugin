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
2. For multiple images, call `vision_triage` once in batch mode (`sourceDir: "images/processed"` or `imagePaths[]`, `provider: "auto"`) instead of looping one image per turn.
3. Prefer configured Gemini only when the model and credentials pass health checks; when `token_management.vision.local_quality_gate` is `enabled`, `auto` resolves clear/bad images locally and routes only uncertain cases to Gemini. Validate structured JSON at the boundary.
4. A sharp target with a soft background is acceptable: compare foreground detail with background bokeh. Reject a blurred target, severe glare, an absent target, or an unrecognizable subject according to the active workspace `AGENTS.md`.
5. Return exactly `KEPT`, `REJECTED`, or `BORDERLINE`, plus a short evidence-based reason, confidence from 0 to 1 when automated, and `source=gemini|local_rule|manual`. Images triaged from `images/processed` are automatically moved to `images/rejected` (`REJECTED`) or `images/borderline` (`BORDERLINE`), leaving only `KEPT` images in `images/processed`.
6. Put uncertainty in `BORDERLINE`. A provider/API failure is an error, never implicit acceptance.
7. Do not expose private model reasoning; retain only the decision summary and observable evidence. Use `read_tool_artifact` if you need per-image details from a compacted batch result.
