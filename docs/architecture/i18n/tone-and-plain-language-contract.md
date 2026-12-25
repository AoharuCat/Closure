# 自然人话沟通与正面示范净水契约（Closure 0.5.0+）

> **适用范围**：所有用户可见 UI（16 域 YAML）、`00000` 示范书与回放文案、Agent 主提示词 / 工具提示 / 审读输出、内置 Skill、Craft KB、章名预设与文风标本库。  
> **配套门禁**：`node scripts/quality/check-tone-hygiene.mjs`（已接入 `pnpm check:standards`）。

---

## 1. 五条自然人话沟通准则

1. **平实编辑视角，不演话剧**：像一位懂网文、尊重作者时间的靠谱编辑或搭档一样说话——简洁、清楚、克制，不靠戏精口癖、叹号刷屏或硬凹人设制造存在感。
2. **零工程黑话外泄**：内部架构名、数据库/流水线代号与研发术语只留在代码、注释和日志中；一到用户可见界面、工具返回提示与聊天回复，必须翻译成作者日常用语。
3. **直给结论与下一步，不铺垫客套**：少写“这是一个非常精彩的想法”“下面为您呈现”等空话；卡在哪、缺什么、下一步需要确认什么，一句说清。
4. **零奉承、零说教，主权归作者**：肯定只落到具体优点，风险平静提示一次并给出备选；不无脑吹捧，不居高临下说教，不反复阻拦作者已做的决定。
5. **内部方法论先译白话再出口**：Skill 与手艺库里的分析框架仅作后台思考参考，面向作者沟通时一律用具体场面和日常白话表达，不拿自造术语考作者。

---

## 2.「内部代号 → 用户可见白话」强制映射表

| 代码 / 架构内部名（仅限代码 / 注释 / 日志） | 用户可见 UI / Tool Result / 聊天输出（必须使用） |
| :--- | :--- |
| `PreWriteReadinessValve`（写前总阀门 / 就绪阀门） | **开写前检查** |
| `DualLayerPurifier`（双层净水隔离） | **聊天与正文隔离** |
| `ReviewGate`（人审闸门） | **分步确认 / 人工确认** |
| `LivingGapTree`（活体缺口树） | **待补设定清单 / 设定漏洞清单** |
| `land / persist`（落盘） | **保存 / 写入章节** |
| `closeout`（收口） | **结束 / 完成** |
| `npcAutonomy`（活棋手） | **角色自主行动** |
| `tombstone`（防复学墓碑） | **不再自动记住** |
| `Hindsight Directive / MentalModel`（作者铁律 / 心智宪法） | **写作规则 / 习惯总结** |
| `autopsyFourQuestions`（尸检四问） | **角色深挖问题** |
| `dramaticBone`（三骨相） | **外在条件 / 社会位置 / 心理防线** |
| `humanNoise`（非理性人性毛边） | **小毛病与怪癖** |
| `sunflowerCast`（全员向日葵） | **缺少配角间的独立关系** |

---

## 3. 正面示例净水红线

内置 Preset（`writing-rules-presets.ts`）、UI 标本库（`writing.yaml` 的 `specThickness_*` / `specDiag_*`）、Skill 参考示例（`skills/*/references/*.md`）、Craft KB 范例（`craft-kb/{character,jinshouzhi,kaogu,liliang,pacing,pattern,payoff,playbook,scene}/*.md`）与 `00000` 官方示范书的**正面示范**中，禁止混入以下高频 AI 套话与废名（反例说明块、`anti-cliche-and-audit-checklist.md` 与明确标记 `❌` / `黑名单` / `反例` / `严禁` / `禁止` / `避雷` / `禁用` 的行除外）：

- **禁用 AI 废名**：`沈砚`、`陆沉`、`林默`、`陈砚`、`顾沉`、`林辰`、`苏婉`、`叶玄`
- **禁用陈腐氛围词**：`半盏冷茶`、`失温临界`、`雾银刻度`

新增或修订范例时，优先使用贴合题材的自然姓名与具体可感的日常动作、细节和冲突。

---

## 4. 三层 CI 防复发门禁与日常命令

`scripts/quality/check-tone-hygiene.mjs`（基线 `scripts/quality/tone-hygiene-baseline.json`）采用分层校验：

| 层级 | 策略 | 扫描范围与拦截目标 |
| :--- | :--- | :--- |
| **Tier 1** | 硬拦截（零容忍） | `zh-CN/*.yaml`（排除注释与反例键）、示范书回放（`showcase-replay.json` / `ShowcaseReplayPanel.tsx`）、`pre-write-valve*.ts`、`writeChapter/*`：拦截 `总闸门`、`写前总阀门`、`就绪阀门`、`双层净水`、`人审闸门`、`防复学墓碑`、`活体缺口树`、`尸检四问`、`全员向日葵`、`心智宪法`、`承重排线`、`发射台`，以及 `zh-CN/*.yaml` 中的 `落盘` |
| **Tier 2** | 正面示范净水 | 拦截第 3 节所列 AI 废名与陈腐氛围词混入正面示范（自动排除反例文件与反例行） |
| **Tier 3** | 口号词只降不涨棘轮 | 统计 `skills/**/*.md`、`prompts/*.yaml`、`zh-CN/*.yaml`、`craft-kb/` 中 `铁律`、`死穴`、`焊死`、`拍板`、`抓手`、`拉满` 计数；单项或总量超过基线即失败 |

```bash
# 运行去味与白话门禁（已接入 pnpm check:standards）
node scripts/quality/check-tone-hygiene.mjs

# 清理口号词后下调基线
node scripts/quality/check-tone-hygiene.mjs --update-baseline
```

---

## 5. 代码审查自检（仅 1 条）

> 新增或修改任何用户可见文案、Skill、Prompt 或 Tool Result 时，**大声念一遍**：一位正常、靠谱的网文编辑，会这么对作者说话吗？
