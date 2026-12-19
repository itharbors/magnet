# 插件包与清单契约规范

- **文档性质**：现行规范（Normative Specification）
- **关联决策**：[ADR-0004](../adr/0004-esm-plugin-protocol-host-config-and-typed-contracts.md)、[ADR-0005](../adr/0005-plugin-dependency-dag-and-contribution-consistency.md)、[ADR-0006](../adr/0006-lazy-activation-and-static-routing-index.md)
- **对应实现**：`src/manifest.ts`、`src/index.ts`、`schema/plugin-manifest.schema.json`

本文档规定合法 Magnet 插件包的目录布局、`package.json` 校验规则、可配置清单键（`"magnet"` 与 `"ce-editor"` 双轨分流）Schema v1 语义、静态 JSON Schema 契约以及注册阶段的文件系统核验约束。

---

## 1. 插件包总体形态与双轨清单键

每个插件必须是一个已构建完成的本地目录，根目录包含合法的 JSON 文件 `package.json`，并在编译产物目录 `dist` 下提供 JavaScript 入口文件（以及可选的面板 `dist/index.html` 文件）。

现代推荐写法（使用首选 `"magnet"` 清单键，启用免锁并发 ESM `export default` 快路径）：

```json
{
  "$schema": "node_modules/@itharbors/magnet/schema.json",
  "name": "@example/demo-plugin",
  "version": "1.2.3",
  "type": "module",
  "main": "./main/dist/index.js",
  "magnet": {
    "schemaVersion": 1,
    "activationEvents": ["onStartup", "onEvent:workspace.ready"],
    "pluginDependencies": {
      "@example/core-service": "^1.0.0"
    },
    "capabilities": ["credentials"],
    "assets": {
      "public": ["./resources"]
    },
    "contribute": {
      "panel": {
        "inspector": {
          "entry": "./panel.inspector/dist/index.html",
          "title": "Inspector",
          "minWidth": 320
        }
      },
      "menu": [{ "type": "menu", "id": "demo.open", "message": "open" }],
      "message": {
        "request": {
          "inspector": ["getSnapshot"]
        },
        "broadcast": {
          "inspector:updated": ["onUpdated"]
        }
      }
    }
  }
}
```

### 1.1 清单键分流与宿主自定义（`manifestKeys` & `legacyManifestKeys`）

- **默认常量**：
  - `DEFAULT_PLUGIN_MANIFEST_KEYS = ['magnet', 'ce-editor'] as const`
  - `DEFAULT_LEGACY_PLUGIN_MANIFEST_KEYS = ['ce-editor'] as const`
- **双轨加载信号（`definitionFormat`）**：
  - 当插件使用非 legacy 清单键（默认如 `"magnet"` 或外部宿主自定义的品牌键）声明契约时，解析产物标记 `definitionFormat: 'esm'`，加载器采用**无全局锁的原生 ESM `export default` 快路径**。
  - 当插件使用属于 `legacyManifestKeys` 的清单键（默认 `"ce-editor"`）声明契约时，解析产物标记 `definitionFormat: 'legacy-bridge'`，加载器自动启用 `withPluginDefinitionLock` 与 `globalThis.editor.plugin.define` 兼容桥接。
- **单源互斥规则**：同一份 `package.json` 在生效的 `manifestKeys` 列表中**必须命中且仅命中 1 个键**。若同时包含 `"magnet"` 与 `"ce-editor"`（或多个候选键），解析器立即拒绝并报错（防止双源配置漂移）。
- **宿主自定义配置**：`parsePluginPackageManifest(value, options?: ParsePluginManifestOptions)` 与 `new PluginModule(options)` 均支持传入 `manifestKeys?: readonly string[]`（必须为无重复的非空字符串数组，且不得占用 `package.json` 基础保留键 `'name' | 'version' | 'main' | 'type'`）与 `legacyManifestKeys?: readonly string[]`。

---

## 2. 纯清单校验规则（`parsePluginPackageManifest`）

`parsePluginPackageManifest(value: unknown, options?: ParsePluginManifestOptions): PluginPackageManifest` 执行纯内存校验与归一化，不访问磁盘，返回**深度冻结（`Object.freeze`）**的标准清单对象：

```ts
export type PluginDefinitionFormat = 'esm' | 'legacy-bridge';

export interface PluginPackageManifest {
  readonly schemaVersion: 1;
  readonly manifestKey: string;
  readonly definitionFormat: PluginDefinitionFormat;
  readonly name: string;
  readonly version: string;
  readonly main: string;
  readonly activationEvents: readonly string[];
  readonly pluginDependencies: Readonly<Record<string, string>>;
  readonly capabilities: readonly PluginCapability[];
  readonly assets: Readonly<{ public: readonly string[] }>;
  readonly contribute: PluginContributionManifest;
}
```

### 2.1 顶层 `package.json` 字段约束

| 字段            | 必填 | 校验规则                                                                                                                                                                                                                                      |
| :-------------- | :--- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`          | 是   | 非空字符串，且匹配标准 npm 包名正则 `/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u`（全小写字母、数字及 `._-`，支持单层 `@scope/`）。                                                                                                 |
| `version`       | 是   | 非空字符串，且必须满足**规范化 SemVer**（`semver.valid(version) === version`，拒绝 `v1.0.0`、`1.0`、`latest` 等非标准形式）。                                                                                                                 |
| `main`          | 是   | 必须为**可移植包内相对路径**（见 2.2），且满足 `isDistJavaScriptEntry`：按 `/` 分段线性扫描必须包含非末段的 `dist` 目录，且末段文件名以 `.js`、`.mjs` 或 `.cjs` 结尾（杜绝正则回溯 ReDoS）。                                                  |
| `<manifestKey>` | 是   | 命中 `manifestKeys` 中的唯一键（默认 `"magnet"` 或 `"ce-editor"`）；必须为非数组普通对象，且**仅允许包含白名单键**：`schemaVersion`、`activationEvents`、`pluginDependencies`、`capabilities`、`assets`、`contribute`（出现未知键立即报错）。 |

### 2.2 可移植包内相对路径（Portable Relative Path）

所有清单内声明的文件或资源路径（包括 `main`、`assets.public[i]`、`contribute.panel[key].entry`）必须同时满足：

1. 非空字符串。
2. 严禁包含反斜杠 `\`（保证跨 Windows / Unix 清单一致性）。
3. 严禁以 `/` 开头或以 Windows 盘符（`/^[a-zA-Z]:/u`）开头。
4. 剥离可选的 `./` 前缀后按 `/` 切分，严禁出现空路径段（如 `a//b` 或末尾 `/`）、`.` 或 `..`。

### 2.3 清单对象子字段契约

#### `schemaVersion`

- 可选，缺省时自动按 `1`（`PLUGIN_PACKAGE_SCHEMA_VERSION`）兼容处理。
- 若显式提供，必须严格等于数值 `1`，其他任何版本号均抛出异常。

#### `activationEvents`

- 可选，缺省归一化为冻结空数组 `[]`（表示不参与启动期主动激活，仅通过静态 `contribute` 路由/面板、依赖级联或显式调用按需唤醒）。
- 必须为无重复元素的非空字符串数组，且每项必须匹配以下受支持的激活事件语法之一（出现未知事件前缀或空参数立即抛出异常）：
  - `'onStartup'`：宿主执行 `activateStartup()` 时激活；
  - `'onEvent:<eventName>'`：`<eventName>` 为不含空白字符的非空事件标识；
  - `'onMessage:<routeName>'`：`<routeName>` 为非空请求路由名（作为静态 `contribute.message.request` 隐式索引的显式补充）；
  - `'onBroadcast:<topic>'`：`<topic>` 为非空广播主题名（作为静态 `contribute.message.broadcast` 隐式索引的显式补充）；
  - `'onPanel:<panelId>'`：`<panelId>` 为非空面板标识（作为静态 `contribute.panel` 隐式索引的显式补充）。

#### `pluginDependencies`

- 可选，缺省归一化为冻结空对象 `{}`。
- 必须为非数组普通对象，键为目标依赖插件包名，值为 SemVer 版本范围字符串：
  - 每个依赖包名必须匹配合法 npm 包名正则 `PACKAGE_NAME_PATTERN`；
  - **禁止自依赖**：若依赖包名等于当前插件自身的 `name`，立即抛出异常；
  - 每个版本范围必须为非空且非纯空白字符串，并通过 `semver.validRange(range)` 校验（如 `"^1.2.0"`、`">=1.0.0 <2.0.0"`、`"*"`；拒绝空串 `""` 或非法范围表达式）。

#### `capabilities`

- 可选，缺省归一化为空数组 `[]`。
- 必须为无重复元素的非空字符串数组，且每个元素必须属于已知能力白名单 `PLUGIN_CAPABILITIES`（当前为 `['credentials']`）。
- 遇到未知能力名或重复声明时立即抛出异常。

#### `assets`

- 可选，缺省归一化为 `{ public: [] }`；仅允许包含键 `public`。
- `assets.public` 必须为无重复元素的可移植包内相对路径数组。

#### `contribute`

- 可选，缺省归一化为空对象 `{}`；仅允许包含键 `panel`、`menu`、`message`：
  1. **`contribute.panel`**：`Record<panelName, PluginPanelManifest>`。
     - `panelName` 必须为非空字符串。
     - 面板对象仅允许包含键：`entry`、`title`、`titleKey`、`width`、`height`、`minWidth`、`minHeight`、`multiInstance`。
     - `entry`（必填）：可移植包内相对路径，且在纯清单阶段即统一校验 `isDistPanelEntry`——按 `/` 分段线性扫描必须包含非末段的 `dist` 目录且末段文件名为 `index.html`（不满足时抛出包含 `entry must point to a dist index.html file` 的错误，与运行时校验完全收口统一，消除重复正则）。
     - `title`、`titleKey`（可选）：非空字符串。
     - `width`、`height`、`minWidth`、`minHeight`（可选）：非负有限数值（`>= 0` 且 `Number.isFinite`）。
     - `multiInstance`（可选）：布尔值。
  2. **`contribute.menu`**：JSON 可序列化数组（`readonly unknown[]`）。解析时通过 `JSON.stringify` + `JSON.parse` 深拷贝并顶层冻结；含不可序列化值时抛出异常。
  3. **`contribute.message`**：仅允许包含键 `request` 与 `broadcast`。
     - `request` 与 `broadcast` 均为 `Record<routeName, readonly string[]>`：键名为非空路由/主题名，值为无重复的非空方法名字符串数组。

---

## 3. 注册期文件系统边界核验（`PluginModule.register`）

调用 `PluginModule.register(pluginPath, options)` 时，在 `parsePluginPackageManifest`（传入模块配置的 `manifestKeys` 与 `legacyManifestKeys`）通过后，运行时在磁盘上执行物理边界检查：

1. **包清单存在性**：`<pluginPath>/package.json` 必须存在且可解析为合法 JSON。
2. **入口文件存在性与目录边界**：
   - `manifest.main` 解析为绝对路径后，必须严格位于插件根目录内部（`entryPath.startsWith(root + path.sep)`），且在磁盘上存在并为普通文件（`statSync(entryPath).isFile()`）。
3. **面板产物存在性与目录边界**：
   - 若声明了 `contribute.panel`，每个面板的 `entry` 解析为绝对路径后必须严格位于插件根目录内部，且在磁盘上真实存在并为普通文件。

上述任一检查失败，`register()` 立即抛出错误，该插件不会被写入已注册表，也不会进入后续 `load()` 阶段。注册成功后，`PluginInfo` 同步记录 `manifestKey` 与 `definitionFormat`。

---

## 4. 静态 JSON Schema 导出契约（`@itharbors/magnet/schema.json`）

仓库随 npm 包内置并导出标准 JSON Schema 文件 `schema/plugin-manifest.schema.json`（子路径 `@itharbors/magnet/schema.json`），其静态规则与 `parsePluginPackageManifest` 保持一致：

1. 校验顶层 `name`、`version`（标准 SemVer 模式）、`main`（包含 `dist/` 的 `.js/.mjs/.cjs` 可移植相对路径）。
2. 通过共享 `$defs.magnetManifest` 定义 `"magnet"` 与 `"ce-editor"` 的内部结构（`schemaVersion: 1`、`activationEvents`、`pluginDependencies`、`capabilities` 枚举与 `uniqueItems: true`、`assets`、`contribute` 及 `additionalProperties: false`）。
3. 要求至少存在 `"magnet"` 或 `"ce-editor"` 之一，并通过 `not: { required: ["magnet", "ce-editor"] }` 静态阻止双键并存。
