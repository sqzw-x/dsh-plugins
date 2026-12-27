# dsh-notes-context

> Brings omp's (Oh My Pi) **notes-backed context compression** to DeepSeek Harness:
> a model-maintained persistent notebook replaces LLM-summarized compaction, so a window
> boundary costs no model call.

English | [简体中文](README.md)

---

## Built-in compaction in DSH

When the context approaches the window limit, DSH calls the model to summarize the older
history and replaces that history with the summary. Three problems:

- **Slow**: the summary call must return first.
- **Unreliable**: summary quality depends on that call.
- **Lossy**: the replaced history is no longer visible to the model by default.

This plugin uses a notebook instead: **don't summarize, take notes.**

| | Built-in compaction | This plugin |
|---|---|---|
| Model call at the boundary | Yes | **No** (a static template is written) |
| Boundary predictable | No | Yes (local, deterministic) |
| Original text readable afterwards | No | **Yes**, by `seq` |
| What matters is decided by | the summarization model | the model doing the work |

## How it works

### The notebook `context_notes`

The model maintains a notebook across the session: task state, settled decisions, files it
changed, blockers, next steps. The notebook survives a window rollover.

```
context_notes                    → read
context_notes { text: "..." }    → replace whole (not append)
context_notes { text: "" }       → clear
```

Cap: 16 KiB (UTF-8 bytes). A write past the cap is refused, never stored in part.

### The reminder, and why it binds the rollover

**One tier, and it fires at the trigger itself.** When the trigger is reached the model is
asked to write first, and only then may compaction run:

```
trigger reached ──► inject reminder + arm hold ──► backend postpones
                                                       │
                                   model calls context_notes
                                                       │
                            release hold ──► compact (with the fresh notes)
```

What this fixes: the reminder and the rollover used to be two independent clocks. The
reminder fired on the local token estimate at pre-step; the rollover fired on the backend's
own measurement, which prefers provider-reported usage when one exists. A provider usage
figure that disagrees with the local estimate moves one clock without moving the other, and
the gap between them is exactly where a rollover banks a notebook written before the last
batch of work. Now the rollover waits for an event — the write — instead of for a number, so
the two sides disagreeing about tokens cannot change the order.

**Why the earlier "advance" tier was removed.** It used to fire `lead` tokens before the
trigger. It had four problems: the model wrote twice per window (the hold asks anyway); the
notes written early went stale again over the whole lead before the boundary; it could not
stop one step from crossing the entire band (measured 415k against a 418k band start, one
large file read later 455k, straight to compaction, notice never sent); and it cost tokens
for nothing.

The postponement is bounded (4 consecutive deferrals): a model that will not write cannot
stall its own window forever, and the rollover then proceeds with whatever notebook exists.
**Context-overflow recovery is never postponed** — the provider has already rejected the
request, and waiting would trade a stale notebook for a failed turn.

**The full brief is sent once.** A deferred step repeats the ask as a single line (~56
tokens) instead of re-sending the section skeleton: that text is already in context, and
repeating it both costs tokens and reads as a message already handled. The first ask is ~328
tokens.

The reminder and the `context_notes` tool description are one source (`src/brief.ts`) and
describe the notebook's PURPOSE and SHAPE, not just "save your state": a rollover replaces
answered history with this text, leaving only the host's retained raw tail or quoted recent
dialogue visible outside it, so what is neither written down nor cited by a `#seq` pointer
into `context_history` stops being visible. The section skeleton,
the fidelity rules (paths, commands, error strings, identifiers, numbers, and the user's own
wording kept verbatim) and the byte bound live in both surfaces.

### The rollover (no model call, when a notebook exists)

At the trigger, the plugin reuses the built-in retention policy and replaces only the
summarizing step: it writes a fixed transition text plus the current notebook. No model
call is made.

**With no notebook at all, the boundary falls back to the built-in model summary.** If this
session never had a notebook — a subagent whose toolset excludes `context_notes`, say — the
plugin does not substitute the static template. That would trade hundreds of thousands of
tokens for a paragraph saying nothing was recorded: a truncation, not a compaction. Instead
the stock extra request runs and the model summarizes, which is exactly the behaviour of an
unmodified harness.

The cost is one extra request at that boundary; what it buys is a span that was genuinely
condensed rather than discarded.

### Raw history read-back `context_history`

A rollover moves the replaced history out of the model's view; it does not delete it (the
log is append-only). The model selects events by seq range, `scope`, or a literal query and
`view` chooses how to render them:

```
context_history                                         → summary index (default)
context_history { from: 120, to: 200 }                  → range
context_history { from: 0, to: 50, view: "text" }       → complete text
context_history { from: 0, to: 50, view: "raw" }        → event.data JSON, verbatim
context_history { query: "ENOENT" }                     → hit snippets (summary view)
context_history { query: "needle", scope: "tool_result" } → tool output only
```

`view` defaults to `summary`: each event's `fullEventText` projection is cut to
`historySummaryMaxChars` (200 characters by default). `text` is the same projection without
the character cap; `raw` is `JSON.stringify(event.data)`; neither is character-truncated. In
all three views, `query` is a literal, case-insensitive (unless `caseSensitive`) filter and
matches the complete body, not the summary. In `summary` view a match renders as a snippet
around the hit (60 characters each side, at most three per entry); `text`/`raw` render the
matching events in full.

The complete result is rendered in ascending seq order as one text, then paged in UTF-8
bytes: `offset` is a byte offset into that text (default 0) and `maxHistoryBytes` (default
51200) is the budget for one page of body text. The result reports `totalBytes`, `matched`,
and `nextOffset`; when `nextOffset` is present, call again with the same arguments and
`offset: nextOffset`. Concatenating the body slices in order gives the complete result; the
page header is not counted in the offset. A page may start or end inside an event or a JSON
token, so even one oversized entry is never dropped or shortened.

`scope` is `all` (default), `user`, `assistant`, `tool_call`, or `tool_result`. The plugin's own
notebook and reminder messages are user-shaped but are not `user` events here; read those with
`context_notes`.

Non-message events added in DSH 0.4 (such as the workspace `environment/change`) render as JSON
text under `all` and do not affect `user` / `assistant` / `tool_call` / `tool_result` filtering.

## Configuration

The commonly used keys are below. Base compaction fields (`retainTail`, `retain*`, `quote*`,
`modelPolicies`, etc.) can be written directly in the profile YAML; the settings page shows
this plugin's own volatile fields. Full fields and derivations are in
[Internals](https://github.com/sqzw-x/dsh-plugins/blob/main/packages/dsh-notes-context/docs/INTERNALS.md).

| Key | Default | Description |
|---|---|---|
| `thresholdTokens` | `-1` | Compaction trigger. An absolute count wins: `450000` means 450K regardless of model. `-1` uses the `thresholdRatio` instead |
| `keepRecentTokens` | `20000` | Token budget for retained raw text after a rollover, absolute. Selection works on whole messages, so the real tail is usually larger; from DSH 0.4 this is enabled by the default `retainTail: true` |
| `reserveTokens` | blank | Reserve below the trigger. Blank means 15% of the window, never below 16384. A target set closer to the window than this reserve comes earlier by at most the reserve |
| `maxHistoryBytes` | `51200` | UTF-8 byte budget for one page of `context_history` body text (page header excluded) |
| `historySummaryMaxChars` | `200` | Character cap per event in `summary` view |

**The trigger is the lower of two ceilings**: on DSH 0.4+ it is `min(configured trigger,
window − reserve)`; 0.2 and 0.3 also deduct the routed request's output reservation from
the second ceiling. `reserveTokens` sets the reserve. On those older hosts a provider that
declares `maxTokens` — the pi-ai family — spends about four tenths of the window on that
reservation, so a high target is held by that ceiling. That is the window's physical limit,
not a configuration error; to land a target exactly, lower `reserveTokens`.

**Retained text versus quoted recent dialogue (DSH 0.4)**: 0.4 added `retainTail` to the
built-in compaction backend. It defaults to `false`, which writes a `<recent-messages>`
text block instead of retaining raw messages; this plugin defaults it to `true` so
`keepRecentTokens` (or an explicit `retainTokens` / `retainRatio`) keeps its verbatim-tail
meaning. Set `retainTail: false` explicitly to use the built-in quoted form; then
`keepRecentTokens` has no effect and `quoteRatio` / `quoteTokens` bound the quote.

In both modes the number of kept history messages is **not configured by message or turn
count**: selection is budgeted in tokens and works on whole messages or whole tool steps.
With `true`, `keepRecentTokens` (translated to `retainTokens`) or explicit
`retainTokens` / `retainRatio` controls the raw tail; with `false`, `quoteRatio` /
`quoteTokens` controls the upstream-generated `<recent-messages>` text quote. Upstream
constructs that quote from the replaced history; this plugin's notebook injection contains
no historical messages. Unanswered input and unread tool results still stay behind the
checkpoint as raw messages in both modes; `/compact` and context-overflow recovery do not
retain the raw tail.

**When taking over a preset**: explicit policy fields on this plugin's row win. When the
row leaves retention silent, a preset whose retention or quote policy is clearly tuned (for
example `retainTail: true`, or custom `retainRatio` / `retainTokens` / `quote*`) keeps
that tuning; a preset still using the stock `retainTail: false` quote policy receives this
plugin's raw-tail default. The default rollover template wording fits both layouts.

**The reminder position has no key.** It IS the trigger: the ask goes out when the trigger
is reached, and compaction waits for the write. To be asked earlier, lower
`thresholdTokens`.

**There is exactly one switch, `enabled`.** Asking the model for a notebook and waiting for
it are two halves of one decision, so they are not exposed separately — splitting them only
lets a profile configure "asked but did not wait" or "waited with nothing asking", both of
which are self-defeating.

**Applies immediately.** Exception: `rolloverText`, `notebookSummaryMaxChars` and the two
`static*` labels are read only while a boundary is written, so they take effect at the next
rollover.

```yaml
- id: notes-context
  config:
    thresholdTokens: 450000
    keepRecentTokens: 20000
```

## Install

```sh
# From npm (after release: prebuilt, no local build)
dsh plugin --profile <profile> add dsh-notes-context
dsh --profile <profile> --dump-config   # confirm both rows applied
```

Installing from the GitHub source also works, but pnpm will ask you to allow the
package's build script (`prepack` produces `lib/`). Add the `allowBuilds` entry
pnpm prints to the profile's `pnpm-workspace.yaml`, then retry:

```sh
dsh plugin --profile <profile> add "github:sqzw-x/dsh-plugins#path:packages/dsh-notes-context"
```

The bundle contains two patch rows: it disables the profile-level `compaction-basic` and
mounts this package.

**Supported DSH versions:** 0.2.x from 0.2.1-rc.2 and the whole 0.3.x and 0.4.x lines — verified on
0.2.3-alpha.4, 0.3.0-alpha.1, 0.3.0-rc.1 and 0.4.0-rc.1. The gate is `engines.dsh`, which DSH reads to decide
whether to refuse the install.

**Since DSH 0.2.3 the compaction backend lives in the Agent preset** (the `compaction` group of
`presets/*.patch.yml`, with `isolate: { compaction: true }`). That group is a realm private to
the preset: a profile or bundle patch can neither change nor see it. This package therefore does
not ask you to edit a preset — the first time it sees a session, it takes over the backend that
preset already mounted, through `agentPresets.serviceFor(agent, 'compaction')`, so pressure
compaction, `/compact` and context-overflow recovery all read the same static rollover. A preset
that mounts a different compaction implementation is left alone (the reminder still measures it).

## Limitations

- **Notebook quality is decided by the model.** The plugin does not backfill or summarize
  for you. Anything the model failed to record must be recovered from raw history.
- **A write produces no conversation message.** The notebook lives in the call record, in
  the boundary checkpoint, and in whatever `context_notes` returns; seeing it again inside
  the same window costs one tool call.
- **A free boundary is not a free feature.** Writing the notebook is a tool call; the cost
  moves earlier rather than away.
- **DSH's own compaction settings are neither visible nor changeable here** — they live in
  the config file and need a dsh restart (why: [Internals](https://github.com/sqzw-x/dsh-plugins/blob/main/packages/dsh-notes-context/docs/INTERNALS.md)).
- Sessions with a restricted toolset (subagents) that cannot call `context_notes` degrade to
  a notebook-less rollover.

## Development

```sh
npm ci
npm run typecheck
npm run build
npm test
```

## Publishing

Releases use npm **Trusted Publishing** (OIDC); the workflow needs no long-lived `NPM_TOKEN`.

1. **First release**: `dsh-notes-context` does not exist on npm yet. Publish once locally (`npm login` then `npm publish --access public`) or with a one-off token in CI; this creates the package and its ownership.
2. On npmjs.com open the package → **Settings → Trusted publishing** and add GitHub Actions:
   - Organization or user: `sqzw-x`
   - Repository: `dsh-notes-context`
   - Workflow filename: `publish.yml`
   - Allowed actions: enable **npm publish** (`npm stage publish` is always allowed)
3. After that, push a `v*` tag matching the `package.json` version; `.github/workflows/publish.yml` publishes over OIDC. A new configuration must complete one successful publish within **2 days** or it expires; if 0.2.0 was published manually, `npm version patch` to 0.2.1 and tag that.
4. Once verified, delete any `NPM_TOKEN` and set the package's Publishing access to “Require two-factor authentication and disallow tokens”.

```sh
# If the first version was already published manually: bump and verify via CI
npm version patch && git push --follow-tags

# Later releases
git tag "v$(node -pe 'require("./package.json").version')" && git push origin --tags
```

## License

MIT
