# 架构决策记录（ADR）

本目录通过轻量级 **Architecture Decision Records (ADR)** 记录 Magnet 演进过程中的关键技术决策、权衡背景及约束后果，作为 [`docs/`](../README.md) 唯一设计源的决策溯源层。

## 何时新增 ADR？

满足以下任一条件时，应在提交代码前或随同实现 PR 新增一篇 ADR：

1. 修改公开包结构、子路径导出（`exports`）或运行环境基线（如 Node.js 最低版本、模块格式）。
2. 变更插件清单 Schema 版本、定义桥接方式（如 `editor.plugin.define` 的演进）或核心生命周期钩子。
3. 变更安全信任边界、存储目录布局/编码算法、凭据门控机制或引入进程/线程沙箱隔离。
4. 调整仓库级工程治理机制（如确立唯一设计源）。

## 命名与状态约定

- 文件命名：`NNNN-short-slug.md`（四位递增序号 + 小写短横线英文标识）。
- 模板文件：复制 [`0000-template.md`](./0000-template.md) 创建新记录。
- 决策状态：
  - `Proposed`：提议评审中，尚未生效。
  - `Accepted`：已批准生效，对应的规范需同步体现在 [`../specs/`](../specs/) 或 [`../architecture.md`](../architecture.md) 中。
  - `Superseded by ADR-XXXX`：已被后续决策替代（保留原文件不删除，仅更新状态头部以维护历史脉络）。

## 决策索引

| 编号                                                                      | 标题                                                                                  | 状态     | 日期       |
| :------------------------------------------------------------------------ | :------------------------------------------------------------------------------------ | :------- | :--------- |
| [ADR-0001](./0001-docs-as-ssot.md)                                        | 确立 `docs/` 目录为仓库唯一设计源（SSOT）                                             | Accepted | 2026-12-19 |
| [ADR-0002](./0002-lifecycle-concurrency-timeout-and-fault-isolation.md)   | 生命周期就绪边界、单插件并发队列、分阶段超时与对端钩子故障隔离                        | Accepted | 2026-12-19 |
| [ADR-0003](./0003-scoped-disposables-and-runtime-fencing.md)              | 宿主注册资源自动回收（Scoped Disposables）、双重归属兜底与运行时门面吊销围栏          | Accepted | 2026-12-19 |
| [ADR-0004](./0004-esm-plugin-protocol-host-config-and-typed-contracts.md) | 原生 ESM 双轨插件定义协议、宿主去品牌可配置化、强类型子路径与 JSON Schema             | Accepted | 2026-12-19 |
| [ADR-0005](./0005-plugin-dependency-dag-and-contribution-consistency.md)  | 插件依赖有向无环图（DAG）、拓扑级联编排与清单贡献点一致性约束                         | Accepted | 2026-12-19 |
| [ADR-0006](./0006-lazy-activation-and-static-routing-index.md)            | 基于静态清单索引与激活上下文的按需懒加载（Lazy Activation）                           | Accepted | 2026-12-19 |
| [ADR-0007](./0007-pluggable-isolated-execution-runners.md)                | 三档分级隔离执行器（`in-process` / `worker` / `process`）、最小权限沙箱与崩溃自动消账 | Accepted | 2026-12-19 |
