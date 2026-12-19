# ADR-0003: 宿主注册资源自动回收（Scoped Disposables）、双重归属兜底与运行时门面吊销围栏

- **状态**：Accepted
- **日期**：2026-12-19
- **关联规范**：[`docs/specs/lifecycle-and-runtime.md`](../specs/lifecycle-and-runtime.md)、[`docs/architecture.md`](../architecture.md)

## 背景与问题（Context）

在完成 [ADR-0002](./0002-lifecycle-concurrency-timeout-and-fault-isolation.md) 的状态机、并发队列与超时加固后，插件在宿主资源生命周期管理上仍存在三类泄漏与越权篡改风险：

1. **宿主注册项遗漏清理（Dangling Host Registrations）**：插件在 `load(runtime)` 中通过 `message.register*`、`panel.register`、`menu.attach`、`menu.setDefaults`、`service.register` 注册的资源，以及插件内部创建的定时器/文件句柄等资源，若在 `lifecycle.unload()` 中遗漏手动注销，或在 `load()` 半途抛错/超时触发回滚时未能逐项逆序撤销，会永久残留在宿主中。
2. **受托代管资源孤儿化（Orphaned Delegated Resources）**：框架受托插件（如 `@itharbors/menu`、`@itharbors/message`、`@itharbors/panel`）代表目标插件 `P` 注册资源时，既可能出现受托插件 `M` 自身热升级卸载，也可能出现目标插件 `P` 卸载时 `M.detach(P)` 超时、报错或漏调 `unregister`，导致归属于 `P` 的代管资源滞留宿主。
3. **卸载后僵尸闭包写入或误删（Post-Unload Zombie Mutation）**：插件进入 `Unloading` 或归位 `Idle` 后，其未清理的后台定时器或悬空 Promise 仍持有旧 `runtime` 引用；若不加以围栏封禁，旧闭包既可能向宿主重新写入无法被回收的脏路由，也可能误调 `unregister*` 删掉同名新版本插件刚刚注册的路由或面板。

## 备选方案（Considered Options）

1. **回收范围与自定义清理 API**：
   - _方案 1A（采纳）_：门面自动追踪所有宿主写注册操作，并同时在 `PluginRuntime` 与 `ApplicationPluginRuntime` 上暴露 `onDispose(cleanup): () => void`，两者共享统一递增序号栈，在卸载时按严格后进先出（LIFO）顺序逆序回收。
   - _方案 1B_：仅内部追踪宿主门面资源，不提供 `onDispose`（插件加载半途抛错时仍需自行 try/catch 回收内部连接或定时器，开发体验较差）。
2. **受托代管资源生命周期归属**：
   - _方案 2A（采纳）_：共享台账记录 `(registrant, targetOwner)` 双重归属。`M` 卸载时在自身回收阶段清理 `registrant === M` 的残余项；`P` 卸载并在 `peer.detach(P)` 结束后，自动兜底清扫残余的 `targetOwner === P && registrant !== P` 代管项（清扫异常按外部对端故障隔离至 `onPeerError`）。任意一方主动调用门面注销成功后即从共享台账移除，保证绝不重复注销。
   - _方案 2B_：仅按 `registrant` 单维绑定（当 `M.detach(P)` 失败或漏调时，`P` 已卸载但其菜单或路由仍残留在宿主）。
3. **运行时门面吊销围栏（Runtime Fencing）**：
   - _方案 3A（采纳）_：三态严格围栏（`'active' -> 'unloading' -> 'revoked'`）。切入 `Unloading` 即禁止一切新增型注册与 `onDispose`（但允许 `unload` 期间主动调用 `unregister*`/`detach`）；自身自动回收结束后切入 `'revoked'`，彻底封禁所有新增与注销写操作，违例同步抛出 `PluginRuntimeRevokedError`（`code: 'PLUGIN_RUNTIME_REVOKED'`）。
   - _方案 3B_：归位 `Idle` 后才开启围栏（允许 `lifecycle.unload` 期间继续新增资源，违背析构阶段语义且易掩盖插件缺陷）。

## 决策结论（Decision）

采纳 **1A + 2A + 3A** 组合方案：

1. **统一 LIFO 作用域回收栈与 `runtime.onDispose`**：在双作用域运行时上下文中新增 `onDispose(cleanup)`（返回幂等取消函数），与门面自动捕获的 `message`、`panel`、`menu`、`service` 注册项共享全局递增序号，在 `lifecycle.unload()` 执行后按 LIFO 逆序自动兜底回收（每步受 `'dispose'` 阶段 `timeoutMs` 保护）。
2. **跨门面共享台账与双重归属清扫**：通过规范化资源键去重追踪宿主资源；补齐 `panel.unregister` 的归属权校验；在目标插件卸载的 `peer.detach` 之后增加代管残余项清扫阶段（异常路由至 `onPeerError`，`hook: 'dispose'`）。
3. **三态运行时门面围栏**：导出 `PLUGIN_RUNTIME_REVOKED` 与 `PluginRuntimeRevokedError`，在 `'unloading'` 与 `'revoked'` 阶段分层拦截非法宿主写操作。

## 影响与后果（Consequences）

- **正面收益**：实现媲美 VS Code `ExtensionContext.subscriptions` 的零残留卸载与半途加载失败自动回滚；彻底封堵僵尸闭包污染宿主的隐患；受托插件热重载与目标插件卸载均具备自愈兜底能力。
- **代价与约束**：插件不允许在 `lifecycle.unload()` 期间发起新的路由/面板/菜单/服务注册或 `onDispose` 订阅（符合正常析构语义）；宿主底层 `unregister*`/`detach` 需仅在未被主动注销时才被自动兜底调用一次。
