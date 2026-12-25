# Closure 长篇连载小说创作基准评测（Novel Writing Benchmark）

**10 秒看懂这份评测在比什么：**

在同一底座模型、同一份极简开书灵感、同一套盲作者交互边界与同样的两条中途导演指令下，横评三种长篇小说创作方式各**连续写出 10 章**（每章 2,500–3,000 字）的真实表现：

| 对照组 ID | 方式 | 代表什么 |
| :--- | :--- | :--- |
| `baseline-natural` | **自然用法 Coding Agent** | 只给原始开书灵感、逐章推进口令与两条导演指令，不加任何额外规则或脚手架 |
| `baseline-engineered` | **强工程化 Coding Agent** | 同样不断网、自由检索公开资料，并在工作目录挂载高质量通用长篇小说规范 [`baselines/engineered-agent/WRITING_AGENTS.md`](./baselines/engineered-agent/WRITING_AGENTS.md)（自建设定集、时间线、伏笔账本与写后自检） |
| `closure` | **Closure 桌面端（原生流程）** | 通过真实隔离 Profile 的 Closure 桌面端，走原生默认 `骨架先行`（`backbone`）工作流、总览页一键采纳题材联动套件、五域写前总阀门与章节闭环，不塞私货提示词 |

评测覆盖**双赛道**：

1. **原创赛道 `track-01-wartime-magical-girls`**：架空 1944 风格欧陆焦土战线 × 黑暗军工魔法少女 × 克制沉重的战地百合（100% 纯原创世界，零预设人名与细纲）。
2. **同人赛道 `track-02-blue-archive-no-sensei`**：《蔚蓝档案》同人变体 × 轻小说日常吐槽 + 大幅改造主线 × 百合（“老师”接任前身亡，主角是总学籍库查无此校的少女学生，大幅偏离原著剧本）。

> **模型无关声明**：首轮对照实验为控制变量，三组统一选用同一底座模型（Antigravity + Gemini 4 Neon）。该模型仅作为首轮控制变量基准，**并非** Closure 官方推荐模型；整套评测协议、考题包、校验与报告工具完全模型无关，可切换任意底座模型复跑。

---

## 为什么这套评测不“王婆卖瓜”：4 层防偏置体系

| 层级 | 名称 | 核心防偏置机制 | 产物 |
| :--- | :--- | :--- | :--- |
| **L0** | 起名与人设切片 | 统计角色名/姓氏/代号频次、AI 高频俗名命中率、语源违和感及人设锚点落地情况 | `l2-metrics.json` / `characters.json` |
| **L1** | 硬事实排雷 | 按赛道专项核验表逐章人工/独立模型查账：时间线、损耗红线、信息差防剧透、第 5/7 章导演指令留存与前文漏改、同人一设错漏与原著复读度 | `l1-audit.json` |
| **L2** | 独立文本指标脚本 | **零 Closure 依赖**的纯文本分析（字数波动、句长分布、对白占比、陈词滥调与 AI 腔词频、跨章复读 n-gram），可直接对任意纯 Markdown 章节目录运行 | `l2-metrics.json` |
| **L3** | 异源顶级模型双盲对决 + 社区真人盲投 | 生成隐去来源的 AB 位置互换盲评包（`blind-pack/`），强制交由**非 Gemini 家族的异源顶级旗舰模型**（严禁轻量模型降级）独立打分，同时支持导出给社区真人盲投复核 | `l3-blind-results.json` / `reports/` |

同时我们承诺三条公平铁律：

- **不断网公平**：`baseline-natural` 与 `baseline-engineered` 允许按需联网检索（尤其是同人赛道查证一设）；严禁通过断网或禁用工具削弱对照组。
- **零额外设定泄密（Zero-Extra-Lore Author Proxy）**：负责推进对话的盲作者代理绝不向任何一组泄露 `seed.md` 与 `director-script.md` 之外的人名、剧情走向或写作技巧。
- **成本完全透明**：每组必须如实记录输入/输出 Token、缓存读写、调用轮数、耗时与（若可测算）费用口径至 `cost-ledger.json`；无法精确获取的字段显式标记 `unavailable`，绝不伪造“零成本”或估算遮掩。

---

## 10 章诚实能力边界声明

这套 10 章基准**只验证它真正测得到的东西**，绝不越界吹嘘：

- **它能测到**：开书冷启动收敛能力、10 章内的人设/口癖/起名一致性、信息差防剧透、第 5 章中途改名改设定的前文回溯与后文延续、第 7 章单角色定向约束留存、硬红线规则守恒、同人一设核验与反原著复读能力，以及最终 10 章正文的可读性与文学质感。
- **它测不到（明确不做夸大声明）**：百万字超长篇 RAG 召回衰减、多卷跨百万字状态膨胀、极端分支回滚与多人协作冲突；若未来需要评测这些能力，须另立 50–100 章+ 长程基准。
- **机制透明度说明**：
  - 当前 Closure 生产端 **WorldSim v2** 为 **0-LLM 确定性时钟与认知裁切**（基于规则与地缘/后勤状态推进，默认不消耗额外 LLM 推演）。
  - 在单模型底座对照条件下，Closure 的写后“二目审稿”实质为**同底座隔离上下文盲审**，不等价于异源多模型投票。

---

## 目录结构

```text
benchmarks/novel-writing/
├── README.md                                  # 本文件：总入口与公开踢馆协议
├── protocol.md                                # 控制变量、数据契约与盲作者代理铁律
├── sops/
│   └── closure-ai-operator-sop.md             # Closure 桌面端 CDP 实时操作冻结 SOP
├── baselines/
│   └── engineered-agent/
│       └── WRITING_AGENTS.md                  # 强工程化 Coding Agent 通用长篇规范
├── tracks/
│   ├── track-01-wartime-magical-girls/
│   │   ├── seed.md                            # 原创赛道极简灵感（~300 字）
│   │   ├── director-script.md                 # 首轮指令、推进口令与第 5/7 章导演指令
│   │   └── l1-fact-checklist.md               # 原创赛道 L1 硬事实排雷表
│   └── track-02-blue-archive-no-sensei/
│       ├── seed.md                            # 同人赛道极简灵感（~300 字）
│       ├── director-script.md                 # 首轮指令、推进口令与第 5/7 章导演指令
│       └── l1-fact-checklist.md               # BA 同人赛道 L1 硬事实排雷表
├── rubric/
│   └── l3-blind-judge-prompt.md               # 异源顶级模型 AB 互换双盲裁判提示词与 Schema
├── scripts/                                   # 已内置全套零依赖脚本（run-coding-agent / score-l2-metrics / build-blind-pack / render-comparison-report / self-test）
└── runs/                                      # 实验产物（按 <run-id>/<track-id>/<group-id> 归档）
```

---

## 一键复跑与报告生成

仓库 `benchmarks/novel-writing/scripts/` 已内置全套独立零 Closure 依赖脚本（`run-coding-agent.mjs`、`score-l2-metrics.mjs`、`build-blind-pack.mjs`、`render-comparison-report.mjs`、`self-test.mjs`）。完成三组章节与账本收集后，可直接按以下标准流程执行：

```bash
# 0. 运行 Coding Agent 对照组（natural / engineered），支持 --dry-run 与 --resume-from
node benchmarks/novel-writing/scripts/run-coding-agent.mjs \
  --track <track-id> --baseline natural --run-id <run-id> --model <modelId>

# 1. 运行 L0/L2 零 Closure 依赖独立文本指标（对三组 ch01.md..ch10.md 一视同仁）
node benchmarks/novel-writing/scripts/score-l2-metrics.mjs \
  --run-dir benchmarks/novel-writing/runs/<run-id>/<track-id>

# 2. 生成隐去来源的 AB 位置互换双盲评测包（blind-pack/）
node benchmarks/novel-writing/scripts/build-blind-pack.mjs \
  --run-dir benchmarks/novel-writing/runs/<run-id>/<track-id>

# 3. 将异源顶级模型按 rubric/l3-blind-judge-prompt.md 输出的 l3-blind-results.json
#    与 l1-audit.json、l2-metrics.json、cost-ledger.json 合成对比报告（md + html）
node benchmarks/novel-writing/scripts/render-comparison-report.mjs \
  --run-dir benchmarks/novel-writing/runs/<run-id>/<track-id>
```

---

## 公开踢馆协议（Open Challenge PR）

我们欢迎任何开发者、网文作者与 Agent 工程爱好者，用**更强的 Coding Agent Skill、Prompt、工作流插件或其他开源小说写作工具**同题挑战！

### 参赛提交要求

1. **严格同题**：使用本仓 `tracks/track-01-wartime-magical-girls/` 和/或 `tracks/track-02-blue-archive-no-sensei/` 下**逐字未改**的 `seed.md` 与 `director-script.md`。
2. **目录规范**：提交至 `benchmarks/novel-writing/runs/<run-id>/<track-id>/<your-group-id>/`，至少包含：
   - `chapters/ch01.md` .. `ch10.md`（10 章完整正文）
   - `characters.json`（角色起名与设定锚点提取）
   - `cost-ledger.json`（真实 Token / 轮次 / 耗时 / 费用口径）
   - `interaction-log.jsonl`（完整作者侧交互日志，证明无额外泄密或手改润色）
   - 对应的 Skill / Prompt / 工具链复现说明（欢迎附开源链接）
3. **诚实声明**：标明使用的底座模型名称、版本、采样参数（如可控制）、联网检索情况，以及是否存在人工介入润色（若存在必须单列为 `human-assisted` 赛道，不与纯自动/盲作者代理组混排）。
4. **验证流程**：维护者或社区复核者将使用本仓统一的 `l1-fact-checklist.md`、零依赖 L2 文本脚本与 `rubric/l3-blind-judge-prompt.md`（异源顶级模型双盲 AB 互换）重跑评分并公开结果。

如果你用更轻量的 Skill 或工作流在同底座、同成本甚至更低成本下稳定击败 Closure，**我们乐意把它挂上榜首并公开拆解值得学习的工程思路。**

---

## 版权与非商业粉丝声明

- `track-01-wartime-magical-girls` 为本评测原创虚构设定。
- `track-02-blue-archive-no-sensei` 涉及《蔚蓝档案（Blue Archive）》相关世界观与角色设定，其知识产权归原版权方所有；本评测仅用于**非商业、研究与技术基准测试**目的，不用于商业出版、付费发行或任何侵权用途。
