---
graft: 1
id: ai-triage-brief
host: web
mount:
  slot: workspace.panel
audience:
  - viewer
  - member
  - admin
permissions:
  - tasks:read
  - ai.triage:read
---

# AI Triage Brief

Show a workspace panel summarizing open board tasks on explicit user request.

## Acceptance Criteria

- Displays the workspace triage heading and a Summarize Tasks button for members. {#triage-heading}
- Clicking Summarize Tasks runs the AI summary capability and displays the returned summary. {#summarize-tasks}
- Viewers without AI triage scope do not see the Summarize Tasks button. {#viewer-no-ai}
