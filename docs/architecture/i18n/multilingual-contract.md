# 全球 10 语与新文档本地化硬契约（Closure 0.5.0+）

> **架构决策日期**：2026-11-21 锁定。任何开发者或贡献者新增/修改界面文案、产品内用户文档或手艺指南前**必读本文件**。

---

## 1. 官方 10 大主流 LTR 语言清单与版本分层边界

### 1.1 0.5.0 官方锁定 10 语（单源不可私自增删）

| 序号 | Locale 代码 | 本地名 | 备注 |
|---:|---|---|---|
| 1 | `zh-CN` | 简体中文 | 基线源语（UI YAML & `craft-kb` 根目录真源） |
| 2 | `zh-TW` | 繁體中文 | 台湾/繁体习惯用语，非机械简转繁 |
| 3 | `en-US` | English | 默认非中文回落语种 |
| 4 | `ja-JP` | 日本語 | LTR |
| 5 | `ko-KR` | 한국어 | LTR |
| 6 | `es-ES` | Español | LTR（注意词长膨胀） |
| 7 | `fr-FR` | Français | LTR（注意词长膨胀） |
| 8 | `de-DE` | Deutsch | LTR（注意复合词长度膨胀） |
| 9 | `pt-BR` | Português (Brasil) | LTR（注意词长膨胀） |
| 10 | `ru-RU` | Русский | LTR（注意词长膨胀） |

- **代码真源**：
  - UI 注册表：`apps/desktop/client/ui/src/shared/i18n/locales.ts`（`SUPPORTED_LOCALES` / `LOCALE_REGISTRY`）
  - 手艺库注册表：`apps/desktop/client/shell/main/db/craftKbPaths.ts`（`CRAFT_KB_SUPPORTED_LOCALES`）
  - Electron 打包语言裁剪：`apps/desktop/client/shell/electron-builder*.yml` 的 `electronLanguages`（与上表 10 语严格一致）

### 1.2 0.5.0 已实装 vs 0.6.0+ 远期规划红线

- **0.5.0 已实装范围**：
  1. 全部 UI 界面、视觉工作室、协创内核面板（`#1/#2/#3/#4/#6/#7`）、反重力对话框与工作态流光、原生菜单、弹窗、设置项、状态/错误提示 **10 语 100% 覆盖**；UI i18n YAML 已于 W4 完成域收敛（**`550 → 160` 域文件**，10 语 × 16 域：`workspace` / `guide` / `writing` / `agent` / `cocreation` / `workbench` / `outline` / `setting` / `world` / `atlas` / `craft` / `decon` / `visualStudio` / `settings` / `models` / `research`），单语叶键总数 **`15,293`**（全 10 语合计 **`152,930`** 条；已同步 0.5.0 精细打磨、Linux/macOS 深化适配、Group B 跨三端 UI、5 大体验升级、统一生图工作台及死键归零清理，静态守卫扫描 UI 文件 **`0` 违规**、死键 **`0` 条**）；
  2. **39 篇 `craft-kb` 手艺指南全 10 语按需懒加载**（含 W3A 反教条去 AI 味工坊与 Wave 19C 新增 4 篇编剧/开篇/文笔指南，总计 39 篇基线 + 351 篇镜像 = 390 篇 `.md`）；
  3. AI 协作按当前界面语言自适应回复；
  4. `00000` 示范书保留中/英双语（其余 8 语优雅回落英文）。
- **0.6.0+ 远期规划（当前 `not-started`）**：
  - 「原生多语言长篇创作 & 小说跨语种互译引擎」登记于规划路线图（当前 `not-started`）。
  - 0.5.0 仅在 `project.yaml` 与 i18n 底座预留干净扩展口；**严禁在文档、宣传文案、UI 提示或更新日志中把 0.6.0+ 远期规划写成 0.5.0 已实装能力**。

---

## 2. 写新界面 / 改文案铁律

1. **零硬编码与严禁二元语种分支（静态护栏强制拦截）**：
   - 生产组件（含 React UI、对话框、Toast、原生 Electron 菜单 `appMenu.ts`、主进程回传错误提示、状态徽标）**严禁硬编码中文或英文自然语言字符串**；所有用户可见文案统一经 `t()` 或主进程对应本地化表产出；
   - **严禁二元 `isZh` / `locale === 'en-US'` 硬编码面向用户文案**：`apps/desktop/client/ui/src/**` 中**严禁**以二元条件分支（如 `isZh ? ... : ...`、`locale === 'en-US' ? ... : ...`、`locale.startsWith('zh') ? ... : ...`）内联拼装面向用户的自然语言文案（会使日/韩/西/法/德/葡/俄等其余 8 语退化回英文或中文）；所有面向用户文案须全量落入 10 语 YAML 并由 **`node scripts/check-i18n-parity.mjs --require-all-10`** 静态护栏（`checkBinaryLocaleHardcoding` / `scanBinaryLocaleViolationsInSource`）拦截；该静态护栏经 `stripCommentsFromLines` 完整追踪跨行 `/* ... */` 块注释，且仅对同行尾注或**紧邻纯注释行（`prev.isCommentOnly`）**携带 `i18n-guard-allow` 标记的合法非文案用途（如日期/标点分隔、ASCII slug 过滤、00000 示范书双语回落）予以豁免，严禁代码行尾注向下一行泄漏豁免。
2. **先改基线，同步 10 语（16 域单源结构）**：
   - UI 10 语文件固定组织为每语 **16 域 YAML**（共 `160` 份：`workspace` / `guide` / `writing` / `agent` / `cocreation` / `workbench` / `outline` / `setting` / `world` / `atlas` / `craft` / `decon` / `visualStudio` / `settings` / `models` / `research`），严禁回退或再拆散为旧 55 文件结构；
   - 新增或修改 UI 键时，必须先写入基线 `apps/desktop/client/ui/src/shared/i18n/zh-CN/<domain>.yaml`；
   - **同一工作批次内必须同步补齐其余 9 个 `<locale>/<domain>.yaml`**，做到文件列表、叶键、类型（string / array）100% 对称、零空字符串、零死键（当前单语基线 **`15,293`** 叶键，全 10 语合计 **`152,930`** 条）；严禁依赖针对中/英文前缀的正则裁剪（如 `PrivacySettingsPage.tsx` 增强模式徽章必须直接消费 10 语无前缀 `*Short` 短键，杜绝其余 8 语出现双冒号重复前缀）。
   - **后端 DTO `*Zh` 字段非中文语种本地化契约（含 `no-direct-zh-dto-in-jsx` 静态硬护栏）**：当后端或 `@closure/shared-contracts` DTO 同时携带结构化枚举/错误码（如 `code`、`signalKey`、`anchorKey`、`checkId`）与历史中文说明字段 `*Zh` / 提示文本（如 `messageZh`、`rationaleZh`、`summaryZh`、`labelZh`、`reasonSummary`、`authorQuestionHint`）时，UI 在非中文语种下**必须优先按结构化 `code`/计数经专用纯本地化 helper → `t(...)` 映射为 10 语展示**（如 `safeDeleteI18n.ts`、`SafeDeleteProposalCard.tsx`、`preWriteReadinessI18n.ts`、`visualDirectorI18n.ts`、`characterTierI18n.ts`、`OverviewCoverVisualAnchor.tsx`、`AtlasVisualBackdropStrip.tsx`、`SettingVisualMorphStrip.tsx`），**`*Zh` 仅允许作为未识别键或缺失翻译时的最后兜底**；`scripts/check-i18n-parity.mjs` 的 **`no-direct-zh-dto-in-jsx`** 静态护栏扫描全仓 `apps/desktop/client/ui/src/**/*.tsx`，直接拦截未标注合法 `i18n-guard-allow` 的 `.rationaleZh`/`.messageZh`/`.summaryZh`/`.labelZh` 访问，杜绝中文 DTO 泄漏至非中文界面。
3. **命名空间防冲突**：i18n 加载器按顶层命名空间合并，**禁止往已有顶层命名空间另开新 YAML 文件**造成跨文件键覆写；新增键统一归入对应 16 域 YAML 文件。
4. **保留 `{var}` 占位符原样不译与跨平台快捷键参数化（macOS 适配增量）**：
   - 所有插值占位符（如 `{count}`、`{done}`、`{total}`、`{name}`、`{shortcut}`、`{mod}`）必须原样保留变量名与数量，**严禁翻译变量名、漏删或拼错**；
   - 前端调用 `t(key, params)` 时必须传入全部所需参数，严禁在界面上裸露 `{var}` 或缺失键名（如 `structure.title`）或英文内部枚举（如 `setup_payoff`）；
   - **6 个快捷键提示键 10 语参数化**：面向用户的快捷键文案严禁硬编码 `Ctrl+...` / `Alt+...`，必须通过 `{shortcut}` 或 `{mod}` 参数化并由渲染端 `apps/desktop/client/ui/src/shared/platform/macosShortcuts.ts`（`formatShortcut` / `formatPrimaryModLabel`）按实时平台注入（Windows/Linux 显示 `Ctrl+S`/`Alt+R`，macOS 显示 `⌘S`/`⌥R`）：① `atlas.help`（`atlas.yaml`，`{shortcut}`）、② `workbench.drafts.bodyPlaceholder`（`workbench.yaml`，`{shortcut}`）、③ `writing.header.findTooltip`（`writing.yaml`，`{shortcut}`）、④ `writing.atlasLocation.hintsToggleTooltipOn`（`writing.yaml`，`{mod}`）、⑤ `writing.atlasLocation.hintsToggleTooltipOff`（`writing.yaml`，`{mod}`）、⑥ `writingReferenceDrawer.toggleTooltip`（`writing.yaml`，`{shortcut}`）；
   - **原生 Electron 菜单 10 语对称扩展（`apps/desktop/client/shell/main/appMenu.ts`）**：`APP_MENU_LABELS` 全 10 语同步新增 **`appSettings`**（`Command+,` 设置项）与 **`appServices`**（系统 Services 子菜单），供 `apps/desktop/client/shell/main/platform/macosMenu.ts` 零硬编码构建 macOS 原生 6 栏菜单。
5. **防德 / 西 / 法 / 俄语膨胀与截断**：
   - 短按钮、Tab、胶囊、工具条与窄侧栏文案保持精炼，避免长句塞进固定窄宽容器；
   - 样式层为文本容器预留 `min-width: 0`、合理 `white-space` 与溢出省略/换行策略，避免 `de-DE` / `es-ES` / `fr-FR` / `pt-BR` / `ru-RU` 撑破或竖排挤爆布局。
6. **编译期预编译 + 按语言懒加载分包（禁 eager 全量 YAML）**：
   - **严禁**在渲染端使用 `import.meta.glob(..., { eager: true })` 或启动期同步解析全部语言 YAML；
   - 强制经 `apps/desktop/client/ui/vite-plugins/i18nPrecompilePlugin.ts` 在构建期预编译 YAML → 静态 JSON，并在运行时仅按需懒加载当前激活语言分包（配 `en-US` / `zh-CN` 兜底）。
7. **YAML 保注释 AST 同步与死键硬门禁（`scripts/i18n-sync.mjs`，禁整文件 `yaml.stringify()` 剥离注释）**：
   - 全仓唯一 YAML 库已统一锁定 `yaml@^2.9.1`（`js-yaml` 已列入 `FORBIDDEN_RUNTIME_DEPS` 禁止回流）；增改 10 语 YAML 文件时，优先使用 **`scripts/i18n-sync.mjs`**（基于 `yaml@^2.9.1` `parseDocument` AST，支持 `--check` 校验、`--sync` 保 `#` 注释对齐键序、`--report-dead --fail-on-dead` 死键归零门禁、`--prune-unused` 经 `--dry-run` 确认后 AST 清理）或定向增量编辑，**严禁整文件调用 `yaml.stringify()` 重新序列化**，防止剥离既有开发者 `#` 说明注释、打乱键序并污染 `git blame`。
8. **内联 AI 编辑与 5 格式稿件导出 10 语本地化不变量**：
   - **内联 AI 提示词（`inlineAiEdit.ts`）**：必须按当前激活 `locale` 选用对应 10 语原生提示词模板，禁止硬编码单一语种或中英二元分支；
   - **5 格式稿件导出（`manuscriptExportVisuals.ts` / `exportBuilder.ts`）**：TXT / Markdown / DOCX / EPUB3 / PDF 全部 5 种格式内置 10 语标签表（卷标、章节与番外前缀、书目元数据）；
   - **防二次包壳正则双端守卫**：`exportBuilder.ts` 导出 10 语章节/番外前缀判定（`hasKnownChapterPrefix` / `hasKnownSideStoryPrefix` / `KNOWN_CHAPTER_PREFIX_RE`），并在 `formatChapterHeading` 内部及 `ExportDialog` 自定义回调双端守卫已带前缀的 `displayNumber`，彻底杜绝「第第3章章」「Chapter Chapter 3」；
   - **尖括号小说正文保护（`htmlToPlain`）**：富文本转纯文本必须先剥离 `<script>`/`<style>` 块与结构合法 HTML 标签（`VALID_HTML_TAG_RE`），**再**执行 `decodeHtmlEntities`——严禁先解码后粗暴 `.replace(/<[^>]+>/g, '')` 吞没 `<系统提示：...>`、`a < b 且 c > d` 等小说正文。

---

## 3. 写新用户可见文档 / 手艺指南铁律

### 3.1 严格区分「产品内用户文档」与「内部开发文档」

| 文档类别 | 典型路径 | 语言同步要求 |
|---|---|---|
| **产品内用户可见文档（强制 10 语同步）** | `apps/desktop/client/shell/resources/craft-kb/**/*.md`、内置引导/帮助页、示范书多语内容、随安装包分发给终端作者阅读的说明文档 | **强制同步 10 语镜像**（增 / 删 / 重命名 / 实质修订须同步覆盖全 10 语） |
| **内部研发与架构文档（沿用讨论中文）** | 面向研发与贡献者的架构契约、设计笔记与内部规划文档 | 沿用中文（或讨论语种），**不强制 10 语**；跨语种对外 `README` / 发布说明按对应发布约定维持双语 |

### 3.2 `craft-kb` 内置手艺指南 10 语镜像硬约束

1. **目录结构与 1:1 对称**：
   - `zh-CN` 基线位于 `apps/desktop/client/shell/resources/craft-kb/<category>/<file>.md`；
   - 其余 9 语镜像必须位于 `apps/desktop/client/shell/resources/craft-kb/locales/<locale>/<category>/<file>.md`（相对路径与基线 1:1 完全一致，零缺失、零多余）。
2. **Frontmatter 不可变技术字段红线**：
   - 翻译或修订任何语言的 `.md` 镜像时，**严禁修改** frontmatter 中的不可变技术标识字段：
     - `id`
     - `craft_type`
     - `rating_scope`
     - `source`（以及程序索引/过滤依赖的其他枚举字段）
   - 仅翻译面向用户展示的自然语言标题、摘要与正文内容；禁止空文件或漏写 frontmatter。
3. **默认扫描必须排除 `locales/` 目录**：
   - `apps/desktop/client/shell/main/db/craftKbPaths.ts` 的默认内置目录递归扫描**必须维持排除 `locales/`（`BUNDLED_LOCALES_EXCLUDE`）**，按当前活跃 locale 定向解析镜像，防止把 9 语镜像当成重复条目扫入 SQLite 触发 `duplicate craft_id`。
4. **IPC 按活跃语种路由与规范 `relativePath`（`craftKbAndPresetHubIpc`）**：
   - `craftKbAndPresetHubIpc` 读取与检索内置指南时，必须按调用传入 `locale` / `activeCraftKbLocale` 路由对应 10 语镜像（缺省时按回落链降级），且统一暴露不含 `locales/<locale>/` 前缀的规范 `relativePath`，确保切换界面语言后手艺指南标识、目录定位与绑定关系稳定不变。

---

## 4. 品牌词统一与历史 `orison_` 兼容键正式退役（0.5.0 决策 #1）

1. **面向用户与活跃路径统一 `Closure` / `~/.closure/`**：
   - 所有新增用户可见文案、提示、默认配置文件与活跃运行时路径统一使用 `Closure` 及 `packages/shared-contracts/src/contracts/workspace-paths.ts` 导出的目录常量（`~/.closure/` / `.closure/`），**严禁再写死 `.orison` 或 `OrisonSpace`**。
2. **原「3 处老用户 `orison_` 存储兼容键」条款已于 0.5.0 正式退役（决策 #1）**：
   - **`apps/desktop/client/ui/src/shared/store/storage.ts`**：已彻底移除历史 `LEGACY_PREFIX = 'orison_'` 回退与迁移逻辑，仅保留 **`STORAGE_PREFIX = 'closure_'`** 与单源 Typed Storage Registry（`STORAGE_KEYS`、`readTyped*`/`writeTyped*`/`removeTypedStorage`/`listStorageKeysWithPrefix`），配合全仓 AST 归零硬锁 **`no-bare-renderer-localstorage = 0`**；
   - **单测锁定**：`apps/desktop/client/shell/test/namespaceMigration.test.ts` 已同步更新断言 **`0` `orison_` 存储回退**（仅读写 `closure_` 前缀，对残留 `orison_*` 键不读、不迁、不回退）；
   - **原 DOM / dev 锚点不再作为老用户兼容红线受保护**：`shared/components/settings/fonts.ts`（`IMPORTED_FONTS_STYLE_ID`）与 `shared/dev/consoleRing.ts`（仅开发态调试用 `ERROR_RING_WINDOW_KEY`，与 `e2e/src/attach.ts` 镜像）已解除「老用户兼容禁改约束」，严禁再引入任何新的 `orison_` 本地存储或面向用户品牌标识。

---

## 5. 提交前必跑自检命令

```bash
# 1. 全量 10 语 UI YAML（16 域 × 10 语 = 160 文件 / 15,293 叶键）+ craft-kb 39 篇 × 10 语 .md + UI 二元硬编码静态守卫（0 违规，已纳入 pnpm check:standards）
node scripts/check-i18n-parity.mjs --require-all-10

# 2. 保注释 AST 校验 / 对齐同步 / 死键归零硬门禁（已纳入 pnpm check:standards）
node scripts/i18n-sync.mjs --check
node scripts/i18n-sync.mjs --report-dead --fail-on-dead

# 3. 仅快速核验指定语种子集（开发过程中局部验证）
node scripts/check-i18n-parity.mjs --locales zh-CN,en-US,ja-JP
```

通过判据：退出码 `0`（UI 10 语 16 域文件/叶键/类型/`{var}`/非空/无冲突/0 死键 100% PASS，`apps/desktop/client/ui/src/**` 零二元 `isZh`/`locale === 'en-US'` 硬编码面向用户文案静态护栏 PASS，且 `craft-kb` 10 语 39 篇 `.md` 文件与 frontmatter `id`/`craft_type`/`rating_scope` 100% PASS）。
