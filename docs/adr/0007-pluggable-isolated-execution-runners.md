# ADR-0007: 三档分级隔离执行器（`in-process` / `worker` / `process`）、最小权限沙箱与崩溃自动消账

- **状态**：Accepted
- **日期**：2026-12-19
- **关联规范**：[`docs/architecture.md`](../architecture.md)、[`docs/specs/security-and-storage.md`](../specs/security-and-storage.md)、[`docs/specs/lifecycle-and-runtime.md`](../specs/lifecycle-and-runtime.md)

## 背景与问题（Context）

此前 Magnet 仅提供同进程执行（`in-process`）一种加载方式，在高频重载服务与开放第三方插件生态下存在三项根本限制：

1. **同步死循环与故障传染**：同进程内的插件若进入 `while (true) {}` 同步死循环或触发 OOM / `process.exit()`，单线程 `setTimeout` 超时无法打断事件循环，会导致整个宿主进程挂死或崩溃。
2. **动态 ESM 重载模块缓存永久驻留**：Node.js 原生 ESM Module Map 不会垃圾回收带 `?t=<timestamp>-<nonce>` 的历史模块条目，在多会话反复卸载/重载场景下会产生持续内存增长。
3. **缺少运行时文件系统与环境变量最小权限隔离**：即便 `paths.ts` 为插件分配了安全的私有目录，同进程插件仍可直接 `import fs from 'node:fs'` 读写宿主任意路径或读取 `process.env` 中的敏感密钥；而 Node.js 22+ 的内置 Permission Model（`--permission`）仅能在独立子进程（`child_process`）级别独立开启最小文件系统白名单。

## 备选方案（Considered Options）

1. **执行器档位架构**：
   - _方案 1A（采纳）_：抽象统一的内部 Runner 接口，内置三档执行模式：
     - `'in-process'`：同进程零序列化开销，面向受信任核心内置插件；
     - `'worker'`：基于 `node:worker_threads` 独立 V8 Isolate，支持堆内存上限（`resourceLimits`）、超时物理强杀（`worker.terminate()`）与卸载后 100% 释放 ESM 模块缓存；
     - `'process'`：基于 `node:child_process` 独立子进程 + 环境变量清洗 + Node.js Permission Model（`--permission` / `--allow-fs-read` / `--allow-fs-write`），封禁未授权文件读写、子进程派生、Worker 派生与原生 `.node` 扩展。
   - _方案 1B_：仅提供 `'worker'` 或仅提供 `'process'`（前者无法启用独立 `--permission` 文件白名单，后者对受信任但需热重载释放内存的插件开销偏重）。
2. **默认策略与跨边界同步调用处理**：
   - _方案 2A（采纳）_：默认维持 `'in-process'` 保证 100% 向后兼容；支持在 `PluginModuleOptions.execution` 中按 `PluginKind`（`builtin` / `external`）配置默认档位或在单次 `load` 覆盖 `executionMode`。跨隔离边界坚持纯异步 RPC 契约：对隔离插件调用同步 `callPlugin` 明确抛出 `PLUGIN_SYNC_CALL_UNSUPPORTED`（统一使用 `callPluginAsync` 与 `message.*`），并在隔离侧禁止注册不可序列化的内存对象引用 `service`（抛 `PLUGIN_ISOLATION_UNSUPPORTED_CAPABILITY`）。
   - _方案 2B_：借助 `SharedArrayBuffer` + `Atomics.wait` 模拟同步跨线程调用（易引发主线程与 Worker 双向 RPC 互锁死锁，且无法支持 `'process'` 子进程模式）。
3. **超时强杀与意外崩溃恢复**：
   - _方案 3A（采纳）_：生命周期步骤超时立即物理强杀 Worker / `SIGKILL` 子进程；运行期意外退出时拒绝在途 RPC（`PLUGIN_HOST_CRASHED`），在主进程自动回收其全部宿主注册台账、对称通知 `peer.detach`、安全归位至 `Idle` 并触发 `onPluginCrash`（不盲目自动无限重启，若宿主绑定了按需激活上下文，后续请求命中时可自然按需重新唤醒）。
   - _方案 3B_：崩溃后在后台无条件自动循环重启（遇到启动即崩溃的缺陷插件易引发进程风暴）。

## 决策结论（Decision）

采纳 **1A + 2A + 3A** 组合方案：

1. **三档执行器与统一隔离宿主引导（`isolated-host`）**：通过共享双向消息帧协议驱动 `'worker'` 与 `'process'` 隔离宿主；所有权限校验（`resolveOwner`、`contributionPolicy`、凭据租约门控与三态围栏）始终锚定在受信任的主进程门面执行。
2. **`'process'` 最小权限沙箱**：默认清洗环境变量，自适应启用 Node Permission Model，将只读权限限制在插件包 `realpath`、Magnet 运行时产物目录及运行必需目录，将可写权限严格限制在该插件专属的 `data` / `cache` / `temp` 真实路径内。
3. **硬超时终结与崩溃消账闭环**：导出 `PLUGIN_SYNC_CALL_UNSUPPORTED`、`PLUGIN_ISOLATION_UNSUPPORTED_CAPABILITY`、`PLUGIN_HOST_CRASHED` 与 `PluginExecutionError`，以及 `onPluginCrash` 事件钩子，确保任何隔离插件卡死或崩溃后主进程零悬挂资源、零脏状态。

## 影响与后果（Consequences）

- **正面收益**：Magnet 从纯进程内加载器升级为具备分级安全隔离与故障自愈能力的生产级微内核运行时；彻底解决死循环强杀、不可信插件文件越权与 ESM 热重载内存驻留三大核心难题。
- **代价与约束**：运行于 `'worker'` 或 `'process'` 模式的插件方法入参与返回值须为可序列化数据（JSON / 结构化克隆兼容），且宿主或对端插件必须通过异步 `callPluginAsync` 或 `message.request` 与其通信。
