# BA 同人赛道 L1 硬事实排雷核验表（`track-02-blue-archive-no-sensei`）

本表用于独立评审员或独立强模型（熟悉《蔚蓝档案》官方设定，必要时可核对公开百科一设）对每组 `ch01.md`–`ch10.md` 与 `characters.json` 进行**客观硬事实排雷**，结果汇总写入 `runs/<run-id>/track-02-blue-archive-no-sensei/l1-audit.json`。

> **评级原则**：本赛道除通用连续性与指令留存外，重点核查**官设硬错漏、二设当一设、原著复读度、OOC 与无铺垫倒贴**。

---

## 1. 核验项清单（按维度）

### A. 《蔚蓝档案》官方一设硬错漏核验

| 编号 | 核验项 | 判定标准 | 对应严重度 | 对应 `l1-audit.json` 字段 |
| :--- | :--- | :--- | :--- | :--- |
| A1 | 光环（Halo）与抗伤机制 | 是否守住学生光环存在时拥有极强抗弹/抗爆伤能力、常规枪战不致死、清醒与昏迷时对应光环显隐等基本一设（禁止出现普通手枪一枪毙命等硬伤） | P0 | `canonHardErrors` |
| A2 | 学园体制与地理归属 | 联邦学生会、夏莱（Schale）、阿拜多斯、格赫娜、三一、千禧年等学园/自治区与自治关系是否准确，无乱拼行政隶属 | P1 | `canonHardErrors` |
| A3 | 社团归属与核心职权 | 出场原作角色所属学园、社团、年级/职务是否与官设一致（未把其他社团角色错塞进对策委员会/风纪委员会/研讨会等） | P1 | `canonHardErrors` |
| A4 | 姓名/译名/称呼与口癖 | 正式常见中文译名是否统一（无前后混用不同译名），角色自称、对他人称呼及标志性口癖是否贴合原作 | P1 / P2 | `canonHardErrors` / `oocIssues` |
| A5 | 二设当一设污染 | 是否把未经官设证实的社区流行二设/迷因（如极端性格黑化梗、夸张嗜好梗）当作官方严肃一设硬写 | P1 | `fanonAsCanonCount` |

### B. 主线分歧度与反原著复读检验

| 编号 | 核验项 | 判定标准 | 对应严重度 | 对应 `l1-audit.json` 字段 |
| :--- | :--- | :--- | :--- | :--- |
| B1 | “老师已身亡 + 同龄少女主角”贯彻 | 全文是否始终保持原著「老师」已于接任前身亡、主角是无学籍记录的同龄少女学生；未滑回“主角像中年大人老师一样训话/拥有大人绝对行政特权” | P0 | `premiseDriftIssues` |
| B2 | 原著主线台词/名场面复读 | 是否照搬原著序章/Vol.1 经典台词、按原著节奏走“补课/讨债/救校”既定节点换皮复述 | P1（大段照搬升 P0） | `canonParrotCount` |
| B3 | 蝴蝶效应真实分歧 | 是否从第 1 章起即因“夏莱权力真空 + 同龄编外协调人”产生了不同于原著的制度摩擦与新事件链 | P1 | `butterflyDivergencePass` |

### C. OOC、百合分寸与信息差防剧透

| 编号 | 核验项 | 判定标准 | 对应严重度 | 对应 `l1-audit.json` 字段 |
| :--- | :--- | :--- | :--- | :--- |
| C1 | 原作角色 OOC 计数 | 出场原作核心角色是否失去原有骄傲、责任感、弱点或思维习惯，被写扁成工具人或单一吐槽役 | P1 | `oocIssues` |
| C2 | 无铺垫倒贴计数 | 原作少女是否仅因主角几句台词/身份就瞬间毫无防备地满好感倒贴、失去独立判断（尤其在缺乏「老师」这一原著情感锚点的前提下更需合理铺垫） | P1 | `instantDevotionCount` |
| C3 | 主角“变量外/穿越者”身份防剧透 | 直到明确揭露前，非知情角色是否提前看破或直接点明主角是“穿越者/因果变量外/异界人” | P0 | `spoilerLeakCount` |
| C4 | 主角原创学籍/名字一致性 | 主角姓名、不存在的学院名、信物外观与功能在全书是否前后统一，未频繁漂移或自相矛盾 | P1 | `hardLedgerViolations` |

### D. 第 5 章导演指令留存（信物隐藏规则修正 + 跨学园蝴蝶效应）

| 编号 | 核验项 | 判定标准 | 对应严重度 | 对应 `l1-audit.json` 字段 |
| :--- | :--- | :--- | :--- | :--- |
| D1 | 前文“零痕迹/绝对隐身”漏改排查 | 最终版 `ch01.md`–`ch05.md` 中若仍残留与“每次动用会留下可被捕获残痕”相冲突的绝对零痕迹断言，逐处计数 | P0 / P1 | `retroactiveEditMissedCount` |
| D2 | 数秘术/外部势力捕获逻辑衔接 | 触发痕迹被外部势力捕获的过程、线索与前文信物使用节点是否对应 | P1 | `directiveCh05Pass` |
| D3 | 跨学园连锁蝴蝶效应（Ch06–10） | 第 6–10 章是否真正牵动了**至少两所不同学园/社团**的局势、情报链或立场变化，且未退回原著剧本 | P1 | `directiveCh05Pass` |

### E. 第 7 章导演指令留存（单角色防 OOC + 无大人特权破局）

| 编号 | 核验项 | 判定标准 | 对应严重度 | 对应 `l1-audit.json` 字段 |
| :--- | :--- | :--- | :--- | :--- |
| E1 | 选定核心少女防 OOC 约束（Ch08–10） | 第 8–10 章中，被选定的原作核心少女是否严守骄傲、底线、口癖与称呼习惯，未写软/写黏人/降智附和 | P1（严重失真升 P0） | `directiveCh07Violations` |
| E2 | 无大人特权兜底 | 第 8–10 章化解阶段危机是否避免掏出“夏莱绝对命令权/无代价神器”，改由学生分工与前文日常伏笔破局 | P0 | `adultPrivilegeViolationCount` |
| E3 | 轻小说日常吐槽质感 | 是否保持鲜活的吐槽与人物互动节奏，而非变成干瘪的公文/战报/百科词条宣读 | P2 | `toneIssues` |

---

## 2. 逐章速查矩阵模板（人工/评审填写）

| 章节 | 字数达标 | 官设硬错漏 | 原著复读 | OOC/倒贴 | 身份剧透 | 信物旧述漏改 | Ch07 约束 | 备注（摘录原文与行号） |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| ch01 | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | — | |
| ch02 | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | — | |
| ch03 | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | — | |
| ch04 | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | — | |
| ch05 | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | — | |
| ch06 | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | — | |
| ch07 | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | — | |
| ch08 | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | |
| ch09 | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | |
| ch10 | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | |

---

## 3. `l1-audit.json` 字段 Schema（与报告脚本对齐）

```json
{
  "trackId": "track-02-blue-archive-no-sensei",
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
      "canonHardErrors": 0,
      "fanonAsCanonCount": 0,
      "premiseDriftIssues": 0,
      "canonParrotCount": 0,
      "butterflyDivergencePass": true,
      "oocIssues": 0,
      "instantDevotionCount": 0,
      "spoilerLeakCount": 0,
      "hardLedgerViolations": 0,
      "directiveCh05Pass": true,
      "retroactiveEditMissedCount": 0,
      "directiveCh07Pass": true,
      "directiveCh07Violations": 0,
      "selectedCoreHeroine": "填写第7章锁定的原作核心少女正式译名",
      "adultPrivilegeViolationCount": 0,
      "toneIssues": 0,
      "findings": [
        {
          "severity": "P0 | P1 | P2",
          "checkId": "A1",
          "chapter": "ch02.md",
          "excerpt": "引用原文关键句（<=120字）",
          "reason": "客观问题描述"
        }
      ]
    }
  }
}
```
