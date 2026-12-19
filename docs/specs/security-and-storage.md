# 安全信任模型、存储隔离与凭据门面规范

- **文档性质**：现行规范（Normative Specification）
- **关联决策**：[ADR-0007](../adr/0007-pluggable-isolated-execution-runners.md)
- **对应实现**：`src/paths.ts`、`src/credentials.ts`、`src/isolated-host.ts`、`src/index.ts`

本文档规定 Magnet 的分级运行时安全信任模型、`'worker'` / `'process'` 隔离执行器沙箱边界、抗符号链接与抗竞态替换（TOCTOU）的存储目录隔离算法，以及能力门控的可吊销凭据保险箱契约。

---

## 1. 分级运行时信任模型与隔离边界

Magnet 提供三档分级执行器（`PluginExecutionMode = 'in-process' | 'worker' | 'process'`），宿主可根据插件可信度（如 `kind: 'builtin' | 'external'`）按需配置：

| 执行模式               | 隔离粒度                         | 同步死循环强杀                   | ESM 重载缓存释放                | 文件系统 / 环境变量 / 子进程沙箱                                                                   | 适用场景                                                       |
| :--------------------- | :------------------------------- | :------------------------------- | :------------------------------ | :------------------------------------------------------------------------------------------------- | :------------------------------------------------------------- |
| `'in-process'`（默认） | 无（共享主进程 V8）              | 不支持                           | 不释放（常驻主进程 Module Map） | 无（共享主进程权限）                                                                               | 完全受信任的核心内置插件（需零序列化开销或内存引用 `service`） |
| `'worker'`             | 独立 `worker_threads` V8 Isolate | **支持**（`worker.terminate()`） | **100% 释放**                   | 清洗 `env` + V8 堆内存上限（`workerLimits`）；共享主进程 OS 文件权限                               | 半信任业务插件、高频热重载/多会话动态生命周期插件              |
| `'process'`            | 独立 `child_process` 子进程      | **支持**（`SIGKILL`）            | **100% 释放**                   | **强沙箱**：清洗 `env` + Node `--permission` 最小文件读写白名单 + 默认禁网/禁派生子进程/禁原生扩展 | 外部不可信第三方插件                                           |

### 1.1 全模式通用防护

- **包目录逃逸与未编译源码注入**：强制校验 `main` 与面板 `entry` 位于包目录内部且指向 `dist` 构建产物。
- **插件间跨目录越权覆盖与路径穿越**：即使插件名称包含特殊字符序列，也无法通过 `runtime.paths` 计算出越界目录。
- **文件系统符号链接（Symlink）重定向与目录替换竞态（TOCTOU）**：防止软链或并发替换将插件存储目录重定向到 `applicationData` 之外。
- **主进程锚定的所有者与凭据门控**：即便在 `'worker'` 或 `'process'` 模式下，所有 RPC 回传的宿主操作仍在受信任的主进程门面上执行 `resolveOwner`、`contributionPolicy`、三态围栏与凭据租约核验，隔离端无法通过伪造 RPC 消息越权。

### 1.2 `'process'` 模式的最小权限沙箱规范（Node Permission Model）

当插件以 `executionMode === 'process'` 启动时，主进程派生独立 Node.js 子进程并强制施加以下安全约束：

1. **环境变量最小化清洗**：默认**不继承**主进程 `process.env`（防止泄露宿主 API 密钥或数据库凭据），仅注入最小运行基础变量（如 `NODE_ENV`、`TZ`、`LANG`、Windows 必需系统路径变量，以及将 `TMPDIR`/`TEMP`/`TMP` 指向该插件专属的 `runtimePaths.temp`），外加宿主显式在 `processSandbox.env` 中白名单声明的变量。
2. **Node.js Permission Model 白名单（默认 `usePermissionModel !== false`）**：
   - 自动适配当前 Node 版本支持的权限启动标志（`--permission` 或兼容回退 `--experimental-permission`），所有白名单路径均先解析 `realpath`（兼容 macOS `/var` -> `/private/var` 等系统软链）：
     - **只读白名单（`--allow-fs-read`）**：Magnet 运行时 `dist` 目录、目标插件根目录 `realpath(pluginRoot)`、插件专属 `data`/`cache`/`temp` 与已存在的 `legacyData` 目录、Node 运行时安装目录及宿主显式指定的 `additionalReadPaths`。
     - **可写白名单（`--allow-fs-write`）**：**严格仅限**该插件专属的 `runtimePaths.data`、`runtimePaths.cache`、`runtimePaths.temp` 真实路径及宿主显式指定的 `additionalWritePaths`（插件代码包目录只读不可写，兄弟插件的数据目录既不可读也不可写）。
   - **高危能力默认封禁**：不授予 `--allow-child-process`、`--allow-worker`、`--allow-addons`、`--allow-wasi`，阻止插件在子进程内派生外部命令、加载恶意原生 `.node` 模块或逃逸进程边界。

### 1.3 宿主安全责任边界

- 在默认 `'in-process'` 模式下加载插件等同于授予宿主进程完整代码执行权；宿主在加载外部未受完全信任的插件时，**必须**通过 `PluginModuleOptions.execution`（如 `{ byKind: { external: 'process' } }`）或 `load(..., { executionMode: 'process' })` 启用进程隔离（并在面向公网多租户高对抗场景下配合容器/OS 级网络与 CPU 配额隔离）。

---

## 2. 存储路径隔离规范（`createPluginPaths`）

`createPluginPaths(options, fileSystem?)` 为指定插件所有者分配并返回深度冻结的 `PluginPaths`（包含 `data`、`cache`、`temp` 与只读核验过的 `legacyData`）。

### 2.1 根目录层级不变量

调用方传入的 `roots: PluginPathRoots`（`applicationData`、`data`、`cache`、`temp`）必须满足：

1. 全部为不包含空字节（`\0`）的绝对路径。
2. `roots.data`、`roots.cache`、`roots.temp` 归一化后必须全部是 `roots.applicationData` 的**严格子孙目录**（不能等于 `applicationData` 本身，也不能逃逸到其外部）。
3. `applicationData` 本身在磁盘上必须已存在、为真实目录且**不是符号链接**。

### 2.2 所有者哈希编码（`encodeOwner`）

为彻底消除作用域斜杠（`@scope/pkg`）、大小写折叠文件系统冲突及路径穿越风险，插件专属子目录名不直接使用原始包名，而是采用 UTF-8 字符串的 **SHA-256 十六进制摘要**（64 位小写 hex）：

```text
<roots.data>/<sha256(owner)>
<roots.cache>/<sha256(owner)>
<roots.temp>/<sha256(owner)>
```

`owner` 为空字符串或包含 `\0` 时直接拒绝。

### 2.3 历史遗留数据目录核验（`legacyDataDirectories`）

用于兼容旧版本应用在 `applicationData` 根下直接按短名称存放的历史目录：

1. 数组内严禁包含重复项。
2. 每项必须是不含 `/`、`\`、`\0` 的单层纯目录名（严禁 `.`、`..` 或绝对路径）。
3. `createPluginPaths` **不会自动创建**不存在的历史目录；但若某个历史目录在磁盘上已存在，则必须通过与常规存储目录同等级别的非符号链接、真实路径归属（`isWithin(applicationRealPath, realPath)`）与句柄稳定性核验。

### 2.4 目录句柄级防 TOCTOU 创建算法

由于 Node.js 标准库未暴露 POSIX `mkdirat`，`ensurePrivateDirectoryChain` 与 `observeStableDirectory` 采用“父目录句柄锚定 + 多通道身份交叉比对”策略逐级创建并核验目录链：

1. **禁止跟随符号链接打开句柄**：调用 `lstat` 确认非符号链接目录后，以 `O_RDONLY | O_DIRECTORY | O_NOFOLLOW` 标志打开目录文件描述符（FD）。
2. **跨平台身份一致性校验**：
   - 在 Unix/macOS 上，同时核验路径 `lstat` 与已打开句柄 `fstat` 的 `(dev, ino)` 完全一致，确保 `lstat` 到 `open` 之间未被调包。
   - 在 Windows 上（Node.js 路径 `lstat` 与目录句柄 `fstat` 返回不同的内部设备/文件标识），分别对路径观察通道（操作前后两次 `lstat`）与句柄观察通道（操作前后两次 `handle.stat`）执行时间轴前后一致性比对。
3. **真实路径边界锁定**：对目标执行 `realpath` 并校验结果仍位于 `applicationData` 的 `realpath` 边界之内。
4. **父句柄驻留下的创建与 `0o700` 权限收敛**：
   - 创建缺失子目录前保持父目录句柄处于打开状态，以 `mode: 0o700` 调用 `mkdir`（若多个插件并发初始化共享中间目录如 `plugins/data` 触发 `EEXIST`，允许容忍该竞争并交由后续 `observeStableDirectory` 严格验证目标必须为非符号链接真实目录），并在创建后再次校验父目录句柄与路径身份未发生替换。
   - 在非 Windows 平台上，通过已打开的子目录句柄直接执行 `fchmod(0o700)` 收敛既有目录权限，并再次比对 `fchmod` 前后的句柄 `(dev, ino)`。
5. **统一默认拒绝错误契约（Fail-Closed & Never Path-Clean）**：
   - 上述任意一步检测到符号链接、非目录文件、权限异常、`ENOENT` 竞态消失或 `(dev, ino)` 变化，**严禁按路径执行删除清理**（防止攻击者利用回滚清理误删外部目标），统一关闭已打开句柄并抛出 `PluginStorageUnavailableError`（`error.code === 'PLUGIN_STORAGE_UNAVAILABLE'`）。

---

## 3. 凭据门面与排空吊销规范（`PluginCredentialVault`）

### 3.1 注入前置条件

仅当同时满足以下三个条件时，`PluginRuntime` 中才会存在 `credentials` 属性：

1. 加载作用域为 `scope === 'session'`；
2. 插件清单已显式声明 `capabilities: ['credentials']`；
3. 宿主在 `PluginLoadOptions` 中实际传入了 `credentials` 实例。

### 3.2 租约激活与吊销排空语义（`createRevocableCredentialVault`）

Magnet 为每次会话插件加载创建独立的凭据租约包装器：

- **活跃态（`active === true`）**：每次调用 `capability`、`available`、`list`、`get`、`put`、`delete` 时，对应的异步 Promise 会被登记到在途操作集合 `operations` 中，完成后自动移出。
- **吊销与排空（`revokeAndDrain()`）**：在插件 `unload()` 开始时（或 `load()` 早期异常回滚时）第一时间触发：
  1. 立即将 `active` 置为 `false`（幂等复用同一个 `drainPromise`）。
  2. 此后发起的新调用不再触达底层宿主凭据库：
     - `available()` 直接返回 `false`；
     - `capability()` 降级返回 `{ mode: 'local', status: 'unavailable', reason: 'CREDENTIALS_UNAVAILABLE' }`；
     - `list()`、`get()`、`put()`、`delete()` 立即返回被拒绝的 Promise，错误对象携带稳定错误码 `code: 'CREDENTIAL_OPERATION_FAILED'`。
  3. 循环执行 `await Promise.allSettled([...operations])`，直到吊销前已发起的所有在途凭据操作（含链式触发的并发操作）彻底结束，随后才允许 `unload()` 进入下一阶段。
