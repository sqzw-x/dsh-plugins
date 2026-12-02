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

Two tiers, and the second one changes when compaction actually happens:

| Tier | Fires when | Strength |
|---|---|---|
| **Advance** | inside the pre-trigger window (the lead below), once per window | Ignorable; ignoring it changes nothing |
| **Hold** | at the trigger, while this window's notebook has not been rewritten | The backend **postpones the rollover** until the write lands |

What the hold fixes: the reminder and the rollover used to be two independent clocks. The
reminder fired on the local token estimate at pre-step; the rollover fired on the backend's
own measurement, which prefers provider-reported usage when one exists. A provider usage
figure that disagrees with the local estimate moves one clock without moving the other, and
the gap between them is exactly where a rollover banks a notebook written before the last
batch of work. Now the rollover waits for an event — the write — instead of for a number, so
the two sides disagreeing about tokens cannot change the order.

The postponement is bounded (4 consecutive deferrals): a model that will not write cannot
stall its own window forever, and the rollover then proceeds with whatever notebook exists.
**Context-overflow recovery is never postponed** — the provider has already rejected the
request, and waiting would trade a stale notebook for a failed turn.

The reminder and the `context_notes` tool description are one source (`src/brief.ts`) and
describe the notebook's PURPOSE and SHAPE, not just "save your state": a rollover replaces
everything outside the retained tail with this text, so what is neither written down nor
cited by a `#seq` pointer into `context_history` stops being visible. The section skeleton,
the fidelity rules (paths, commands, error strings, identifiers, numbers, and the user's own
wording kept verbatim) and the byte bound live in both surfaces.

### The rollover (no model call)

At the trigger, the plugin reuses the built-in retention policy and replaces only the
summarizing step: it writes a fixed transition text plus the current notebook. No model
call is made.

### Raw history read-back `context_history`

A rollover moves the replaced history out of the model's view; it does not delete it (the
log is append-only). The model can read the original text back by `seq`, or search it:

```
context_history                                        → index
context_history { from: 120, to: 200 }                 → range
context_history { from: 0, to: 50, raw: true }         → raw text
context_history { query: "ENOENT" }                    → newest matches, as snippets
context_history { query: "ERR_\\d+", regex: true }     → regular expression
context_history { query: "needle", scope: "tool_result" } → tool output only
```

`query` is a literal, case-insensitive match unless `regex: true`. Matching runs against the
event body, **not** the summary: the summary is the first 200 characters, and a hit is often
past it — so a matching entry renders as snippets around the hit (up to three per entry)
rather than as the head of the body.

`scope` is `all` (default), `user`, `assistant`, `tool_call`, or `tool_result`. The plugin's own
notebook and reminder messages are user-shaped but are not `user` events here; read those with
`context_notes`.

## Configuration

The commonly used keys are below. All fields are on the settings page; derivations are in
[Internals](https://github.com/sqzw-x/dsh-plugins/blob/main/packages/dsh-notes-context/docs/INTERNALS.md).

| Key | Default | Description |
|---|---|---|
| `thresholdTokens` | `-1` | Compaction trigger. An absolute count wins: `450000` means 450K regardless of model. `-1` uses the `thresholdRatio` instead |
| `keepRecentTokens` | `20000` | Upper bound on retained text after a rollover, absolute. The real tail is larger, because selection works on whole messages |
| `reserveTokens` | blank | Reserve below the trigger. Blank means 15% of the window, never below 16384. A target set closer to the window than this reserve comes earlier by at most the reserve |

**The trigger is the lower of two ceilings**: `min(target, window − routed output
reservation − reserve)`. A provider that declares `maxTokens` — the pi-ai family — spends
about four tenths of the window on that reservation, so a high target is held by that
ceiling. That is the window's physical limit, not a configuration error; to land a target
exactly, lower `reserveTokens`.
| `reminderEnabled` | `true` | Whether the reminder is injected |
| `holdUntilNotebook` | `true` | At the trigger, postpone the rollover until this window's notebook has been rewritten. Off restores the old behaviour, where the reminder and the rollover were unrelated |

**The reminder position has no key.** It is derived from the trigger:

```
lead = min(32000, max(8192, floor(trigger × 0.125)))
```

With a trigger of 450,000 the reminder lands at **418,000**. Moving it requires moving the
trigger.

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

The bundle contains two patch rows: it disables `compaction-basic` and mounts this package.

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
