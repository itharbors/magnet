# ADR-0005: 插件依赖有向无环图（DAG）、拓扑级联编排与清单贡献点一致性约束

- **状态**：Accepted
- **日期**：2026-12-19
- **关联规范**：[`docs/specs/manifest-contract.md`](../specs/manifest-contract.md)、[`docs/specs/lifecycle-and-runtime.md`](../specs/lifecycle-and-runtime.md)

## 背景与问题（Context）

随着 Magnet 支持多插件协同构建复杂工作台应用，原有的扁平单插件生命周期模型暴露出两项核心短板：

1. **缺乏插件间依赖约束与拓扑顺序保证**：此前插件无法声明自身依赖哪些前置插件及对应的 SemVer 版本范围；宿主只能手工维护 `load()` / `unload()` 调用顺序。一旦底层基础服务插件尚未加载或被提前卸载，上层业务插件就会在运行期崩溃；若插件间存在隐式循环依赖也无法在启动前静态拦截。
2. **静态清单 `contribute` 与运行时实际注册脱节**：插件在 `package.json` 中声明 `contribute.message` 与 `contribute.panel`，但运行时门面此前不校验 `message.register*` 与 `panel.register` 是否在静态清单声明范围内。若允许插件在运行时私自注册未声明的路由或面板，静态清单将丧失作为路由发现索引（及后续按需懒加载唤醒表）的可信度。

## 备选方案（Considered Options）

1. **依赖声明字段位置**：
   - _方案 1A（采纳）_：在清单契约对象（`"magnet"` / `"ce-editor"`）内部新增可选字段 `pluginDependencies: Record<string, string>`（值为标准 SemVer Range），与 npm 构建期 `dependencies` / `peerDependencies` 物理隔离。
   - _方案 1B_：复用 `package.json` 顶层 `peerDependencies`（会与 React/Vue 等普通库依赖混淆，无法区分哪些是 Magnet 运行时插件）。
2. **单插件与批量拓扑编排策略**：
   - _方案 2A（采纳）_：`load()` 自动递归解析并按拓扑分层级联加载已注册依赖项，同时提供批量 `loadAll()` 与逆拓扑序 `unloadAll()`；`unload()` 默认保护仍被活跃运行插件依赖的底座（抛 `PLUGIN_DEPENDENCY_ERROR`），支持显式传 `{ cascade: true }` 按逆拓扑序级联卸载上层依赖方。
   - _方案 2B_：单插件 `load()` 不自动级联，仅在依赖已运行时放行（增加宿主手工编排负担，也不利于后续按需懒加载自动唤醒依赖链）。
3. **贡献点静态一致性策略（`contributionPolicy`）**：
   - _方案 3A（采纳）_：按定义轨道默认分流并支持宿主覆盖——现代 `"magnet"` 插件（`definitionFormat === 'esm'`）默认 `'strict'`，强制要求运行时注册的 `message.request`、`message.broadcast` 与 `panel` 均已在目标归属插件的静态清单 `contribute` 中声明（违例同步抛出 `PLUGIN_UNDECLARED_CONTRIBUTION`）；历史 `"ce-editor"` 插件默认 `'permissive'` 保持平滑兼容；宿主可通过 `PluginModuleOptions.contributionPolicy` 或 `PluginLoadOptions.contributionPolicy` 显式覆盖。
   - _方案 3B_：全局默认 `'permissive'` 或全局强制 `'strict'`（前者无法保证现代插件静态索引可信，后者会破坏存量兼容测试与历史插件）。

## 决策结论（Decision）

采纳 **1A + 2A + 3A** 组合方案：

1. **清单依赖契约**：在清单对象与 JSON Schema 中新增 `pluginDependencies`，静态拒绝自依赖、非法包名与无效/空白 SemVer Range。
2. **前置无环核验与分层拓扑执行**：导出 `PLUGIN_DEPENDENCY_ERROR` 与 `PluginDependencyError`（细分 `'MISSING_DEPENDENCY' | 'VERSION_MISMATCH' | 'DEPENDENCY_CYCLE' | 'DEPENDENTS_ACTIVE' | 'AMBIGUOUS_DEPENDENCY_REGISTRATION'` 五类原因）。在触发任何加载副作用前先完成整张依赖子图的完整性、版本匹配与无环校验；加载按拓扑序自底向上分层并发执行，卸载（`unloadAll` 或 `unload(..., { cascade: true })`）按逆拓扑序自顶向下分层执行，确保上层插件在 `unload()` 析构期间其底层依赖仍处于 `Running` 可用态。
3. **贡献点静态一致性门控**：导出 `PLUGIN_UNDECLARED_CONTRIBUTION` 与 `PluginUndeclaredContributionError`；在 `'strict'` 策略下按目标归属插件（`targetOwner`）的静态 `contribute` 拦截未声明的消息路由、未声明方法名与未声明面板（兼容 `<shortName>` 与 `<targetOwner>.<shortName>` 两种面板标识形式）。

## 影响与后果（Consequences）

- **正面收益**：消除手工编排插件启动/停机顺序的心智负担与底座悬空故障；同层无依赖的现代 ESM 插件天然并发加载；现代 `"magnet"` 插件的静态清单成为 100% 可信的完整能力索引，为下一阶段按需懒加载（Lazy Activation）铺平道路。
- **代价与约束**：现代 `"magnet"` 插件在运行时调用 `message.register*` 或 `panel.register` 时必须在 `package.json` 的 `magnet.contribute` 中事先声明对应路由或面板（如需动态任意路由，宿主或单次加载需显式设置 `contributionPolicy: 'permissive'`）。
