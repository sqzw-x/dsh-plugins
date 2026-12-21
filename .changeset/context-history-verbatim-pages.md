---
'dsh-notes-context': minor
---

**`context_history` can now return the complete original transcript.** The `raw` boolean is replaced by `view: "summary" | "text" | "raw"` (default `summary`): `text` is the complete extracted transcript, `raw` is the complete `event.data` JSON, and `summary` stays the bounded index view (200 characters per entry, with hit snippets under `query`). `query` now only filters the selected events and combines with every view.

The result is rendered as one text and paged by UTF-8 byte offset: `offset` takes a previous `nextOffset`, and `totalBytes`/`nextOffset`/`matched` replace the entry ceiling and the silent oldest-dropped behaviour. A large range or one oversized event can be read to the end by following `nextOffset`, and concatenating page slices (after each page header) reproduces the complete rendering exactly. `historyDefaultLimit` and `maxHistoryEntries` are removed (old configs still load); `maxHistoryBytes` is now the per-page body budget and `historySummaryMaxChars` applies only to `summary` view. The structured result no longer carries `entries[]`; it is flat page metadata.
