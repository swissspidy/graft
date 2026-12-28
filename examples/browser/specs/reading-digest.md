---
graft: 1
id: reading-digest
host: chrome
mount:
  slot: side-panel
  title: Reading digest
permissions:
  - tabs:read
  - presence:read
  - page_context:read
  - ai:read
  - reading_list:write
---

# Reading digest

Helps you summarize the active page on this site using your own configured AI
provider and save it to your browser reading list. Summarization only runs when
you click **Summarize page**, never passively on load or during a preview, and
reports your quantized presence bucket alongside the summary. Saving to the
reading list is undoable from the extension's activity log.

## Acceptance criteria

- Shows the most recently active page title, or "No open pages" when no tab is open {#current-page}
- "Summarize page" summarizes the active page and displays the summary, bullet points, and quantized presence bucket {#summarize}
- "Save to reading list" adds the current page to the browser reading list {#save-reading-list}
- When no tab is open, "Save to reading list" is not available {#empty}

## Out of scope

- Running AI summarization automatically on page load or during a preview
- Sending browser history or tabs from other sites to the AI provider
