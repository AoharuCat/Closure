# Closure Fiction Rulesets (`closure-fiction`)

本目录存放 Closure 面向中文长篇网文、类型文学与成人向虚构创作的**零侵入扩展静态词库**，由外层适配层（`apps/desktop/agent/src/lint/`）按项目的发布尺度模式（`public_serialized` / `dual_track_hybrid` / `adult_native_r18`）及单章解限状态（`internal_unlocked`）在内存中动态合并挂载。

> **架构与许可证红线**：`apps/desktop/agent/src/lint/vendor/llmlint/`（`AGPL-3.0-only`）保持逐字节零修改；本目录全部文件位于 `vendor/llmlint/` 之外，归属 Closure 自有及 MIT 兼容归属资产。

---

## 一、四套规则词表与动态挂载矩阵

| 文件名 | 默认 `namespace` | 默认扫描层 `scope.layer` | 挂载条件 | 核心职责 |
| :--- | :--- | :---: | :--- | :--- |
| `ai-cliche-vocabulary.json` | `cliche.ai-vocabulary` | `narrative` | 全模式常驻（全年龄 / 双轨 / 纯 R18） | 融合 MIT 开源中文去 AI 味高频抽象壳（`裹挟、交织、勾勒、浸润、折射、某种意义上、名为…的情绪、命运的齿轮` 等），保护角色对白与独立心声不误报。 |
| `webnovel-12-slop-families.json` | `cliche.webnovel-slop` | `narrative` | 全模式常驻（全年龄 / 双轨 / 纯 R18） | Closure 原创 **12 大网文重灾八股词族**（扇形图微表情、工业男主香精、瞳孔地震/喉结滚动、砂纸大提琴嗓音/古井寒潭眸、羽毛搔心/受惊小鹿、捕食者宣示主权、肾上腺素/理智弦断、非商战财报词、黑箱越界读心、古今串味、章末预告升华壳 + Tier-2 `缓缓/微微/下意识` 千字密度配额）。 |
| `platform-audit-redline.json` | `audit.platform-redline` | `all` | **仅公开发布章挂载**（`public_serialized` 及 `dual_track_hybrid` 主线公开章）；`adult_native_r18` 与 `12.5` 解限章自动关闭 | 本地模拟起点/晋江/番茄等主流平台机审高危词与 `[敏感部位 × 露骨动作]` 窗口共现探测，并提供等长意象比喻与安全区错位候选（支撑 `Audit-Rescue` 过审急救）。 |
| `adult-anti-greasy-slop.json` | `adult.anti-greasy` | `narrative`（台词油腻套话为 `all`） | **仅纯 R18 整书（`adult_native_r18`）与 `12.5` 内部解限章挂载** | 严守“双禁原则”与反油腻纪律：精准拦截廉价羞耻雅称（`巨龙/凶器/蜜洞/桃源`）、冰冷医院解剖报告腔、油腻霸总烂梗（`女人你在玩火/化作春水/化身野兽`）、夸张失真模板反应与男角误套女性柔媚词；**对正常坦诚的成人身体与感官描写 100% 零误伤放行**。 |

---

## 二、单条规则 JSON 结构契约（兼容 `llmlint` 原生 `DeclarativeRuleRecord` + 洗牌词袋 `suggestions`）

每个 `.json` 文件均为顶层 JSON 数组 `Array<ClosureFictionRuleRecord>`，同时满足：
1. **100% 合法通过 `llmlint` 原生规则校验器**：
   - `id`: 全局唯一规则 ID（`closure.<pack>.<slug>`）；
   - `namespace`: 规则命名空间；
   - `title`: `<= 20` Unicode 码点的全局唯一紧凑标题（不含正则作者术语）；
   - `level`: `"high" | "medium" | "low"`；
   - `review`: `"agent" | "human"`；
   - `fixability`: `"manual"`（遵循 `ADR-3` 正文主权与 `llmlint` 非全域 `scope` 不自动盲改不变量）；
   - `enabled`: `true`；
   - `scope`: `{ "layer": "narrative" | "all", "position"?: { "kind": "opening" | "ending", "chars": number } }`；
   - `source`: `{ "version": string, "canonicalKey": string, "importedFrom": string }`；
   - `detector`: `RegexDetector`（`{ "type": "regex", "targets": string[] }`）或 `DensityDetector`（`{ "type": "density", "patterns": [...], "minHits": number, "perKilo": number }`）；
   - `action`: `{ "type": "replace", "replacements": string[] }` 或 `{ "type": "suggest", "message": string }`。
2. **洗牌词袋双字段对齐（`suggestions` + `action.replacements`）**：
   - 每条规则顶层显式提供非空地道中文替换词袋 `suggestions: string[]`（4~6 条贴合网文动作与感官的改写候选，与 `action.replacements` 同步），直接供 `selectShuffledSuggestions(ruleId, occurrenceIndex, chapterSeed, suggestions)` 做确定性无放回轮换推荐，彻底避免同一章多处命中同一八股词时永远推荐同一个首词。

---

## 三、开源参考与版权归属声明（MIT Attribution）

`ai-cliche-vocabulary.json` 中部分高频中文 AI 抽象词条的选词灵感参考了以下采用 **MIT License** 发布的开源去 AI 味项目（全部正则模式、分层作用域与中文小说具象替换词袋均由 Closure 面向虚构叙事场景独立重编）：

- `0xtresser/cn-humanizer` (MIT License)
- `ruodou233/de-ai-taste` (MIT License)
- `LifelongLazyLearner/qu-ai-wei` (MIT License)
- `shenxianpeng/no-ai-slop-zh` (MIT License)

`webnovel-12-slop-families.json`、`platform-audit-redline.json` 与 `adult-anti-greasy-slop.json` 均为 Closure 净室原创编写。
