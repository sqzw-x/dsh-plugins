# Changelog

## 0.5.0

### Minor Changes

- e476569: Support DSH 0.4.0-rc.1: `engines.dsh` now covers `<0.5.0-0` and `0.4.0-rc.1` joins `dsh.compatibility.dshReleases`.

  No production code change was needed: 0.4 keeps the host webserver route registration, the `webserver/entry-url` event, the shell environment registration, the profile context and the config editor seams this plugin uses, and the host-claim flag still exists in the served connection bundle. Verified by type-checking against the 0.4.0-rc.1 typings and by running the package suite (39 tests).

### Patch Changes

- 3c2608d: Trim verbose source and test comments and remove unused legacy exports and dead code across the plugins. No runtime behaviour changes.

## 0.4.0

### Minor Changes

- 98c5740: Support DSH 0.3.0: `engines.dsh` widens to `>=0.2.1-rc.2 <0.4.0-0` and both 0.3.0 releases join the compatibility map.

  No code change was needed — the host webserver routes, the `webserver/entry-url` event, the connection accessor and the profile patch writer are unchanged in 0.3.0. Verified by type-checking against the 0.3.0 typings and by running the package suite on the 0.3.0 packages (39 tests).

- d62288e: Profile-scoped state, a Web settings page, and DSH 0.2.3 compatibility.

  - Writing the link file is now opt-in (`writeFile`, default off): the Web settings page shows the same links, so nothing lands on disk unless a script needs it. `DSH_LAN_LINK` is still registered without a file.
  - When enabled, the file belongs to the running profile: a relative `fileName` resolves under the profile directory (an absolute one is used as given). Two profiles no longer overwrite one file, and the `# owner:` line names the writer.
  - The plugin removes its own file on shutdown, so a stale file no longer advertises a credential that died with the process.
  - The launch token is read through `connection.authenticatedUrl()` on older harnesses and through the `webserver/entry-url` event on 0.2.3+, where the Connection service lost that accessor; the gateway's session minting follows the same path.
  - New LAN settings page in the Web UI: copy the loopback/LAN launch links (tokens masked until revealed), enable the gateway, pick the interface and port, edit the allowed CIDR ranges, and toggle the file writer. Saves go through the host config editor into the profile patch and the row reloads.
  - `/dsh-lan-link/state` and `/dsh-lan-link/config` routes, same-origin guarded, JSON only, bounded bodies.
  - The gateway keeps the configured port/allow list while it is switched off, so toggling it back on does not reset them.

## 0.3.1

### Patch Changes

- a3b13cd: **兼容 DSH 0.2.2-rc.1。** 构建与测试基线升级到 `@deepseek-ai/* 0.2.2-rc.1`（cordis 4.1.0 / schemastery 3.19.0），`dsh.compatibility.dshReleases` 补充 `0.2.2-rc.1`，`@deepseek-ai/cordis` peer 范围纳入 4.1.x。四个插件的运行时代码没有行为变化：`dsh-lan-link` 的网关与代理逻辑未改；`dsh-notes-context` 复核后仍用 `session.requestHeader()` 对齐 compaction 后端的 `routedTarget()`。CI 增加 Node 26，覆盖 0.2.2 宿主要求的 Node ≥24.9。

## 0.3.0

### Minor Changes

- c7d5917: 把 host 半区从手写 `lib/*.js` 迁到 TypeScript（`src/index.ts`、`src/gateway.ts`），随包发布 `index.d.ts` / `gateway.d.ts`；运行时行为不变，`lib/` 改由 `pnpm build` 生成、`prepack` 保证发布时存在。

本文件记录 `dsh-lan-link` 的对外变更。0.2.0 是首个公开发布（GitHub 与 npm 同步）。

## 0.2.1 — 2026-10-21

- 无功能变更：产物与 0.2.0 相同，用于验证 `v*` 标签触发的 GitHub Actions +
  npm Trusted Publishing（OIDC，`--provenance`）发布链路。

## 0.2.0 — 2026-10-18

### Added

- **启动链接发布**：等 `webServer` 绑定后，把本机每个 IPv4 地址的已认证链接写进
  `<harness home>/lan-link.txt`（权限 `0600`），并把 `DSH_LAN_LINK` 注册进 shell 环境。
  只在端口、网卡地址或网关状态真正变化时重写，避免每个 tick 都碰文件。
- **局域网网关（`gateway.enabled`）**：在同一进程里再起一个监听，终结设备连接后以
  「本机浏览器」的身份重新向回环发出 —— 代持本进程的浏览器会话 cookie、改写
  `Host`/`Origin` 通过 `/api` 同源围栏、只对被服务的 HTML 文档注入两段脚本
  （`crypto.randomUUID` 补丁与 host-claim 标记）。其余响应逐字节透传，压缩体保持压缩。
- **访问控制**：`allowCidrs`（IPv4 CIDR，除回环外允许的客户端）、`allowLoopback`、
  可选 Basic Auth（HTTP 与 WebSocket 升级同样检查）。
- **host-claim 缝隙自检**（`verifySeam`）：启动后探测一次被服务的客户端 bundle 是否仍读
  `__DSH_TRANSPORT__`，失效时在日志与 `lan-link.txt` 里明确告警，而不是静默降级。
- **`scripts/live-smoke.mjs`**：对真实 harness 进程的端到端冒烟，检查匿名访问 200 且注入
  生效、客户端 bundle 与直连逐字节一致、`/api/remote.mux` 的 WebSocket 升级可用。
- **发布链路**：`package.json` 补齐 `repository` / `homepage` / `bugs` / `publishConfig` /
  `engines.dsh`，新增 CI 与 `v*` 标签触发的 Trusted Publishing 工作流、`package-lock.json`、
  英文 README 与本变更日志。

### Fixed

- **设备重置 upgrade 隧道不再拖垮宿主**：设备断网时重置的是隧道而不是 close，Node 在把
  socket 交给 `'upgrade'` 后已移除自己的 error 监听，该 `ECONNRESET` 会变成 uncaught error；
  harness 宿主把未捕获异常视为致命，一部手机丢 Wi-Fi 曾导致桌面应用整个退出。现在为每条
  升级隧道补上 `error` 处理并随 `close` 清理。

### Notes

- 网关端口后面就是这台机器的用户：网关替所有被允许的设备出示主机会话。主要防线是
  `listenHost` + `allowCidrs`，Basic Auth 只能当额外一层。
- 宿主端没有按设备撤销：吊销会话只能删掉 `.credentials.yaml` 里的
  `client-connection/browser-session` 记录并重启。
