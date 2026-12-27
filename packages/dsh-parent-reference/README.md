# dsh-parent-reference

> 让 DeepSeek Harness 的 `@` 文件菜单支持用 `..` 浏览当前工作区之外的上级目录。

## 它能做什么

DSH 自带的本地文件引用只列出当前工作区根目录以内的文件；输入 `@..` 或 `@../` 会被它挡在工作区外。这个插件替换文件引用的本地 provider，在保留原有 `@` 行为的同时补上上级目录：

| 输入 | 结果 |
|---|---|
| `@..` 或 `@../` | 列出父目录的文件和文件夹 |
| `@../../` 或 `@../..` | 列出祖父目录 |
| `@../sib` | 在父目录中按名称筛选 |
| `Tab` / 文件夹行的箭头 | 继续进入目录，菜单保持打开 |
| `Enter` / 点击文件 | 按 DSH 原有的引用方式选中 |
| `@../.` | 让父目录里以 `.` 开头的条目也进入候选 |

普通的 `@` 补全、工作区搜索索引、排除目录、`maxResults` 和文件引用提示词都沿用 DSH 自带实现。`@` 菜单的候选、面包屑、插入和文件预览都继续由 DSH 自己处理，本插件不添加任何新的输入框或面板。

## 安装

在 Plugins 页选择 **Add plugin**，填入本包的本地目录，或者安装发布后的 npm 包：

```sh
dsh plugin --profile web add dsh-parent-reference
```

本包需要一个能提供 `ctx.fileReferences` 的 DSH 0.3.x 或 0.4.x 宿主。它经 `cordis.patch.yml` 停用内置的 `file-reference-local` 行并插入自己的 provider；同一个组合里不能有两个 `ctx.fileReferences` 提供者。**不要**只禁用本插件插入的那一行而保留这个 patch 的其余部分；要撤销时请禁用整个 bundle 或卸载它，这样内置 provider 会恢复。

## 行为与边界

- 只有包含独立 `..` 路径段、且解析结果落在工作区外的查询才由本插件列出；工作区内的查询仍交给内置实现，因此正常补全不会变慢或改变排序。
- 符号链接（文件和目录）都不会被列出，也不会沿显式输入的符号链接目录继续下钻。
- 未输入 `.` 开头的片段时不显示隐藏项；`.git`、`node_modules`、`dist` 等目录沿用内置 provider 的默认排除列表。
- 目录不存在或读不到时不显示文件候选；若也没有会话候选，弹出框会关闭。查询被取消时会尽快停止。最远只能走到文件系统根目录。
- 选中候选后的引用文本由 DSH 的 `@` 菜单生成：候选保持 `../…` 的相对写法，选中的绝对引用会接到当前工作区绝对路径后面，所以可能包含 `..` 路径段；宿主按正常路径语义解析它。
- 本插件只扩大**候选浏览**的范围；模型随后能否读写工作区外的文件仍由 DSH 的文件权限和你的审批设置决定。

## 配置

配置项与内置 provider 相同（因为本 provider 继承它并用同一份 schema）：

如果你曾在内置 `file-reference-local` 行配置过这些值，本插件不会读取旧行配置；请把同样的 `config` 写到新行。

```yaml
- id: parent-reference
  name: dsh-parent-reference
  config:
    maxResults: 20
    maxEntries: 50000
    excludedDirectories: ['.git', 'node_modules', 'dist', 'build', 'out', 'coverage', 'target', '.next', '.nuxt', '.turbo', '.venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.gradle']
```

`maxResults` 同时限制父目录查询和普通 `@` 查询返回的候选数。`maxEntries` 只影响普通查询的工作区索引；`excludedDirectories` 按目录名同时作用于两种查询。

## 验证范围

针对 DSH `0.4.0-rc.1` 的 provider 接口开发和测试（兼容 0.3.0-rc.2 起的 0.3.x 与 0.4.x）。测试覆盖父目录解析、筛选排序、隐藏项、排除目录、符号链接和作为 Cordis provider 装载后的委托行为；页面中的实际视觉效果取决于宿主已有的 `@` 菜单。父目录浏览直接读取本机文件系统；会话选中远程执行主机时，带 `..` 的查询回退给内置 provider，不越出工作区根。
