# 插件生命周期与宿主运行时契约规范

- **文档性质**：现行规范（Normative Specification）
- **关联决策**：[ADR-0002](../adr/0002-lifecycle-concurrency-timeout-and-fault-isolation.md)、[ADR-0003](../adr/0003-scoped-disposables-and-runtime-fencing.md)、[ADR-0004](../adr/0004-esm-plugin-protocol-host-config-and-typed-contracts.md)、[ADR-0005](../adr/0005-plugin-dependency-dag-and-contribution-consistency.md)、[ADR-0006](../adr/0006-lazy-activation-and-static-routing-index.md)、[ADR-0007](../adr/0007-pluggable-isolated-execution-runners.md)
- **对应实现**：`src/index.ts`、`src/isolated-host.ts`、`src/plugin-api.ts`、`src/runtime.ts`、`src/load-lock.ts`、`src/plugin.ts`、`src/types.ts`

本文档规定 `PluginModule` 的生命周期状态机、单插件并发队列与 Singleflight 语义、分阶段超时熔断、全局定义桥接协议、跨插件协作钩子（`attach`/`detach`）故障隔离边界、宿主注册资源自动追踪回收（Scoped Disposables）以及运行时门面的所有者校验与吊销围栏规则。

---

## 1. 插件状态机（`PluginStatus`）

每个插件实例（`Plugin`）维护以下四种稳定枚举状态之一：

- `PluginStatus.Idle` (`'idle'`)：已注册但未加载，或已卸载/加载失败回滚完成后的静止态。
- `PluginStatus.Loading` (`'loading'`)：正在准备隔离路径、导入入口模块、执行自身 `lifecycle.load` 及吸收既有已运行插件贡献点的自身 `lifecycle.attach`。**处于该状态时插件尚未进入运行表 `nameMap`，对外不可通过 `callPlugin` 调用，也不出现在 `listLoaded()` 中。**
- `PluginStatus.Running` (`'running'`)：自身初始化全部完成并正式挂载至 `nameMap`，对外可调用。
- `PluginStatus.Unloading` (`'unloading'`)：正在执行凭据排空吊销、自身 `lifecycle.unload`、自身作用域资源自动回收、对端对称 `detach` 以及受托代管残余资源清扫流程。**一旦切入该状态，`callPlugin` 立即拒绝新调用，且该插件的运行时门面同步进入 `'unloading'` 围栏态。**

```mermaid
stateDiagram-v2
  [*] --> Idle: register(pluginPath)
  Idle --> Loading: load(pluginPath, options)
  Loading --> Idle: import 失败或未调用 define (封禁门面 + 吊销凭据并归位)
  Loading --> Unloading: 自身 load 或自身 attach 抛错/超时 (触发对称清理与资源自动回滚)
  Loading --> Running: 自身 load + 自身 attach 全部完成 (写入 nameMap，随后隔离通知对端 peer.attach)
  Running --> Unloading: unload(pluginPath, options)
  Unloading --> Idle: 凭据排空 + 自身 unload + LIFO 自动回收 + 封禁门面 + 对称 detach + 代管残余清扫
  Idle --> [*]: unregister(pluginPath)
```

---

## 2. 并发调度与分阶段超时契约

### 2.1 按插件名串行队列与 Singleflight 合并

`PluginModule` 以已注册插件的包名（`pluginName`）为粒度维护独立的异步操作调度器，不同插件名之间的队列互不阻塞：

1. **同上下文在途加载合并（Singleflight）**：
   - 当目标插件当前正在执行 `load`（或位于该插件队列末端待执行的操作是 `load`），且新到达的 `load(pluginPath, options)` 满足以下全部条件时，**直接复用并返回同一个在途 Promise**（不重复导入或重复执行钩子）：
     - 归一化后的绝对路径 `absPath` 完全一致；
     - `options.scope` 一致；
     - 若 `options.scope === 'session'`，`options.host.sessionId` 一致；
     - 队列中在该在途 `load` 之后不存在排队的 `unload` 或异路径替换 `load`。
2. **FIFO 串行化**：
   - 针对同一 `pluginName` 的所有其他 `load`（如异路径热替换升级、不同会话/作用域重载、或 `unload` 之后的重新加载）与 `unload` 请求，严格按调用到达顺序排入该插件的 FIFO 队列串行执行，前一次状态转换彻底归位（`Running` 或 `Idle`）后才启动下一项。
   - 当排队的同路径同上下文 `load` 轮到执行时，若插件已处于 `Running` 且路径一致，则幂等立即返回。

### 2.2 分阶段超时配置与 `PluginLifecycleTimeoutError`

为防止插件生命周期钩子或清理函数死锁导致队列永久挂起，运行时对每个异步生命周期步骤实施独立超时预算：

- **公开配置与常量**：
  - `DEFAULT_PLUGIN_LIFECYCLE_TIMEOUT_MS = 15_000`（默认单步超时 15 秒）。
  - `new PluginModule(options?: PluginModuleOptions)` 支持配置模块级默认值 `defaultTimeoutMs?: number`。
  - `PluginLoadOptions` 与 `PluginUnloadOptions`（`unload(pluginPath, options?)`）均支持单次覆盖 `timeoutMs?: number`。
  - **优先级与禁用规则**：调用级 `options.timeoutMs ?? moduleOptions.defaultTimeoutMs ?? DEFAULT_PLUGIN_LIFECYCLE_TIMEOUT_MS`。当解析值为 `0` 或 `Number.POSITIVE_INFINITY` 时禁用超时；当传入负数、`NaN` 或非 `number` 类型时，在入口立即抛出 `RangeError` / `TypeError`。
- **超时错误类型契约**：
  - 导出错误码常量 `PLUGIN_LIFECYCLE_TIMEOUT = 'PLUGIN_LIFECYCLE_TIMEOUT'` 与异常类 `PluginLifecycleTimeoutError extends Error`，包含只读属性：
    - `code: 'PLUGIN_LIFECYCLE_TIMEOUT'`
    - `pluginName: string`
    - `phase: 'import' | 'load' | 'attach' | 'unload' | 'detach' | 'credentials-drain' | 'dispose'`
    - `timeoutMs: number`
    - `peerPluginName?: string`（仅在 `'attach'`、`'detach'` 以及跨插件受托代管清扫的 `'dispose'` 阶段存在，标识关联的对端/目标插件名）
- **独立计时范围与定时器清理**：
  - `timeoutMs` 按**单步独立计算**（`import()`、`lifecycle.load`、每次单对端 `attach`、凭据排空、`lifecycle.unload`、每个自动回收项/清理回调 `'dispose'`、每次单对端 `detach` 各享有独立 `timeoutMs` 预算）。
  - 所有内部超时定时器必须在步骤完成或失败的 `finally` 分支中立即 `clearTimeout`，不得残留活动句柄阻塞 Node.js 事件循环退出。

---

## 3. `PluginModule` 生命周期操作语义

### 3.1 注册与注销（`register` / `unregister`）

- **`register(pluginPath, options = { kind: 'external' })`**：
  - 将 `pluginPath` 归一化为绝对路径 `absPath`；若该路径已存在于 `pathMap` 中，操作**幂等返回**。
  - 读取并校验清单与磁盘产物（见 [`manifest-contract.md`](./manifest-contract.md)）。
  - 构造 `PluginInfo`：若未显式传入 `options.source`，则当 `kind === 'builtin'` 时默认推导 `{ scope: 'framework' }`，当 `kind === 'external'` 时默认推导 `{ scope: 'unmanaged' }`。
- **`unregister(pluginPath)`**：
  - 若目标路径未注册，幂等返回。
  - **前置不变量**：若该路径对应的插件当前处于活跃或转换态（在 `nameMap` 中或该路径在插件队列中有在途/待执行的 `Loading` / `Running` / `Unloading` 操作），必须拒绝注销并抛出 `Plugin "<name>" must be unloaded before unregistering`。

### 3.2 加载、激活与故障边界（`load`）

在所属 `pluginName` 的队列调度下，`load(pluginPath, runtimeInput)` 按严格顺序执行以下步骤：

1. **注册检查与同名实例替换**：
   - 目标路径必须已通过 `register()` 注册，否则报错。
   - 若 `nameMap` 中已存在同名插件：
     - 若路径相同且状态为 `Running`（且作用域/会话一致），**幂等返回**；
     - 否则先在当前队列上下文内执行内部卸载流程将旧实例清理至 `Idle`。
2. **实例克隆与隔离存储初始化**：
   - 基于已注册元数据新建 `Plugin` 实例（初始切为 `PluginStatus.Loading`），并对 `contribute` 做 JSON 深拷贝。
   - 调用 `createPluginPaths(...)` 分配并核验插件私有目录（`data`、`cache`、`temp`、`legacyData`）。
3. **双轨模块导入与插件定义捕获**：
   - 按 `scope` 与清单 `capabilities` 构建凭据租约（见 [`security-and-storage.md`](./security-and-storage.md)）及带三态吊销围栏（初始为 `'active'`）与资源追踪的冻结运行时对象 `lifecycleRuntime`。
   - 根据注册期解析出的 `plugin.info.definitionFormat`（缺省回退 `'legacy-bridge'`）分流执行：
     - **现代免锁 ESM 快路径（`definitionFormat === 'esm'`，如使用 `"magnet"` 清单键）**：
       - **不获取** `withPluginDefinitionLock` 全局锁，**不读取也不修改** `globalThis.editor`，支持跨插件、跨会话全并发导入。
       - 在 `'import'` 阶段超时预算内执行 `const moduleNamespace = await import(entryUrl + '?t=<timestamp>-<nonce>')`。
       - 读取并校验 `moduleNamespace.default`：必须为合法的插件定义普通对象（非空、非数组，仅允许包含 `lifecycle`、`methods` 及可选的 `scope` 属性）；若缺失或格式非法，抛出 `Plugin "<name>" must export a plugin definition as its default ESM export`。
     - **历史兼容桥接路径（`definitionFormat === 'legacy-bridge'`，如使用 `"ce-editor"` 清单键）**：
       - 获取进程内 FIFO 互斥锁 `withPluginDefinitionLock`，检查 `globalThis.editor` 属性描述符（不可配置则报错中止）。
       - 挂载带有效性围栏（Fencing）的只读 `globalThis.editor`（仅暴露单次 `editor.plugin.define(definition)`），在 `'import'` 超时预算内导入模块，并在 `finally` 中立即关闭桥接围栏、恢复原 `globalThis.editor` 描述符并释放全局锁。
       - 渐进迁移兼容：若模块调用了 `editor.plugin.define(...)`，采用桥接捕获的定义；若未调用桥接但导出了合法的 `moduleNamespace.default` 对象，同样予以接受；若**同时**调用了 `editor.plugin.define(...)` 且导出了非空的 `moduleNamespace.default`（且两者不是同一对象引用），抛出双源定义冲突错误；若两者均未提供，抛出 `Plugin "<name>" did not call editor.plugin.define()`。
   - **定义作用域防呆核验（Scope Guard）**：若捕获到的 `definition` 带有显式声明的 `definition.scope`（`'session' | 'application'`，如通过 `defineSessionPlugin` 或 `defineApplicationPlugin` 创建），且与本次 `load()` 的 `runtimeInput.scope` 不一致，立即拒绝并抛出作用域不匹配错误。
   - 若上述导入、定义提取或作用域核验失败，立即将 `lifecycleRuntime` 围栏置为 `'revoked'`、逆序清理任何顶层已登记资源、吊销并排空凭据租约（限时 `timeoutMs`），状态置回 `Idle` 并向外抛出异常。
4. **自身初始化阶段（Self Activation — 失败触发回滚）**：
   - 绑定 `plugin.instance = { definition, methods: definition.methods ?? {} }`（此时仍处于 `Loading`，**尚未**写入 `nameMap`）。
   - 限时 `timeoutMs`（阶段 `'load'`）执行 `await definition.lifecycle.load?.(lifecycleRuntime)`。
   - 快照当前 `nameMap` 中所有处于 `Running` 的对端插件列表 `readyPeers`。
   - 若当前插件定义了 `definition.lifecycle.attach`，依次对 `readyPeers` 中带有 `contribute` 的对端限时 `timeoutMs`（阶段 `'attach'`，`peerPluginName = peer.name`）执行 `await definition.lifecycle.attach(peer.name, peer.contribute)`；每成功完成一个，将该连接记入 `peer -> plugin` 的已连接观察者集合。
   - **自身激活失败回滚**：若 `lifecycle.load` 或当前插件自身的 `definition.lifecycle.attach` 抛错或超时（记为 `loadError`）：
     - 状态切为 `PluginStatus.Unloading`，运行时门面围栏同步切为 `'unloading'`；
     - 清理上述已建立的 `peer -> plugin` 观察记录；
     - 按 **3.3 节阶段 A → 阶段 B → 阶段 C** 依次执行凭据租约排空、自身 `lifecycle.unload?.()`、自身作用域已注册宿主资源与 `onDispose` 回调的 LIFO 自动逆序回收，并将门面围栏彻底置为 `'revoked'`（此时插件从未上线通知外部观察者，故无需执行外部 `peer.detach`）；
     - 状态重置为 `PluginStatus.Idle`，清空 `plugin.instance = null`；
     - 若回滚清理无异常，向上抛出 `loadError`；若回滚自身亦产生异常，将 `loadError` 与所有清理错误合并为 `AggregateError`（`cause` 指向首个或聚合清理异常）抛出。
5. **正式就绪与外部对端隔离通知阶段（Peer Notification — 故障隔离）**：
   - 自身初始化全部通过后，原子执行 `plugin.status = PluginStatus.Running` 并写入 `this.nameMap.set(plugin.name, plugin)`（自此对 `listLoaded()` 与 `callPlugin()` 可见）。
   - 若当前插件拥有 `plugin.contribute`，依次遍历 `readyPeers` 中仍处于 `Running` 且定义了 `peer.lifecycle.attach` 的对端插件，限时 `timeoutMs`（阶段 `'attach'`，`pluginName = peer.name`，`peerPluginName = plugin.name`）执行 `await peer.lifecycle.attach(plugin.name, plugin.contribute)`：
     - **对称连接登记**：仅当该 `peer.lifecycle.attach` 成功完成时，将 `peer.name` 记入 `plugin` 的已连接观察者集合 `attachedObservers(plugin.name)`。
     - **外部故障隔离**：若某个 `peer.lifecycle.attach` 抛错或超时，**不回滚 `plugin`**（若该对端在失败前已代 `plugin` 半途注册了部分宿主资源，立即按 5.3 节代管清扫规则予以逆序回滚清理），不将该 `peer` 记入已连接集合，并通过 `PluginModuleOptions.onPeerError` 安全上报 `{ hook: 'attach', peerPlugin: peer.name, targetPlugin: plugin.name, error }`。

### 3.3 对称卸载、自动资源回收与错误边界（`unload`）

在所属 `pluginName` 的队列调度下调用 `unload(pluginPath, options?)` 时（若目标路径未处于 `Running` 则幂等返回）：

1. 状态立即切换为 `PluginStatus.Unloading`（阻止后续 `callPlugin` 调用），**同时将该插件的运行时门面围栏切换为 `'unloading'`**（禁止新增注册与新增 `onDispose`，仅放行主动注销）。
2. **分阶段尽力清理**：
   - **阶段 A（自身凭据排空）**：限时 `timeoutMs`（阶段 `'credentials-drain'`）调用并等待该插件的凭据租约吊销器，异常记入 `selfErrors`。
   - **阶段 B（自身卸载钩子）**：限时 `timeoutMs`（阶段 `'unload'`）调用 `await plugin.instance?.definition?.lifecycle?.unload?.()`，异常记入 `selfErrors`（插件在此期间主动调用的 `unregister*`/`detach` 会将对应条目从追踪台账中移除）。
   - **阶段 C（自身作用域 LIFO 自动回收与门面封禁）**：
     - 收集所有 `registrant === plugin.name` 的残余宿主资源条目以及该插件未取消的 `onDispose` 回调条目，按注册序号**严格逆序（LIFO）**逐一从台账移除并限时 `timeoutMs`（阶段 `'dispose'`，`pluginName = plugin.name`）执行回收动作；单条失败不中断后续回收，异常记入 `selfErrors`。
     - 阶段 C 结束后，**立即将该插件的运行时门面围栏永久切换为 `'revoked'`**（彻底封禁一切新增与注销写操作）。
   - **阶段 D（对称通知已连接对端 `detach` — 故障隔离）**：
     - 取出此前真实成功 `attach` 过当前插件的观察者集合 `attachedObservers(plugin.name)`，清除所有观察者映射表中与 `plugin.name` 相关的双向记录。
     - 依次对集合中当前仍处于 `Running` 且定义了 `lifecycle.detach` 的对端插件，限时 `timeoutMs`（阶段 `'detach'`，`pluginName = peer.name`，`peerPluginName = plugin.name`）调用 `await peer.lifecycle.detach(plugin.name)`。
     - 若某个对端 `detach` 抛错或超时，通过 `onPeerError?.({ hook: 'detach', peerPlugin: peer.name, targetPlugin: plugin.name, error })` 隔离上报，**不并入 `selfErrors`**。
   - **阶段 E（受托代管残余资源清扫 — 故障隔离）**：
     - 检查共享资源台账中是否仍残留 `targetOwner === plugin.name && registrant !== plugin.name` 的代管宿主资源（即受托特权插件代当前插件注册、但在阶段 D 中遗漏或因报错未能注销的资源）。
     - 按注册序号**逆序（LIFO）**逐一从台账移除并限时 `timeoutMs`（阶段 `'dispose'`，`pluginName = entry.registrant`，`peerPluginName = plugin.name`）执行配对注销；若抛错或超时，通过 `onPeerError?.({ hook: 'dispose', peerPlugin: entry.registrant, targetPlugin: plugin.name, error })` 隔离上报，**不并入 `selfErrors`**。
3. 从 `nameMap` 移除该插件，状态置回 `PluginStatus.Idle`，清空 `plugin.instance = null`。
4. **自身错误传播**：若 `selfErrors` 含 1 个错误则原样抛出；若含多个错误则合并为 `AggregateError` 抛出。

### 3.4 直接方法调用（同步 `callPlugin` 与按需异步 `callPluginAsync`）

- **同步调用 `callPlugin(name, method, ...args)`**：
  - 仅在目标插件已存在于 `nameMap` 且 `status === PluginStatus.Running` 时允许调用。
  - 若插件未加载、尚处于 `Loading` 或正在 `Unloading`，同步抛出 `Plugin "<name>" is not loaded`；若指定方法不存在（报错信息列出当前可用方法列表），同步抛出 `Error`；否则直接透传参数并返回目标函数的返回值。
- **异步按需调用 `callPluginAsync(name, method, ...args): Promise<unknown>`**：
  - 同时暴露在 `PluginModule` 实例与插件运行时门面 `runtime.plugin.callPluginAsync` 上（宿主侧输入接口 `PluginRuntimePluginHost` 中该属性为可选 `callPluginAsync?`，门面若检测到宿主未提供自定义实现则自动回退绑定至 `PluginModule.callPluginAsync`；同样支持 `PluginMethodRegistry` 强类型入参与 `Promise<Awaited<ReturnType>>` 返回值推导）。
  - 若目标插件已处于 `Running`，直接调用并 `await` 目标方法返回值；
  - 若目标插件已注册但未处于 `Running`：在已绑定激活上下文（见 3.6 节）时自动按需加载目标插件（含 DAG 前置依赖与 Singleflight 并发等待）后再执行目标方法；若未绑定激活上下文则抛出 `PluginActivationError`（`code: 'PLUGIN_ACTIVATION_CONTEXT_REQUIRED'`）；若包名根本未注册则抛出 `Plugin "<name>" is not loaded`。

### 3.5 插件依赖有向无环图（DAG）与拓扑级联编排

`PluginInfo` 保留静态解析出的 `pluginDependencies: Record<string, string>`。运行时对单插件与批量操作统一实施依赖图完整性与拓扑序保证：

#### 依赖异常契约（`PluginDependencyError`）

导出常量 `PLUGIN_DEPENDENCY_ERROR = 'PLUGIN_DEPENDENCY_ERROR'` 与异常类 `PluginDependencyError extends Error`，包含只读属性：

- `code: 'PLUGIN_DEPENDENCY_ERROR'`
- `pluginName: string`
- `reason: 'MISSING_DEPENDENCY' | 'VERSION_MISMATCH' | 'DEPENDENCY_CYCLE' | 'DEPENDENTS_ACTIVE' | 'AMBIGUOUS_DEPENDENCY_REGISTRATION'`
- `dependencyName?: string`
- `requiredRange?: string`
- `actualVersion?: string`
- `cycle?: readonly string[]`（例如 `['@a/p1', '@a/p2', '@a/p1']`）
- `activeDependents?: readonly string[]`（当前处于 `Running` 的直接上层依赖方名称列表）

#### 加载期前置 DAG 校验与拓扑分层级联（`load` & `loadAll`）

1. **前置无副作用图校验（Pre-flight DAG Check）**：
   - 调用 `load(pluginPath, runtimeInput)` 或批量 `loadAll(pluginPaths, runtimeInput)` / `loadAll(runtimeInput)`（省略路径列表时默认取全部已注册插件；若显式列表中含两个同名不同路径插件则直接抛 `'AMBIGUOUS_DEPENDENCY_REGISTRATION'`）时，在启动任何未加载节点的导入副作用之前，先递归展开完整依赖闭包：
     - 若某依赖已处于 `Running`（且不在本次异路径替换集合内），校验其版本满足 `semver.satisfies(running.info.version, range)`，不满足抛 `'VERSION_MISMATCH'`。
     - 若某依赖尚未运行，在已注册表 `pathMap`（优先匹配本次 `loadAll` 显式指定的路径）中查找同名插件：未注册抛 `'MISSING_DEPENDENCY'`；存在候选但无一满足 `range` 抛 `'VERSION_MISMATCH'`；存在多个不同路径同时满足 `range` 且未显式指定路径则抛 `'AMBIGUOUS_DEPENDENCY_REGISTRATION'`。
     - 若本次操作涉及将已运行的同名插件 `B` 热替换为另一路径的新版本 `B_next`，还须校验当前所有保持 `Running` 的外部上层依赖方对 `B` 的版本范围仍被 `B_next.version` 满足，否则抛 `'VERSION_MISMATCH'` 阻止破坏性降级。
     - 对待加载子图执行环检测：一旦存在有向环，立即抛出 `'DEPENDENCY_CYCLE'` 并附带完整闭合路径 `cycle`。
2. **自底向上分层并发执行（Topological Layers）**：
   - 按依赖入度将待加载节点划分为拓扑层 `L_0, L_1, ..., L_k`（`L_0` 无未就绪依赖）：同一层内的节点通过 `Promise.all` 并行执行单节点加载流程（多处共享同一底座依赖时由 Singleflight 自动合并），前一层全部成功进入 `Running` 后再启动下一层。
   - 若某层中某个节点激活失败，后续依赖它的上层节点不再启动，失败节点自身按 3.2 节原子回滚至 `Idle`，而已成功就绪且无故障的底层依赖节点保持 `Running`。

#### 卸载期反向依赖保护与逆拓扑级联（`unload` & `unloadAll`）

1. **默认底座保护（`cascade: false`）**：
   - `PluginUnloadOptions` 支持可选 `readonly cascade?: boolean`（默认 `false`）。
   - 调用 `unload(pluginPath, options)` 时，若当前 `nameMap` 中存在其他处于 `Running` 的插件在其 `pluginDependencies` 中声明依赖目标插件，且 `options?.cascade !== true`，运行时**立即拒绝卸载**并抛出 `PluginDependencyError`（`reason: 'DEPENDENTS_ACTIVE'`，`activeDependents` 列出活跃上层依赖方）。
2. **逆拓扑级联卸载（`cascade: true` 与 `unloadAll`）**：
   - 当 `unload(pluginPath, { cascade: true, timeoutMs })` 被调用时，自动收集直接与间接依赖目标插件的所有已运行上层插件闭包，按**逆拓扑分层（自顶层叶子依赖方向下至目标底座）**逐层并行卸载。
   - `unloadAll(options?: Omit<PluginUnloadOptions, 'cascade'>)` 对当前所有已运行插件按逆拓扑分层自顶向下全部卸载，保证任何上层插件在执行自身 `lifecycle.unload()` 与 `onDispose` 期间，其所依赖的底层插件始终处于 `Running` 可用状态。

### 3.6 基于静态清单索引的按需激活（Lazy Activation）

`PluginInfo` 保留静态解析出的 `activationEvents: string[]`。运行时结合静态 `contribute` 与 `activationEvents` 提供零预加载开销的按需唤醒编排：

#### 激活上下文绑定与错误契约

- **激活上下文 API**：
  - `PluginModuleOptions` 支持可选 `readonly activationContext?: PluginLoadOptions`。
  - `PluginModule` 提供 `setActivationContext(context: PluginLoadOptions | undefined): void` 与 `getActivationContext(): PluginLoadOptions | undefined`。
- **异常契约**：
  - 导出常量 `PLUGIN_ACTIVATION_CONTEXT_REQUIRED = 'PLUGIN_ACTIVATION_CONTEXT_REQUIRED'` 与异常类 `PluginActivationError extends Error`（含只读属性 `code: 'PLUGIN_ACTIVATION_CONTEXT_REQUIRED'`、`trigger: string`、`pluginName?: string`）。
  - 当按需唤醒逻辑命中未加载的已注册插件，但既未传入调用级 `options` 也未绑定模块级 `activationContext` 时，立即抛出 `PluginActivationError`。

#### 宿主显式唤醒 API 与静态索引守卫

1. **`activateStartup(options?: PluginLoadOptions): Promise<string[]>`**：
   - 筛选所有已注册且静态 `activationEvents` 包含 `'onStartup'` 的插件路径，通过 `loadAll` 按 DAG 拓扑序加载其自身及递归依赖闭包，返回本次所有目标及依赖中已就绪的插件名列表（若无 `'onStartup'` 插件则无需激活上下文即可直接返回 `[]`）。
2. **`activateByEvent(eventName: string, options?: PluginLoadOptions): Promise<string[]>`**：
   - `eventName` 必须为非空字符串（支持传入 `'workspace.ready'` 或完整 `'onEvent:workspace.ready'`，内部统一归一化匹配 `'onEvent:<name>'`）；筛选静态 `activationEvents` 命中该事件的已注册插件并通过 `loadAll` 唤醒，返回命中的目标插件名列表（无命中时返回 `[]`）。
3. **`activateForMessageRequest(pluginName: string, routeName: string, options?: PluginLoadOptions): Promise<boolean>`**：
   - 若 `pluginName` 已处于 `Running`，立即返回 `true`；若未注册，返回 `false`。
   - 若已注册但未运行，执行**静态索引守卫**：
     - 计算目标插件的有效 `contributionPolicy`（见 4.3 节）：在 `'strict'` 策略下，仅当目标静态清单 `contribute.message.request` 含自有键 `routeName` **或** `activationEvents` 含 `'onMessage:' + routeName` 时才允许唤醒（不匹配直接返回 `false`，绝不盲目拉起无关插件）；在 `'permissive'` 策略下允许直接按包名唤醒。
     - 匹配通过后执行 `await this.load(targetPath, effectiveContext)` 并返回 `true`。
4. **`activateForBroadcast(topic: string, options?: PluginLoadOptions): Promise<string[]>`**：
   - 找出所有已注册且静态 `contribute.message.broadcast` 含自有键 `topic` **或** `activationEvents` 含 `'onBroadcast:' + topic` 的插件：已处于 `Running` 的直接记入命中列表；尚未运行的按拓扑分层并发唤醒，其中若某个订阅插件唤醒失败或超时，将其隔离上报至 `onPeerError`（`{ hook: 'activate', peerPlugin: failedName, targetPlugin: topic, error }`）而不阻断其余正常订阅插件的激活，最终返回当前所有已就绪的订阅插件名列表。
5. **`activateForPanel(panelId: string, options?: PluginLoadOptions): Promise<boolean>`**：
   - 若 `panelId` 形如 `<owner>.<shortName>` 且 `<owner>` 为已注册插件：在 `'strict'` 下核验 `<owner>` 的 `contribute.panel` 含 `<shortName>` / `<panelId>` 或 `activationEvents` 含 `'onPanel:' + shortName` / `'onPanel:' + panelId`（`'permissive'` 下直接放行），匹配后确保 `<owner>` 加载就绪并返回 `true`（不匹配返回 `false`）。
   - 若 `panelId` 为无命名空间短名 `<shortName>`：在全部已注册插件中查找静态 `contribute.panel` 含 `<shortName>` 或 `activationEvents` 含 `'onPanel:' + shortName` 的插件；无匹配返回 `false`，多于 1 个不同插件名匹配抛 `PluginDependencyError`（`reason: 'AMBIGUOUS_DEPENDENCY_REGISTRATION'`），唯一匹配则确保其加载就绪并返回 `true`。

#### 运行时门面透明唤醒与循环唤醒死锁保护

1. **门面透明拦截（仅在绑定了 `activationContext` 时启用）**：
   - `runtime.message.request(targetPlugin, routeName, ...args)`：转发给底层 `host.message.request` 前，若已绑定 `activationContext`，自动先执行 `await activateForMessageRequest(targetPlugin, routeName)`。
   - `runtime.message.broadcast(topic, ...args)`：若未绑定 `activationContext`，或者当前不存在未处于 `Running` 的匹配静态广播订阅插件，**同步立即**调用 `host.message.broadcast(topic, ...args)`（零微任务延迟，100% 保持同步广播兼容）；仅当存在待唤醒的未加载订阅插件时，异步等待 `activateForBroadcast(topic)` 落定后再调用 `host.message.broadcast(topic, ...args)` 并返回该 `Promise<void>`。
2. **基于 `AsyncLocalStorage` 的循环唤醒死锁检测**：
   - 运行时使用 `node:async_hooks` 的 `AsyncLocalStorage` 在每个插件的 `Loading` 执行链（`import`、`lifecycle.load`、自身 `lifecycle.attach`）中传递当前激活调用栈 `activatingStack`。
   - 一旦某插件在自身尚未退出 `Loading` 的异步调用链中，通过 `callPluginAsync`、`message.request` 或动态 `load` 直接或间接请求等待一个已在当前 `activatingStack` 中的插件完成加载，立即零等待抛出 `PluginDependencyError`（`reason: 'DEPENDENCY_CYCLE'`，`cycle` 包含完整闭合调用链），杜绝 Singleflight 自等待死锁。

---

## 4. 宿主能力代理与所有者防伪造规则

Magnet 不会将宿主传入的 `host` 原样暴露给插件，而是为每个插件实例包装一层绑定了 `ownerName`（即插件 `package.json` 中的 `name`）的**运行时门面（Runtime Facade）**。

### 4.1 可配置受托特权所有者（Delegate Owners）与 `resolveOwner`

宿主可通过 `new PluginModule({ delegateOwners })` 配置各子系统的受托特权插件包名，默认值导出为常量 `DEFAULT_PLUGIN_DELEGATE_OWNERS`：

- 消息子系统受托所有者：`delegateOwners?.message`（未传时默认 `'@itharbors/message'`；显式传 `null` 时禁用消息特权委托）
- 菜单子系统受托所有者：`delegateOwners?.menu`（未传时默认 `'@itharbors/menu'`；显式传 `null` 时禁用菜单特权委托，且此时无任何插件可调用 `menu.setDefaults` / `clearDefaults`）
- 面板子系统受托所有者：`delegateOwners?.panel`（未传时默认 `'@itharbors/panel'`；显式传 `null` 时禁用面板特权委托）

当插件注册或注销消息、菜单、面板时，门面通过 `resolveOwner(requestedOwner, runtimeOwner, delegateOwner)` 校验目标归属权：

- **普通插件**：`requestedOwner` 只能为空或等于自身 `runtimeOwner`；若试图以其他插件名义注册/注销资源，立即抛出 `Plugin "<runtimeOwner>" cannot register as "<requestedOwner>"`。
- **受托特权插件**：当且仅当对应子系统的 `delegateOwner !== null` 且 `runtimeOwner === delegateOwner` 时，允许代表任意目标插件（`requestedOwner`）执行代理注册/管理：
  - `menu.setDefaults` 与 `menu.clearDefaults` **仅限** `delegateOwner !== null && runtimeOwner === menuDelegateOwner` 时可调用，否则直接报错。
  - 面板名称形如 `<owner>.<panelId>` 时，通过最后一个 `.` 之前的前缀 `inferPanelOwner` 推导声明归属方，并在 `panel.register` 与 `panel.unregister` 中均执行 `resolveOwner` 校验。

### 4.2 应用级（`application`）作用域的附加约束

除不暴露 `panel` 与 `credentials` 外，应用级运行时门面对以下两类操作施加额外隔离：

1. **服务注册表归属强制绑定**：`runtime.service.register(name, value)` 与 `unregister(name)` 由门面强制注入当前插件自身的 `ownerName` 转发给宿主 `application.service.register(ownerName, name, value)`，插件无法指定伪造的 `owner`。
2. **仅限服务端消息路由（`assertApplicationMessageRoute`）**：在 `application` 作用域调用 `message.registerRequest` 或 `message.registerBroadcast` 时：
   - 若传入的 `location` 存在且不等于 `'server'`（例如 `'browser'`），或 `methods` 数组中包含任何以 `'panel.'` 开头的方法名，立即拒绝并抛出 `Application plugin "<ownerName>" can register only server message routes`。
   - 门面向底层宿主转发注册时，固定将 `location` 归一化为 `'server'`。

### 4.3 静态清单贡献点一致性门控（`contributionPolicy`）

为保证静态清单 `contribute` 作为可信路由与面板索引的完整性，门面对运行时注册操作实施一致性策略校验：

- **配置与轨道默认值**：
  - 导出类型 `PluginContributionPolicy = 'strict' | 'permissive'`、错误码常量 `PLUGIN_UNDECLARED_CONTRIBUTION = 'PLUGIN_UNDECLARED_CONTRIBUTION'` 与异常类 `PluginUndeclaredContributionError extends Error`（含只读属性 `code`、`pluginName`［目标归属插件 `targetOwner`］、`registrantPluginName`［实际调用门面的插件 `ownerName`］、`kind: 'message.request' | 'message.broadcast' | 'panel'`、`identifier: string`）。
  - 优先级：`loadOptions.contributionPolicy ?? moduleOptions.contributionPolicy ?? (targetPluginInfo.definitionFormat === 'esm' ? 'strict' : 'permissive')`（即 `"magnet"` 现代插件默认 `'strict'`，`"ce-editor"` 历史插件默认 `'permissive'`）。
- **`'strict'` 策略下的核验规则**（基于 `targetOwner` 已注册的静态 `PluginInfo.contribute`）：
  1. `message.registerRequest`：`targetContribute?.message?.request` 中必须存在自有属性 `name`；若调用方同时传入了非空 `methods` 数组，其中每个方法名也必须包含在 `request[name]` 声明列表中，否则同步抛出 `PluginUndeclaredContributionError`（`kind: 'message.request'`，`identifier: name`）。
  2. `message.registerBroadcast`：`targetContribute?.message?.broadcast` 中必须存在自有属性 `topic`；若传入非空 `methods` 数组，每项必须包含在 `broadcast[topic]` 声明列表中，否则同步抛出 `PluginUndeclaredContributionError`（`kind: 'message.broadcast'`，`identifier: topic`）。
  3. `panel.register`：提取目标面板短名（若 `name` 形如 `${targetOwner}.${shortName}` 则取 `shortName`，否则取 `name`），`targetContribute?.panel` 中必须存在该面板键（或原始 `name` 键），否则同步抛出 `PluginUndeclaredContributionError`（`kind: 'panel'`，`identifier: name`）。

---

## 5. 作用域资源自动追踪（Scoped Disposables）与门面吊销围栏

### 5.1 `runtime.onDispose` 公开契约

`PluginRuntime` 与 `ApplicationPluginRuntime` 均提供顶层方法：

```ts
export type PluginDisposeHandler = () => void | Promise<void>;

interface ScopedDisposableRuntime {
  onDispose(cleanup: PluginDisposeHandler): () => void;
}
```

- **参数校验**：`cleanup` 必须为函数（`typeof cleanup === 'function'`），否则同步抛出 `TypeError`。
- **LIFO 统一排序**：每次成功调用 `onDispose(cleanup)` 均分配全局单调递增序号 `seq`，与宿主门面注册项（5.2 节）处于同一序号空间，确保先创建的底层资源（如数据库连接）在后注册的上层入口（如消息路由或服务）注销之后再按逆序析构。
- **幂等取消句柄**：返回的 `() => void` 函数可在卸载前随时调用，将该 `cleanup` 从待回收栈中移除（不触发 `cleanup` 执行），重复调用幂等无副作用。

### 5.2 跨门面宿主资源台账与双重归属（Dual-Binding Ledger）

`PluginModule` 在模块实例内维护共享的活跃宿主资源台账，每条记录包含 `{ key, seq, registrant, targetOwner, rollback }`。各门面写操作的唯一去重键与配对回收动作如下：

| 门面注册调用                | 唯一资源键（`key`）                         | `registrant` | `targetOwner`   | 配对主动注销调用              | 自动兜底 `rollback` 动作                               |
| :-------------------------- | :------------------------------------------ | :----------- | :-------------- | :---------------------------- | :----------------------------------------------------- |
| `message.registerRequest`   | `message:request:${targetOwner}:${name}`    | `ownerName`  | `resolvedOwner` | `message.unregisterRequest`   | `host.message.unregisterRequest(targetOwner, name)`    |
| `message.registerBroadcast` | `message:broadcast:${targetOwner}:${topic}` | `ownerName`  | `resolvedOwner` | `message.unregisterBroadcast` | `host.message.unregisterBroadcast(targetOwner, topic)` |
| `panel.register`            | `panel:${name}`                             | `ownerName`  | `resolvedOwner` | `panel.unregister`            | `host.panel.unregister(name)`                          |
| `menu.attach`               | `menu:attach:${targetOwner}`                | `ownerName`  | `resolvedOwner` | `menu.detach`                 | `host.menu.detach(targetOwner)`                        |
| `menu.setDefaults`          | `menu:defaults:${ownerName}`                | `ownerName`  | `ownerName`     | `menu.clearDefaults`          | `host.menu.clearDefaults()`                            |
| `service.register`          | `service:${ownerName}:${name}`              | `ownerName`  | `ownerName`     | `service.unregister`          | `application.service.unregister(ownerName, name)`      |

台账运行不变量：

1. **底层成功后再登记**：仅当底层宿主注册方法未同步抛错时才记入台账；若同一 `key` 被覆盖注册，更新其 `registrant`、`targetOwner` 与最新递增 `seq`（移至 LIFO 栈顶，保持单一条目，防止重复注销）。
2. **主动注销即刻消账**：插件（或有权限的受托特权插件）通过门面调用配对的主动注销方法且底层未抛错时，立即从台账移除对应 `key`（此外 `menu.reset()` 成功时清空当前 `menu:attach:*` 与 `menu:defaults:*` 台账项，或由受托插件协调），后续卸载阶段不再对其重复调用 `rollback`。

### 5.3 三态运行时门面吊销围栏（`PluginRuntimeRevokedError`）

为阻止卸载期新增脏资源或已卸载僵尸闭包篡改宿主注册表，每个运行时门面维护三态围栏并导出稳定错误契约：

- **错误常量与异常类**：
  - `PLUGIN_RUNTIME_REVOKED = 'PLUGIN_RUNTIME_REVOKED'`
  - `PluginRuntimeRevokedError extends Error`（含只读属性 `code: 'PLUGIN_RUNTIME_REVOKED'`、`pluginName: string`、`operation: string`）
- **三态拦截矩阵**：
  1. **`'active'`（`Loading` 与 `Running` 期间）**：全部门面方法正常放行。
  2. **`'unloading'`（切入 `Unloading` 状态起，至 3.3 节阶段 C 自身自动回收完成前）**：
     - **拦截操作**（同步抛出 `PluginRuntimeRevokedError`）：`message.registerRequest`、`message.registerBroadcast`、`panel.register`、`menu.attach`、`menu.setDefaults`、`menu.reset`、`service.register`、`onDispose`。
     - **放行操作**：所有配对的主动注销方法（`message.unregisterRequest`、`message.unregisterBroadcast`、`panel.unregister`、`menu.detach`、`menu.clearDefaults`、`service.unregister`）、`onDispose` 返回的取消函数以及只读查询/消息发送调用。
  3. **`'revoked'`（阶段 C 自身自动回收完成后，或 `import` 阶段失败退出后）**：
     - **全面拦截宿主变更操作**（同步抛出 `PluginRuntimeRevokedError`）：同时拦截上述全部新增注册操作**以及全部主动注销操作**（`unregister*`、`detach`、`clearDefaults`、`menu.reset`），防止已卸载插件的迟到异步任务误删新版本实例注册的同名资源。

---

## 6. 插件定义辅助 API 与 TypeScript 强类型扩展契约

### 6.1 `@itharbors/magnet/plugin` 辅助函数

子路径 `@itharbors/magnet/plugin`（并在根出口 `@itharbors/magnet` 同步导出）提供零 I/O 依赖的插件定义工厂函数，返回深度顶层冻结（`Object.freeze`）的定义对象：

- **`definePlugin<TMethods, TRuntime = PluginRuntime>(definition)`**：默认将 `lifecycle.load(runtime)` 推导为 `PluginRuntime` 并保留 `methods` 的精确函数字面量签名；不强制锁死运行时 `scope` 属性，允许纯 `methods` 工具型插件在任一作用域复用。
- **`defineSessionPlugin<TMethods>(definition)`**：将 `runtime` 推导为 `PluginRuntime`，并在返回对象上绑定 `scope: 'session'`（若在 `'application'` 作用域加载则立即报错拒绝）。
- **`defineApplicationPlugin<TMethods>(definition)`**：将 `runtime` 推导为 `ApplicationPluginRuntime`，并在返回对象上绑定 `scope: 'application'`（若在 `'session'` 作用域加载则立即报错拒绝）。

### 6.2 TypeScript 模块增强注册表（Module Augmentation）

运行时公开导出两个可扩展空接口（根包与 `/plugin` 子路径均可引用），并消除宿主接口中的裸 `any`：

- **`PluginServiceRegistry`**：宿主或应用级插件可通过 `declare module '@itharbors/magnet'` 声明服务名到服务实例类型的映射。
  - `service.register(name, value)`：若 `name` 已在 `PluginServiceRegistry` 中声明，自动约束 `value` 的编译期类型；未声明键回退接受 `unknown`。
  - `service.get(name)`：若调用方未显式传入覆盖泛型且 `name` 已在 `PluginServiceRegistry` 中声明，自动推导返回 `PluginServiceRegistry[K] | undefined`；同时保留 `service.get<CustomType>(name)` 显式泛型重载兼容。
- **`PluginMethodRegistry`**：插件可通过 `declare module '@itharbors/magnet'` 声明插件包名到方法签名映射表（`Record<methodName, (...args) => returnType>`）。
  - `PluginModule.callPlugin` 与 `runtime.plugin.callPlugin`：对已登记在 `PluginMethodRegistry` 中的插件名与方法名提供编译期入参元组校验与返回值类型推导；对未登记的动态插件名无损回退至 `(name: string, method: string, ...args: unknown[]) => unknown`。

---

## 7. 分级隔离执行器（`'in-process' | 'worker' | 'process'`）运行时契约

### 7.1 执行模式选择与配置结构

- **模式解析优先级**：
  `loadOptions.executionMode ?? moduleOptions.execution?.byKind?.[pluginInfo.kind] ?? moduleOptions.execution?.defaultMode ?? 'in-process'`。
- **公开配置与异常契约**：
  - 导出类型 `PluginExecutionMode = 'in-process' | 'worker' | 'process'`、`PluginWorkerLimits`、`PluginProcessSandboxOptions`、`PluginExecutionPolicy`、`PluginCrashEvent`。
  - 导出错误码常量：
    - `PLUGIN_SYNC_CALL_UNSUPPORTED = 'PLUGIN_SYNC_CALL_UNSUPPORTED'`
    - `PLUGIN_ISOLATION_UNSUPPORTED_CAPABILITY = 'PLUGIN_ISOLATION_UNSUPPORTED_CAPABILITY'`
    - `PLUGIN_HOST_CRASHED = 'PLUGIN_HOST_CRASHED'`
  - 导出异常类 `PluginExecutionError extends Error`（含只读属性 `code`、`pluginName`、`executionMode`）。
  - `PluginModuleOptions` 支持 `execution?: PluginExecutionPolicy` 与 `onPluginCrash?: (event: PluginCrashEvent) => void`；`PluginLoadOptions` 支持单次覆盖 `executionMode?`、`workerLimits?`、`processSandbox?`。

### 7.2 跨边界异步 RPC 与能力边界

当插件以 `'worker'` 或 `'process'` 模式运行时，主进程与隔离宿主通过双向消息协议协同：

1. **方法派发边界**：
   - 对隔离插件调用**同步** `plugins.callPlugin(name, ...)`（或在隔离插件内部调用同步 `runtime.plugin.callPlugin(...)`）立即同步抛出 `PluginExecutionError`（`code: 'PLUGIN_SYNC_CALL_UNSUPPORTED'`）；
   - 调用异步 `callPluginAsync(name, method, ...args)` 与 `message.request` / `message.broadcast` 时，参数与返回值通过结构化序列化跨边界透明传输，远端抛出的异常还原错误消息、`name` 与 `code`。
2. **宿主门面双向代理**：
   - 隔离侧调用 `message.registerRequest` / `registerBroadcast` 时，在隔离侧登记本地回调并在主进程真实门面上安装 RPC 转发器（完整纳入主进程 4.1 节归属校验、4.3 节贡献点门控、5.2 节共享资源台账与 5.3 节三态围栏）；`panel.*`、`menu.*`、`application.request`、`credentials.*`、`host.notifications.*` 均通过异步 RPC 委托主进程门面执行。
   - 主进程向活跃隔离宿主同步只读插件元数据镜像，使隔离侧调用同步 `runtime.plugin.getInfo`、`listLoaded`、`listRegistered` 保持即时同步返回。
   - 在 `'application'` 作用域的隔离模式下调用 `runtime.service.register` / `unregister` / `get`（内存对象引用注册表）同步抛出 `PluginExecutionError`（`code: 'PLUGIN_ISOLATION_UNSUPPORTED_CAPABILITY'`）。

### 7.3 超时物理强杀、卸载销毁与意外崩溃收敛

1. **超时物理强杀（Hard Kill on Timeout）**：
   - 隔离插件在 `'import'`、`'load'`、`'attach'`、`'unload'` 或隔离侧 `'dispose'` 任一步骤超过 `timeoutMs`（含同步 `while (true) {}` 死循环）时，主进程立即物理终结隔离载体（`'worker'` 执行 `await worker.terminate()`，`'process'` 发送 `SIGKILL`），随后照常完成主进程侧台账逆序回收与凭据排空，并抛出 `PluginLifecycleTimeoutError`。
2. **正常卸载零缓存残留**：
   - 隔离插件完成 `unload()` 清理阶段后，主进程主动销毁对应 Worker 或子进程，彻底释放其 V8 Isolate 与全部 ESM Module Map 缓存。
3. **运行期意外崩溃自动消账（Unexpected Crash Convergence）**：
   - 若处于 `Running` 状态的隔离载体非预期退出（如未捕获异常、`process.exit()`、OOM 信号终止）：
     - 立即以 `PluginExecutionError`（`code: 'PLUGIN_HOST_CRASHED'`）拒绝该载体上所有未决的在途 RPC 请求；
     - 在该插件串行队列内自动将其切入 `Unloading`，封禁主进程代理门面（`'revoked'`），排空凭据租约，按 LIFO 逆序回收主进程台账中该插件注册的全部宿主资源，对称通知已连接对端 `peer.detach` 并清扫代管残余项，从 `nameMap` 移除后安全归位 `PluginStatus.Idle`；
     - 捕获安全地调用 `onPluginCrash?.({ pluginName, pluginPath, executionMode, exitCode, signal, error })` 上报宿主（不自动循环重启；若已绑定 `activationContext`，后续请求命中时可自然按需重新唤醒）。
