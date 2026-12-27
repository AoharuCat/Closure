# Closure 架构与工程契约文档

本目录是 Closure 的公开技术架构与工程契约中心，面向开发者与开源贡献者提供全仓模块边界、运行时不变量、安全/存储红线、创作主循环契约、UI 设计系统与本地化规范。

> 用户使用指南请参见 [docs/guides/](../guides/快速上手与安装指南.md)；Windows 安装包构建与发布说明见 [windows-installer.md](../deployment/windows-installer.md)；知识库与混合检索设计见 [knowledge-base/README.md](../knowledge-base/README.md)。

## 快速入口

| 文档 | 说明 |
|---|---|
| [architecture-map.md](architecture-map.md) | **L1 架构总图**：18 个核心功能域语义导航、九大子系统代码入口与改动防漏触发矩阵（T1–T7） |
| [capability-inventory.md](capability-inventory.md) | **能力总账 & UI 缺口雷达**：8 大能力域已实现代码能力、真源锚点与 UI 接入态（`直达/深埋/半接/无UI`）规划防遗忘单源 |
| [code-standards.md](code-standards.md) | **7 支柱工程标准**：极简代码、一次迁移、无环分层、文档常新、防低效循环、优雅降级与注释卫生（含 22 条 AST 规则） |
| [core/module-boundaries.md](core/module-boundaries.md) | `@closure/*` Monorepo 跨包所有权与单向依赖边界（权威 SSoT） |
| [shell/security-vault-sandbox-contract.md](shell/security-vault-sandbox-contract.md) | 安全、IPC 守卫、OS Keyring 凭据加密、`00000` 沙盒、双轨隔离与出网协议白名单 |
| [shell/storage-lifecycle-bundle-contract.md](shell/storage-lifecycle-bundle-contract.md) | SQLite 统一工厂、单项目派生库、安全删除、主进程退出序、向量引擎与包体预算 |
| [agent/creation-loop-and-tools-contract.md](agent/creation-loop-and-tools-contract.md) | 创作主循环、六大统一只读门面、五态权限与写后同步/重审契约 |
| [ui/design-system.md](ui/design-system.md) | Fluent UI v9 设计系统规范、材质与动效、复用目录及性能护栏 |
| [i18n/multilingual-contract.md](i18n/multilingual-contract.md) | 全球 10 语 LTR 本地化、16 域 YAML、`craft-kb` 镜像与静态护栏 |

## 按模块深读（L2 档案）

- [01-conception-outline-structure.md](modules/01-conception-outline-structure.md) — 构思立项、卷/单元/分集大纲、故事结构画布（`SceneNode`）与叙事时间轴
- [02-world-characters-atlas.md](modules/02-world-characters-atlas.md) — 设定集、人物卡、关系图谱、伏笔账本与空间地图（`SpatialAtlas`）
- [03-leader-skills-deepinquiry.md](modules/03-leader-skills-deepinquiry.md) — Leader 对话共创、技能路由与 `/learn`、`DeepInquiry` 与 `Workbench` 权限
- [04-chapter-chain-worldsim-review.md](modules/04-chapter-chain-worldsim-review.md) — 写章双链、编剧编译、WorldSim v2、批量连写、双审/裁决与卷末复盘
- [05-cocreation-prose-hindsight-craft.md](modules/05-cocreation-prose-hindsight-craft.md) — 行内 AI 改写、开篇竞技场与抽卡、写作规则、Hindsight 记忆、文笔标尺与技艺工坊
- [06-shell-storage-security-models-ui.md](modules/06-shell-storage-security-models-ui.md) — Shell 存储与生命周期、安全/双轨/`00000` 沙盒、模型槽位/计费、UI 护栏与 10 语

## 分域契约索引

### Core — 跨层不变式（[core/index.md](core/index.md)）
- [module-boundaries.md](core/module-boundaries.md) · [data-flow.md](core/data-flow.md) · [interface-contracts.md](core/interface-contracts.md) · [creative-vs-mechanical.md](core/creative-vs-mechanical.md)
- [asset-card-model.md](core/asset-card-model.md) · [decision-principles.md](core/decision-principles.md) · [llm-investment.md](core/llm-investment.md) · [testing-discipline.md](core/testing-discipline.md)
- [release-process.md](core/release-process.md) · [vendor-integration.md](core/vendor-integration.md)

### Agent — 创作运行时与工具（[agent/index.md](agent/index.md)）
- [creation-loop-and-tools-contract.md](agent/creation-loop-and-tools-contract.md) · [agent-runtime.md](agent/agent-runtime.md) · [agent-tools.md](agent/agent-tools.md) · [context-management.md](agent/context-management.md)
- [methodology-skills.md](agent/methodology-skills.md) · [orchestration-pattern.md](agent/orchestration-pattern.md) · [prompt-yaml-contracts.md](agent/prompt-yaml-contracts.md) · [search-boost-parallel.md](agent/search-boost-parallel.md)
- [skill-compiler-vm.md](agent/skill-compiler-vm.md) · [tool-gateway.md](agent/tool-gateway.md) · [workflow-engine.md](agent/workflow-engine.md)

### Shell — Electron 主进程与持久化（[shell/index.md](shell/index.md)）
- 核心硬契约：[security-vault-sandbox-contract.md](shell/security-vault-sandbox-contract.md) · [storage-lifecycle-bundle-contract.md](shell/storage-lifecycle-bundle-contract.md) · [macos-adaptation-contract.md](shell/macos-adaptation-contract.md) · [tavern-compat-contract.md](shell/tavern-compat-contract.md)
- IPC、数据与存储：[ipc-handlers.md](shell/ipc-handlers.md) · [data-model.md](shell/data-model.md) · [db-repository.md](shell/db-repository.md) · [fs-layer.md](shell/fs-layer.md) · [logging.md](shell/logging.md)
- 本地引擎与打包：[bundled-resources.md](shell/bundled-resources.md) · [local-embedding-runtime.md](shell/local-embedding-runtime.md) · [long-running-pipeline.md](shell/long-running-pipeline.md) · [native-only-cutover.md](shell/native-only-cutover.md)
- 运行时与协议：[pi-durable-runtime.md](shell/pi-durable-runtime.md) · [pi-native-consumers.md](shell/pi-native-consumers.md) · [durable-runtime.md](shell/durable-runtime.md) · [cli-bridge-runtime.md](shell/cli-bridge-runtime.md) · [codemode-runtime.md](shell/codemode-runtime.md) · [mcp-binding.md](shell/mcp-binding.md) · [lcm-runtime.md](shell/lcm-runtime.md)
- 研究域运行时：[research-native-runtime.md](shell/research-native-runtime.md) · [research-activity-runtime.md](shell/research-activity-runtime.md) · [research-domain-runtime.md](shell/research-domain-runtime.md) · [research-material-report-runtime.md](shell/research-material-report-runtime.md) · [research-author-application-runtime.md](shell/research-author-application-runtime.md) · [research-network.md](shell/research-network.md)

### UI — React 渲染与设计系统（[ui/index.md](ui/index.md)）
- [design-system.md](ui/design-system.md) · [new-ui-checklist.md](ui/new-ui-checklist.md) · [theme-tokens.md](ui/theme-tokens.md) · [theme-palette-handbook.md](ui/theme-palette-handbook.md)
- [module-structure.md](ui/module-structure.md) · [layout-and-pages.md](ui/layout-and-pages.md) · [component-hierarchy.md](ui/component-hierarchy.md) · [agent-panel.md](ui/agent-panel.md)
- [schema-driven-forms.md](ui/schema-driven-forms.md) · [state-management.md](ui/state-management.md) · [testing.md](ui/testing.md)

### i18n & Ingestion
- [i18n/index.md](i18n/index.md) · [i18n/multilingual-contract.md](i18n/multilingual-contract.md) — 官方 10 语 LTR 与 `craft-kb` 镜像规范
- [ingestion/extractor-interface.md](ingestion/extractor-interface.md) — 摄取提取器插件接口契约设计（V1 仅实装小说文本路径）

## 相关公开文档

- [../deployment/windows-installer.md](../deployment/windows-installer.md) — Windows 安装包与发布流水线
- [../knowledge-base/README.md](../knowledge-base/README.md) — 知识库与混合检索设计（含 3 篇 `*-research.md` 调研报告）
- [../guides/快速上手与安装指南.md](../guides/快速上手与安装指南.md) · [../guides/时间线指南.md](../guides/时间线指南.md) · [../guides/长篇防写崩与双轨创作指南.md](../guides/长篇防写崩与双轨创作指南.md) — 面向作者的使用指南

## 校验与维护

修改本目录或任何公开文档后，建议运行：

```bash
node scripts/check-docs-hygiene.mjs
```
