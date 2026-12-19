# Magnet 设计文档库（Single Source of Truth）

`docs/` 目录是 `@itharbors/magnet` 仓库**唯一的设计源（Single Source of Truth, SSOT）**。

本目录承载 Magnet 的系统边界、模块架构、清单契约、运行时状态机、安全与存储不变量、架构决策记录（ADR）以及演进路线。

---

## 1. 唯一设计源（SSOT）治理原则

为避免设计意图散落在聊天记录、PR 描述、源码零散注释或外部文档中导致腐化，仓库遵循以下治理规则：

1. **权威优先级**：
   - **规范性设计（Normative Specs）**：[`docs/architecture.md`](./architecture.md) 与 [`docs/specs/`](./specs/) 定义当前版本必须满足的契约与不变量。
   - **架构决策（ADRs）**：[`docs/adr/`](./adr/) 记录重大设计取舍的背景、备选方案与最终结论。
   - **规划与演进（Informative Roadmap）**：[`docs/roadmap.md`](./roadmap.md) 记录竞品参照、已知局限与未来演进方向；规划项在转化为正式规范或 ADR 前**不代表已生效行为**。
2. **职责去重边界**：
   - 根目录 [`README.md`](../README.md) 与 [`README.zh-CN.md`](../README.zh-CN.md) 仅提供面向接入者的快速概览与最小示例，**不重复维护完整设计细则**，详细契约统一链接至 `docs/`。
   - [`CHANGELOG.md`](../CHANGELOG.md) 记录面向用户的版本变更历史。
   - 源码注释仅解释局部实现技巧（例如操作系统底层差异兼容），不替代系统级设计文档。
3. **设计驱动变更（Spec-First / Sync-in-PR）**：
   - 任何涉及**公开导出类型、清单字段规则、错误码、生命周期状态流转、宿主契约或存储/凭据安全边界**的修改，必须在同一 PR（或前置设计 PR）中同步更新 `docs/specs/`。
   - 引入破坏性变更、新增核心概念或改变安全/隔离模型时，必须新增一篇 [`docs/adr/`](./adr/README.md) 记录。
   - 当代码实现与 `docs/specs/` 发生不一致时，以经评审确认的设计规范为准修正实现（或通过正式 PR 修订设计规范并写明原因）。

---

## 2. 文档目录导航

```text
docs/
├── README.md                         # 设计文档库总索引与 SSOT 治理宪章（本文档）
├── architecture.md                   # 系统架构总览、设计原则、非目标与模块拓扑
├── specs/                            # 现行规范性设计契约（与当前代码严格对齐）
│   ├── manifest-contract.md          # 插件包结构、package.json 与 ce-editor 清单契约
│   ├── lifecycle-and-runtime.md      # 插件状态机、加载桥接与双作用域宿主运行时契约
│   └── security-and-storage.md       # 信任模型、句柄级防逃逸存储隔离与可吊销凭据门面
├── roadmap.md                        # 竞品对标分析、已知架构局限与 P0-P2 演进路线
└── adr/                              # 架构决策记录（Architecture Decision Records）
    ├── README.md                     # ADR 索引与维护流程
    ├── 0000-template.md              # ADR 编写模板
    └── 0001-docs-as-ssot.md          # ADR-0001：确立 docs 目录为仓库唯一设计源
```

### 按角色阅读指南

- **宿主应用集成开发者**：先读 [`architecture.md`](./architecture.md)，再查阅 [`specs/lifecycle-and-runtime.md`](./specs/lifecycle-and-runtime.md) 与 [`specs/security-and-storage.md`](./specs/security-and-storage.md)。
- **插件包与工具链开发者**：阅读 [`specs/manifest-contract.md`](./specs/manifest-contract.md)。
- **Magnet 核心维护者与贡献者**：完整阅读 `architecture.md`、`specs/*`，并在提议新特性前查阅 [`roadmap.md`](./roadmap.md) 与 [`adr/README.md`](./adr/README.md)。
