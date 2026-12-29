---
graft: 1
id: focus-note
host: chrome
mount:
  slot: page-bridge
  title: FocusNote bridge
  namespace: focusNote
permissions:
  - tabs:read
  - presence:read
  - ai:read
---

# FocusNote bridge

Exposes quantized browser presence and user-activated note classification and
summarization to a web app via `navigator.graft.connect('focusNote')` without
generated JavaScript or raw tab URL exposure.

## Acceptance criteria

- `presence` returns quantized presence status and open-tab count bucket without leaking raw tab URLs {#presence-redacted}
- `classifyNote` classifies a note when invoked with user activation {#classify-note}
- `classifyNote` is refused when invoked without user activation {#classify-requires-activation}
- `summarizeNote` summarizes a note into a summary and bullet points when invoked with user activation {#summarize-note}

## Out of scope

- Returning raw tab URLs, query strings, or tabs from other origins
- Calling the user's AI provider without direct user activation
