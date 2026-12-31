# Closure 贡献指南 · Contributing Guide

> **English quick start:** Fork `AoharuCat/Closure` → create a branch from `dev` or `main` → verify Node `>=24.24.0 <25` (`.nvmrc`) & `corepack enable` (`pnpm >=12`) → run `pnpm install && pnpm rebuild -r better-sqlite3 && node scripts/setup-git-hooks.mjs` → implement your focused change → pass the quality gates (`pnpm check:standards && pnpm format:check && pnpm typecheck && pnpm lint && pnpm test && pnpm credits:check && node scripts/check-sanitized.mjs`) → open a Pull Request against `main` or `dev`. CI runs standards gates, sanitization check, typecheck, lint, unit/integration tests, shell build, and real Electron startup smoke across Linux, Windows, and macOS. By submitting a contribution, you agree to license it under **AGPL-3.0-or-later**.

感谢你为 Closure 贡献代码、文档或反馈！Closure 是开源、本地优先的长篇 AI 小说创作 IDE / 叙事操作系统（基于 Electron `45.8.2` + React 19 + TypeScript 构建）。本指南涵盖单公开仓协作模型、本地环境搭建、真实脚本说明与提交门禁。

## 协作与分支模型（先读）

Closure 采用单一公开代码仓库协作模型：

- **公开仓库 [`AoharuCat/Closure`](https://github.com/AoharuCat/Closure)**：所有源代码、公开架构文档、Issue 与 Pull Request 均在此统一维护；GitHub Actions 会在 Linux、Windows、macOS 三平台自动执行完整验证门禁。
- **`main` 发布分支**：保持稳定可发布状态，仅合并经验证的变更与版本发布。
- **`dev` 开发分支**：日常功能集成与迭代分支，阶段验证通过后合并至 `main`。

外部贡献者请直接 Fork `AoharuCat/Closure`，从 `main` 或 `dev` 切出特性分支提交 PR；提交流水线会通过 `node scripts/check-sanitized.mjs` 自动校验零敏感标识与零本地私有路径泄漏。

## 环境准备

- **Node.js `>=24.24.0 <25`**：仓库在 [`.nvmrc`](.nvmrc) 与根 `package.json` 的 `engines.node` 中锁定 Node 24 LTS（与三平台 CI / Release 流水线严格一致）。若使用 `nvm` / `fnm`，在仓库根目录执行 `nvm use` 即可自动切换。
- **pnpm `>=12.0.0`**：仓库通过 `package.json` 的 `packageManager` 固定精确版本（`pnpm@12.30.1`）。建议先执行 `corepack enable`，随后调用 `pnpm` 会自动按锁定版本运行。

## 本地开发与常用命令

首次克隆或切换 Node 版本后，初始化依赖并确保预编译原生绑定就绪：

```bash
corepack enable
pnpm install
pnpm rebuild -r better-sqlite3
```

> **关于原生模块（无需切换 ABI）**：Closure `0.5.4` 使用 `better-sqlite3` 13+（基于跨运行时稳定的 Node-API v9 预编译制品），其余底层能力分别采用可加载扩展（`sqlite-vec`）、NAPI-RS（`@closure/native-core` 与 `@node-rs/jieba`）与 WASM（`quickjs-wasi`）。因此 **Node 测试环境（Vitest）与 Electron `45.8.2` 桌面主进程直接共享同一份预编译二进制**，无需在“跑测试”与“启动桌面端”之间来回重编切换。`pnpm rebuild -r better-sqlite3` 仅用于在命中 pnpm 全局热缓存（`--frozen-lockfile` 跳过安装脚本）时确保拉取就位 `.node` 预编译文件。

日常开发与打包常用根脚本（亦可通过交互脚本 `run.bat` / `./run.sh` 快速调用）：

| 命令 | 说明 |
| :--- | :--- |
| `pnpm dev` | 以开发模式启动 Electron 桌面应用（`@closure/desktop-shell` 热重载） |
| `pnpm build` | 构建全部 workspace 子包（Turbo 拓扑编排） |
| `pnpm build:desktop` | 仅构建桌面端主进程、preload 与渲染层产物 |
| `pnpm package:desktop:lite` | 打包标准轻量版桌面安装器（如 `Closure-Setup-0.5.4.exe`，按需下载模型） |
| `pnpm package:desktop:full` | 打包全套离线模型桌面安装器（`Closure-Full-Setup-0.5.4.exe`，需本机已备齐离线模型资源） |
| `pnpm package:desktop:portable:lite` | 打包 Windows 免安装轻量便携版（另有 `package:desktop:portable` 与 `package:desktop:dir`） |
| `pnpm test` | 在六键隔离合成 Profile 中运行全仓单元与集成测试（`scripts/run-tests.mjs`） |
| `pnpm test:e2e` | 运行桌面端 Playwright 端到端测试（`@closure/desktop-e2e`） |
| `pnpm typecheck` | 全仓 TypeScript 严格类型检查 |
| `pnpm check:standards` | 统一工程规范总门禁（22 条 AST 架构规则 `--strict-ratchet` + 10 语 parity + 0 死键 + 文档 0 断链与篇幅预算 + 架构自测） |
| `pnpm format` / `pnpm format:check` | 运行 Biome 格式化（`biome.json`，仅格式化，不与 ESLint 冲突）或检查格式一致性 |
| `pnpm hooks:install` | 运行 `node scripts/setup-git-hooks.mjs` 启用轻量增量 `.githooks/pre-commit`（`< 3s`） |
| `pnpm lint` | 运行 ESLint 代码规范检查 + `dependency-cruiser` 模块依赖与安全边界门禁 |
| `pnpm deadcode` | 运行 `knip` 检查未使用的文件、导出与冗余依赖 |
| `pnpm credits:check` | 校验第三方开源许可证声明与打包致谢清单是否同步（变更依赖后用 `pnpm credits:generate` 更新） |
| `node scripts/check-sanitized.mjs`（或 `pnpm check:sanitized`） | 扫描公开仓全部 Git 跟踪及未忽略文件，确保零敏感标识与零本地私有路径回流 |

> **测试注意事项**：请始终使用根命令 `pnpm test`（或定向过滤如 `pnpm test -- --filter=@closure/desktop-agent`），**切勿在仓库根目录裸跑 `npx vitest run`**——根级直接调用会绕过 `scripts/run-tests.mjs` 的合成环境隔离并丢失 UI 子包的 `jsdom` 配置，导致大量误报失败。

## Monorepo 目录结构

本仓库为 `pnpm` + `Turborepo` 组织的 Monorepo：

- `apps/desktop/client/shell`（`@closure/desktop-shell`）— Electron `45.8.2` 主进程、preload 安全桥、本地明文项目与 `isomorphic-git`/影子分支管理、IPC 服务、SQLite/`sqlite-vec` 索引与闲置自动卸载内存瘦身、BYO 酒馆沙盒、MinerU PDF / SearchBoost 研究运行时及多平台打包配置（Windows `Full` / `Lite` / `Portable Lite`、Linux `x86_64.AppImage` / `.deb`、macOS）
- `apps/desktop/client/ui`（`@closure/desktop-ui`）— React 19 + Fluent UI v9 桌面界面渲染层（立项总览、结构台、写作台、设定锁、世界地图、角色关系图、时间线伏笔、真多开深度推演/共读、文风规则台、材料拆书、Visual Studio `2.0.10`、设置与隐私诊断）
- `apps/desktop/agent`（`@closure/desktop-agent`）— 叙事操作系统核心编排库（**36 个专职 Agent**、**19 项主动调用技能**、写章与 8 维引证审稿链、60 张白盒风格卡、防写崩硬护栏、三层引号掩码 `llmlint` 去 AI 味引擎与拆书手艺蒸馏）
- `apps/desktop/e2e`（`@closure/desktop-e2e`）— Playwright 桌面端自动化测试套件
- `apps/diagnostics-worker` — 可选匿名统计与手动问题反馈接收端的轻量参考实现
- `packages/creative-domains`（`@closure/creative-domains`）— 创作子域共享逻辑与规则编排
- `packages/media-research`（`@closure/media-research`）— 文档解析、联网研究与多模态资料处理模块
- `packages/model-protocols`（`@closure/model-protocols`）— 多通道模型协议、BYO 酒馆桥接与本地 CLI 桥接适配层
- `packages/native-core`（`@closure/native-core`）— Rust napi-rs 原生加速核心（查重、去 AI 味与向量计算）
- `packages/novelai-core`（`@closure/novelai-core`）— Visual Studio `2.0.10` 核心编排与自包含离线视觉词典构建（支持 Fork 仓库无需外部私仓即可独立构包）
- `packages/pi-runtime-host`（`@closure/pi-runtime-host`）— `Pi 1.11.0` 运行时宿主集成层
- `packages/shared-contracts`（`@closure/shared-contracts`）— 跨进程共享类型契约与 Zod Schema（IPC 信任边界唯一真相源）
- `packages/shell-core`（`@closure/shell-core`）— 桌面壳核心基础能力
- `packages/storage-engine`（`@closure/storage-engine`）— 分片 `canon/*.yaml` v2 与统一 `workspace.sqlite` 存储引擎
- `packages/story-sync`（`@closure/story-sync`）— 架空世界地图、故事结构与章节状态的同步契约与差异引擎
- `docs/architecture/` — 模块边界、创作循环、安全沙盒、存储生命周期与 UI 设计规范等公开架构契约（总索引见 [docs/architecture/README.md](docs/architecture/README.md)）
- `docs/guides/`、`docs/diagrams/`、`docs/assets/` — 用户实操指南（见 [快速上手与安装指南](docs/guides/快速上手与安装指南.md)、[长篇防写崩与双轨创作指南](docs/guides/长篇防写崩与双轨创作指南.md)、[时间线指南](docs/guides/时间线指南.md)）、架构图源与视觉资产；完整在线文档见 [Closure 官方网站](https://aoharucat.github.io/Closure/)
- `LICENSES/` 与 [`NOTICE`](NOTICE) — 第三方开源组件许可证全文、参考项目致谢（`SOURCES.json`）与合规清单
- `scripts/` — 隔离测试入口、许可证核验、版本号同步、发布预检与公开仓脱敏扫描脚本

## 开发与提交流程

1. Fork 公仓 `AoharuCat/Closure`，从 `main` 或 `dev` 创建语义清晰的分支（如 `fix/timeline-diff-scroll`、`feat/atlas-export-scale`）。
2. 保持改动聚焦：一个 PR 只解决一件事，避免顺手混入无关格式化或大面积重构。
3. **提交 PR 前请在本地完整通过以下门禁**：
   ```bash
   pnpm check:standards
   pnpm format:check
   pnpm typecheck
   pnpm lint
   pnpm test
   pnpm credits:check
   node scripts/check-sanitized.mjs
   ```
   若新增或升级了第三方依赖，请先运行 `pnpm credits:generate` 并确认新增许可证文件已登记在 [`NOTICE`](NOTICE) 中且通过 `pnpm credits:check` / `pnpm credits:test`。
4. 若改动涉及用户可见交互、安装配置或核心功能边界，请同步更新 [`README.md`](README.md) / [`README.en.md`](README.en.md)、[`CHANGELOG.md`](CHANGELOG.md)（`[Unreleased]` 段）以及 [`docs/architecture/`](docs/architecture/README.md) 或 [`docs/guides/`](docs/guides/快速上手与安装指南.md) 下相关文档。
5. 向 `AoharuCat/Closure` 的 `main` 或 `dev` 分支发起 Pull Request，按模板填写改动原因与验证结果。三平台 CI（含脱敏门禁与 Electron 真主进程启动冒烟）全部通过后由维护者审阅合并。

## 代码与界面规范

- **统一工程标准与机械门禁（`pnpm check:standards`）**：全仓遵循 7 支柱极简与防退化规范（新建生产 TS/TSX `<= 500L`、零 Fluent/图标 `import *`、跨包零相对越界、10 语 0 死键、活动文档 0 断链与零新增过程考古注释）。提交前请运行 `pnpm check:standards`。
- **代码格式化（Biome）**：全仓采用严格 TypeScript，格式由根目录 `biome.json`（formatter-only，对齐 [`.editorconfig`](.editorconfig)：2 空格、UTF-8、LF、100 列宽、单引号、分号）统一守护；修改后可执行 `pnpm format` 自动格式化，或用 `pnpm format:check` 校验。
- **轻量级本地 Pre-Commit Hook**：首次克隆仓库后请运行一次 **`node scripts/setup-git-hooks.mjs`**（或 `pnpm hooks:install`）激活 `.githooks/pre-commit`。该钩子仅检查暂存区变更文件（`< 3s`）：对 JS/TS/TSX/CSS 执行新增考古注释检查与 Biome 格式校验，对 `.md` 执行文档链接与篇幅卫生校验。
- **UI 令牌与全球 10 语**：界面统一使用 Fluent UI v9 与 CSS 设计令牌（零 Tailwind、禁硬编码裸色值）；用户可见文案须同步维护全部 10 语 LTR 词条（16 域 × 10 语），内置 `craft-kb` 手艺指南须同步全 10 语镜像并保持 frontmatter 技术字段不变。
- 提交信息建议遵循 Conventional Commits 风格（如 `feat:`、`fix:`、`docs:`、`refactor:`、`test:`、`chore:`）。

## 报告 Bug 与安全问题

- **提交 Bug 反馈**：请使用仓库的 Bug Report 模板创建 Issue，注明应用版本（可在「设置 → 关于」查看）、安装包类型（Lite 标准包 / Full 全离线包 / 便携版 / macOS / Linux）与复现步骤。建议在应用内打开 **「设置 → 隐私与诊断 → 提交问题反馈… → 导出到本地文件…」** 导出经本地脱敏的诊断信息一并附上。**切勿在公开 Issue 中粘贴任何 API Key、登录凭据或未公开手稿内容。**
- **报告安全漏洞**：请勿公开提 Issue，务必按照 [SECURITY.md](SECURITY.md) 通过 GitHub 私密安全通告渠道上报。

## 功能建议

欢迎在提交大型新特性前先开 Feature Request Issue 讨论设计方向；小而内聚的修复或体验打磨可直接提 PR。提议前建议先查阅 [README.md](README.md) 与 [官方网站](https://aoharucat.github.io/Closure/) 了解 `0.5.4` 已内置能力与后续路线图。

## 开源许可证

向本仓库提交贡献即表示你同意所提交的代码与文档按 **AGPL-3.0-or-later** 许可证授权发布。继承自上游 OrisonSpace 的基础代码保留 Apache-2.0 声明（见 [`LICENSES/Apache-2.0.txt`](LICENSES/Apache-2.0.txt)），详细来源与致谢记录见 [`NOTICE`](NOTICE)。
