# ADR-0006: 基于静态清单索引与激活上下文的按需懒加载（Lazy Activation）

- **状态**：Accepted
- **日期**：2026-12-19
- **关联规范**：[`docs/specs/manifest-contract.md`](../specs/manifest-contract.md)、[`docs/specs/lifecycle-and-runtime.md`](../specs/lifecycle-and-runtime.md)

## 背景与问题（Context）

当工作台应用安装了数十个插件时，若在会话或应用启动阶段全量调用 `loadAll()` 导入全部插件模块并执行初始化钩子，会带来显著的冷启动延迟与常驻内存开销。

在完成 [ADR-0002](./0002-lifecycle-concurrency-timeout-and-fault-isolation.md)（Singleflight 并发合并）与 [ADR-0005](./0005-plugin-dependency-dag-and-contribution-consistency.md)（`pluginDependencies` DAG 级联加载与 `'strict'` 静态贡献点一致性校验）后，Magnet 在 `register()` 阶段已拥有完整且可信的静态能力清单，具备了在不执行任何插件 JS 代码的前提下建立按需唤醒路由索引的全部前置条件。

## 备选方案（Considered Options）

1. **激活触发器声明模型**：
   - _方案 1A（采纳）_：隐式自动推导 + 可选显式 `activationEvents`。自动将静态 `contribute`（`message.request`、`message.broadcast`、`panel`）转化为按需唤醒索引，无需插件作者重复手写；同时在清单新增可选 `activationEvents`（支持 `'onStartup'`、`'onEvent:<name>'` 及显式 `'onMessage:<route>'` / `'onBroadcast:<topic>'` / `'onPanel:<id>'`）。
   - _方案 1B_：强制手写全部 `activationEvents`（易出现声明遗漏与冗余配置）。
2. **唤醒拦截层与激活上下文绑定**：
   - _方案 2A（采纳）_：支持在 `PluginModule` 上绑定默认激活上下文（`setActivationContext` 或构造项 `activationContext`）。绑定后，门面 `runtime.message.request` / `broadcast` 与新增的异步方法 `callPluginAsync` 自动透明唤醒未加载目标插件；同时在 `PluginModule` 上暴露 `activateStartup`、`activateForMessageRequest`、`activateForBroadcast`、`activateForPanel`、`activateByEvent` 供宿主 UI/消息层主动调度。未绑定激活上下文时门面保持原有直通行为，100% 兼容存量非懒加载宿主。
   - _方案 2B_：门面不拦截，完全依赖宿主外部胶水代码手动唤醒（跨插件 `callPluginAsync` 与插件间消息无法开箱即用）。
3. **静态索引唤醒守卫策略**：
   - _方案 3A（采纳）_：严格匹配静态索引才唤醒。对于有效 `contributionPolicy === 'strict'` 的插件，仅当请求的路由或面板确实在其静态 `contribute` 或 `activationEvents` 中声明过时才触发加载，防止无效或拼写错误的请求盲目拉起无关插件；对 `'permissive'` 兼容插件保留按包名唤醒能力。
   - _方案 3B_：凡发往已注册包名的请求一律无条件先拉起该插件。

## 决策结论（Decision）

采纳 **1A + 2A + 3A** 组合方案：

1. **清单 `activationEvents` 扩展**：在清单契约与 JSON Schema 中新增可选去重字符串数组 `activationEvents`，静态校验合法事件格式（`'onStartup'` 或带非空参数的 `'onEvent:...'` / `'onMessage:...'` / `'onBroadcast:...'` / `'onPanel:...'`）。
2. **激活上下文与双端唤醒 API**：提供 `setActivationContext` / `getActivationContext`、`activateStartup`、`activateForMessageRequest`、`activateForBroadcast`、`activateForPanel`、`activateByEvent` 以及强类型 `callPluginAsync`；导出 `PLUGIN_ACTIVATION_CONTEXT_REQUIRED` 与 `PluginActivationError`。
3. **静态索引守卫与广播隔离唤醒**：`message.request` 与 `panel` 严格依据有效 `contributionPolicy` 核对静态索引后再唤醒；`message.broadcast` 无待唤醒订阅者时保持同步直通，存在未加载订阅者时并发拓扑唤醒（单个订阅者唤醒失败隔离至 `onPeerError` `{ hook: 'activate' }`，不阻断广播投递）。
4. **基于 `AsyncLocalStorage` 的隐式循环唤醒死锁保护**：追踪异步激活调用栈，若插件在自身 `Loading` 链路中通过懒加载直接或间接反向唤醒自身，立即零等待抛出 `PluginDependencyError`（`reason: 'DEPENDENCY_CYCLE'`），避免落入 Singleflight 自等待超时。

## 影响与后果（Consequences）

- **正面收益**：宿主启动期可仅执行纯 JSON 级 `register()` + `activateStartup()`，将绝大多数业务与面板插件推迟至首次真实交互时按需毫秒级唤醒；直接复用 Singleflight 与 DAG 拓扑级联，天然保证并发唤醒不重复初始化、前置依赖不缺失。
- **代价与约束**：同步 `callPlugin` 因受限于 ESM `import()` 的异步本质无法触发懒加载，跨插件按需方法调用需使用异步 `callPluginAsync`。
