# ADR-0002: 生命周期就绪边界、单插件并发队列、分阶段超时与对端钩子故障隔离

- **状态**：Accepted
- **日期**：2026-12-19
- **关联规范**：[`docs/specs/lifecycle-and-runtime.md`](../specs/lifecycle-and-runtime.md)

## 背景与问题（Context）

在 `v0.0.1` 初始实现中，`PluginModule` 的加载与卸载流程存在四项影响多会话服务端稳定性与插件生态健壮性的设计缺陷：

1. **半初始化态过早暴露**：`load()` 在完成模块 `import()` 后、执行异步 `lifecycle.load(runtime)` 与跨插件 `attach` 前，即将状态设为 `PluginStatus.Running` 并写入 `nameMap`，导致外部调用方在初始化完成前即可通过 `listLoaded()` 与 `callPlugin()` 访问未就绪实例。
2. **缺乏单插件并发控制**：针对同一插件并发触发 `load()` 或交错触发 `load()` / `unload()` 时没有协调机制，易引发重复实例化、状态覆盖或回滚竞态。
3. **无生命周期超时熔断**：`import()`、`load`、`attach`、`unload`、`detach` 及凭据排空均无时间上限，任一插件返回永不决断的 Promise 会导致生命周期链路（甚至全局定义桥接锁）永久挂起。
4. **跨插件观察者故障传染与非对称 `detach`**：新插件 A 启动完自身逻辑后通知已运行插件 B 执行 `B.attach(A)` 时，若 B 抛错会导致无辜的新插件 A 被连带回滚卸载；且回滚时对所有已运行插件广播 `detach`，即便部分插件此前从未成功执行过 `attach`。

## 备选方案（Considered Options）

1. **状态枚举方案**：
   - _方案 1A（采纳）_：保持现有四态枚举（`Idle | Loading | Running | Unloading`），将 `Loading` 延续至自身初始化钩子全部完成后再原子切换为 `Running`。
   - _方案 1B_：新增第五态 `Activating`，但会造成公开枚举值的兼容性变更。
2. **并发控制方案**：
   - _方案 2A（采纳）_：按插件名（`pluginName`）维护独立 FIFO 串行调度队列，并对队尾匹配的同路径、同作用域（及同 `sessionId`）并发 `load` 执行 Singleflight Promise 合并复用。
   - _方案 2B_：纯 FIFO 排队不合并，或处于中间态时直接抛 `BUSY` 快速失败（对后续按需懒加载并发唤醒不够友好）。
3. **超时策略**：
   - _方案 3A（采纳）_：默认启用分阶段超时（`DEFAULT_PLUGIN_LIFECYCLE_TIMEOUT_MS = 15_000`），支持在模块级或单次 `load`/`unload` 调用级通过 `timeoutMs` 覆盖，显式传 `0` 或 `Infinity` 可关闭。
   - _方案 3B_：默认不限时，仅在宿主显式传参时启用（宿主遗漏配置时仍有死锁风险）。
4. **对端钩子（Peer Hook）故障边界**：
   - _方案 4A（采纳）_：严格区分“自身职责”与“外部观察者通知”。仅插件自身的 `import`、`lifecycle.load`、`lifecycle.attach(existingPeer)` 失败时回滚自身；外部已运行对端插件在响应 `peer.attach(target)` 或 `peer.detach(target)` 时的异常/超时予以故障隔离，通过 `onPeerError` 上报宿主且仅对曾成功 `attach` 的对端对称执行 `detach`。
   - _方案 4B_：任何对端 `attach` 失败均连带回滚新插件（易导致单个劣质观察者插件瘫痪其他插件的加载与升级）。

## 决策结论（Decision）

采纳 **1A + 2A + 3A + 4A** 组合方案，核心约束如下：

1. **延后就绪可见性**：插件在完成 `import()`、`definition.lifecycle.load(runtime)` 以及自身作为消费者吸收既有运行插件贡献点的 `definition.lifecycle.attach(peer)` 之前，保持 `PluginStatus.Loading` 且不暴露于 `nameMap` / `listLoaded()` / `callPlugin()`。
2. **按插件名串行调度 + Singleflight**：每个 `pluginName` 拥有独立 FIFO 队列串行化生命周期转换；同路径同会话上下文的在途并发 `load` 共享同一个 Promise。
3. **分阶段独立超时与桥接隔离（Fencing）**：单步骤默认限时 `15_000ms`，超时抛出 `PluginLifecycleTimeoutError`（`code: 'PLUGIN_LIFECYCLE_TIMEOUT'`）。若 `import()` 超时，立即失效化（Fence）当前定义桥接闭包并释放 `globalThis.editor` 锁；若卸载期步骤超时，记录错误后继续推进后续清理直至归位 `Idle`。
4. **自身 vs 对端黄金故障边界与对称 `detach`**：维护真实的双向已连接观察者集合；外部对端的 `peer.attach(target)` 与 `peer.detach(target)` 失败/超时均隔离至 `PluginModuleOptions.onPeerError` 回调，不污染目标插件自身的 `load()` / `unload()` 结果。

## 影响与后果（Consequences）

- **正面收益**：消除半初始化调用竞态；防止单个挂起或有缺陷的观察者插件拖垮整个插件系统；Singleflight 机制为后续 P2 按需懒加载（Lazy Activation）提供了现成的并发唤醒底座。
- **代价与约束**：`otherPlugin.attach(newPlugin)` 抛错不再令 `load(newPlugin)` reject（历史测试若假设连带回滚需随新规范更新为断言 `newPlugin` 正常就绪且 `onPeerError` 被触发）；单进程 JS 超时仅放弃等待并隔离后续副作用，无法强杀同步死循环（需待 P2 Worker 隔离解决）。
