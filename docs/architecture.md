# 系统架构总览

本文档定义 `@itharbors/magnet` 的系统定位、核心设计原则、明确的非目标（Non-Goals）、模块依赖拓扑以及双作用域运行模型。

---

## 1. 系统定位

Magnet 是面向 Harbors 兼容 Node.js 应用的**宿主无关（Host-Agnostic）插件运行时**。它位于“宿主应用程序（Desktop / Web Server）”与“ESM 插件 npm 包”之间，负责将不可信格式的包输入转化为受约束、强类型、可吊销权限的运行时实例。

```mermaid
flowchart TB
  Host["宿主应用 (Application / Session Host)"]
  PM["PluginModule (注册 / 加载 / 状态机 / 方法派发)"]
  Manifest["Manifest 解析器 (parsePluginPackageManifest)"]
  Paths["存储隔离层 (createPluginPaths)"]
  Creds["可吊销凭据门面 (Revocable Credential Vault)"]
  EsmTrack["现代免锁轨道 (ESM export default definePlugin)"]
  Bridge["兼容桥接轨道 (withPluginDefinitionLock + globalThis.editor)"]
  PluginPkg["插件 ESM 包 (package.json + dist/*)"]

  Host -->|"实现宿主契约 & 配置品牌策略"| PM
  PM -->|"注册期静态校验"| Manifest
  PM -->|"加载期分配私有目录"| Paths
  PM -->|"按能力声明注入 & 卸载排空"| Creds
  PM -->|"magnet 现代清单 (并发无锁)"| EsmTrack
  PM -->|"ce-editor 兼容清单 (互斥桥接)"| Bridge
  EsmTrack -->|"直接读取 default 导出"| PluginPkg
  Bridge -->|"挂载临时桥接并动态 import"| PluginPkg
  Manifest -->|"校验 magnet / ce-editor 契约"| PluginPkg
```

---

## 2. 核心设计原则

1. **宿主无关（Host-Agnostic）**：Magnet 生产代码严禁依赖具体应用服务端（如 Harbors Server 内部模块）、特定网络传输层（HTTP / WebSocket / Electron IPC）或特定前端框架。所有宿主能力均通过 `PluginRuntimeHost` 与 `ApplicationPluginRuntimeHost` 接口由外部注入。
2. **先静态校验，后动态执行（Static-Before-Dynamic）**：在 `register()` 阶段完成对 `package.json`、`"ce-editor"` 清单以及 `dist` 产物文件边界的静态核验；任何不满足契约的插件包在执行第一行 JavaScript 代码之前即被拒绝。
3. **默认安全拒绝（Fail-Closed）**：存储路径校验、能力门控、所有者身份校验和定义桥接安装一旦检测到越界、符号链接替换或不可配置属性，立即中止操作并回滚，绝不回退到不安全的宽松路径。
4. **显式作用域分离（Application vs Session）**：从类型契约与运行时代理两个层面区分全局应用级插件（`application`）与用户会话级插件（`session`），阻止应用级插件越权注册面向浏览器面板的消息路由或读取会话级凭据。
5. **极小依赖与窄导出面（Minimal Surface）**：仅保留唯一的运行时依赖 `semver`，并通过子路径导出 `@itharbors/magnet/manifest` 提供无 Node 文件系统依赖的纯清单校验入口。

---

## 3. 非目标（Non-Goals）

为保持职责聚焦，以下内容**不属于**当前架构基线的内置职责：

- **不提供语言级内存沙箱（`'in-process'` 模式下）**：在默认 `'in-process'` 模式下，Magnet 在当前宿主进程直接 `import()` 插件入口，不拦截对 Node.js 内置模块的导入；当宿主需要隔离不可信插件或彻底释放热重载模块缓存时，必须显式启用内置的 `'worker'` 或 `'process'` 隔离执行器（详见 [`specs/security-and-storage.md`](./specs/security-and-storage.md)）。
- **不内置插件下载与包管理器**：Magnet 只接收本地文件系统中已解压就绪的插件目录路径，不负责从 npm 或插件市场拉取、验签或安装制品。
- **不内置具体 UI 渲染或跨进程消息总线实现**：面板渲染、菜单状态树以及 `server`/`browser` 之间的消息传输均由宿主实现对应的 Host 接口提供，Magnet 负责在插件与宿主之间执行所有者校验、路由约束与生命周期编排。

---

## 4. 源码模块拓扑与公开导出面

### 4.1 内部模块职责划分

| 模块文件               | 核心职责                                                                         | 关键依赖                                                   |
| :--------------------- | :------------------------------------------------------------------------------- | :--------------------------------------------------------- |
| `src/manifest.ts`      | 纯函数解析与深度冻结插件清单契约（`parsePluginPackageManifest`），不访问文件系统 | `semver`                                                   |
| `src/paths.ts`         | 基于 SHA-256 所有者哈希与目录 FD 校验创建隔离存储路径（`createPluginPaths`）     | `node:crypto`, `node:fs/promises`, `node:path`             |
| `src/credentials.ts`   | 定义凭据模式、能力快照与 `PluginCredentialVault` 契约类型                        | 无运行时依赖                                               |
| `src/types.ts`         | 定义插件实体信息、贡献点结构、生命周期钩子与 `PluginStatus` 状态枚举             | 无运行时依赖                                               |
| `src/runtime.ts`       | 定义 `session` 与 `application` 双作用域宿主契约及加载配置类型                   | `credentials.ts`, `paths.ts`, `types.ts`                   |
| `src/plugin.ts`        | 封装单个已注册/已加载插件的状态容器类 `Plugin`                                   | `types.ts`                                                 |
| `src/plugin-api.ts`    | 提供无 I/O 依赖的插件作者侧定义辅助函数（`definePlugin` 等）与强类型推导入口     | `runtime.ts`, `types.ts`                                   |
| `src/load-lock.ts`     | 提供进程内 FIFO Promise 互斥锁 `withPluginDefinitionLock`，串行化历史兼容桥接    | 无外部依赖                                                 |
| `src/isolated-host.ts` | 统一承载 `'worker'`（Worker 线程）与 `'process'`（受限子进程）端的隔离插件引导器 | `node:worker_threads`, `plugin-api.ts`                     |
| `src/index.ts`         | 导出根公共 API，实现 `PluginModule` 编排器、三档执行器调度与宿主安全代理         | 聚合上述模块及 `node:child_process`, `node:worker_threads` |
| `schema/*.json`        | 标准插件 `package.json` JSON Schema 静态校验定义文件                             | 无运行时依赖                                               |

### 4.2 包导出契约（Package Subpaths）

`package.json` 的 `exports` 字段构成公开 API 边界：

- `@itharbors/magnet`（`./dist/index.js`）：导出完整宿主运行时（`PluginModule`、`Plugin`、`PluginStatus`、`createPluginPaths`、插件定义辅助函数、错误常量/异常类、清单解析器及全部 TypeScript 类型契约）。
- `@itharbors/magnet/plugin`（`./dist/plugin-api.js`）：轻量级插件作者入口，无 Node 文件系统依赖，导出 `definePlugin`、`defineSessionPlugin`、`defineApplicationPlugin` 及插件侧类型与可扩展注册表接口（`PluginServiceRegistry`、`PluginMethodRegistry`）。
- `@itharbors/magnet/manifest`（`./dist/manifest.js`）：仅导出 `src/manifest.ts` 中的清单常量、类型与 `parsePluginPackageManifest`，供构建脚本、CLI 或不具备本地存储上下文的服务安全复用。
- `@itharbors/magnet/schema.json`（`./schema/plugin-manifest.schema.json`）：插件清单标准 JSON Schema 文件，供 IDE 与打包检查器对插件 `package.json` 提供自动补全与静态校验。

---

## 5. 双作用域运行模型（Dual-Scope Model）

宿主通过 `PluginModule.load(pluginPath, options)` 中的 `options.scope` 决定插件运行在何种上下文：

| 维度                          | 会话作用域（`scope: 'session'`）                                        | 应用作用域（`scope: 'application'`）                                       |
| :---------------------------- | :---------------------------------------------------------------------- | :------------------------------------------------------------------------- |
| **宿主输入类型**              | `PluginRuntimeHost`                                                     | `ApplicationPluginRuntimeHost`                                             |
| **注入给插件的上下文**        | `PluginRuntime`（深度顶层 `Object.freeze`）                             | `ApplicationPluginRuntime`（深度顶层 `Object.freeze`）                     |
| **会话标识（`sessionId`）**   | 具备 `runtime.sessionId`                                                | 无                                                                         |
| **应用请求桥接**              | 具备 `runtime.application.request(...)`                                 | 无（自身即处于应用层）                                                     |
| **服务注册表（`service`）**   | 无                                                                      | 具备 `register` / `unregister` / `get`（自动绑定 `ownerName`）             |
| **宿主模式与通知能力**        | 由宿主自定义透传字段决定                                                | 具备 `runtime.host.mode`（`'desktop' \| 'web'`）与 `notifications`         |
| **UI 面板能力（`panel`）**    | 具备 `register` / `unregister` / `getInfo` 等                           | 无                                                                         |
| **菜单能力（`menu`）**        | 完整接口（其中 `setDefaults` / `clearDefaults` 仅限 `@itharbors/menu`） | 受限子集（仅 `attach` / `detach` / `getState`）                            |
| **消息路由约束（`message`）** | 支持 `'server'` 与 `'browser'` 路由                                     | **强制限定 `'server'`**，拒绝非 `'server'` 的 `location` 及 `panel.*` 方法 |
| **凭据门面（`credentials`）** | 声明 `'credentials'` 能力且宿主传入凭据实现时注入                       | **不注入**                                                                 |
| **隔离存储路径（`paths`）**   | 具备（`data` / `cache` / `temp` / `legacyData`）                        | 具备（`data` / `cache` / `temp` / `legacyData`）                           |
| **作用域回收（`onDispose`）** | 具备 `runtime.onDispose(cleanup)` + 门面注册项 LIFO 自动兜底回收        | 具备 `runtime.onDispose(cleanup)` + 门面注册项 LIFO 自动兜底回收           |
