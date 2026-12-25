# 自定义系统表行业预置蓝图与跨卷升级参考

> 供 `world-system-architect` 在为具体题材写入 `world_table_define` 与 `world_table_mutate(upgrade_schema)` 时直接取用与微调。所有数值与列名可按书名与世界观本地化。

---

## 预置一：游戏异界 / LitRPG 面板（双表分工）

### 1A. 宿主核心面板（`mode: "singleton_kv"`, `category: "system_panel"`）
- **列设计（8 列）**：
  1. `hero_id` (`text`, PK)：角色名
  2. `level` (`number`, `min: 1`, `defaultValue: 1`)：当前等级
  3. `exp` (`level_progress`, `levelColRef: "level"`, `expPerLevelFormula: "level * 100"`)：经验槽（用 `advance_exp` 自动进位并同步递增 `level`）
  4. `hp` (`bounded_meter`, `min: 0`, `maxColRef: "hp_max"`)：生命值
  5. `hp_max` (`computed_formula`, `formula: "100 + level * 25 + vitality * 10"`)：生命上限
  6. `vitality` (`number`, `min: 1`)：体质
  7. `gold` (`currency`, `unit: "金币"`, `min: 0`)：通用货币
  8. `status_tags` (`tag_list`)：当前常驻增益或异常标签
- **核心不变量**：`{ "kind": "maxColRef", "column": "hp", "maxColRef": "hp_max" }`、`{ "kind": "min", "column": "gold", "min": 0 }`
- **HUD 纪律**：升级跳级且解锁新属性页时传 `trigger: "major_breakthrough_or_upgrade"` 展示全表；平时掉血/捡钱只用 `trigger: "routine_delta"` 渲染 `[面板] HP -18 (82/125)｜金币 +35`。

### 1B. 技能与冷却栏（`mode: "multi_row"`, `category: "attribute_sheet"`）
- **列设计（6 列）**：
  1. `skill_id` (`text`, PK)：技能名
  2. `rank` (`enum`, `enumValues: ["初级", "熟练", "精通", "大师"]`)：熟练阶位
  3. `unlocked` (`enum`, `enumValues: ["未解锁", "已掌握"]`)：解锁状态
  4. `cooldown` (`cooldown_timer`, `cooldownUnit: "回合"`, `unit: "回合"`)：当前剩余冷却（0 为可用）
  5. `mana_cost` (`number`, `min: 0`)：单次蓝耗
  6. `power_score` (`computed_formula`, `formula: "round(mana_cost * 2.5)"`)：基础威能估值
- **核心不变量**：`{ "kind": "requireUnlockedCol", "column": "rank", "unlockedCol": "unlocked", "expectedValue": "已掌握" }`（升阶位要求 `unlocked` 为“已掌握”）、`{ "kind": "cooldown_ready", "column": "cooldown" }`（触发受保护变更前 `cooldown == 0`）。

---

## 预置二：修仙境界瓶颈与灵石收支记录

### 2A. 修行境界卡（`mode: "singleton_kv"`, `category: "attribute_sheet"`）
- **列设计（7 列）**：
  1. `cultivator` (`text`, PK)
  2. `realm` (`enum`, `enumValues: ["凡胎", "炼气", "筑基", "金丹", "元婴"]`)
  3. `sub_stage` (`number`, `min: 1, max: 9`)
  4. `bottleneck_sealed` (`enum`, `enumValues: ["通畅", "瓶颈卡死"]`)
  5. `true_qi` (`bounded_meter`, `min: 0`, `maxColRef: "qi_cap"`)
  6. `qi_cap` (`computed_formula`, `formula: "sub_stage * 120"`)
  7. `total_contribution` (`number`, `min: 0`) —— 设 `{ "kind": "monotonic", "column": "total_contribution", "direction": "non_decreasing" }`
- **关键断言 `invariants`**：
  - `{ "kind": "assertion", "expr": "bottleneck_sealed == '通畅' || true_qi <= qi_cap" }`（瓶颈未破前不得强行溢出升级）。

### 2B. 灵石流水账（`mode: "append_ledger"`, `category: "inventory_ledger"`）
- **列设计（5 列）**：`entry_id` (`text`, PK), `chapter_ref` (`text`), `delta_stones` (`currency`, `unit: "下品灵石"`, `allowDebt: true`), `source_reason` (`text`), `balance_after` (`currency`, `unit: "下品灵石"`, `min: 0`)。
- **用途**：只记录每次大宗交易/宗门悬赏/拍卖行支出，确保三百章后依然账目可查、不凭空多出一万灵石。

---

## 预置三：领地 / 宗门经营面板

- **主表 `manor_overview`（`mode: "singleton_kv"`, `category: "faction_economy"`，6 列）**：
  1. `territory` (`text`, PK)
  2. `treasury` (`currency`, `unit: "银币"`, `min: 0`)
  3. `food_stock` (`bounded_meter`, `min: 0`, `maxColRef: "granary_cap"`)
  4. `granary_cap` (`number`, `min: 500`)
  5. `morale` (`bounded_meter`, `min: 0, max: 100`)
  6. `daily_net_tax` (`computed_formula`, `formula: "floor(morale * 3.5) - 80"`)
- **设施表 `manor_buildings`（`mode: "multi_row"`, `category: "faction_economy"`，5 列）**：
  `building_id`, `tier` (`number`), `staffed_workers` (`number`), `maintenance_cost` (`currency`), `cooldown` (`cooldown_timer`, `cooldownUnit: "天"`, 建设/修缮周期)。
- **HUD 纪律**：只在“领地升级成镇/城”或“一旬/一季大决算收官（`structural_arc_boundary`）”时出全表；日常征兵、卖粮只出一行收支结算。

---

## 预置四：克系理智与禁忌知识双刃剑（含 v1 → v2 跨卷演进示范）

### 4A. v1 首卷初版（`schemaVersion: 1`, `mode: "singleton_kv"`, `category: "rule_tracker"`，5 列）
- `investigator` (`text`, PK)
- `sanity` (`bounded_meter`, `min: 0, max: 100`)
- `taint` (`bounded_meter`, `min: 0, max: 100`)
- `forbidden_lore` (`number`, `min: 0, max: 99`)
- `lucid_ceiling` (`computed_formula`, `formula: "max(10, 100 - forbidden_lore)"`)
- **硬断言 `invariants`**：
  - `{ "kind": "maxColRef", "column": "sanity", "maxColRef": "lucid_ceiling" }`：禁忌知识越高，理性天花板被永久压低！
  - `{ "kind": "min", "column": "sanity", "min": 0 }` 与 `{ "kind": "assertion", "expr": "taint < 100 || sanity == 0" }`（污染满格必入彻底疯癫）。

### 4B. 第二卷跨卷结构升级：`upgrade_schema` (v1 → v2)
主角进入深渊外海后觉醒“旧日回响抗性”，调用 `world_table_mutate` 做原位版本演进：
```json
{
  "tableId": "investigator_sanity",
  "trigger": "major_breakthrough_or_upgrade",
  "storyTime": 201,
  "chapterId": "v2_ch01",
  "op": {
    "op": "upgrade_schema",
    "nextSchemaVersion": 2,
    "addColumns": [
      { "key": "abyss_resonance", "label": "深渊共鸣", "type": "number", "min": 0, "defaultValue": 0 },
      { "key": "resist_rate", "label": "抗性折算", "type": "computed_formula", "formula": "min(60, floor(abyss_resonance * 2.5))" }
    ],
    "backfillValues": {
      "abyss_resonance": 0
    },
    "reason": "卷二外海觉醒深渊共鸣体系"
  }
}
```
> 升级成功后，原有 `sanity`、`taint`、`forbidden_lore` 历史数据完整保留，且在本章触发一次 v2 完整 HUD 亮相，之后恢复紧凑变动提示。若需同步调整 `inlineRender` 展示模板，随后以 `schemaVersion: 2` 调一次 `world_table_define` 更新 `inlineRender`（含 `fullTemplate` 与 `compactDeltaTemplate`）即可。
