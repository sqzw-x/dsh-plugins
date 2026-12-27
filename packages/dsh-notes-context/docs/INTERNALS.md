# 内部机制

README 只讲怎么用。这里讲为什么——阈值怎么算出来的、字段在插件与 DSH 内置压缩之间怎么流动、以及若干限制的成因。

## 阈值是怎么算出来的

### 输入量（不来自配置）

| 符号 | 含义 | 从哪来 |
|---|---|---|
| `contextWindow` | **模型声明的上下文总容量**，输入与输出共用 | 由适配器声明，运行时解析。1M 模型即 1,000,000 |
| `reservedCompletionTokens` | **为本次回复预留的输出 token**（仅 DSH 0.2/0.3 参与阈值公式） | 本次请求信封里的输出上限。声明了 `maxTokens` 的适配器（pi-ai 供应商就是）会填满整段额度，可达窗口的四成 |

`contextWindow` 是**模型**的属性。换模型，下面所有数都会变。

### 第一步：可用容量

| 符号 | 算式 | 含义 |
|---|---|---|
| `M` | 0.4+：`contextWindow`；0.2/0.3：`contextWindow − reservedCompletionTokens` | 用来算阈值上限的容量 |
| `B` | `M − 预留` | 允许对话涨到的上限。预留默认 `max(15% × 窗口, 16384)` |

预留用 `reserveTokens` 配置，留空即上式。它只做一件事：让压缩**低于**窗口物理上限，留出余量。

`B` 是**天花板**，不是摆设：对话不可能涨过 `M`，所以任何高于 `B` 的目标都会落到 `B` 上。触发点的高于 `B` 的那部分不存在，提前量最多一个「预留」。

> 只写比例（`thresholdTokens: -1`）时不走锁定，`预留` 取内置压缩自己的 `headroomTokens`（0.4 起留空 32,768，0.3 及更早 65,536）；显式设置 `reserveTokens` 时两种写法都走同一个值。要两种写法完全一致，就显式设置它。

### 第二步：压缩阈值——两种写法，绝对值优先

| 配置写法 | 压缩阈值 |
|---|---|
| `thresholdTokens: 450000` | `min(450,000, B)`。窗口在运行时折算出比例，换模型也是 450K |
| `thresholdTokens: -1`（默认）+ `thresholdRatio: 0.9` | `floor(min(窗口 × 0.9, B))` → 1M 窗口是 **900,000**（0.3 及更早默认 0.8 → 800,000） |

绝对值还受一道保护：**若它 ≥ `窗口 − 预留`**（永远触发不了），自动退到 `B`。

**两道上限里低的那一道说了算。** 目标高过 `B` 时并不是"算错了"，而是如实退到窗口装得下的最晚一点。

### 第三步：保留量

`keepRecentTokens`，默认 `20000`，绝对值。硬约束：必须 `< 压缩阈值`。

该值只是**预算**，实际保留量只会更大：裁剪以整条消息为单位，切点还需向旧一侧移动以满足 tool-call/tool-result 配对。因此实际保留的是「不超预算的最大整消息后缀」。

> 若显式设了 DSH 内置压缩的 `retainTokens` / `retainRatio`，则它们优先。DSH 0.4 起内置压缩新增 `retainTail`（默认 `false`，改用 `<recent-messages>` 引用），本插件默认把它设为 `true` 以保持原文尾部；显式设 `retainTail: false` 则切换到引用形式。
> `retainTail: false` 时 `retainTokens` 为 0，实际上游用 `quoteRatio` / `quoteTokens` 限制检查点内部 `<recent-messages>` 文本引用的大小；这份引用由上游从被替换历史构造，不是本插件的 notebook 注入。两种模式都按 token 预算和整消息/工具步骤边界选取，不提供按条数或轮数的设置；未读消息另按上游 `keepUnread` 规则留在检查点之后，`/compact` 与溢出恢复不保留原文尾部。

### 第四步：提醒位置——就是压缩阈值

**无派生、无配置项**：提醒在 `tokens ≥ 压缩阈值` 时注入，位置就是阈值本身。

旧版本在阈值前 `lead = min(32000, max(8192, floor(阈值 × 0.125)))` 处先提醒一次（"预告档"）。它被整体删除，四个理由：

1. 同一个窗口写两遍笔记——绑定档在阈值处照样要求一次，预告那次纯属浪费。
2. 提前写好的笔记到真正压缩时已经不新：中间又跑掉了最多 `lead` 个 token 的工作，而那段恰恰是最新的状态。
3. 它挡不住「一步跨过整个区间」：测得 415k（低于 418k 起点，不提醒）→ 一步读完大文件 → 455k，下一个 pre-step 直接 `≥ 阈值`，预告一次都没发出去。
4. 每窗口多一条注入消息 + 多一次完整工具调用。

### 第五步：挂起标记

```
enabled 且 tokens ≥ 压缩阈值
  ├─ 本窗口首次 → 注入全文提醒 + armHold(session, {revision, boundary})
  ├─ 本窗口后续 → 注入一行催办（前提：笔记版本仍 ≤ 基线）
  └─ 后端 compactIfNeeded('pressure') 先问 decideHold()
        ├─ 笔记版本 > 基线  → 放行（模型已写）
        ├─ 连续推迟 ≥ 4 次  → 放行（放弃等待，用现有笔记压）+ warn
        └─ 否则             → return null，本轮不压
```

**为什么不是「最多少多少 token」的窗口约束。** 那仍然依赖同一套估算数字；上游 usage 与本地估算一旦不一致，约束的两端会各自漂移，正是要修的毛病。改成事件顺序后：提醒发出去 → 后端拒绝压缩 → 模型写 → `tool/call` 监听器 `releaseHold` → 下一个 pre-step 放行压缩。两侧对 token 的任何分歧都不再影响「先写后压」这个顺序。

**为什么 `context-overflow` 不推迟。** 那是供应商已经用错误码拒绝了请求，推迟只会把「笔记旧」换成「这一轮失败」。

**为什么推迟有上限。** 一个拒绝写笔记的模型不能被允许无限延期、把窗口撑爆。4 次之后照常压缩，日志里留一条 warn。

**为什么重复提醒不会重置预算。** `armHold` 只写 `holds` 这张表，从不碰 `holdDefers` 计数器，所以每步重新 arm 是安全的；`releaseHold` 才清计数器。这一点有测试覆盖（`an unanswered hold expires instead of stalling the session forever`）。

**为什么第二次起只发一行。** 全文约 328 token，一行催办约 56 token。推迟 4 步时：全发全文 ≈ 1,312 token，只首次发全文 ≈ 496 token。而且重复同一段长文本会被读成「这条我已经处理过了」，反而是"still held"这种状态变化更有效。

### 实例：`thresholdTokens: 450000`（1M 窗口）

| 量 | 算式 | 值 |
|---|---|---|
| 预留 | max(1,000,000 × 15%, 16384) | 150,000 |
| `M` | 1,000,000（0.4+；0.2/0.3 为 606,784） | 1,000,000 / 606,784 |
| `B` | 1,000,000 − 150,000（0.4+） | 850,000 |
| 压缩阈值 | `min(450,000, B)` | **450,000** |
| 保留量 | 默认 | **20,000** |
| 提醒点 | = 压缩阈值 | **450,000** |
| 单次压缩量 | 450,000 − 20,000 | 430,000 |

这里的输出预留取 393,216（pi-ai 供应商声明 `maxTokens` 后的量级）。DSH 0.4 起目标 500,000 可以精确命中；在 0.2/0.3 上 `B` 只有 456,784，实际会落在 **456,784** 上——早 43,216。把 `reserveTokens: 32000` 显式设小，0.2/0.3 的 `B` 抬到 574,784，500,000 也能命中。

全默认（`thresholdTokens: -1`）时压缩阈值回落到 `min(窗口 × 0.9, B)`，0.4 的 1M 窗口即 900,000，提醒点也是 900,000。

**砍掉预告档后腾出的余量。** 到阈值时窗口还会继续增长，而压缩要等模型写完。可用的余量是 `窗口 − 压缩阈值`：0.4 的默认值（`thresholdRatio: 0.9`、`headroomTokens: 32768`）下，1M 窗口约 100,000，200k 约 32,768，128k 约 29,696。推迟上限 4 次是照着这个余量定的粗估——每步常规消耗 2k–20k token。小窗口若实测吃紧，再改成按剩余余量自适应。

### 三个易错点

1. **提醒位置不可单独调整。** 它就是压缩阈值。想更早被提醒只有一条路：把 `thresholdTokens` 设低（但那也意味着更早压缩）。
2. **压缩阈值的绝对值不受模型影响。** 窗口在运行时解析后折算，故 200K 与 1M 模型都落在配置值上；仅当该值 ≥ 窗口时退让。
3. **`reserveTokens` 是压缩阈值下方的余量。** DSH 0.4 起阈值公式为 `min(目标, 窗口 − 余量)`；0.2/0.3 还会从第二道上限里再扣输出预留。**余量绝不能从目标反推**（`窗口 − 目标`）：在旧宿主上会把输出预留扣两遍，在 0.4 上也会让第二道上限失去独立含义。

## 边界内容分两支：静态投影 / 内置摘要

`summarize()` 是内置压缩唯一的子类钩子，本插件在它里面二选一：

| 条件 | 边界内容 | 模型调用 |
|---|---|---|
| 本会话有笔记本（含显式清空） | `rolloverText` 过渡模板 + 笔记本全文（`<context-notebook>` 包裹 + 不可信记录警告） | **零次** |
| 会话开始至今没有任何笔记本 revision | 交给 `super.summarize()`，即内置的 `COMPACTION_INSTRUCTION` 一次性摘要 | **一次** |

**为什么没有笔记本就走内置摘要。** 静态模板在没有笔记本时，等于把被遮掉的整段历史换成一句「本会话没有记录笔记本，需要的话去 context_history 读」——那不是压缩，是裁剪。模型随后得花好几次 `context_history` 才能重建状态。而有笔记本时之所以能省掉这次调用，正是因为投影里装的就是续命所需的东西；没有它，这次调用就该照常做。

这也是**没装本插件时的行为**，所以受限工具集的会话（子代理工具集里没有 `context_notes`）退回的是原生表现，而不是更差的表现。

**空笔记本不算「没有」。** `context_notes { text: "" }` 是一次 revision，表示模型明确判断「这里没什么要记的」；只有从来没写过才回退。测试 `an empty notebook still counts as a notebook` 锁住这条。

**失败的摘要照旧失败。** 回退分支不吞异常：内置压缩本有 `compaction/summary-error` 恢复钩子（0.3 及更早还有 `compactionRetries` 重试），吞掉异常反而会让调用方提交一个空 checkpoint。

## 从 DSH 0.2.3 起：被替换的后端在 preset 里

0.2.3 把 `compaction-basic` 从 profile 顶层搬进了每个 Agent preset 的 `compaction` 组，并给该组加了 `isolate: { compaction: true }`。隔离 realm 是 preset 私有的：profile 或 bundle 的 patch 既不能往 preset 声明里插行，也拿不到会话实际查询的那个 `ctx.compaction`；顶层再挂一个后端，preset 会话根本不会用它。

所以本包做两件事：

1. **顶层照旧挂自己的引擎**，服务「没有 preset 后端」的组合（0.2.2 及更早、headless/SDK 组合、preset 里没挂后端的组合）；
2. **首次在 `agent/pre-step` 见到某个 Agent 时接管它的 preset 后端**：用 `agentPresets.serviceFor(agent, 'compaction')` 取出该 preset 发布的实例，把实例的原型换成 `NotesCompactionEngine`，再调用 `attachNotes()` 补上这个子类自己的状态（持有表、锁定键、`compaction/end` 监听）并把本行配置里的内置字段覆盖上去。preset 构造时注册的闭包监听器捕获的是实例本身，换原型后它们自动落进本插件的 `summarize` / `compactIfNeeded`，不需要重装。

两条配套规则：

- **顶层引擎对「有自己的后端的 Agent」直接返回 `null`**（见 `servesAnotherBackend`），否则两套监听器会为同一段 surface 竞争：按注册顺序总是顶层先压缩，preset 那套随后再判断一次。
- **提醒与挂起钉在该 Agent 的后端上**（`ReminderState.backend`），不再读顶层 `ctx.compaction`：挂起必须挂在实际会执行压缩的那个实例上，释放也一样，否则挂起会挂在一个没人查的实例上而永不生效。

一条刻意不踩的边界：preset 挂的是**别的**压缩实现时不接管。`summarize` 是 `BasicCompactionEngine` 的事实、不是 `ctx.compaction` 接口的事实，换一个陌生类的原型会替掉本插件复现不了的行为；这种组合退回「提醒照旧量、界面照旧可见，但不替换」。

**接管时读一次内置字段**（`auto` / `thresholdRatio` / `headroomTokens` / `retainTail` / `retainRatio` / `retainTokens` / `maxTokens` / `maxOverflowRetries` / `modelPolicies` 等，取其 schema 中自带的字段）：它们是普通值，本来就要重启才生效；接管之后不再重读，与「只能改配置文件并重启」的既有约定一致。本插件行未显式给出保留字段时，接管会发现 preset 已明显调过保留/引用策略并保持它；仍处于默认 `retainTail: false` 引用策略的 preset 才套用插件的原文尾部默认。空数组/空对象默认值不会清掉 preset 已有的 `modelPolicies` 或摘要限制。

## 字段怎么流到 DSH 内置压缩

DSH 内置压缩严格校验配置：不认识的键直接拒绝。所以本插件自己的三个字段不能原样传下去，必须翻译：

| 插件字段 | → 内置字段 | 说明 |
|---|---|---|
| `keepRecentTokens` | `retainTokens` + 默认 `retainTail: true` | 同为绝对值、同样的 `< 压缩阈值` 约束；0.4 起必须开启 `retainTail` 才会真正保留原文，保留逻辑仍由内置实现执行 |
| `reserveTokens` | `headroomTokens` | 同一个"从压缩阈值往下留多少"的量 |
| `thresholdTokens` | （不翻译） | 绝对值需要模型窗口，而构造时窗口未知；改为在每轮开始时锁定 |

**显式设置的内置字段优先**：这些插件字段带默认值，若不加此规则，从未设置过 `retainTokens` 的配置会被默认值覆盖。插件行显式给出的字段同样优先于被接管的 preset；preset 的非默认保留/引用调优只在本插件行静默时保留。

### 绝对值的压缩阈值是怎么锁定的

窗口由适配器声明、运行时才解析，而内置压缩的策略在构造时就冻结了。所以：

1. 插件自己的 `agent/pre-step` 监听器**排在**内置压缩之前执行（`{ prepend: true }`）；
2. 它在此已 `await` 到窗口（提醒逻辑本来就要用）；
3. 拿到窗口后换掉内置压缩的配置对象——比例设为 `压缩阈值 / 窗口`，`headroomTokens` 设为**那个固定的预留**（`reserveTokens`，留空即 `max(15% × 窗口, 16384)`）。

**为什么不是 `窗口 − 压缩阈值`。** 内置压缩的阈值是两道上限取小：DSH 0.4 为 `min(窗口 × 比例, 窗口 − headroomTokens)`，0.2/0.3 的第二道还要再扣输出预留。把 `headroomTokens` 写成 `窗口 − 目标`，在旧宿主上第二道会变成 `目标 − reservedCompletionTokens`——输出预留被扣了两次（1M 窗口、输出预留 393,216、目标 450,000 时实际触发点只有 **56,784**）；在 0.4 上则让第二道失去独立意义。写固定的预留，阈值就是 `min(目标, 窗口 − 预留)`（旧宿主再扣输出预留）：要么精确命中目标，要么如实退到窗口装得下的最晚一点，提前量不超过一个预留。

内置压缩的三条路径（自动压力、手动 `/compact`、溢出恢复）都读这个对象，所以三条都生效。

## 为什么有些配置改不动

> **DSH 自身的压缩配置只能改配置文件（profile 的 YAML），dsh 启动时读一次，改完必须重启 dsh。**

这些字段不出现在设置页：

`auto` / `thresholdRatio` / `headroomTokens` / `retainTail` / `retainRatio` / `retainTokens` / `maxTokens` / `summarizationProvider` / `summarizationModel` / `maxOverflowRetries` / `modelPolicies`

两个原因，都是刻意的：

1. **它们不出现在表单里。** 设置服务只渲染有 volatile 祖先的字段，普通字段被当作「普通配置」排除。我们在 `schema.ts` 里把内置压缩的 schema 原样铺开、**没有**标 volatile。
2. **即使改了也不会立刻生效。** 内置压缩在构造时就把这些配置解析进自己的 `this.config`，之后不再重读；而 volatile 提交不会重新构造实例。

把它们标成 volatile 会更糟：内置压缩按**值**读这些字段（`config.headroomTokens ?? 32768`），拿到句柄会让它的算术出错、并在挂载时被 `validateKeys` 拒绝。

## 其它实现细节

- **两个模型可见面的文案同源。** `src/brief.ts` 同时供 `context_notes` 的工具描述与提醒正文使用：为什么写（滚动会用这份文本替换掉整段旧对话）、按什么分段、哪些东西必须逐字保留、上限多少字节。分开写会漂移成一个只读过工具目录的模型与一个只见过提醒的模型写出两种笔记。
- **笔记本不进入对话。** 写入既不追加消息也不走延迟上下文：把消息插进 `execute` 会落在自己的工具结果**之前**，破坏 provider 要求的 `assistant(tool-call) → tool(result)` 相邻关系；而延迟送达只是把同一段文本再放一遍。持久记录因此是调用本身（`tool/call` 的参数字符串 + `tool/result` 的版本号），滚动时从这里投影进 checkpoint。
- **笔记本落在 `user/message` 上。** DSH 0.2.0-rc.2 要求未知事件类型携带 `ignorable` 标记才能被重新加载，而 SDK 没有写入该标记的接口，所以无法声明自有事件类型。详见 `src/notebook.ts` 顶部论证。
- **摘要外面还有一层壳。** 内置压缩把每段静态摘要包进 `CHECKPOINT_PREAMBLE` + `<compacted-summary>`；除非重写整个事务，否则这层去不掉。内层的 `<context-window-rollover>` 块逐字保留。
- **`enabled: false` 不是卸载。** 工具在挂载时注册，volatile 提交不会重新挂载，所以关掉后工具仍在模型的目录里，只是每次调用被拒（下一次调用起）。要从目录里消失得重启 app。

## 提醒能不能投递，不看 `decision.messages.length`

DSH 的 `agent/pre-step` 是多层 waterfall。本包用 `{ prepend: true }` 排到内置压缩前面，但同为 `prepend` 的 time-context 等在更外层（注册更晚 → `unshift` 到最前）：它先 `await next()`，再把自己的快照加进返回的 decision。于是本包 listener 在 `await next()` 之后看到的 `decision.messages` 可以是空数组，而这一步照样会进入——旧代码因此把刚算好的完整 brief 丢掉（第一次过阈的 hold 计划和 armHold 都做了）。

loop 真正看的是 `turnEnds` 和 `phase.step`，两者可从 payload 的 `step` 推出：`step === 1` 是 turn 的第一次提案，空 decision 会结束 turn；任何后继 step 都只会在上一 step 让 loop 继续时到达。所以在 `step > 1` 上空 decision 补 reminder 不会造 step；`step === 1` 判空时则要回滚 `holdBoundary` / `holdRevision` 并释放刚 arm 的 hold。

`holdBoundary === boundary` 只表示「问过」，不表示后端还挂着 hold：expire 会删后端条目但不清提醒的标记，旧代码会一直发 `still held` 的 nudge。`NotesCompactionEngine.hasHold(session)` 是给提醒的探针——只有 hold 仍在才发 nudge。写入答案后本窗口静默靠的是 `revision > holdRevision` 的比较，因此不应清 `holdBoundary`：清了会把同一窗口当成新窗口，为刚写好的 notebook 再 arm 一个 hold。
