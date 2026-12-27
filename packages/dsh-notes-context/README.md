# dsh-notes-context

> 给 DeepSeek Harness 带来 omp（Oh My Pi）的 **笔记式上下文压缩**：
> 用模型维护的持久笔记本取代 LLM 摘要式压缩，窗口边界零模型调用。

[English](README.en.md) | 简体中文

---

## DSH 内置压缩机制

上下文接近窗口上限时，调用模型总结旧历史，并用总结替换原文。三个问题：

- **慢**：总结需等待模型返回。
- **不可靠**：总结质量取决于模型当次发挥。
- **原文丢失**：被替换的历史默认不再对模型可见。

本插件采用笔记本机制：**不总结，改记笔记。**

| | 内置压缩 | 本插件 |
|---|---|---|
| 边界处调用模型 | 是 | **否**（写入静态模板） |
| 边界可预测 | 否 | 是（本地、确定性） |
| 原文可回读 | 否 | **是**，按 seq |
| 什么信息重要 | 摘要模型决定 | 干活的模型自己决定 |

## 机制

### 笔记本 `context_notes`

模型在会话中维护一本笔记，记录任务状态、已定决策、改动过的文件、阻塞项、下一步。笔记跨窗口保留。

```
context_notes                    → 读取
context_notes { text: "..." }    → 整本替换（非追加）
context_notes { text: "" }       → 清空
```

上限 16 KiB（UTF-8 字节）。超出直接拒绝，不部分写入。

### 提醒与压缩的绑定

**只有一档提醒，触发点就是压缩阈值本身。** 到达阈值时先让模型写笔记，写完之后才允许压缩：

```
到达阈值 ──► 注入提醒 + 挂起标记 ──► 后端推迟压缩
                                        │
                         模型调 context_notes 写入
                                        │
                            释放挂起标记 ──► 压缩（带着刚写的内容）
```

这样做的原因：早先提醒与压缩是两只独立的表。提醒按本地 token 估算在 pre-step 触发，压缩按后端自己的测量触发（有上游 usage 时以上游为准）。上游用量一旦与本地估算不符，两只表就会错开，错开的那段里压缩会把旧笔记打进边界。现在压缩要等一个事件（写完笔记）而不是等一个数字，两侧对 token 的估算分歧不再影响先后顺序。

**为什么砍掉了更早的「预告」档。** 旧实现会在进入阈值前 `lead` 个 token 时先提醒一次。它有四个问题：一是同一个窗口要写两遍笔记（绑定档照样会要求）；二是提前写好的笔记到真正压缩时已经不新，中间又跑掉了最多 `lead` 个 token 的工作；三是它根本挡不住「一步跨过整个区间」的情况（测得 415k 还没到 418k，一步读完一个大文件就涨到 455k，直接压缩，预告一次没发）；四是纯浪费。

推迟有上限（连续 4 次），模型始终不写就照常压缩——不能被一个拒绝写笔记的模型卡住窗口。**上下文溢出恢复永不推迟**：那是供应商已经拒绝了请求，推迟只会把「笔记旧」换成「这一轮失败」。

**提醒只发一次全文。** 推迟期间每步都会再提一次，但第二次起只有一行催办（约 56 token），不重复分段骨架——那段话模型已经在上下文里了，重复既费 token 又像是「这条我已经处理过了」。首次全文约 328 token。

提醒与 `context_notes` 的工具描述同源（`src/brief.ts`），都会说明**用途与结构**，不只是「存一下状态」：滚动会用这份文本替换已回答的历史；除了宿主保留的原文尾部或引用的近期对话，没写进去、也没用 `#seq` 指针引到 `context_history` 的内容就看不到了。分段骨架、保真规则（路径/命令/报错串/标识符/数字/用户原话逐字保留）与字节上限都写在两处文案里。

### 窗口滚动（有笔记时零模型调用）

到达压缩阈值时，复用 DSH 内置压缩的保留策略，仅替换总结步骤：写入固定过渡文本 + 当前笔记全文，不调用模型。

**没有笔记时回退成内置的模型摘要。** 如果这个会话从来没有笔记本（比如子代理的工具集里没有 `context_notes`），本插件不会用静态模板顶替——那样等于拿几十万 token 换一句「没有记录」，纯粹是裁剪。这种情况会调用 DSH 原生那次额外请求，让模型自己总结，也就是不打这个插件时的行为。

代价是边界多一次请求；换来的是这段历史真的被压缩过，而不是被扔掉。

### 原文回读 `context_history`

滚动仅将被替换的历史移出模型可见范围，不删除（日志 append-only）。模型按 seq 区间、`scope` 或字面量搜索选出事件，再用 `view` 选择怎么渲染：

```
context_history                                         → 摘要索引（summary，默认）
context_history { from: 120, to: 200 }                  → 指定区间
context_history { from: 0, to: 50, view: "text" }       → 完整正文
context_history { from: 0, to: 50, view: "raw" }        → 原始 event.data JSON
context_history { query: "ENOENT" }                     → 命中片段（summary 视图）
context_history { query: "needle", scope: "tool_result" } → 只搜工具输出
```

`view` 默认 `summary`：每条事件的 `fullEventText` 投影截到 `historySummaryMaxChars`（默认 200 字符）。`text` 是同一投影的完整版（不截断），`raw` 是 `JSON.stringify(event.data)`；两者都不做字符截断。`query` 在三种 view 下都只按字面量（默认不区分大小写）筛选事件，匹配完整正文而非摘要；在 `summary` 视图里命中条目渲染成命中点附近片段（前后各 60 字符、每条目最多三处），`text`/`raw` 下则完整渲染命中的事件。

完整结果按 seq 升序渲染成一段文本，再按 UTF-8 字节分页：`offset` 是这段文本的字节偏移（默认 0），`maxHistoryBytes`（默认 51200）是一页正文的预算。响应给出 `totalBytes`、`matched` 和 `nextOffset`；`nextOffset` 存在时，用完全相同的参数把它作为 `offset` 再调一次。各页的正文切片按顺序拼接就是完整结果；页头不计入 offset。页可能从一条事件或 JSON 中间切开，因此单条超大事件也不会被丢掉或截断。

`scope` 取值 `all`（默认）、`user`、`assistant`、`tool_call`、`tool_result`。插件自己的笔记与提醒消息虽然是 user 角色，但不算 `user` 事件——那是模型自己写的，要用 `context_notes` 读。

DSH 0.4 新增的非消息事件（如 workspace 的 `environment/change`）会在 `all` 下按 JSON 文本呈现，不影响 `user` / `assistant` / `tool_call` / `tool_result` 的筛选。

## 配置

常用配置项如下。基础压缩字段（`retainTail`、`retain*`、`quote*`、`modelPolicies` 等）可以直接写在 profile YAML 里；设置页显示本插件自己的 volatile 字段，完整字段与推导过程见 [内部机制](https://github.com/sqzw-x/dsh-plugins/blob/main/packages/dsh-notes-context/docs/INTERNALS.md)。

| 字段 | 默认 | 说明 |
|---|---|---|
| `thresholdTokens` | `-1` | 压缩阈值。绝对值优先：`450000` 即 450K，不随模型改变。`-1` 改用比例 `thresholdRatio` |
| `keepRecentTokens` | `20000` | 滚动后保留原文的 token 预算，绝对值。以整条消息选取，实际保留量通常更大；DSH 0.4 起默认配合 `retainTail: true` 生效 |
| `reserveTokens` | 留空 | 压缩阈值下方保留的余量。留空取窗口的 15%，不低于 16384。目标离窗口上限不足该值时，实际触发点会提前，最多提前该值 |
| `maxHistoryBytes` | `51200` | `context_history` 一页正文的 UTF-8 字节预算（页头不计） |
| `historySummaryMaxChars` | `200` | `summary` 视图下每条事件的字符上限 |

**触发点取两道上限里低的那道**：DSH 0.4 起为 `min(配置的压缩阈值, 窗口 − 余量)`；0.2/0.3 还会在第二道上限里再扣本次请求的输出预留。`reserveTokens` 决定留出的余量；在旧宿主上，声明了 `maxTokens` 的供应商（pi-ai 系列）会占掉窗口的四成左右，把目标设高时会被第二道上限截住。这是窗口的物理限制，不是配置错误；想让目标精确命中，就把 `reserveTokens` 设小。

**保留原文还是引用近期对话（DSH 0.4）**：0.4 的内置压缩新增 `retainTail`，默认 `false`，检查点会以 `<recent-messages>` 文本引用近期对话；本插件默认把它设为 `true`，让 `keepRecentTokens`（以及直接的 `retainTokens` / `retainRatio`）继续保留原文尾部。显式配置 `retainTail: false` 可改用内置的引用形式，此时 `keepRecentTokens` 不再生效，改用 `quoteRatio` / `quoteTokens` 控制引用大小。

两种模式下保留多少历史都**不是按条数或轮数配置的**，而是按 token 预算并以整条消息/整个工具步骤为单位选取：`true` 由 `keepRecentTokens`（转换为 `retainTokens`）或显式的 `retainTokens` / `retainRatio` 控制原文尾部；`false` 由 `quoteRatio` / `quoteTokens` 控制上游生成的 `<recent-messages>` 文本引用。引用由上游从被替换历史构造，本插件的 notebook 注入不含历史消息。尚未回答的输入与未读工具结果在两种模式下仍会原样留在检查点之后；`/compact` 与上下文溢出恢复不保留原文尾部。

**接管 preset 时**：本插件行显式配置的策略字段优先；本行未配置保留字段时，若接管到的 preset 已明显调过保留/引用策略（例如 `retainTail: true`、自定义的 `retainRatio` / `retainTokens` / `quote*`），则保持 preset 的调优；仍使用默认 `retainTail: false` 引用策略的 preset 会套用本插件的原文尾部默认。默认滚动模板的措辞对两种形式都成立。

**提醒位置无配置项。** 它就是压缩阈值：到阈值时提醒，压缩等模型写完再发生。想更早被提醒，就把 `thresholdTokens` 设低。

**只有一个总开关 `enabled`。** 提醒模型写笔记、以及压缩等它写完，是同一个决定的两半，所以不拆成两个开关——拆开只会让人配出「叫了不等」或「等了没人叫」这两种自相矛盾的组合。

**生效时机**：改完立即生效。`rolloverText`、`notebookSummaryMaxChars` 与两个 `static*` 标记例外——仅在写入边界时读取，故下次滚动才生效。

```yaml
- id: notes-context
  config:
    thresholdTokens: 450000
    keepRecentTokens: 20000
```

## 安装

```sh
# 从 npm 安装（发布后；预构建，无需本地构建）
dsh plugin --profile <profile> add dsh-notes-context
dsh --profile <profile> --dump-config   # 确认两层都生效
```

从 GitHub 源码安装也可以，但 pnpm 会要求允许本包运行构建脚本（`prepack` 生成 `lib/`）；把 pnpm 提示的 `allowBuilds` 条目写进 profile 的 `pnpm-workspace.yaml` 后重试：

```sh
dsh plugin --profile <profile> add "github:sqzw-x/dsh-plugins#path:packages/dsh-notes-context"
```

组合包含两行 patch：停用配置层级的 `compaction-basic`，挂载本包。

**支持的 DSH 版本**：0.2.1-rc.2 起的 0.2.x，以及 0.3.x、0.4.x 整条线（已验证 0.2.3-alpha.4、0.3.0-alpha.1、0.3.0-rc.1、0.4.0-rc.1）。版本门槛写在 `engines.dsh`，DSH 会据此决定是否拒装。

**DSH 0.2.3 起压缩后端在 Agent preset 里**（`presets/*.patch.yml` 的 `compaction` 组，带 `isolate: { compaction: true }`）。那一层是 preset 私有的 realm，profile 或 bundle 的 patch 既改不到、也看不到；本包不会要求你改 preset——挂载后首次见到某个会话时，它会通过 `agentPresets.serviceFor(agent, 'compaction')` 接管该 preset 已经挂好的后端，因此压力压缩、`/compact`、上下文溢出恢复读到的都是同一份静态滚动。preset 挂的是别的压缩实现时保持原样（只做提醒，不接管）。

## 限制

- **笔记本质量由模型决定。** 插件不自动补写、不代为总结。模型未记录的信息需从原文回读。
- **写入不产生对话消息。** 笔记只存在于调用记录、边界 checkpoint 和 `context_notes` 的读取结果里；窗口内想看全文得多一次工具调用。
- **边界零开销 ≠ 全程零开销。** 写笔记本本身是一次工具调用，成本前移而非消除。
- **DSH 自身的压缩配置不可见、不可改**，只能改配置文件并重启 dsh（原因见 [内部机制](https://github.com/sqzw-x/dsh-plugins/blob/main/packages/dsh-notes-context/docs/INTERNALS.md)）。
- 受限工具集的会话（如子代理）若无法调用 `context_notes`，退化为无笔记本的滚动。

## 开发

```sh
npm ci
npm run typecheck
npm run build
npm test
```

## 发布

发布走 npm **Trusted Publishing**（OIDC），CI 不需要长期 `NPM_TOKEN`。

1. **首次发布**：npm 上还没有 `dsh-notes-context`，先本地 `npm login` 后执行 `npm publish --access public`（或临时用一次性 token 在 CI 发），创建包并确定归属。
2. 在 npmjs.com 打开该包 → **Settings → Trusted publishing**，添加 GitHub Actions：
   - Organization or user: `sqzw-x`
   - Repository: `dsh-notes-context`
   - Workflow filename: `publish.yml`
   - Allowed actions: 勾选 **npm publish**（`npm stage publish` 默认允许）
3. 之后打 `v*` 标签即可由 `.github/workflows/publish.yml` 经 OIDC 发布；标签版本须与 `package.json` 一致。新配置要在 **2 天内完成一次成功发布**，否则过期；若 0.2.0 已手动发过，先 `npm version patch` 到 0.2.1 再打标签。
4. 验证通过后删掉 `NPM_TOKEN`，并在包的 Publishing access 里选 “Require two-factor authentication and disallow tokens”。

```sh
# 首版已手动发布过时：升到下一个版本并用 CI 验证 trusted publisher
npm version patch && git push --follow-tags

# 之后的版本
git tag "v$(node -pe 'require("./package.json").version')" && git push origin --tags
```

## 许可

MIT
