# Core — Closure 项目级跨层不变式（Closure 0.5.0+）

> 本目录维护 Closure 项目级跨层不变式、模块边界与工程契约。全局架构导航见 [../README.md](../README.md) 与 [../architecture-map.md](../architecture-map.md)，7 支柱极简与防退化规范见 [../code-standards.md](../code-standards.md)。

## 如何加载

- 开工先读 [../architecture-map.md](../architecture-map.md)（L1 路由与 T1–T7 触发矩阵），再按修改域加载对应分层契约（[i18n](../i18n/index.md) / [shell](../shell/index.md) / [ui](../ui/index.md) / [agent](../agent/index.md)）。
- 涉及跨包接口、持久化、安全或创作循环的改动，须先对照本目录对应契约确认边界不变量与验收检查。

## 活契约清单（10 篇）

| 文件 | 角色 | 用途 |
|---|---|---|
| [module-boundaries.md](module-boundaries.md) | 活契约 | `@closure/*` Monorepo 跨包所有权、单向依赖图与 0.5.0 安全/存储/向量/单源装配边界 |
| [data-flow.md](data-flow.md) | 活契约 | 保存确认 / 项目作用域 / 五态权限单源 / `project.yaml` 写锁 / 章 frontmatter 与派生标记 / 创作主循环三段闭环与写后三层防遗忘回流 |
| [interface-contracts.md](interface-contracts.md) | 活契约 | 0.5.0 六大统一读面与五态权限接口 / 跨层多处同步 / Schema 与纯读归一 / 派生索引 / 协议与三 CLI 合同 |
| [creative-vs-mechanical.md](creative-vs-mechanical.md) | 活契约 | ADR-3 范式判据：创造性目标禁纯代码外推、规划环禁伪场早退、裁决零工具单轮、只读子代理收敛与 LLM 缝模式 |
| [asset-card-model.md](asset-card-model.md) | 活契约 | 8 类 `asset_cards` typed 模型、静动态边界、关系图/伏笔/文风闭环门面、`details` 与 `tier` 标注 |
| [decision-principles.md](decision-principles.md) | 活契约 | 4+1 维度顶层决策法则（质量第一 / 克制 / 工具纯粹性 / 文学原理边界） |
| [llm-investment.md](llm-investment.md) | 活契约 | AGENT-001/002：纯代码 vs LLM 逐环节判断与结构纯函数 × 表达 LLM 分层 |
| [testing-discipline.md](testing-discipline.md) | 测试补充 | 沉淀 Closure 0.5.0 架构护栏门禁、Monorepo 命令陷阱、Node 24 / Electron ABI / Vitest 细则与隔离验证合同 |
| [release-process.md](release-process.md) | 活契约 | 0.5.0 发版门禁、Plan A1（Lite/Full/Portable）双引擎打包、`v*` tag 发布与脱敏校验 |
| [vendor-integration.md](vendor-integration.md) | 活契约 | 第三方纯代码引擎 vendored 五件套（零 `@lancedb`/`apache-arrow` 红线）、外部 CLI 底层探测与编码消毒 gotcha |

## 演进纪律

- 凡新增或变更架构边界、统一工具面、权限模式、数据结构或跨模块主循环，必须遵守 **Spec-First & Spec-Sync**：改动前先核对契约，改动后同波次同步对应文档并按需补护栏单测。
