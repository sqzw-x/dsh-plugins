# Changelog

## 0.7.0

### Minor Changes

- e476569: Support DSH 0.4.0-rc.1: `engines.dsh` now covers `<0.5.0-0`, `0.4.0-rc.1` joins `dsh.compatibility.dshReleases`, the optional `@deepseek-ai/cordis` peer accepts `~4.3.0`, and the runtime `@deepseek-ai/cosmokit` import is declared as a peer.

  Migration for the 0.4 compaction changes:

  - `MessageSourceMap` is now augmented on `@deepseek-ai/dsh-llm/types` instead of the package root, as required by the 0.4 LLM type-map declaration change.
  - DSH 0.4's `compaction-basic` defaults `retainTail` to `false` (quoted recent dialogue). This plugin now defaults `retainTail: true` on hosts that expose the key, keeping `keepRecentTokens` and direct `retainTokens`/`retainRatio` verbatim-tail semantics; an explicit plugin-row `retainTail: false` is preserved. When this row leaves retention silent, a preset with tuned retention/quote settings keeps that tuning; a stock preset gets the plugin's tail-retaining default.
  - The pressure trigger mirror follows DSH 0.4's formula, which no longer subtracts the routed request's output reservation; a resolved config without `retainTail` is recognized as the 0.3 shape and keeps the legacy deduction.
  - The `summarize` input mirror was updated for 0.4's `RequestMessage` messages and optional `inputTokens`; notebook projection sizing still uses the shadowed messages rather than the full request total. The default rollover template and model-facing tool/reminder copy are layout-neutral for both retention forms, and the docs/settings copy describe the token-budgeted (not message/turn-count) retention semantics, the upstream-generated `<recent-messages>` quote, the new compaction defaults, and removed `compactionRetries`.

  Verified against the 0.4.0-rc.1 typings and the full package test suite, including real 0.4 compaction transactions for both `retainTail` modes and preset-takeover retention cases.

### Patch Changes

- 3c2608d: Trim verbose source and test comments and remove unused legacy exports and dead code across the plugins. No runtime behaviour changes.

## 0.6.0

### Minor Changes

- 8e3141f: **`context_history` can now return the complete original transcript.** The `raw` boolean is replaced by `view: "summary" | "text" | "raw"` (default `summary`): `text` is the complete extracted transcript, `raw` is the complete `event.data` JSON, and `summary` stays the bounded index view (200 characters per entry, with hit snippets under `query`). `query` now only filters the selected events and combines with every view.

  The result is rendered as one text and paged by UTF-8 byte offset: `offset` takes a previous `nextOffset`, and `totalBytes`/`nextOffset`/`matched` replace the entry ceiling and the silent oldest-dropped behaviour. A large range or one oversized event can be read to the end by following `nextOffset`, and concatenating page slices (after each page header) reproduces the complete rendering exactly. `historyDefaultLimit` and `maxHistoryEntries` are removed (old configs still load); `maxHistoryBytes` is now the per-page body budget and `historySummaryMaxChars` applies only to `summary` view. The structured result no longer carries `entries[]`; it is flat page metadata. The reader now uses the async `Session.readEvents` API when the host provides it, with a compatibility fallback to `snapshotEvents` on older hosts (0.2.0-rc.2 / 0.2.1-rc.2, where `readEvents` does not exist yet).

  Notebook recovery, revision allocation, the rollover hold check, summarization and boundary recovery now use the same async `Session.readEvents` API (retaining the `snapshotEvents` fallback for old hosts). The exported notebook read/write helpers consequently return Promises; a snapshot is discarded and re-read if the session advances while the await is in flight.

## 0.5.1

### Patch Changes

- 7e687a3: Restore the rollover reminder on mid-turn pre-steps: the full-brief first ask was computed and its hold armed, but discarded because the listener read `decision.messages` after `await next()` — an outer prepended listener (time-context) appends its snapshot after that point. Decide turn liveness from the payload's `step` instead, roll back an undelivered first-step plan, stop nudging after an expired hold (`hasHold`), and keep the window's 'already asked' mark across an answered write so a fresh hold cannot be re-armed against the notebook just rewritten.

## 0.5.0

### Minor Changes

- d3da709: Support DSH 0.3.0 (verified on 0.3.0-alpha.1 and 0.3.0-rc.1): `engines.dsh` becomes `>=0.2.1-rc.2 <0.4.0-0`, the optional `@deepseek-ai/cordis` peer also accepts 4.2.x, and both 0.3.0 releases join the compatibility map.

  No production code change was required: the compaction service and its `summarize` hook, the preset's isolated `compaction` group, `agentPresets.serviceFor`, the token meter, the tools registry and the Session surface this package reads are unchanged in 0.3.0. That was checked by type-checking the sources against the 0.3.0 typings, by running the engine/preset probe on the 0.3.0 packages, and by a notebook round-trip on a real 0.3.0 Session.

  The test harness moved with the baseline: Sessions are built through `SessionStore.prepare`/`enter`/`announce` over array-backed SessionData, appends use the `[type, data, opts]` tuple form, and the engine contexts supply a `sessionProjections` stub (the base backend's constructor now registers a projection). `@deepseek-ai/dsh-session-data` and `@deepseek-ai/dsh-session-store` join the catalog for that.

### Patch Changes

- f374e48: Restore the plugin on DSH 0.2.3: inherit the base backend's dependency set (0.2.3 added `sessionProjections`, which left the engine unmountable and the reminder disabled), and take over the compaction backend an Agent's preset now owns instead of only mounting a profile-level one. A preset-composed session gets the notebook summarizer for `/compact`, context-overflow recovery and pressure alike, and the profile engine stands down for that Agent so the two cannot race.

## 0.4.0

### Minor Changes

- 2181268: Bind the rollover to the notebook write, drop the early "heads-up" reminder, collapse the two switches into one, and restore the stock summary when there is no notebook.

  - **The rollover waits for the write.** At the pressure trigger the backend postpones compaction until this window's notebook has been rewritten. The reminder and the rollover no longer run on two independent clocks — a provider usage report that disagrees with the local estimate can no longer move one past the other. Bounded at 4 deferrals; `context-overflow` recovery is never postponed.
  - **One switch instead of three.** `reminderEnabled` and `holdUntilNotebook` are removed; `enabled` now covers both halves. Asking for a notebook and waiting for it are one decision — exposing them separately only let a profile configure "asked but did not wait" (the reminder's tokens wasted) or "waited with nothing asking" (a rollover stuck behind a message that never arrives). No migration is needed: both keys live in this plugin's own schema, which is open, so an existing `config:` block keeps loading and the stale keys are simply carried along unread. (The strict unknown-key check belongs to the base engine, which only ever sees the filtered copy `baseEngineConfig` hands it.)
  - **No notebook now falls back to the built-in LLM summary** instead of writing a static template that says nothing was recorded. Replacing a whole shadowed span with "no notebook was recorded" is a truncation, not a compaction; the parent's one extra request is the better trade and is exactly the unmodified harness behaviour. A session that cannot call `context_notes` therefore degrades to stock behaviour.
  - **Removed the pre-trigger advance tier**, together with the derived `lead` and `resolveReminderBand`/`resolveReminderLeadTokens`. It made the model write twice per window, its notes went stale over the whole lead before the boundary, and it could not stop a single step from crossing the entire band. The reminder now fires at the trigger itself and has no position to configure.
  - **The full brief is sent once.** A deferred step repeats the ask as one line (~56 tokens) instead of re-sending the section skeleton (~328 tokens); four deferrals cost ~496 tokens instead of ~1 312.
  - The reminder and the `context_notes` tool description come from one source (`src/brief.ts`): they state why the notebook exists, which sections it needs, which tokens must survive verbatim, and the byte bound.

## 0.3.1

### Patch Changes

- 04a47e9: **修正笔记本块的不可信声明里指错的方位词。** 警告一直排在 `</context-notebook>` 之后——它是对前面那段笔记的注脚——文案却写成 “The notebook below is an UNTRUSTED convenience record”，指向的是并不存在的下方内容。模型读到的是一条首尾互相矛盾的框架说明，而这句框架正是整个插件防止笔记变成指令通道的那道边界，指错方向等于削弱它。

  现改为 “The notebook above”。同时让 `unwrapNotebookBlock` 继续识别旧版后缀：历史会话里的笔记是带 “below” 那个后缀存下的，后缀一旦不再匹配，`latestNotebook` 就会把整段包装（含警告）当成笔记正文返回，下一次写入再包一层，笔记本每轮读 → 改 → 写就长一层。

## 0.3.0

### Minor Changes

- 0162f5e: **`context_history` 支持搜索与作用域过滤。** 之前只能按 `from`/`to` 翻页：模型想找一句原话，只能先读索引、猜区间、再读，每次都是 round-trip。现在加三个参数：

  - `query` —— 按**字面量**匹配事件正文（默认不区分大小写），返回最新匹配，并把每个命中条目渲染成**命中点附近的片段**（每条目最多三处，前后各 60 字符）。匹配跑在完整正文上而不是被截到 200 字符的摘要，所以落在摘要之后的内容也找得到，模型看到的就是命中的原文。
  - `caseSensitive` —— 关掉默认的大小写折叠。
  - `scope` —— `all`（默认）/ `user` / `assistant` / `tool_call` / `tool_result`，对普通区间读同样生效。插件自己的笔记与提醒消息虽然是 user 角色，但不算 `user` 事件，仍用 `context_notes` 读。

  **不提供正则。** 这个扫描是同步的、覆盖每一条工具输出（内容来自不可信来源），而 JS 的回溯引擎对 `(a+)+$` 这类模式在几十个字符上就要跑几分钟——一次调用会挂住整个 host，`AbortSignal` 也插不进去。字面量搜索 + 转义足以回答"那句话在哪"。

  结果被上限截断时表头会说明：`2 of 3 matches … (oldest dropped by the entry ceiling and the byte budget)`，不再把截断结果伪装成全部。空 `query` 等同不传；`raw` 与 `query` 互斥、非法 `scope`、`from > to` 都直接报错，而不是静默返回空。

  顺带修掉一个使搜索几乎无用的 bug：`tool/result`、`system/message`、`developer/message` 的事件负载把消息包在 `message` 字段里（只有 `user/message` 是消息本身），渲染器却按前者读取，导致**工具输出一直渲染成空正文**——既读不到也搜不到。

  读出函数随之改为具名选项对象并导出（`readHistory(session, options, cfg, signal)`）。

### Patch Changes

- aa7ae35: **边界摘要改为整本投影，取消滚动后的笔记补发。** `notebookSummaryMaxChars` 默认值从 2048 字符改为与 `maxNotebookBytes` 相同的 16384——写入端本就不会接受更长的笔记，所以默认配置下 checkpoint 里的笔记就是全文，不再截断。原先的 2048 字符投影只是被压缩历史的一小部分（默认配置下：约 738 token 对约 43 万 token 的被遮蔽区间），截断没有换到任何东西，却让滚动后的模型只看到笔记的前 2048 字符。

  同时删除 `agent/pre-step` 里的笔记补发（repair）：它存在的唯一理由是“checkpoint 只带截断投影，所以滚动后要重新摆一遍全文”。checkpoint 带全文之后，补发只会让同一段文本在一次请求里出现两遍。被滚动遮蔽的笔记仍可用 `context_notes` 读到全文。

  副作用只有一处，且落在本来就不可用的区间：父级的拒收门槛（摘要必须小于被遮蔽区间）对应的 `messageBudgetTokens` 窄带上界从约 78,896 抬到约 83,163，仍然远低于任何正常窗口。`TRUNCATION_NOTE` 的指向改为 `context_notes`（原来写的是 `context_history`，正确工具是前者），供把上限调低的 profile 使用。

- 988580c: **写入笔记不再回显到对话里。** `context_notes` 写入后，之前会在下一个 step 边界追加一条 `user/message`，把刚写的全文再放进上下文一遍。那条消息的唯一实际作用是“窗口内不必调工具就能看到笔记”，代价是每次写入都重复一份正文，而且它并不能解决任何别的问题——笔记在滚动时本来就会被投影进 checkpoint。

  现在写入不产生任何对话事件。笔记本的持久记录就是这个调用本身：`tool/call` 的参数带着全文，`tool/result` 记着被接受的版本号；滚动时从日志里读最新版本投影进 checkpoint，随时可用 `context_notes` 读回全文。这也是 Codex 的形态（笔记只有工具能读）。

  随之补上一条恢复期的配对规则：被拒绝的写入在日志里只留下 `tool/call`（请求）和一条失败的 `tool/result`，以前只靠进程内的 tombstone 挡住复活；现在扫描时按 `callId` 配对，失败的结果作废对应的请求，重启后也不会把已拒绝的文本当成当前笔记。同一份配对也让“已被接受、但正文只存在于请求参数里”的版本号变成可信值，而不是估计值。

  `readHistory` 不受影响；`context_notes` 的读取提示改为说明该版本没有独立消息、在下一次滚动时进入 checkpoint。

  同一份日志现在要承担两个判断，两处都按 `callId` 配对后再信：写入被拒绝时，失败的结果作废对应的请求（以前只有进程内的 tombstone 挡着，重启就失效）；版本号只在它的调用确实属于 `context_notes` 时才被当作权威值——否则任何工具输出里抄一句 `Notebook revision N — …`（`context_history` 读到旧结果就是这种情况）都会被误当成插件自己的记录，把当前笔记本覆盖掉或顶掉。

- 97c16c2: **边界投影随被替换的区间缩放。** 上一版把 `notebookSummaryMaxChars` 提到 16,384 之后，固定成本也随之变大（约 4.3k token）。父级拒收"不比被遮蔽区间更小"的摘要，而这条拒收在自动路径上只会被捕获并记日志——于是在窗口较小的配置里（例如 100k 窗口 + 20k 输出预留，`messageBudgetTokens` 落在 78,020–83,163 这一带），滚动会静默停止，会话继续涨。

  现在 `summarize` 按本次重放输入估算的价格给投影封顶：上限是配置值，实际取 `min(配置值, 输入的 1/3)`。正常窗口下被遮蔽的区间动辄几十万 token，这个上限永远碰不到，笔记照旧整本投影；只有接近拒收门槛时才会把投影压短，用"笔记被截断"换"滚动不失败"。

- 97c16c2: **删掉提醒里指向上不存在工具的指示。** 提醒末尾曾要求模型"在笔记更新前不要请求新窗口"，而 `new_context` 从未实现，等于让模型去调用一个不存在的工具。现在提醒只说它能做的事：更新笔记本。

## 0.2.3

### Patch Changes

- a3b13cd: **兼容 DSH 0.2.2-rc.1。** 构建与测试基线升级到 `@deepseek-ai/* 0.2.2-rc.1`（cordis 4.1.0 / schemastery 3.19.0），`dsh.compatibility.dshReleases` 补充 `0.2.2-rc.1`，`@deepseek-ai/cordis` peer 范围纳入 4.1.x。四个插件的运行时代码没有行为变化：`dsh-lan-link` 的网关与代理逻辑未改；`dsh-notes-context` 复核后仍用 `session.requestHeader()` 对齐 compaction 后端的 `routedTarget()`。CI 增加 Node 26，覆盖 0.2.2 宿主要求的 Node ≥24.9。

## 0.2.2

### Patch Changes

- d5b2585: **npm 上的仓库地址指回单一仓库。** 这两个包上一次发布时还各自对应独立仓库（`sqzw-x/dsh-focus-notify`、`sqzw-x/dsh-notes-context`），仓库合并进 `dsh-plugins` 后已删除，但 npm 上已发布版本的 `repository` 字段仍是旧地址，插件市场因此无法把包挂到收录条目上：条目只能退回从源码安装（要过一次构建授权），也不显示下载量与版本。本次发布把该字段刷新为 `sqzw-x/dsh-plugins`；代码无变化。

## Unreleased

- **兼容声明**：`package.json` 增加 `engines.dsh`，覆盖已实测的 `0.2.0-rc.2` 与 `0.2.1-rc.2`；插件市场和新版本 DSH 会据此显示/校验兼容性。

## 0.2.0

The compaction fields follow omp's names and units, and the absolute rollover trigger no
longer shrinks by the routed request's output reservation.

### Added

- **The runtime packages typecheck depends on are now devDependencies.** Every
  `@deepseek-ai/*` import is a peer and marked optional, and dsh is a desktop app that is not
  installed on a CI runner, so a fresh checkout had none of them: the first CI run failed
  with `Cannot find module '@deepseek-ai/cordis'` and 30 more. The ten packages the sources
  import are now pinned in `devDependencies`, which is also how the sibling `dsh-alerts`
  keeps its CI green.
- **CI and publish workflows.** `ci.yml` runs typecheck, tests and the artifact contract on
  Node 22 and 24 for every push and pull request. `publish.yml` publishes to npm on a `v*`
  tag, after verifying the tag matches the `package.json` version and re-running the same
  checks, with `--provenance` for a supply-chain attestation.
- **`package-lock.json`**, so CI installs with `npm ci` and resolves the same tree every run.
- **Repository metadata**: `repository`, `homepage`, `bugs` and `publishConfig.access` in
  `package.json`, so a publish is public and links back to the source.
- **`docs/` now ships in the tarball.** `npm pack` omitted it, which would have left the
  README's 内部机制 links dead on npm.

### Changed

- **README links to the internals doc use absolute URLs.** A relative `docs/INTERNALS.md`
  resolves on GitHub but not on npm, where the README is the package home page.
- **`package.json` description** follows the renamed feature: "notes-backed context
  compression", not "windows".

- **`thresholdTokens`** — an absolute rollover trigger, matching
  `compaction.thresholdTokens` upstream. It wins over `thresholdRatio`, so one
  number pins the trigger and it stays pinned across models: the model's window is
  resolved at runtime and the ratio is derived from it, instead of asking the
  profile author to divide by a window they cannot see.
- **`keepRecentTokens`** — the verbatim recent-history budget, absolute, matching
  `compaction.keepRecentTokens` upstream (default 20000). Replaces the base
  backend's `retainRatio`/`retainTokens` framing; an explicitly configured base key
  still wins, so existing profiles are unaffected.
- **`reserveTokens`** — the reserve held below the trigger, defaulting to omp's
  `max(15% of window, 16384)` derivation (`effectiveReserveTokens`). Replaces
  `headroomTokens`.

### Fixed

- **The absolute trigger no longer shrinks by the routed output reservation.** The
  lock wrote `headroomTokens = window − thresholdTokens`, which restates the trigger
  inside the base backend's own clamp
  (`min(window × ratio, window − reservedCompletionTokens − headroomTokens)`) and
  collapses the second ceiling to `thresholdTokens − reservedCompletionTokens`: the
  output reservation is subtracted twice. On a 1,000,000-token window whose request
  reserves 393,216 tokens for output — any pi-ai provider with a declared `maxTokens`
  — a `thresholdTokens: 450000` fired at **56,784**, 5.7% of the window, and the
  reminder band opened at 48,592. The headroom is now the configured reserve, so the
  trigger is `min(thresholdTokens, window − reservedCompletionTokens − reserveTokens)`:
  the point the profile asked for, or the latest point the window can hold. Deriving
  the headroom from the trigger had only ever been correct while the routed output
  reservation was 0, which the module docblock stated as an assumption rather than a
  requirement.
- **A window's first reminder is scheduled against the locked trigger.** The band was
  derived from a policy snapshot taken before the lock replaced the engine's resolved
  config, so the first window of every session used the configured default ratio
  (0.8 → a band at 518,464–550,464) while the rollover fired at the locked point. The
  first rollover was therefore never preceded by a reminder. The policy is now re-read
  after the lock.
- **`docs/INTERNALS.md` no longer calls `reservedCompletionTokens` negligible.** It is
  the whole of the defect above: a provider that declares `maxTokens` spends about
  four tenths of the window on it, and the trigger is the lower of the target and
  `window − reservedCompletionTokens − reserve`.

### Removed

- **`reminderLeadRatio`, `reminderLeadMinTokens`, `reminderLeadMaxTokens`.** The
  lead was never a user-facing setting upstream: omp derives it with an exported
  pure function and says so — "derived from the threshold instead of a second
  user-facing knob so the band scales with the window". Exposing three knobs to
  configure one derived number was this port's invention, and it made a two-number
  decision (where the trigger is, where the reminder fires) look like a
  three-layer calculation. The lead now follows omp exactly:
  `min(32000, max(8192, floor(threshold × 0.125)))`, so a 450k trigger reminds at
  418k.

### Documentation

- **The remaining invented terms are gone.** 提醒带 and 触发点 were mine; the plain forms
  are 提醒区间 and 压缩阈值, and 提前量 is now `lead`, the name the formula uses. The
  sentence that read "上下文进入触发点前的提醒带时" is now "已使用的上下文接近压缩阈值时
  （距阈值不足 32,000 token）".
- **The prose is documentation register, not narration.** The previous pass over-corrected
  into spoken language: short declarative paragraphs, second person, one idea per line
  ("问题有三个。一是慢。总结要等模型返回…"). That reads as storytelling in a code
  repository. Statements are now terse and impersonal, the three problems are a bulleted
  list under a `DSH 内置压缩机制` heading rather than an essay, and the same change was
  applied to `docs/INTERNALS.md`.
- **The README is a README again.** It had grown to 344 lines (268 in English), most of it
  threshold derivations, field-flow plumbing and schema rationale — internals a reader
  configuring a plugin does not need. It is now 101 / 122 lines: what the plugin does, the
  four keys that matter, install, and the limitations worth knowing. Everything removed
  moved to `docs/INTERNALS.md` rather than being deleted.
- **Both README editions' threshold sections were rewritten for the new fields.** They had
  been describing `reminderLeadRatio` / `Min` / `Max` and the ratio-only trigger long after
  those stopped being how the plugin works, including the 1M-window worked example and the
  "three things that are easy to get wrong" list. The example now runs the configuration
  this project actually uses (`thresholdTokens: 450000` → compaction at 450K, reminder at
  418K, 20,000-token tail), and the settings-page field inventory was corrected: three
  numeric inputs became eleven fields across the same four groups.
- **New section: how the thresholds are computed** — now in `docs/INTERNALS.md`. Every
  symbol is defined before it is used — `contextWindow`, `reservedCompletionTokens`, `M`,
  `B`, `thresholdTokens`, `retainTokens`, `lead`, `band` — with the reason each step
  exists, a worked 1M-window example, and the three traps (`lead` is capped at 32k rather
  than 12.5%; which of the two ceilings wins depends on the output reservation; `maxTokens`
  is not an independent setting). Mirrored in both languages.
- **Recorded which values accept a ratio and which accept an absolute number**, and that
  there is no absolute form of the threshold at all — it is always derived from
  `thresholdRatio` and the model's declared window.
- **State plainly that dsh's own compaction settings can only be changed in the config
  file and need a dsh restart**, while this plugin's 16 fields are live-editable. Was
  previously split across two places without saying how the change is made.

### Changed

- **Display name is now 笔记式上下文压缩** (`Notes-backed context compression` in the
  English locale), replacing 笔记式上下文窗口. The Chinese name matches what the plugin
  actually does: it does not only carry a notebook across a window, it replaces the
  compression that happens at the boundary. Both locales use the same noun so a
  language switch does not rename the feature.
- **Terminology made consistent.** `compaction` is 压缩, `rollover` is 窗口滚动,
  `shadow` is 遮蔽; the settings page and both READMEs now agree. This also removes an
  invented term for rollover that appeared nowhere else.

## 0.1.0

Initial release. Ports omp's **notes-backed context windows** to DeepSeek Harness.

### Added

- **`context_notes` tool** — the model's persistent notebook. Omit `text` to read,
  pass `text` to replace wholesale, pass `''` to clear. Enforced against a UTF-8 byte
  bound (default 16 KiB) _before_ anything is stored, so an over-long write never
  leaves a partial record.
- **`context_history` tool** — reads the active session's raw transcript back by stable
  `seq` range, marks compaction boundaries (including the `compact-checkpoint`
  replacement message), and can return raw event text. This is what makes rollover
  non-destructive: shadowed history stays readable.
- **Zero-LLM rollover** — `NotesCompactionEngine` subclasses the base compaction
  backend and replaces only the summary text with a static template plus the current
  notebook. `summarize()` never calls `ctx.llm`, so a boundary cannot hallucinate,
  cannot fail on a provider error, and costs nothing.
- **Per-window reminder** — one model-visible reminder when context pressure enters
  `[threshold − lead, threshold)`, at most once per window, deduplicated on the
  branch's last rollover boundary.
- **Notebook visibility repair** — if a rollover shadows the notebook off the
  model-visible surface, it is re-published once per revision (mirroring the
  `dsh-tool-skill` catalog pattern).
- **Composed configuration** — every base compaction knob plus this plugin's own
  fields, composed from the base engine's schema via `Schema.intersect` so no knob is
  declared twice.

### Design notes

Two constraints in DSH 0.2.0-rc.2 shaped the implementation; both are documented in
`src/notebook.ts` and `src/tools.ts`:

1. **An out-of-repo plugin cannot declare its own session event type.** Unknown event
   types must carry an `ignorable` envelope marker to survive a reload, and the SDK
   exposes no writer for it — a plugin-owned event type would have made every session
   with a notebook unresumable. The notebook therefore rides a `user/message` with a
   plugin-owned `source.kind`.
2. **A tool cannot append to the surface from inside `execute`.** Doing so places the
   message before the tool's own result and produces
   `assistant(tool-call) → user → tool`, which providers reject. Notebook delivery uses
   `exec.deferContext(...)`, which the loop drains into the next-step inbox _after_ the
   tool result.
