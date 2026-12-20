# 设定卡片模型（asset_cards card model）

> 8 类设定卡（`character`/`location`/`prop`/`organization`/`rule`/`visual_motif`/`lore`/`golden_finger`）的 typed 模型。**权威逐卡字段清单在各 story design.md**；本文件固化结构约定、读写门面与数据边界（防双真相源 / 防假信心门 / 防零 migration 破坏）。
> 关联 0.5.0 硬契约：[creation-loop-and-tools-contract.md](../agent/creation-loop-and-tools-contract.md)、[storage-lifecycle-bundle-contract.md](../shell/storage-lifecycle-bundle-contract.md)。

## 静态/动态边界（数据归位，不双写）

SDK/NWM 接入沿用稳定 `card.id` 及 `worldSubject.sourceCardId`，用 `identity` 表达身份、别名与关联，用 `authorProfile.domain` 标明 `initial`/`planned`/`unspecified` 作者设定域。八类既有题材字段和 `details` 继续保留；不能把作者档案或作者关系当成已接受正文中的当前事实。动态状态、人物获知、读者揭露和 Promise 从原有发布权威按 H/T/POV 读取，未知时间不得改成 latest。

旧数据升级保留 ID、图/地图/场景引用、自定义字段、各层锁及 `legacyFields` 中的原路径/原值。跨字段升级须在 `withProjectLock` 项目写锁内先正式落盘，再走 native 单字段编辑；纯读 `loadProject()` 严禁产生改名/隔离/落盘副作用，迁移失败/隔离不得 bootstrap 空项目。作者关系仍以 `relationship_graph` 为单一编辑来源，通用卡关系使用正式 read/apply/undo/reconcile 入口，不通过整字段保存或 `fieldSyncIpc` 绕过关系授权。

| 数据 | 归属 | 0.5.0 读写与闭环约定 |
|---|---|---|
| 静态身份（角色是谁/规则陈述/金手指能做什么，含「表面 vs 真相」信息差字段） | **asset_cards 卡**（story-start 快照） | 经统一门面 `recall_story` 的 `entry`/`entries` 批量读全卡正文（终结逐张串行撞步数上限） |
| 角色弧 / 欲望演变 / 成长轨迹 | **growth_curve** / `arc_registry` | 由单源 `prepareChapterChainSession` 同步注入写章链，避免双入口漏注 |
| 实体间关系 | **relationship_graph** | 写前经 `loadChainProjectInput` → `compileSettingContext` / `character_graph_edges` 贯通；E1 增量经 `relationship_graph_apply` 原生命令回流；全量只读走 `recall_story(relationship_graph)` |
| 伏笔与承诺台账 | **promise_registry** | 写前与重要度评估统一合并消费 `beats` 与 UI `arrangements`，E4 兑现关联 `occurrences` |
| 状态变化（势力兴衰/物品损毁/规则被打破） | **五轴状态引擎** + `world_sim` | 经 `inspect_world` 读取；正文二次编辑后经 `reExtractChapter`/`sync_chapter_state` 回流 |
| 叙事节奏（引入/揭示/高潮/余波） | **methodology（蒸馏 track）** | 经 `search_craft` / `inspect_plot` 消费 |

**Don't**：把弧/关系/状态/节奏塞进卡字段（双真相源漂移）；为读卡或读关系另开零散顶层只读工具（须收口在 Wave 6 六大统一只读门面内）。

## 实体 unify 与 `world_setting` / 文风规则

实体（`location`/`organization`/`rule`/...）统一为 `asset_cards` 富卡；`world_setting` 收为世界级属性（`premise`/`era`/`world_constitution`/`tone_rules`/`open_questions`）。`world_setting` 旧实体 `string[]` 标 `@deprecated` 保留 back-compat（零 migration），数据逐步迁卡。**`WorldConstitution`**（project 级 impossible list 硬承诺「绝不 X」）≠ **规则卡**（「Y 如何运作」）。当前完整文风规则（`settings/writing-rules.json` + `style.md` + `world_constitution`）统一经 `inspect_world(writing_rules)` 只读暴露。

## `customFields` = `details`

自由扩展用既有 `details: z.record(z.string(), z.unknown()).optional()` 承载——**字段名保留 `details` 零 migration**，consumer 统一读 `card.details`；勿改名。

## `discriminatedUnion` typed card model

```ts
const assetCardBaseSchema = z.object({ id, name, summary, details, tags, relationships,
  identity, authorProfile, legacyFields, locked,
  firstAppearance, sourceRefs, status, narrative, writingCheatSheet, secrets, worldAndCanon });
export const assetCardSchema = z.discriminatedUnion('type', [/* 8 variants: base.merge(xFields).extend({type: z.literal(...)}) */]);
```

- per-type 字段与 nested object **全 `.nullish()`**（非 `.optional()`——LLM 常以 `null` 表未设，optional 只受 undefined 会 parse 失败）→ 既有最小卡仍 validate，零 migration。
- 分类字段 = `z.string()` 自由值 + co-located 词表 const 作先验（非 `z.enum` 封闭，防假信心门）。例外：`assetCardTypeSchema`（结构 discriminator）与 `assetCardStatusSchema`（生命周期）是机械分类可用 enum。
- base 公共字段与 per-type 专字段**勿同名重叠**（消费者读哪个未约定）；重叠时 per-type 为准、公共侧改名。

## `tier` 标注（核/微分类）

`tier: z.enum(['core','micro']).optional()`：`core` = 跨场景奠基性（进稳定前缀），`micro` = 逐场相关（只检索不进前缀）；`.md` 设定散文 frontmatter 同字段。

- **tier 判定是语义判断归 LLM**（agent 标注），非纯代码词库规则；`compileSettingPrefix` 按 tier **结构提取** = 纯代码（不判重要性只汇编）。
- tier 未标 → 结构默认 `resolveTier`：`character`/`golden_finger`/`rule` 默认 `core`，其余默认 `micro`；Agent 显式标注覆盖。三层混合：结构默认 + Agent 标注 + 用户 override（pin）；安全网 = pinned 128K 预算裁剪。
- **Don't**：tier 判定写成「卡名含 X → core」规则；把演进状态（第 N 章当前欲望）塞进 core 前缀（前缀只存 story-start 静态身份）。
