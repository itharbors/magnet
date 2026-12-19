# 架构审视、竞品对标与演进路线图

- **文档性质**：规划与演进参考（Informative Roadmap）
- **注意**：本文档记录已知局限与未来演进方向，**不代表当前版本已生效的契约**。某项规划正式落地时，必须先新增 [`ADR`](./adr/README.md) 并更新 [`specs/`](./specs/)。

---

## 1. 行业参照与竞品坐标

Magnet 处于“桌面/Web 双栖工作台插件系统”与“轻量嵌入式 Node.js 插件内核”的交汇点。核心对标体系如下：

| 参照系统                                        | 核心长处                                                                                     | 相对 Magnet 的取舍差异                                                                             |
| :---------------------------------------------- | :------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------- |
| **VS Code Extension Host / Eclipse Theia**      | 独立子进程/Web Worker 故障与性能隔离；`activationEvents` 按需唤醒；`Disposable` 自动资源回收 | 架构沉重且与自身 IDE 框架深度耦合，难以作为单包微内核嵌入任意 Node.js 应用                         |
| **Cocos Creator 扩展机制**                      | 基于 `contributions`（面板/菜单/消息路由）驱动编辑器扩展，与 `"ce-editor"` 契约同源          | 传统模型耦合单机宿主全局状态；Magnet 已将其解耦为支持 `application`/`session` 双作用域的独立运行时 |
| **Backstage (`@backstage/backend-plugin-api`)** | 原生 ESM 声明式定义、强类型 `ServiceRef` / `ExtensionPoint` 依赖注入                         | 偏重企业门户后端底座，不包含桌面/浏览器双栖面板与菜单契约                                          |
| **Fastify (`avvio`)**                           | 成熟的异步插件依赖有向无环图（DAG）、上下文封装与加载/关闭超时熔断（`pluginTimeout`）        | 专注服务端实例装配，无持久隔离存储、凭据租约与插件目录边界校验                                     |
| **Raycast / Extism (Wasm)**                     | Worker / QuickJS / Wasm 级强沙箱隔离，默认零宿主文件系统与网络权限                           | 跨边界序列化成本较高，插件生态需适配受限运行时 API                                                 |

---

## 2. 当前基线（`v0.x`）核心优势与已知局限

### 2.1 已确立的核心优势

1. **高规格存储安全**：`paths.ts` 通过 SHA-256 所有者哈希、目录 FD 锚定与 `(dev, ino)` 交叉比对防御符号链接逃逸和 TOCTOU 替换攻击，安全水准显著高于常规开源插件加载器。
2. **原生双作用域（`application` / `session`）**：从类型与运行时门面阻断应用级插件越权触碰前端面板路由或会话级凭据。
3. **可排空吊销的凭据租约**：卸载前自动截断新请求并排空在途异步凭据操作。
4. **极简体积与窄子路径导出**：仅依赖 `semver`，且 `@itharbors/magnet/manifest` 支持零 I/O 独立复用。

### 2.2 已闭环的 `1.0.0` 前核心演进里程碑（Completed Milestones）

1. **卸载阶段宿主注册资源自动回收（Scoped Disposables）** _([ADR-0003](./adr/0003-scoped-disposables-and-runtime-fencing.md) 已设计并落地)_：
   - 引入门面宿主资源自动追踪、`runtime.onDispose(cleanup)` 统一 LIFO 逆序回收、受托代管双重归属清扫以及三态运行时门面吊销围栏（`PLUGIN_RUNTIME_REVOKED`）。
2. **生命周期状态机闭环、并发队列与超时熔断** _([ADR-0002](./adr/0002-lifecycle-concurrency-timeout-and-fault-isolation.md) 已设计并落地)_：
   - 修复 `await definition.lifecycle.load(...)` 完成前提前暴露 `Running` 状态的窗口，引入按插件名串行队列 + Singleflight、分阶段超时熔断与对端 `attach`/`detach` 故障隔离。
3. **原生 ESM 免锁并发协议与宿主去品牌可配置化** _([ADR-0004](./adr/0004-esm-plugin-protocol-host-config-and-typed-contracts.md) 已设计并落地)_：
   - 引入 `"magnet"` 免锁并发 ESM `export default` 快路径与 `"ce-editor"` 桥接兼容双轨分流；支持宿主自定义 `manifestKeys` 与 `delegateOwners`；提供 `@itharbors/magnet/plugin` 强类型子路径与 `@itharbors/magnet/schema.json`。
4. **插件依赖有向无环图（DAG）与贡献点一致性约束** _([ADR-0005](./adr/0005-plugin-dependency-dag-and-contribution-consistency.md) 已设计并落地)_：
   - 引入 `pluginDependencies` SemVer 范围校验、前置无环检查、自底向上拓扑分层加载（`load` / `loadAll`）、逆拓扑安全卸载（`unload` / `unloadAll`）以及 `'strict'` 静态贡献点门控。
5. **基于静态清单索引的按需懒加载** _([ADR-0006](./adr/0006-lazy-activation-and-static-routing-index.md) 已设计并落地)_：
   - 引入 `activationEvents`、`setActivationContext`、`activateStartup` / `activateFor*`、`callPluginAsync`、门面透明按需唤醒与 `AsyncLocalStorage` 循环唤醒死锁检测。
6. **三档分级隔离执行器与最小权限沙箱** _([ADR-0007](./adr/0007-pluggable-isolated-execution-runners.md) 已设计并落地)_：
   - 引入 `'in-process' | 'worker' | 'process'` 三档分级隔离执行器、Node `--permission` 最小权限文件沙箱、死循环超时物理强杀、卸载销毁 Isolate 零模块缓存驻留与崩溃自动消账归位。

---

## 3. 后续潜在演进方向（Post-`1.0` Horizons）

以下方向暂不纳入当前基线，视宿主应用实际生态规模在 `1.0.0` 之后按需评估立项：

- **可观测性与诊断遥测钩子（Observability Hooks）**：暴露结构化的插件加载耗时、单步生命周期耗时、RPC 延迟与内存快照采集回调，便于宿主工作台提供“扩展性能监控面板”。
- **插件制品签名与完整性校验钩子（Provenance Verification）**：利用 `PluginSourceIdentity.artifactSha256` 在注册或加载前接入宿主自定义签名校验器。
- **WebAssembly / QuickJS 跨平台纯内存沙箱执行器**：面向无 Node 子进程环境的纯嵌入式或边缘运行时，扩展第四档轻量语言级沙箱 Runner。
