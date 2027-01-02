---
graft: 1
id: live-task-queue
host: web
mount:
  slot: board.sidebar
audience:
  - viewer
  - member
  - admin
permissions:
  - tasks:read
  - tasks:write
---

# Live Task Queue

Display board tasks reactively in the board sidebar and let members mark open tasks done.

## Acceptance Criteria

- Lists tasks from the board with their title, status, and priority. {#lists-tasks}
- Members can mark an open task done using the Mark Done row action. {#mark-done}
- Viewers see the tasks but do not see the Mark Done action. {#viewer-read-only}
