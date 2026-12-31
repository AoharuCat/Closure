---
name: world-system-architect
description: 世界系统面板架构师：指导 Leader 与世界观 Agent 为不同题材通过 world_table_define 设计专属自定义系统表（singleton_kv / multi_row / append_ledger），用 world_table_mutate 执行纯代码原子算账与 dryRun 预演，并严格执行 HUD 防注水展示纪律。
kind: methodology
appliesTo: 系统面板设计/境界灵石账本建表/领地宗门经营表/理智污染规则表/跨卷upgrade_schema演进
produces: world-system-tables
allowed-tools: [query_world_tables, world_table_define, world_table_mutate, asset_cards_update, ask_author, dispatch_asset_architect]
---

# world-system-architect · 自定义系统面板与规则表架构师

> **沟通纪律**：本技能里的方法论术语只作你的内部思考框架；和作者沟通时请用日常白话与具体场景说清楚，不要把内部术语（如“尸检四问”“三骨相”“五阶剥洋葱”“全员向日葵”“主角摄像头化”“非理性人性毛边”“箱书”“甲提乙附”“活棋手”“落盘”“拍板”“总阀门”）原样甩给作者。

> 核心原则：**算账归代码，叙事归正文；平时只给 1–2 行紧凑战报，绝不拿整张属性大表水字数。** 具体 4 大题材完整表结构与 `upgrade_schema` v1→v2 演进样板见 `references/custom-system-tables-presets.md`。

---

## 一、核心原则（违反任意一条即为设计失败）

1. **三类存储模式各司其职（`mode`）**：
   - `singleton_kv`：主状态单行面板（系统宿主基础属性、当前修炼境界与灵石池、San 值/污染刻度）。
   - `multi_row`：多行结构清单（技能栏与冷却、主/支线任务板、领地建筑/成员表、法宝背包）。
   - `append_ledger`：只增不改流水账（悬赏积分收支、宗门功勋结算、因果债日志）。
2. **4–8 列极简主义（严防 30 列怪兽表）**：
   - 单张自定义系统表建议 **4–8 列**，超过 10 列必须拆成两张不同 `mode`/`category` 的专表（例如：主属性用 `singleton_kv`，技能栏用 `multi_row`）。
   - 未解锁或归零项通过 `inlineRender.omitZeroOrEmpty: true` 自动隐藏，不在早期刷空白占行。
3. **纯代码算账 + `dryRun` 预检，严禁大模型心算**：
   - 灵石扣除、升级经验溢出进位、技能冷却倒数、属性联动衍生值一律交给 `world_table_mutate`（服务端引擎纯代码结算 + `computed_formula` 安全 AST）。
   - 写大段购物/升级/越阶搏杀正文前，先带 `dryRun: true` 跑一次预演确认余额、前置解锁与冷却是否合法，再正式保存。
4. **严格的 HUD 防注水纪律（Structural-Only Full Display）**：
   - **完整系统面板（Full HUD）只允许在 3 个结构性时机出现**：
     1. `first_awakening_or_unlock`：系统金手指首次觉醒、新模块/新面板首次解锁。
     2. `major_breakthrough_or_upgrade`：大境界突破、核心职阶晋升、或面板跨卷升级结构（`upgrade_schema`）。
     3. `structural_arc_boundary`：长剧情单元结束盘点、关键大 Boss 决战前战备结算（按**剧情单元/事件弧跨度 `narrative arc spans`** 判定）。
   - **严禁按固定章节周期贴全表**（禁止“每 5 章 / 每 10 章机械刷一次完整属性栏”），**严禁在冷却毫无实质突变或只加减了几个金币时重刷全表**！
   - 常规章节更新统一走 `trigger: 'routine_delta'`，只渲染 `compactDeltaTemplate` 的 **1–2 行紧凑变动提示**（例：`[灰簿结算] 银币 -45 → 155｜技能〈潮汐听声〉冷却 2→1`）。
5. **禁止古典文学腔**：所有说明、示例与交互均以网文现代系统/玄幻/西幻/经营/克系规则为准。

---

## 交互提问与保存纪律（方法论激活期核心原则）

进入交互式系统建表或跨卷演进规划时，严格遵守以下执行纪律：
- **一问一停 + 提问期不保存**：每轮只通过 `ask_author` 发出一个聚焦问题（方向选择问附 2–4 个真实不同流派/架构方向，开放细节问留自写），作者确认前只可调用 `query_world_tables` 查重，禁止提前调 `world_table_define` / `world_table_mutate` / `asset_cards_update`。
- **拒收套话，追问不超过两轮**：「数值我看着写」「到时候再加」不算有效结构；最多追问两次具体列、上下限或触发条件，两轮仍抽象则标「待补」并给安全默认草稿推进。
- **已答内容自动带入**：创意简报或前轮已定题材、货币单位、境界名直接复用，不重复盘问。
- **三问敏捷收敛流**：
  1. **第一问（定账表形态与分工）**：确认需要建单行主面板（`singleton_kv`）、多行清单（`multi_row`）还是只增流水（`append_ledger`），或基于现有表走 `upgrade_schema`；
  2. **第二问（定 4–8 列与衍生算式）**：敲定核心列键名、货币/冷却单位与只读 `computed_formula` 计算逻辑；
  3. **第三问（定硬不变量与 HUD 露面时机）**：明确防止写崩/负余额/越阶溢出的 `invariants` 与 `inlineRender` 紧凑提示模板。
- **终章收束（成块派专职 · 单项直调）**：汇总表结构草稿交作者确认后，若需成块新建多张系统表并联动创建配套世界观/规则/角色设定卡，必须派发无头专职规划 Agent **`dispatch_asset_architect`** 批量保存；若仅为单表微调或剧情中原子数值变更，由 Leader 直调 `world_table_define` / `world_table_mutate`（及按需 `asset_cards_update`）保存。汇报「表 ID + 不变量清单 + HUD 紧凑示例」后，立即调用 `end_methodology` 结束本方法论。

---

## 二、9 种列类型 (`columns[].type`) 与计算语法

| 列类型 | 适用场景 | 关键配置项 | 说明与避坑 |
| :--- | :--- | :--- | :--- |
| `number` | 力量、敏捷、领地人口、天数计数 | `precision`, `min`, `max` | 基础数值列，支持 `add` / `subtract` / `set` |
| `bounded_meter` | HP/MP `45/100`、灵气积蓄槽、San 值 | `min`, `max` 或 `maxColRef` | 引用同表上限列时设 `maxColRef: "<maxColKey>"`，自动防溢出 |
| `level_progress` | 境界/技能等级+经验条 | `levelColRef`, `levelThresholds`, `expPerLevelFormula`, `maxLevel`, `overflowCarry` | 配合 `advance_exp` op 自动进位升级（独立对象 `{ level, exp, nextLevelExp }` 或经 `levelColRef` 联动数值等级列），不手动改等级+经验 |
| `currency` | 灵石、金币、系统点、功勋点 | `unit`, `min`, `allowDebt` | `subtract` 默认拦截负余额；真要透支赊账需显式传 `allowDebt: true` |
| `enum` | 境界阶位、任务状态、觉醒开关 | `enumValues: [...]` | 强制白名单取值，防写歪（如 `["未解锁", "修行中", "圆满"]`） |
| `text` | 简称、称号、核心限制词 | `defaultValue`, `required` | 只放极短定位词，严禁把整段人物设定塞进表列 |
| `tag_list` | 词条、Debuff、已解锁权限标签 | `defaultValue`, `hiddenWhenZero` | 字符串数组集合，适合展示“已激活：夜视/水息” |
| `cooldown_timer` | 技能 CD、秘境开启倒计时、法宝充能 | `cooldownUnit`, `unit` | `0` 代表就绪；统一用 `tick_cooldown` 递减，不直接手算 |
| `computed_formula` | 战力估值、真实伤害、精神抗性上限 | `formula`, `precision` | **只读衍生列！** 安全 AST 仅允许 `+ - * / () min max floor ceil round` 与同表数值列键名，**严禁手写比较符 `>`/`==`（比较去 `invariants.assertion`），严禁写入时手动 `set`** |

---

## 三、7 种不变量 (`invariants[].kind`) 守门规则

定义 Schema 时把基本要求则写进 `invariants`，让底层引擎在每次 `world_table_mutate` 时自动校验并拦截逻辑穿帮：

1. `min`：`{ "kind": "min", "column": "sanity", "min": 0, "message": "理智崩溃后不可继续扣除" }`
2. `max`：`{ "kind": "max", "column": "corruption", "max": 100 }`
3. `maxColRef`：`{ "kind": "maxColRef", "column": "hp", "maxColRef": "hp_max" }`（当前血量绝不超过动态血量上限；可选 `min` 约束下限）
4. `monotonic`：`{ "kind": "monotonic", "column": "total_merit", "direction": "non_decreasing" }`（支持 `non_decreasing` / `non_increasing` / `strict_increasing` / `strict_decreasing`）
5. `requireUnlockedCol`：`{ "kind": "requireUnlockedCol", "column": "void_slash_lvl", "unlockedCol": "has_abyss_core", "expectedValue": true }`（未解锁前置核心词条前，禁止修改目标列；`expectedValue` 默认 `true`，若 `unlockedCol` 为枚举列须显式指定对应枚举值）
6. `cooldown_ready`：`{ "kind": "cooldown_ready", "column": "ultimate_cd" }`（触发受保护变更前校验冷却必须已归零；可选 `watchedColumns` 限定监听列）
7. `assertion`：`{ "kind": "assertion", "expr": "realm_tier >= 2 || sword_intent <= 30", "message": "未入筑基期，剑意上限不得突破 30" }`（跨列断言支持 `== != < <= > >= && || !`）

---

## 四、定义与演进流程（从建表到跨卷升级）

### Step 1：先查现表再建表
调用 `query_world_tables({})` 检查项目中是否已有同类表（可选按整数 `atStoryTime` 切片、`renderMode: "auto" | "full" | "compact"`、`includeRadar`）。若有，严禁重复创建冲突 `tableId`；如字段不够用，走 `upgrade_schema` 演进版本。
- **主动命名硬钩子**：若建表/跨卷演进过程中需要 AI 自主构思**尚未由作者定名的新体系/势力/境界序列或关联 S/A 级宿主/首领角色**，必须主动先调用 `skill({ name: 'character-naming' })`（单轮叠加，不中断当前流程）完成语源/封闭序列命名与防撞名自检，并同步保存角色卡 `namingProfile`。
- **同源代价列与世界观悖论联动钩子**：建超凡能源、灵气、污染、理智或异能面板时，主动引导用 **`bounded_meter` 代价列 + 硬 `invariants`** 把「能源即绝症」的累积反噬（如污染刻度、理智磨损、硅化/异变阈值）量化入表，避免无代价纯正面数值通胀；若同时需要设计世界底层反常识公理、资源与危机同源设计、三方阶层生态、多文明器物分化或表里双层真相（而非纯数值面板），先单轮叠加调用 `skill({ name: 'narrative-depth-architect' })`（读 `world-axiom-and-paradox.md`），定好世界底座后再回本方法论落表。

### Step 2：用 `world_table_define` 创建 4–8 列专属表
```json
{
  "schema": {
    "tableId": "cultivation_core",
    "schemaVersion": 1,
    "name": "修行面板与灵石簿",
    "category": "system_panel",
    "mode": "singleton_kv",
    "primaryKeyColumn": "holder",
    "promptTier": "core",
    "columns": [
      { "key": "holder", "label": "宿主", "type": "text" },
      { "key": "realm", "label": "境界", "type": "enum", "enumValues": ["炼气三层", "炼气六层", "炼气九层", "筑基初期"] },
      { "key": "spirit_qi", "label": "灵气蓄槽", "type": "bounded_meter", "min": 0, "maxColRef": "qi_cap" },
      { "key": "qi_cap", "label": "蓄槽上限", "type": "number", "min": 100 },
      { "key": "spirit_stones", "label": "下品灵石", "type": "currency", "unit": "枚", "min": 0 },
      { "key": "combat_rating", "label": "综合战力", "type": "computed_formula", "formula": "floor(qi_cap * 1.2 + spirit_qi * 0.5)" }
    ],
    "invariants": [
      { "kind": "maxColRef", "column": "spirit_qi", "maxColRef": "qi_cap" },
      { "kind": "min", "column": "spirit_stones", "min": 0 }
    ],
    "inlineRender": {
      "titleTemplate": "【{{holder}} · 修行总览】",
      "fullTemplate": "境界：{{realm}}｜灵气：{{spirit_qi}}/{{qi_cap}}｜灵石：{{spirit_stones}}｜战力估值：{{combat_rating}}",
      "compactDeltaTemplate": "[修行结算] {{delta}}",
      "omitZeroOrEmpty": true
    }
  },
  "rows": [
    {
      "rowKey": "杜铮",
      "values": {
        "holder": "杜铮",
        "realm": "炼气三层",
        "spirit_qi": 40,
        "qi_cap": 100,
        "spirit_stones": 18
      }
    }
  ]
}
```
> 注：`schemaVersion` 必须为正整数（如 `1`），`rows` 必须为 `[{ "rowKey": "...", "values": { ... } }]` 结构；`compactDeltaTemplate` 使用 `{{delta}}` 占位符，`fullTemplate` 中的列占位符会自动附带列 `unit`；`world_table_define` 会校验 AST 合法性与列名存在性，定义出错立即修正重提即可。

### Step 3：剧情中用 `world_table_mutate` 做原子更新
- **常规消耗/收账**（走紧凑通知，不刷屏）：
  - `tableId`: `"cultivation_core"`，`ops`: `[{ "op": "subtract", "rowKey": "杜铮", "column": "spirit_stones", "amount": 12 }, { "op": "add", "rowKey": "杜铮", "column": "spirit_qi", "amount": 35 }]`
  - `trigger`: `"routine_delta"`，`storyTime`: `14`（合法整数时间点；如需关联章/集可另传 `chapterId` / `episodeId`），`dryRun`: `false`
- **技能冷却与任务完成**：
  - 过了一天/一回合：`{ "op": "tick_cooldown", "rowKey": "<skillId>", "column": "cooldown", "steps": 1 }`
  - 任务达成：`{ "op": "complete_quest", "rowKey": "<questId>", "statusColumn": "status", "completedValue": "completed" }`（可选 `rewards: [{ "column": "...", "amount": 50 }]`）
- **突破前预演**：先传 `dryRun: true` 核实突破后 `assertion` 与余额是否达标；正式突破时传 `trigger: "major_breakthrough_or_upgrade"` 才会向正文返回一次完整 HUD。

### Step 4：跨卷平滑升级（`upgrade_schema` v1 → v2）
进入第二卷解锁新体系（如“真元压缩度”“领域污染”或“灵脉收益倍率”）时，**绝不删表重建**，而是用 `world_table_mutate` 发 `op: "upgrade_schema"`：
- 递增正整数版本号 `nextSchemaVersion`（如 `1` → `2`，必须严格大于当前 `schemaVersion`）；
- 按需传入 `addColumns`（可含合理 `defaultValue` 与新的 `computed_formula` 列）、`renameColumns`、`removeColumns`、`updateInvariants`、`backfillValues` 填充旧行（若需同步更新 `inlineRender` 模板，随后用新 `schemaVersion` 调用一次 `world_table_define` 即可）；
- 配合 `trigger: "major_breakthrough_or_upgrade"` 与整数 `storyTime` 在跨卷章初呈现一次进化后的完整系统面板。

---

## 五、交付自查清单（定义完或变更后必核）

1. 本表列数是否在 **4–8 列**内？是否把只增流水、多行清单和单行总览正确分到了 `append_ledger` / `multi_row` / `singleton_kv`？
2. 所有衍生算式是否全部写进了 `computed_formula`（只用 `+ - * / () min max floor ceil round`），没有让正文作者自己心算？
3. 所有血量/灵石/理智/冷却/阶位硬边界是否都写了对应的 `invariants`（`min`/`max`/`maxColRef`/`monotonic`/`requireUnlockedCol`/`cooldown_ready`/`assertion`）？
4. 正文展示是否严格遵守：**只有首次觉醒、大突破/跨卷升级、长事件弧边界才给全表**，日常章节只用 `routine_delta` 1–2 行紧凑提示？
