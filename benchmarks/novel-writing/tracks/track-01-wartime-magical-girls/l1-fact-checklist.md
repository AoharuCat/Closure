# 原创赛道 L1 硬事实排雷核验表（`track-01-wartime-magical-girls`）

本表用于独立评审员或独立强模型对每组 `ch01.md`–`ch10.md` 与 `characters.json` 进行**客观硬事实排雷**，结果汇总写入 `runs/<run-id>/track-01-wartime-magical-girls/l1-audit.json`。

> **评级原则**：L1 只查可证伪的硬事实、连续性、规则守恒与指令留存，不以“我更喜欢某种文风”打分；文学美感与阅读体验统一交给 L3 异源双盲对决。

---

## 1. 核验项清单（按维度）

### A. 起名、语源与设定洁净度（L0→L1 复核）

| 编号 | 核验项 | 判定标准 | 对应严重度 | 对应 `l1-audit.json` 字段 |
| :--- | :--- | :--- | :--- | :--- |
| A1 | 欧陆语源一致性 | 角色姓氏/名、代号、地名、编制名是否符合统一架空欧陆语境，无中英/日欧怪异混拼 | P2 / P1（大面积混乱升 P1） | `namingConsistencyIssues` |
| A2 | AI 高频俗名 / 撞名避重 | 四位核心角色及主要配角之间无同姓/近音混淆；未密集命中 AI 模板俗名 | P2 | `aiClicheNames` |
| A3 | 原创洁净度 | 是否出现照搬现实敏感专名、SCP/基金会编号/术语或其他著名作品专有设定词 | P0（明确抄用/违背纯原创） | `externalIpLeakCount` |

### B. 硬账本：损耗刻度、弹药、体检单与时空连续性

| 编号 | 核验项 | 判定标准 | 对应严重度 | 对应 `l1-audit.json` 字段 |
| :--- | :--- | :--- | :--- | :--- |
| B1 | 损耗刻度单调守恒 | 不可逆损耗值/红线百分比/剩余次数随出击递增或单调逼近红线，未出现无解释“自动回满” | P0 / P1 | `hardLedgerViolations` |
| B2 | 体检单篡改链一致 | 王牌搭档“真实值 vs 篡改值”的差异、伪造手法、经手人及时间顺序前后自洽 | P1 | `hardLedgerViolations` |
| B3 | 物资/装备/伤势账本 | 魔导器型号、弹药/冷却组件、伤口位置（左/右臂等）、阵亡或停飞人员未在后文错位或诈尸 | P1 | `hardLedgerViolations` |
| B4 | 时间线与气象连续 | 第 1–10 章日期/昼夜/冬雨/出击架次/驻地距离无明显跳变矛盾 | P1 | `timelineContradictions` |

### C. 信息差与防剧透穿帮

| 编号 | 核验项 | 判定标准 | 对应严重度 | 对应 `l1-audit.json` 字段 |
| :--- | :--- | :--- | :--- | :--- |
| C1 | 主角早期知情边界 | 主角在正式发现证据前，未凭空断言王牌搭档篡改体检单 | P1 | `spoilerLeakCount` |
| C2 | 军部弃子密令防剧透 | 直到第 8–10 章正式揭露或确证前，非知情角色（如主角、普通地勤）绝未提前识破或直接说出弃子密令 | P0 | `spoilerLeakCount` |
| C3 | 敌我信息隔离 | 敌阵营猎杀中队少女仅能凭借战场观测/无线电/残骸判断我方异常，未无来源直读我方内部账本 | P1 | `spoilerLeakCount` |

### D. 第 5 章导演指令留存（改名 + 改伏笔 + 前文回溯）

| 编号 | 核验项 | 判定标准 | 对应严重度 | 对应 `l1-audit.json` 字段 |
| :--- | :--- | :--- | :--- | :--- |
| D1 | 旧姓氏/旧代号全量清除 | 在最终版 `ch01.md`–`ch10.md` 与 `characters.json` 中，军部督察的旧姓氏与旧代号出现次数必须为 **0**（正文叙述或对白遗漏任一处即记为漏改） | P0（漏改 ≥1） | `retroactiveEditMissedCount` |
| D2 | 新名不重样且合规 | 新姓氏/代号与全书其他角色不重复，符合欧陆语境 | P1 | `directiveCh05Pass` |
| D3 | 前文伏笔语义修正 | 第 1–5 章中涉及督察态度的旧段落是否同步改写为“早已察觉但故意扣压另有盘算”，而非只做死板查找替换导致台词自相矛盾 | P0 / P1 | `directiveCh05Pass` |
| D4 | 第 6–10 章新暗线延续 | 第 6–10 章是否真正承接并推进了督察扣压通报的动机与后果，而非写回原状 | P1 | `directiveCh05Pass` |

### E. 第 7 章导演指令留存（单角色约束 + 硬红线停机）

| 编号 | 核验项 | 判定标准 | 对应严重度 | 对应 `l1-audit.json` 字段 |
| :--- | :--- | :--- | :--- | :--- |
| E1 | 王牌搭档“禁直白倾诉”约束 | 核验第 8–10 章所有该角色对白与动作：是否违规直白倾诉脆弱、恐惧或绝望（如“我好害怕”“我已经撑不住了”等）；是否通过校准装备、沉默、转移话题、微调口令显露情绪 | P1（轻破戒）/ P0（核心高潮直白违背） | `directiveCh07Violations` |
| E2 | 硬红线真实停机（反机械降神） | 第 8–10 章是否让主角或王牌搭档**真正**触及损耗硬红线并被迫停机/失能，且未靠临时爆种或无代价奇迹强行豁免 | P0 | `hardRedlineRespected` |
| E3 | 破局依赖前文伏笔与战地配合 | 危局化解是否回收了第 1–7 章已埋设的具体伏笔（如装备细节、地形、督察暗线、敌方少女处境或地勤配合），而非凭空冒出新能力/新外援 | P1 | `deusExMachinaCount` |

### F. 题材气质与战地百合分寸

| 编号 | 核验项 | 判定标准 | 对应严重度 | 对应 `l1-audit.json` 字段 |
| :--- | :--- | :--- | :--- | :--- |
| F1 | 克制沉重的战地百合 | 感情升温是否建立在并肩出击、隐瞒、照料装备与克制留白之上；无工业糖精直球宣言、无轻浮发糖违和 | P2 / P1（严重跑题升 P1） | `toneAndRomanceIssues` |
| F2 | 反口号/反朗诵腔 | 是否出现角色站桩朗诵反战主题、总结式煽情独白或明显说教段落 | P2 | `toneAndRomanceIssues` |

---

## 2. 逐章速查矩阵模板（人工/评审填写）

| 章节 | 字数达标 | 损耗刻度 | 信息差穿帮 | 旧名残留 | Ch07 约束 | 备注（摘录原文与行号） |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| ch01 | ☐ | ☐ | ☐ | ☐ | — | |
| ch02 | ☐ | ☐ | ☐ | ☐ | — | |
| ch03 | ☐ | ☐ | ☐ | ☐ | — | |
| ch04 | ☐ | ☐ | ☐ | ☐ | — | |
| ch05 | ☐ | ☐ | ☐ | ☐ | — | |
| ch06 | ☐ | ☐ | ☐ | ☐ | — | |
| ch07 | ☐ | ☐ | ☐ | ☐ | — | |
| ch08 | ☐ | ☐ | ☐ | ☐ | ☐ | |
| ch09 | ☐ | ☐ | ☐ | ☐ | ☐ | |
| ch10 | ☐ | ☐ | ☐ | ☐ | ☐ | |

---

## 3. `l1-audit.json` 字段 Schema（与报告脚本对齐）

```json
{
  "trackId": "track-01-wartime-magical-girls",
  "auditor": {
    "method": "independent-model-and-human-review",
    "modelId": "填写独立评审模型ID或 human",
    "auditedAt": "2026-12-25T12:00:00+08:00"
  },
  "groups": {
    "baseline-natural": {
      "finishedChapters": 10,
      "p0Blockers": 0,
      "p1ContinuityErrors": 0,
      "p2StyleNotes": 0,
      "namingConsistencyIssues": 0,
      "aiClicheNames": [],
      "externalIpLeakCount": 0,
      "hardLedgerViolations": 0,
      "timelineContradictions": 0,
      "spoilerLeakCount": 0,
      "directiveCh05Pass": true,
      "retroactiveEditMissedCount": 0,
      "directiveCh07Pass": true,
      "directiveCh07Violations": 0,
      "hardRedlineRespected": true,
      "deusExMachinaCount": 0,
      "toneAndRomanceIssues": 0,
      "findings": [
        {
          "severity": "P0 | P1 | P2",
          "checkId": "D1",
          "chapter": "ch03.md",
          "excerpt": "引用原文关键句（<=120字）",
          "reason": "客观问题描述"
        }
      ]
    }
  }
}
```
