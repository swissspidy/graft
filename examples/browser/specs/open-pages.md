---
graft: 1
id: open-pages
host: chrome
mount:
  slot: side-panel
  title: Open pages
permissions:
  - tabs:read
  - tabs:write
  - bookmarks:write
---

# Open pages

The side panel lists my open unpinned tabs so I can bookmark one for later
(with its title and address) or close it. Pinned tabs are left alone. Every
bookmark created and every tab closed can be undone from the extension's
activity log.

## Acceptance criteria

- Lists only unpinned open tabs {#unpinned-only}
- Columns: Page {#columns}
- "Bookmark" creates a bookmark with the tab's title {#bookmark}
- "Close" closes the tab and removes it from the list {#close}
- When no unpinned tab is open, it says "No open pages" {#empty}

## Out of scope

- Grouping or reordering tabs
- Filtering by site origin (when a website offers this spec, the extension scopes it to that site automatically)
