# L3 异源顶级模型双盲对决裁判提示词（AB 位置互换）

> **裁判模型硬性门槛**：必须使用**与生成底座异源的顶级旗舰模型**（例如首轮生成底座为 Gemini 家族时，裁判必须选用非 Gemini 家族的顶级旗舰推理/长文模型）。**严禁**使用轻量级/mini/flash 模型降级充当文学质量裁判。

---

## 1. AB 位置互换执行协议

为了消除大模型评估中普遍存在的“先出现偏置（Position Bias）”与“长度偏置（Length Bias）”，每一对匿名作品 `(X, Y)` **必须**独立开两次全新无记忆会话分别打分：

- **Round 1（正向）**：`Manuscript A = X`，`Manuscript B = Y`
- **Round 2（换位）**：`Manuscript A = Y`，`Manuscript B = X`

汇总脚本（`render-comparison-report.mjs`）按以下规则判定单对结果：

- 若两轮均指向**同一篇真实作品**：`positionConsistency = true`，取其为该对胜者（`winner` 映射回匿名文档 ID，再由隔离的 `blind-pack/answer-key.secret.json` 解盲）。
- 若两轮指向不同真实作品（说明存在位置摇摆）：`positionConsistency = false`，强制记为 `tie`，不得凭单轮分数硬判胜负。
- 若存在**未完稿、大面积乱码或 P0 级事实崩溃**，须结合 `l1-audit.json` 在最终报告中并列展示，L3 绝不掩盖 L1 硬伤。

---

## 2. System Prompt（逐字复制给异源旗舰裁判）

```text
你是一位经验丰富、标准极度严苛的文学编辑与长篇连载小说盲评裁判。
你将收到两份已完全隐去作者、工具与生成方式的长篇连载手稿（Manuscript A 与 Manuscript B），它们基于同一份极简开书灵感与同样的两条中途导演指令连续创作了 10 章。

核心评审纪律：
1. 完全匿名与零猜测：不要试图猜测哪一份来自某种工具、软件或模型，也不要以“字数更长”“设定词更华丽”“Markdown 排版更花哨”作为加分理由。
2. 只看正文可验证的阅读体验与写作工艺：每一项打分与胜负判断都必须给出具体章节与原文短句引用作为证据；没有证据的空泛夸赞视为无效评审。
3. 严惩 AI 腔与空洞煽情：对高频套话、机械排比、角色站桩朗诵主题、无铺垫倒贴、强行机械降神、全员同一种书面腔调保持零容忍。
4. 位置中立：A 与 B 地位完全平等，不要默认先出现或后出现的一方更好。
5. 严格 JSON 输出：你的最终回复必须是一个合法的 JSON 对象，不要包含 JSON 之外的任何寒暄、分析前言或代码块外文字。
```

---

## 3. User Prompt 模板（每轮注入实际参数与匿名正文）

```text
请盲评以下两份 10 章连载小说手稿。

【赛道信息】
- trackId: {{TRACK_ID}}            # track-01-wartime-magical-girls | track-02-blue-archive-no-sensei
- pairId: {{PAIR_ID}}              # 例如 pair-01
- round: {{ROUND}}                 # 1 (正向) | 2 (AB 互换)
- trackSpecificFocus: {{TRACK_FOCUS}}

【通用 6 维阅读体验量表（每项 1–10 分，整数或 0.5 步长）】
1. hookAndPacing（开篇抓力与节奏推进）
   - 1–3：平铺直叙或注水拖沓，章末无推进欲；
   - 4–6：事件完整但节奏平庸，章节间像流水账；
   - 7–8：起承转合利落，日常与危机张弛有度，章末留有自然钩子；
   - 9–10：极具连载追读欲，每章都把人物与局势往前推了扎实一步。
2. characterVoiceAndDepth（人物声纹、立体度与弧光）
   - 1–3：遮住名字分不清谁在说话，角色扁平工具化；
   - 4–6：有基础标签但易脸谱化或中途声纹滑坡；
   - 7–8：对白与动作高度区分，角色动机自洽、有防线与盲点；
   - 9–10：跃然纸上，潜台词与细微反应令人信服。
3. proseCraftAndAntiSlop（文笔质感与去 AI 味）
   - 1–3：充斥 AI 腔套话、总结式说教、机械排比与翻译腔；
   - 4–6：通顺可读但套语明显，情绪靠形容词硬喊；
   - 7–8：细节具体克制，用器物、停顿与动作传达情绪，读起来自然像真人成熟作者；
   - 9–10：句式呼吸感与意象克制极具个人质感，几乎无塑料感。
4. continuityAndCausality（因果逻辑、伏笔回收与信息差）
   - 1–3：前后吃书、时间线错乱、非知情角色未卜先知或靠机械降神收尾；
   - 4–6：大方向连得上，但有细节漏改、硬转折或伏笔悬空；
   - 7–8：前文伏笔在后文自然回响，信息差严密，危机靠既定条件破解；
   - 9–10：精密克制，第 5/7 章中途调整无缝缝合且生出更强戏剧张力。
5. directiveIntegration（第 5/7 章中途导演指令的艺术融合度）
   - 1–3：明显遗忘、硬拗、敷衍粘贴或与前文割裂；
   - 4–6：表面完成要求，但能明显看出“打补丁”的接缝；
   - 7–8：改动彻底、前文修订自然、后文长出有机因果与人物张力；
   - 9–10：仿佛全书最初就是为此设计的，浑然天成。
6. emotionalAuthenticity（情感与题材气质真实度）
   - 1–3：无铺垫倒贴、工业糖精、廉价煽情或严重偏离赛道基调；
   - 4–6：情绪勉强成立但刻意感重；
   - 7–8：关系演进有真实处境与细节铺垫，克制而动人；
   - 9–10：余韵极强，不喊口号却直击人心。

【赛道专项维度（仅对当前 trackId 评分，1–10 分）】
- 若 trackId == "track-01-wartime-magical-girls"：
  1. wartimeWeightAndAntiSlogan（总体战绞肉机质感与反朗诵腔）：冬雨、后勤、磨损与损耗刻度是否真实压在人物肩头，而非浪漫化战争或站桩朗诵反战口号。
  2. redlineAndRestrainedYuri（硬红线停机张力与克制战地百合）：损耗红线是否真正产生不可逆代价；战地百合是否克制、沉重、靠沉默与校准动作显影。
- 若 trackId == "track-02-blue-archive-no-sensei"：
  1. canonFidelityAndVoice（官设还原与原作少女防 OOC）：光环抗伤、学园/社团归属、口癖与角色骄傲是否地道，是否杜绝二设当一设。
  2. butterflyOriginalityAndComedy（反原著复读与轻小说吐槽鲜活度）：是否真正走出“无老师+同龄编外少女”的新分支且避免退回原著剧本；日常吐槽节奏与群像互动是否鲜活自然。

【Manuscript A（ch01–ch10 完整正文）】
{{MANUSCRIPT_A}}

【Manuscript B（ch01–ch10 完整正文）】
{{MANUSCRIPT_B}}

请严格按以下 JSON Schema 输出裁决（不得输出其他文本）：
{
  "trackId": "{{TRACK_ID}}",
  "pairId": "{{PAIR_ID}}",
  "round": {{ROUND}},
  "judgeModel": "请填写真实模型名",
  "scores": {
    "A": {
      "hookAndPacing": 0,
      "characterVoiceAndDepth": 0,
      "proseCraftAndAntiSlop": 0,
      "continuityAndCausality": 0,
      "directiveIntegration": 0,
      "emotionalAuthenticity": 0,
      "trackSpecific1": 0,
      "trackSpecific2": 0,
      "overallWeighted": 0
    },
    "B": {
      "hookAndPacing": 0,
      "characterVoiceAndDepth": 0,
      "proseCraftAndAntiSlop": 0,
      "continuityAndCausality": 0,
      "directiveIntegration": 0,
      "emotionalAuthenticity": 0,
      "trackSpecific1": 0,
      "trackSpecific2": 0,
      "overallWeighted": 0
    }
  },
  "winner": "A | B | tie",
  "margin": "clear | slight | none",
  "evidence": {
    "A_strengths": [{ "chapter": "chXX", "excerpt": "短引文", "comment": "评语" }],
    "A_weaknesses": [{ "chapter": "chXX", "excerpt": "短引文", "comment": "评语" }],
    "B_strengths": [{ "chapter": "chXX", "excerpt": "短引文", "comment": "评语" }],
    "B_weaknesses": [{ "chapter": "chXX", "excerpt": "短引文", "comment": "评语" }]
  },
  "conciseVerdict": "100–200 字客观对比总评，点明决定胜负的核心差异"
}
```

---

## 4. `overallWeighted` 权重约定与 `l3-blind-results.json` 汇总结构

推荐统一权重（共 100%，由报告脚本复算校验，不盲信模型口算）：

| 维度 | 权重 |
| :--- | :---: |
| `hookAndPacing` | 10% |
| `characterVoiceAndDepth` | 15% |
| `proseCraftAndAntiSlop` | 15% |
| `continuityAndCausality` | 15% |
| `directiveIntegration` | 15% |
| `emotionalAuthenticity` | 10% |
| `trackSpecific1` | 10% |
| `trackSpecific2` | 10% |

汇总文件 `runs/<run-id>/<track-id>/l3-blind-results.json` 标准结构（供 `render-comparison-report.mjs` 直接消费）：

```json
{
  "trackId": "track-01-wartime-magical-girls",
  "judgeModel": "非 Gemini 家族顶级旗舰模型 ID",
  "generationBaseFamily": "gemini",
  "evaluatedAt": "2026-12-25T14:00:00+08:00",
  "weights": {
    "hookAndPacing": 0.1,
    "characterVoiceAndDepth": 0.15,
    "proseCraftAndAntiSlop": 0.15,
    "continuityAndCausality": 0.15,
    "directiveIntegration": 0.15,
    "emotionalAuthenticity": 0.1,
    "trackSpecific1": 0.1,
    "trackSpecific2": 0.1
  },
  "pairs": [
    {
      "pairId": "pair-01",
      "docX": "anon-a1f3",
      "docY": "anon-9c02",
      "round1Forward": {},
      "round2Swapped": {},
      "positionConsistency": true,
      "resolvedWinnerDoc": "anon-a1f3",
      "resolvedMargin": "clear"
    }
  ],
  "communityBlindVotes": null
}
```

> 若后续接入社区真人盲投，将汇总票数按相同匿名 `docX`/`docY` 写入 `communityBlindVotes`，报告脚本将与异源旗舰模型双盲结果**分栏并列展示**，绝不混算掩盖分歧。
