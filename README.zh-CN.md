# Magnet

[![CI](https://github.com/itharbors/magnet/actions/workflows/ci.yml/badge.svg)](https://github.com/itharbors/magnet/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](./LICENSE)

[English](./README.md) · [简体中文](./README.zh-CN.md)

Magnet 是面向 Harbors 兼容 Node.js 应用的**宿主无关插件运行时**。它负责校验插件清单（Manifest）、加载构建后的插件入口、管理插件生命周期转换、隔离插件专属存储目录，并向会话宿主与应用宿主暴露强类型契约。

## 当前状态

Magnet `1.0.0` 为独立 ESM 运行时包，公开运行时契约、插件定义辅助 API 与子路径导出遵循语义化版本规范（SemVer）。

## 环境要求

- Node.js `>= 22.13`
- ESM 模块（`"type": "module"`）

## 安装与使用

```sh
npm install @itharbors/magnet
```

如需从源码仓库本地构建调试：

```sh
git clone https://github.com/itharbors/magnet.git
cd magnet
npm ci
npm run build
```

## 插件包约定

每个插件都是一个标准 ESM npm 包：`main` 必须指向 `dist` 目录下的编译产物，现代插件推荐使用 `"magnet"` 字段声明运行时契约（同时完整保留 `"ce-editor"` 清单键与 `editor.plugin.define` 全局桥接以兼容存量 Harbors 插件）：

```json
{
  "$schema": "node_modules/@itharbors/magnet/schema.json",
  "name": "@example/hello-plugin",
  "version": "1.0.0",
  "type": "module",
  "main": "./main/dist/index.js",
  "magnet": {
    "schemaVersion": 1,
    "activationEvents": ["onStartup"],
    "pluginDependencies": {},
    "capabilities": [],
    "contribute": {
      "message": {
        "request": {
          "hello": ["greet"]
        }
      }
    }
  }
}
```

现代 `"magnet"` 插件通过零 I/O 依赖的 `@itharbors/magnet/plugin` 子路径导出默认 ESM 定义（免全局锁、支持跨会话真并发导入）：

```ts
import { defineSessionPlugin } from '@itharbors/magnet/plugin';

export default defineSessionPlugin({
  lifecycle: {
    load(runtime) {
      runtime.message.registerRequest('', 'hello', (name) => `Hello ${String(name)}`);
      runtime.onDispose(() => {
        // 与门面注册资源统一按 LIFO 逆序自动回收
      });
    },
  },
  methods: {
    greet(name: string) {
      return `Hello ${name}`;
    },
  },
});
```

## 宿主接入示例

```ts
import { PluginModule, type PluginRuntimeHost } from '@itharbors/magnet';

const plugins = new PluginModule();
await plugins.register('/absolute/path/to/plugin');
await plugins.load('/absolute/path/to/plugin', {
  scope: 'session',
  host: yourHost satisfies PluginRuntimeHost,
  paths: {
    roots: {
      applicationData: '/absolute/application-data',
      data: '/absolute/application-data/plugins/data',
      cache: '/absolute/application-data/plugins/cache',
      temp: '/absolute/application-data/plugins/temp',
    },
    legacyDataDirectories: [],
  },
});
```

根路径 `@itharbors/magnet` 导出宿主运行时、依赖 DAG 与按需懒加载编排器、存储隔离、凭据门面与强类型契约；同时提供插件作者侧轻量入口 `@itharbors/magnet/plugin`、纯内存清单校验入口 `@itharbors/magnet/manifest` 以及静态 JSON Schema `@itharbors/magnet/schema.json`。

## 安全边界

- 插件入口文件与面板静态资源必须位于插件包目录内部，且指向构建后的 `dist` 产物。
- 插件存储目录采用归属哈希隔离与私有目录权限（在受支持平台上），并对符号链接与路径替换攻击执行默认拒绝（fail-closed）校验。
- 凭据访问受能力声明（capability）门控并在卸载前自动排空吊销；所有宿主注册项纳入双重归属台账与三态运行时门面围栏保护。
- Magnet 内置 `'in-process' | 'worker' | 'process'` 三档分级执行器：默认 `'in-process'` 面向受信任内置插件；加载外部或不可信插件时应配置 `'worker'` 或 `'process'` 隔离模式（`'process'` 模式默认清洗环境变量、支持超时 `SIGKILL` 物理强杀，并启用 Node.js `--permission` 最小文件读写白名单与子进程/原生扩展封禁）。

安全漏洞请按 [SECURITY.md](SECURITY.md) 中的私密渠道提交。

## 设计文档（唯一设计源）

[`docs/`](./docs/README.md) 目录是 Magnet 架构边界、规范性契约、架构决策记录（ADR）与演进规划的**唯一设计源（Single Source of Truth）**：

- [系统架构总览](./docs/architecture.md)
- [插件包与清单契约规范](./docs/specs/manifest-contract.md)
- [插件生命周期与宿主运行时契约规范](./docs/specs/lifecycle-and-runtime.md)
- [安全信任模型、存储隔离与凭据门面规范](./docs/specs/security-and-storage.md)
- [架构决策记录（ADR）](./docs/adr/README.md) 与 [演进路线图](./docs/roadmap.md)

## 本地开发与校验

```sh
npm ci
npm run check
```

`npm run check` 会依次执行 Prettier 格式检查、ESLint、TypeScript 类型检查、带覆盖率门禁的单测、构建编译、`publint` 清单检查、打包产物核验以及临时消费者工程安装冒烟测试。

## 开源协议

基于 [Apache License 2.0](./LICENSE) 开源，署名声明见 [NOTICE](./NOTICE)。
