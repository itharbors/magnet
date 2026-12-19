# ADR-0004: 原生 ESM 双轨插件定义协议、宿主去品牌可配置化、强类型子路径与 JSON Schema

- **状态**：Accepted
- **日期**：2026-12-19
- **关联规范**：[`docs/architecture.md`](../architecture.md)、[`docs/specs/manifest-contract.md`](../specs/manifest-contract.md)、[`docs/specs/lifecycle-and-runtime.md`](../specs/lifecycle-and-runtime.md)

## 背景与问题（Context）

在 `1.0.0` 定型前，Magnet 的插件作者接口与宿主接入层仍遗留四项源自早期编辑器框架的历史包袱：

1. **`globalThis.editor` 全局串行锁瓶颈**：所有插件在导入阶段均须获取全进程互斥锁 `withPluginDefinitionLock` 并临时篡改 `globalThis.editor`，导致多会话（Multi-Session）与多插件无法真正并发 `import()`，且插件无法使用符合现代 ESM 习惯的 `export default`。
2. **宿主品牌命名硬编码**：清单字段硬编码为 `"ce-editor"`，受托特权所有者硬编码为 `@itharbors/message`、`@itharbors/menu`、`@itharbors/panel`，第三方非 Harbors 宿主应用无法自定义清单命名空间或禁用/替换受托特权插件。
3. **TypeScript 类型擦除与缺少轻量插件侧入口**：`PluginLifecycle.load?(ctx: object)` 与 `runtime.ts` 多处 `any`/`unknown[]` 使插件作者丢失上下文类型提示；跨插件 `service.get` 与 `callPlugin` 缺少编译期契约扩展机制；插件源码若直接依赖根出口还会暴露宿主侧加载器类。
4. **缺少静态 JSON Schema 与重复路径校验**：插件作者编写 `package.json` 时无官方 JSON Schema 补全校验，且 `dist` 产物路径判断分散在 `manifest.ts` 与 `index.ts` 两处。

## 备选方案（Considered Options）

1. **定义协议与免锁迁移路径**：
   - _方案 1A（采纳，双轨分流）_：通过清单键自然分流——使用现代清单键 `"magnet"`（或宿主自定义非 legacy 键）的插件走**免锁并发 ESM `export default` 快路径**（完全不触碰 `globalThis.editor` 与 `withPluginDefinitionLock`）；使用历史清单键 `"ce-editor"` 的插件保留全局锁桥接兼容（同时允许平滑过渡至 `export default`，但严禁同一模块双源同时定义）。
   - _方案 1B_：直接破坏性移除 `globalThis.editor`（会立刻中断存量 Harbors 插件兼容性）。
   - _方案 1C_：统一在全局锁内先读 `default` 再回退 `globalThis.editor`（无法解除现代插件的全局串行锁）。
2. **清单键与受托特权配置默认值**：
   - _方案 2A（采纳）_：默认支持 `manifestKeys = ['magnet', 'ce-editor']`（首选 `"magnet"`，两者并存时报错防歧义）与默认 `@itharbors/*` 受托所有者；同时允许宿主在 `PluginModuleOptions` 与 `parsePluginPackageManifest` 中覆盖 `manifestKeys`、`legacyManifestKeys` 与 `delegateOwners`（传 `null` 可显式禁用某子系统特权委托）。
   - _方案 2B_：默认仅保留 `"magnet"` 且无默认受托所有者（破坏现有宿主零配置兼容性）。
3. **插件作者侧入口与类型推导**：
   - _方案 3A（采纳）_：新增无 Node I/O 依赖的 `@itharbors/magnet/plugin` 子路径（根出口同步重导出），提供 `definePlugin`、`defineSessionPlugin`、`defineApplicationPlugin`；将 `PluginLifecycle<TRuntime>` 泛型化并清理 `runtime.ts` 中的裸 `any`；导出开放接口 `PluginServiceRegistry` 与 `PluginMethodRegistry` 支持 TypeScript `declare module` 强类型扩展。
   - _方案 3B_：仅在根出口增加辅助函数，不做全局注册表泛型扩展。
4. **静态清单校验工具链**：
   - _方案 4A（采纳）_：随包导出标准 JSON Schema 子路径 `@itharbors/magnet/schema.json`（物理文件 `schema/plugin-manifest.schema.json`），并将面板 `dist/index.html` 路径格式校验统一收口至 `manifest.ts` 的非回溯分段校验。
   - _方案 4B_：仅维护运行时校验函数。

## 决策结论（Decision）

采纳 **1A + 2A + 3A + 4A** 组合方案：

1. **双轨加载机制**：`PluginPackageManifest` 输出命中的 `manifestKey` 与 `definitionFormat`（`'esm' | 'legacy-bridge'`）。`'esm'` 轨道并发直接 `import()` 并读取 `module.default`（带可选作用域防呆标记校验）；`'legacy-bridge'` 轨道维持 `withPluginDefinitionLock` 保护下的 `globalThis.editor.plugin.define`（若未调用桥接则回退接受 `module.default`，两者同时提供时报错拒绝）。
2. **宿主品牌可配置化**：导出 `DEFAULT_PLUGIN_MANIFEST_KEYS`、`DEFAULT_LEGACY_PLUGIN_MANIFEST_KEYS`、`DEFAULT_PLUGIN_DELEGATE_OWNERS`，支持通过 `PluginModuleOptions` 与 `ParsePluginManifestOptions` 完整定制。
3. **插件定义子路径与端到端类型体系**：新增 `@itharbors/magnet/plugin` 导出 `definePlugin` / `defineSessionPlugin` / `defineApplicationPlugin`，支持 `PluginServiceRegistry` 与 `PluginMethodRegistry` 模块增强推导。
4. **统一清单校验与 JSON Schema 发布**：收敛 `manifest.ts` 中的 `dist` JS 与面板 `dist/index.html` 分段校验，并发布 `@itharbors/magnet/schema.json`。

## 影响与后果（Consequences）

- **正面收益**：现代 `"magnet"` 插件彻底摆脱 `globalThis.editor` 串行瓶颈，实现多会话真正并发加载；存量 `"ce-editor"` 插件零成本兼容并拥有平滑迁移通道；第三方非 Harbors 宿主可完全去品牌接入；插件开发者同时获得编译期泛型推导与 `package.json` Schema 提示。
- **代价与约束**：`package.json` 的 `"exports"` 与 `"files"` 新增 `./plugin` 与 `./schema.json` 两个公开导出面，需同步纳入打包冒烟校验（`verify-package.mjs`）作为长期维护的公共契约。
