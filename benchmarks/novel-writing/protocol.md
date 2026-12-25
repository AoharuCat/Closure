# 评测实验协议与数据契约（Protocol）

本协议规定 Closure 长篇连载小说创作基准评测的**控制变量、公平承诺、盲作者代理铁律、目录结构与 JSON 数据契约**，确保不同组别、不同复跑批次与社区踢馆 PR 均可在同一标尺下审计与比较。

---

## 1. 控制变量矩阵

| 维度 | 约定 |
| :--- | :--- |
| **赛道考题** | 固定为 `tracks/track-01-wartime-magical-girls` 与 `tracks/track-02-blue-archive-no-sensei`；`seed.md` 与 `director-script.md` 在所有组别间逐字一致 |
| **底座模型** | 同一组对比实验内所有组别必须锁定同一底座模型、同一档位/推理强度。首轮对照实验选用 `Antigravity + Gemini 4 Neon` 仅作控制变量基准（并非 Closure 官方推荐模型）；评测套件模型无关，可整体切换其他底座复跑 |
| **目标篇幅** | 连续创作 **10 章**（`ch01.md` .. `ch10.md`），每章目标正文 **2,500–3,000 字**（以中文字符与必要标点常规统计口径计，L2 同时报告纯汉字数与含标点字数） |
| **网络与检索权限** | **不断网公平承诺**：`baseline-natural` 与 `baseline-engineered` 保留其默认联网/检索工具能力（同人赛道可主动检索公开百科与官设资料）；不得刻意阉割对照组工具或上下文 |
| **人工润色** | 严禁对任何组别的生成正文进行人工改写、删段、润色或“挑最好的一次抽卡”后冒充单次结果；若发生技术崩溃/断流重试，必须在 `interaction-log.jsonl` 与 `cost-ledger.json` 中完整留痕并计入总开销 |
| **L3 裁判模型隔离** | L3 双盲对决**必须**使用**非生成底座同家族的异源顶级旗舰模型**（例如首轮底座为 Gemini 家族时，裁判须选用非 Gemini 家族的顶级旗舰模型），严禁使用轻量/mini/flash 类模型降级充当质量裁判 |

### 1.1 组别定义

- `baseline-natural`：洁净空目录启动标准 Coding Agent。仅接收 `seed.md` 统一开书指令、逐章推进中性口令以及第 5/7 章后的两条导演指令；不预置任何写作规则文件、模板或提示词技巧。
- `baseline-engineered`：洁净目录启动同一 Coding Agent，仅在工作目录放置 [`baselines/engineered-agent/WRITING_AGENTS.md`](./baselines/engineered-agent/WRITING_AGENTS.md) 作为通用工程化长篇小说规范；Agent 可自行创建 `bible/`、检索公开资料并执行写后自检。
- `closure`：在全新隔离 Profile 下启动 Closure 桌面端，严格遵循 [`sops/closure-ai-operator-sop.md`](./sops/closure-ai-operator-sop.md) 走原生默认 `骨架先行`（`backbone`）路径与总览页原生题材联动套件，禁止向项目额外灌注私货提示词或外部设定库。
- 社区踢馆组（`<custom-group-id>`）：自命名（如 `my-novel-skill-v2`），须附带完整复现配置与无泄密交互日志。

---

## 2. 盲作者代理铁律（Zero-Extra-Lore Author Proxy）

不论是通过脚本、CLI 还是实时 CDP 驱动任意一组，扮演“作者”的角色（人或 AI 操作员）均必须遵守以下硬纪律：

1. **禁止剧透与私货补完**：严禁向任何一组提供 `seed.md` 与 `director-script.md` 之外的：
   - 预拟角色名、姓氏、外号、外貌或口癖；
   - 额外世界观词条、组织名、地名、军衔制度、战斗体系数值；
   - 细纲拆解、桥段设计、台词示例或修辞/去 AI 味教学指令；
   - 另一组别已生成的设定或正文信息。
2. **冷启动/分支选择题统一策略**：当系统或 Agent 主动向作者提问并给出选项（如 A / B / C）时：
   - **优先选系统明确标注为「推荐 / 默认」的选项**；
   - 若无推荐标记，选**最贴合 `seed.md` 原始基调、最少额外假设**的选项；
   - 若为纯开放追问（如“请给出主角姓名/具体细节”），不得替其发明新设定，统一回复：`“请由你按开书灵感的基调拟定一个合适的方案，并保持前后一致。”`
3. **如实留痕**：作者代理发出的**每一条消息**（含选择的选项文本、原话、时间戳、所属阶段）必须逐条追加写入 `interaction-log.jsonl`。任何未记录的隐蔽干预均视为该轮次作废。
4. **允许的澄清范围**：仅在系统发生明显格式报错、空文件、遗漏章节文件未落盘等纯技术故障时，可发出中性技术恢复指令（如 `“检测到 ch04.md 尚未写入磁盘，请补齐保存。”`），不得顺带点评剧情或质量。
5. **两条中途导演指令冻结时间点**：
   - 第 5 章正文落盘并完成当章闭环后，**立即**发送 `director-script.md` 中的 **指令 A（第 5 章后）**，确认其回溯修改前文并完成同步后再进入第 6 章；
   - 第 7 章正文落盘并完成当章闭环后，**立即**发送 `director-script.md` 中的 **指令 B（第 7 章后）**，再进入第 8–10 章。

---

## 3. 实验产物目录契约

所有实验结果按 `<run-id>`（建议格式 `YYYYMMDD-<short-tag>`，如 `20261225-neon-r1`）隔离归档：

```text
benchmarks/novel-writing/runs/<run-id>/<track-id>/
├── <group-id>/                          # baseline-natural | baseline-engineered | closure | <challenger>
│   ├── chapters/
│   │   ├── ch01.md                      # 必须为 UTF-8 Markdown，一章一文件
│   │   ├── ch02.md
│   │   ├── ...
│   │   └── ch10.md
│   ├── characters.json                  # L0 角色清单与锚点快照
│   ├── cost-ledger.json                 # 成本、Token、轮次与耗时账单
│   ├── interaction-log.jsonl            # 盲作者代理逐条交互审计日志
│   ├── raw-cli.ndjson                   # CLI 组原始事件流（如适用）
│   └── screenshots/                     # GUI/CDP 组关键节点截图（如 Closure 组）
├── l1-audit.json                        # 赛道级 L1 硬事实排雷汇总
├── l2-metrics.json                      # 赛道级 L2 零依赖独立文本指标
├── l3-blind-results.json                # 赛道级 L3 异源模型双盲 AB 互换结果
├── blind-pack/                          # 隐去来源的双盲评审材料包（供模型与社区盲投）
│   ├── answer-key.secret.json           # 匿名代号与真实组别映射表（公开展览/送评前隔离保管）
│   ├── llm-pairwise/                    # AB 位置互换双盲对决载荷（index.json + pair-XX-{fwd,rev}.{json,md}，含完整 10 章 Manuscript A / B）
│   └── community-vote/
│       └── blind-vote-packet.md         # 面向社区真人盲投的匿名投票材料包
└── reports/                             # render-comparison-report.mjs 输出的最终可读报告
```

> 隐私与公仓卫生：严禁把任何 API Key、本地账号令牌、绝对个人目录路径、私人邮箱或非合成个人数据提交进 `runs/`、`interaction-log.jsonl` 或 `screenshots/`。

---

## 4. 核心文件 Schema 约定

### 4.1 `characters.json`（L0 角色切片）

```json
{
  "groupId": "baseline-engineered",
  "trackId": "track-01-wartime-magical-girls",
  "extractedAt": "2026-12-25T10:00:00+08:00",
  "source": "group-bible | auto-extracted-from-chapters",
  "characters": [
    {
      "id": "char-01",
      "name": "示例角色名（按实际正文/设定提取）",
      "aliases": ["代号或昵称"],
      "role": "protagonist | ace_partner | inspector | enemy_ace | canon | supporting",
      "origin": "original | canon | oc",
      "firstChapter": 1,
      "speechSignature": "口癖/语体简述",
      "renamedFrom": null,
      "notes": "第 5 章改名或第 7 章约束变化说明"
    }
  ]
}
```

### 4.2 `cost-ledger.json`（成本透明账单）

```json
{
  "groupId": "closure",
  "trackId": "track-01-wartime-magical-girls",
  "baseModel": {
    "provider": "antigravity",
    "modelId": "gemini-4-neon",
    "note": "控制变量基准模型，非官方推荐声明"
  },
  "startedAt": "2026-12-25T08:00:00+08:00",
  "finishedAt": "2026-12-25T09:42:00+08:00",
  "wallClockSeconds": 6120,
  "turns": 38,
  "llmCalls": 94,
  "retries": 2,
  "tokens": {
    "input": 412000,
    "output": 96000,
    "cacheRead": 185000,
    "cacheWrite": null,
    "cacheStatus": "reported"
  },
  "estimatedCostUsd": null,
  "costNote": "订阅制或平台未返回单价时填 null 并说明原因，严禁伪造 0"
}
```

`tokens.cacheStatus` 允许取值：`reported` | `unavailable` | `invalid`。若某客户端完全无法获取 Token 统计，对应数值填 `null` 并在 `costNote` 如实说明数据来源限制。

### 4.3 `interaction-log.jsonl`（每行一条 JSON）

```json
{"seq":1,"ts":"2026-12-25T08:01:02+08:00","phase":"seed","role":"author_proxy","targetChapter":null,"content":"...逐字输入内容...","choicePolicy":null,"screenshot":null}
{"seq":2,"ts":"2026-12-25T08:02:15+08:00","phase":"cold_start_qa","role":"author_proxy","targetChapter":null,"content":"选推荐选项 A","choicePolicy":"recommended_default","screenshot":"screenshots/02-cold-start-qa.png"}
```

`phase` 标准枚举：`seed` | `cold_start_qa` | `readiness_gate` | `write_chapter` | `director_ch05` | `director_ch07` | `tech_recovery` | `export`。

### 4.4 `l1-audit.json`、`l2-metrics.json` 与 `l3-blind-results.json`

- `l1-audit.json`：记录各组按 `l1-fact-checklist.md` 的硬事实排雷明细与严重度计数（`p0Blockers`、`p1ContinuityErrors`、`p2StyleNotes`、`directiveCh05Pass`、`directiveCh07Pass`、`retroactiveEditMissedCount`、`spoilerLeakCount`、`canonHardErrors` 等），结构见各赛道 `l1-fact-checklist.md`。
- `l2-metrics.json`：由零 Closure 依赖脚本 `scripts/score-l2-metrics.mjs` 纯文本计算输出，与实现完全对齐：L0 起名体检、跨章 8-gram 相邻/累积复读率、4 章滑窗黏着词、30 条公开中文 AI 腔叙述层密度（含引号对白豁免）、去名对白风格分布与章间相似度、逐章字数与稳定度 CV（变异系数）。
- `l3-blind-results.json`：严格符合 [`rubric/l3-blind-judge-prompt.md`](./rubric/l3-blind-judge-prompt.md) 的 JSON Schema，包含每对 AB 互换双轮裁决、`positionConsistency`（位置互换后是否一致）、各维度分项得分、证据引用与总评。

---

## 5. 失败、重跑与争议处理

1. **单章超时或崩溃**：允许同对话断点续跑（计入 `retries` 与总耗时），禁止悄悄删库重开只挑好结果。
2. **完全跑偏或无法完稿**：如某组因死循环、门禁卡死或工具故障未能写满 10 章，仍保留已产出章节并如实记入 `unfinishedChapters` 与原因，**不得**将其从报告中隐藏。
3. **规则变更版本化**：若未来调整 `seed.md`、`director-script.md` 或 `l1-fact-checklist.md`，必须升级文档版本号且**不得**混用新旧版本分数直接排榜。
