# i18n 层 spec — 全球 10 语与用户可见文档本地化契约

> 覆盖 Closure 0.5.0 全球 10 语 UI（16 域 × 10 语 = `160` YAML 文件 / `14,900` 单语叶键，合计 `149,000` 条；`857` UI 文件 `0` 违规；已同步 0.5.0 精细打磨波次、Linux 适配 `settings.yaml` Keyring 不可用提示 4 键、macOS 深化波次 A `+45` 键〔更新手动指引、外部 MCP 发现、本机模型服务探测与 loopback 提示〕与深化波次 B `+28` 键〔5 处动态 Finder/Explorer、系统字体与 `.ttc`/`.otc` 防护、MinerU macOS 引导、外部打开确认与休眠唤醒提示〕，以及 2026-11-28 壁纸与本地模型报错本地化键）、后端 DTO `*Zh` 非中文结构化 `code`→`t(...)` 本地化 helper、原生菜单、弹窗/报错文案及随应用分发的用户可见文档（含 `craft-kb` 35 篇手艺指南 × 10 语 = `350` 篇）的硬性本地化与同步纪律。

## 文件清单

| 文件 | 用途 |
|---|---|
| [multilingual-contract.md](multilingual-contract.md) | 0.5.0 10 语清单、16 域 YAML 结构与 `scripts/i18n-sync.mjs` 保注释 AST 同步/死键检测、UI 零硬编码与编译期预编译懒加载、用户可见新文档/手艺指南 10 语镜像同步红线、内部文档分界、0.5.0 `orison_` 存储兼容键正式退役事实（决策 #1）及 CI 自检命令 |
| [tone-and-plain-language-contract.md](tone-and-plain-language-contract.md) | 自然人话沟通准则、内部代号→用户可见白话强制映射表、正面示例净水红线、CI 三层防复发门禁 `check-tone-hygiene.mjs` 与审查自检 |

## 一句话铁律

- **写新 UI / 改文案**：先改 `zh-CN/<domain>.yaml`（16 域固定结构）并同步全 10 语（可用 `scripts/i18n-sync.mjs` 保注释 AST 对齐），保留 `{var}` 原名，禁硬编码与 eager 导入。
- **写新用户可见文档 / 手艺指南**：同步更新 `apps/desktop/client/shell/resources/craft-kb/locales/<locale>/**` 全部 9 语镜像（合计 10 语 1:1），禁改 frontmatter 不可变字段。
- **提交前必跑**：`node scripts/check-i18n-parity.mjs --require-all-10`（必要时辅以 `node scripts/i18n-sync.mjs --check` / `--report-dead`）。
