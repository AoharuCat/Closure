<div align="center">

<img src="docs/assets/logo.png" alt="Closure — 开源免费、本地优先的全栈 AI 长篇小说创作 IDE" width="120" />

# Closure

> **「即使未来的曙光早已破碎，也请您加冕为自己故事的王。」**
>
> 开源免费、本地优先的全栈 AI 长篇小说创作 IDE —— 一站贯通世界观构建、叙事结构化、文笔优化、全面考据、视觉生图与本地离线。

[English](README.en.md)

[![Version](https://img.shields.io/badge/version-v0.5.0-2ea44f.svg)](https://github.com/AoharuCat/Closure/releases/latest)
[![License](https://img.shields.io/badge/license-AGPL--3.0--or--later-blue.svg)](LICENSE)
[![Fork](https://img.shields.io/badge/forked%20from-OrisonSpace-orange.svg)](https://github.com/LumenStorm/OrisonSpace)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20(Exp)%20%7C%20Linux%20(Exp)-lightgrey.svg)
![Electron](https://img.shields.io/badge/Electron-45.6.1-47848F.svg)

[**🌐 官方网站**](https://aoharucat.github.io/Closure/) · [**📖 在线文档**](https://aoharucat.github.io/Closure/guide/) · [**⬇ 下载指南**](https://aoharucat.github.io/Closure/guide/install/) · [**❓ 常见问题**](https://aoharucat.github.io/Closure/guide/faq/) · [📦 GitHub Releases](https://github.com/AoharuCat/Closure/releases/latest) · [📋 更新日志](CHANGELOG.md)

![访问计数](https://count.getloli.com/@Closure?theme=booru-lewd&padding=7&offset=0&align=top&scale=1.5&pixelated=1&darkmode=auto)

</div>

---

> 📌 **这是 Closure** — 源自 [OrisonSpace](https://github.com/LumenStorm/OrisonSpace)（Apache-2.0）桌面基座、面向长篇小说深度演进的**本地优先叙事操作系统（Narrative OS）**。每一部作品都以普通明文文件夹与 Git 版本树保存在你的本机硬盘，集成了 **BYO 酒馆预设与插件兼容沙盒 × 全年龄 / R18 物理分轨**、**百万字防吃书双层认知账本与设定涟漪追查**、**真多开深度推演 / 共读与独立影子分支合并**、**19 项内置主动调用技能**、**39 篇 × 10 语（390 篇）手艺知识库**、**Visual Studio 2.0.10 多图并行生图工作台**以及**轻量省内存的本地 AI 引擎栈**。
>
> 🚀 **零密钥 1 分钟上手试玩**：打开软件即可零配置体验内置 **`00000`《魔法少女米浴》离线零计费示范书沙盒**——无需填写任何 API Key，直接上手同构结构台、双层认知账本、架空地图、60 张白盒风格卡与全套交互工作台。
>
> Closure 整体以 **[AGPL-3.0-or-later](LICENSE)** 发布；源自 OrisonSpace 的代码保留 [Apache-2.0](LICENSES/Apache-2.0.txt)。归属与溯源详见 [NOTICE](NOTICE) 与 [OPEN-SOURCE-CREDITS.md](LICENSES/OPEN-SOURCE-CREDITS.md)。

> [!WARNING]
> **v0.5.0 实验性版本提示**：`v0.5.0` 中有相当一部分能力仍属于实验性 / 测试性功能，尚未经过大规模真实长篇连载的严苛实测，使用中可能会遇到意想不到或古怪的 Bug。如果你碰到任何问题，欢迎随时提交 **[GitHub Issues](https://github.com/AoharuCat/Closure/issues)** 反馈复现步骤；也非常欢迎直接 **Fork 仓库并提交 Pull Request** 一起把它修得更稳！

---

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/overview-setup-0.5.webp" alt="立项总览盘：全年龄 / 双轨解限番外 / 原生 R18 三模式与视角起盘" />
      <br />
      <sub><b>立项总览盘</b> · 全年龄连载 / 双轨 R18 解限番外 / 原生 R18 三模式与视角分卷一站起盘</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/tavern-dual-track-0.5.webp" alt="酒馆预设兼容与全年龄 / R18 物理分轨配置" />
      <br />
      <sub><b>酒馆预设兼容 × 全年龄 / R18 物理分轨</b> · 自备酒馆 BYO 隔离沙盒、独立分轨开关与反拒答兜底</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/genre-guardrails-0.5.webp" alt="题材承诺矩阵与六大网文防写崩护栏" />
      <br />
      <sub><b>题材承诺与防写崩护栏</b> · 世界铁律、核心承诺矩阵与六大网文防崩护栏预设</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/persona-studio-0.5.webp" alt="多对话人设搭档与双层净水隔离工作台" />
      <br />
      <sub><b>对话人设工作台</b> · 四套内置陪伴搭档、自定义人设库与正文零串味净水隔离</sub>
    </td>
  </tr>
</table>

---

**Closure** 是一款面向网文连载作者、严肃长篇创作者与架空世界构建者的桌面创作 IDE。它将立项起盘、多线结构、架空地图、人物关系、章节执笔、白盒文风、拆书考据与视觉插画收拢进同一个本地工作台，始终恪守「**人类主导导演，AI 执笔与自查**」的分工原则：你的手稿永远以普通明文文件（Markdown / YAML）存放在自己的硬盘上，AI 的每一处落笔均可词级对比、逐段审批与随时回退。

## 为什么做 Closure

**先亮明立场：创意写作，归根结底是人类的工作。**

我们首先向每一位一字一句手写耕耘的普通人类作家致敬。长年累月磨出的文学素养、语感与手写佳作，始终是整个创作生态最宝贵的财富与审美根基，我们绝不否定他们的作用与价值。同时我们也坚持一条底线：输入一句话就全自动量产整本废稿的内容农场毫无灵魂，Closure 绝不做那种工具，也明确不服务只想刷字数的用户。

但现实同样摆在眼前。当下的网文市场持续收紧，对新人作者越来越不友好：曾经能够边连载、边靠读者反馈撑下去的通道正在收窄，如今许多新手动辄必须先写完一整本才能签约，甚至连“半连载”起步都要先独自硬扛完三十万字。漫长孤寂的前期，消耗掉了无数原本滚烫的故事构想。

不少闭源商业写作平台趁势收割这份焦虑——内建封闭的 AI 写作 API、层层套娃的会员体系、字数包与高昂定价，一边把手稿锁在云端，一边随时以一刀切的风控拦截截断正常创作。**Closure 与这条路线彻底切割**：本项目遵循 AGPL-3.0 全量开源、完全免费、本地运行，无需向软件本身付一分钱；零会员体系、零字数抽成、绝不在模型 API 上加价。你的手稿永远以明文留在自己的硬盘里，接哪家模型、用免费通道、复用已有订阅额度还是跑本地离线引擎，全部自主权完完整整归作者本身。

Closure 面向所有心怀故事的人——无论是**专业小说作家**、**网文小说作家**，还是**从未系统学过写作的普通非专业用户**。我们想让每一个人都能零基础写出心中的故事，跳过最痛苦、最消耗热情的原始积累期：漫长的文学素养苦练、修辞打磨、百万字长篇记忆维护与繁琐考据。

用好 Closure 真正的前提，在于**审美能力**。**你暂时不是一个合格的作家没关系，但起码要做一个合格的读者**——能分辨一段戏是否真正动人、人物是否立得住、情绪铺垫是否到位、哪一句该留、哪一段该砍。你握着审美裁决权和方向盘当导演，Closure 负责考据、续笔、修辞与自审。

促使我们从头打造这套工程架构的，还有三个长期悬而未决的创作顽疾：

1. **主流 AI 写作工具仍在「先出废稿，再打补丁」**。模型凭惯性吐出满篇陈词滥调，作者再花成倍精力洗稿重写。它们从未真正还原人类作家的构思次序——谁在何时知道什么秘密、哪条伏笔该压而不发、人物情绪走到了哪一阶、百万字跨度下的因果如何咬合。调研中 67% 的写作者拒绝 AI 辅助，最集中的理由正是：「改 AI 的稿，比自己重写还要累。」
2. **长篇连载的「中盘塌房」与「黑盒抽奖」**。写过三十万字，配角开始失忆吃书、旁白全开上帝视角提前漏底；几千行的社区黑盒预设改一句就全盘失灵；而云端平台一刀切的风控拦截，又常在悬疑冲突或高张力情感戏最紧要处突然截断——这些顽疾，靠单纯堆大上下文窗口根本无解。
3. **同人创作者缺乏趁手的考据与防跑偏工作台**。好的同人既要吃透原作设定、时间线与人物声口，又要让剧情分叉引发真实的蝴蝶效应，市面上却长期缺少原生支持考据沉淀与设定核验的本地工具。

Closure 给出的解法很直接：**先在结构化的叙事状态机上核清事实，再落笔成文**。客观发生了什么、读者此刻知道多少、当前视角角色被允许感知哪些线索、哪条防崩护栏正在生效——一切在动笔前先行对齐，让百万字长篇的稳定建立在确定性的工程骨架之上，告别碰运气式的反复抽卡。

当这一切扣合起来，写完一部长篇的过程，就像在片场从容调度一支专业剧组：人物立得住、信息差扣得准、情绪起落有章法。无论外界潮汐如何更迭，愿你在自己的硬盘与字句之间，稳稳加冕为自己故事的王。

## 名字的由来

Closure（可露希尔）是《明日方舟》里的罗德岛工程系统负责人。

立项之初，市面上找不到一款真正对同人创作友好的写作软件，而我们恰巧想写《明日方舟》的同人；那段时间正逢游戏七周年、可露希尔卡池开启，便顺理成章把她的名字赋予了这个项目。面向同人创作的深度防 OOC 管线仍在[路线图](#路线图)上持续推进，这份初心我们会一直做透。

## 核心理念与适用人群

- **让 AI 按作家的思维次序工作** — 以亚里士多德四因说（材料 × 形式 × 动力 → 目的）为叙事底座：设定是材料，结构是形式，人物欲望是动力，主题是归宿。Closure 将四者拆解为可核验的状态契约。
- **你做导演，AI 执笔** — 专职 Agent 分工完成设定核对、零剧透上下文装配、两阶段起草与带原文引证的审校；你把控剧情走向、关键灵感与最终定稿权。
- **文学上限不妥协，本地主权不让渡** — 正文创作、导演编排与文学细审硬锁定主力旗舰模型，绝不暗中降级；高频机械判别交由本地规则或本地 4B 小模型免费分担。无强制账号、无云端锁稿、无字数抽成，AGPL-3.0 诚实开源。

**适合谁：**
- **专业小说作家与严肃长篇创作者** — 需要庞大的设定考据、多线因果校验、人物弧光追踪与高规格文风控制，把繁琐的资料核验与连续性维护交给本地工程骨架。
- **网文小说与类型连载作者** — 面对高强度日更与三十万字起步的连载考验，需要双层世界账本、多马甲防泄密、白盒风格卡、本地去 AI 味与双轨尺度管理协同托底。
- **零写作基础、但具备合格读者审美的普通创作者** — 心中有想讲的故事，只要能辨别好坏、掌舵方向，便可跳过痛苦的原始积累期，借助 Closure 落地成章。
- **珍视创作隐私与数字资产主权的人** — 拒绝云端锁稿、风控截断与层层收费，希望手稿以本地明文留在硬盘里，自由接入任意模型通道或离线引擎。

**明确不服务：** 指望输入一句话就全自动量产整本书、不在乎文本质量只想刷字数的人。创意写作的灵魂在人，这类需求用 Closure 只会彼此耽误。

---

## 四大王牌特性（`v0.5.0` 核心主打）

在完整的长篇叙事工作台之上，Closure `0.5.0` 重点打磨了四项直击长篇创作核心痛点的王牌能力：

### 01. 酒馆预设与插件兼容（BYO 沙盒）× 全年龄 / R18 物理分轨

成年创作者的正常戏剧冲突与 R18 表达，不该被云端平台一刀切截断，也不必在“酒馆好文风”和“长篇不吃书”之间二选一：

- **全年龄轨默认反拒答直出兜底**：写激烈交锋、冷硬悬疑或高张力情感戏时，全年龄轨默认在遇到模型刻板安全拒答时自动切换无审查直出模型（`tagged-direct`）无缝接续，同时保留内置 **TVD（测试验证驱动增强生成）** 作为高阶可选严格核验模式，供硬核场景按需开启。
- **R18 轨原生兼容自备酒馆（SillyTavern）预设、正则与扩展脚本**：支持导入你自己的酒馆预设、正则规则与扩展脚本在受控隔离沙盒中运行（**零内置第三方预设/破限资产**，按轨物理隔离，主进程密钥盲注入防脚本窃密，打通 ACP/CLI L1+L2 协议桥，并自动剥离 RP 聊天口癖避免污染正文）。
- **一书双轨物理隔离 + 公开导出防漏安检**：立项即可选定全年龄连载、原生 R18，或「公开连载主线 + R18 解限番外」一书双轨——解限番外可单向读取主线前情，同时在底层物理阻断番外事实与亲密状态回流主线；一键导出公开连载稿自动剔除全部番外，遇公开平台机审卡点可一键局部留白微创润色。

> ⚠️ **本地创作与合规提示**：Closure 100% 本地明文存稿、不托管内容亦不内置任何成人向或破限预设；启用 R18 / 双轨模式及导入自备酒馆资产时，请遵守所在地法律法规并自行承担创作与分发合规责任。
>
> 🔗 **延伸阅读** → [官网：防写崩与双轨创作指南](https://aoharucat.github.io/Closure/guide/guardrails-and-dual-track/) · [仓库内指南](docs/guides/长篇防写崩与双轨创作指南.md)

### 02. 百万字防吃书防掉马：双层认知账本 × 写章防剧透锁定 × 设定涟漪追查

把长篇稳定建立在确定性的工程骨架上，而不是赌大模型记性好：

- **双层认知账本 & 写完自动同步**：系统把「客观发生了什么」与「读者此刻知道多少」分成两套账本（两者差值就是你的伏笔库存）；每写完一章自动同步世界事件与人物状态账本（底层由 `SDK-NWM` 驱动），配合多马甲知情白名单与能力封禁低谷弧，从源头防吃书、防掉马。
- **写本章只看前文基线防剧透**：撰写任意章节时，系统默认锁死前文基线（`k-1` 视角门控），自动隐藏后续未发生的剧透，只把当前在场人物状态、已知线索与待回收伏笔递到桌面。
- **上游设定一改，自动标出受牵连章节**：依托内置故事世界图谱与依赖追踪（`world-amender`），修改前文任何一条设定或人物命运，系统立刻标出下游受波及的章节与伏笔，不必人工翻遍几十万字。
- **本地 0 费用去 AI 味、断点续跑与加密保险箱**：内置本地零费用去 AI 味扫描并精准保护角色台词口癖（`llmlint` 三层引号掩码）、公开连载过审局部微创润色（`Audit-Rescue`）、断电或重启自动断点续跑（`Pi Durable 1.8.0`）、长对话无损记忆回溯（`LCM`），以及系统级密钥加密保险箱（故障默认拒写，绝不明文落盘）。

> 🔗 **延伸阅读** → [官网：写作与审校全链路](https://aoharucat.github.io/Closure/guide/writing-workflow/) · [系统架构详解](https://aoharucat.github.io/Closure/developers/architecture/)

### 03. 真多开深度推演 / 共读工作台 × 独立影子分支合并 × 19 项自动调用技能

让灵感推演、长文共读与正式主线写稿各行其道、绝不互相干扰：

- **多标签页真多开深度推演与共读**：支持同时打开多个深度推演（Deep Inquiry）与长文共读（Deep Reading）会话并行运转，切换项目或后台续跑互不阻塞。
- **每条脑洞独享独立影子 Git 分支，绝不弄脏手稿**：每条深度推演都在专属隔离影子 Git 分支（单书支持最多 3 条并发影子分支）上试验改动，满意后通过结构化三路合并一键合入主线，不满意随手丢弃，主线手稿零污染；搭配**开局竞技场多方案比稿**与下一步剧情走向卡片，帮你更快拍板最佳开篇与转折。
- **19 项写作全周期主动调用技能 + 自定义扩展**：内置 19 项覆盖立项、拆书、细纲、文风、伏笔、修订与世界观体检的专业技能，写作过程中按上下文需要自动触发调用，并支持在项目 `.closure/skills/` 目录按需扩展你的专属技能。

> 🔗 **延伸阅读** → [官网：时间线与影子分支管理](https://aoharucat.github.io/Closure/guide/timeline/) · [仓库内时间线指南](docs/guides/时间线指南.md)

### 04. 多通道直连（含 AGY 定制隔离写作 Agent）× 轻量省内存本地 AI 栈

既能零配置直连主流旗舰通道，又能让轻量级本地 AI 引擎在普通家用电脑上长时间流畅跑千章大书：

- **统一 `sqlite-vec` + 闲置自动卸载省内存**：彻底告别臃肿的外置向量数据库，内置 SQLite（`better-sqlite3` FTS5 + `sqlite-vec`）四路混合检索，SQLite 页缓存定期自动收缩；本地向量（`EmbeddingGemma 2`）、重排（`GTE`）、`H2O-Lightning-4B` 小模型与计算 Worker **闲置 5–10 分钟自动卸载释放内存**，千章长篇持续编辑依然丝滑。
- **全通道模型直连 + AGY 定制隔离写作 Agent**：支持 **Google Antigravity CLI（`agy`）定制隔离写作 Agent**（零污染本机全局 CLI 配置、默认打通受控写作工具桥）、原生 ChatGPT 登录、Claude Code SDK、OpenAI / Anthropic / Gemini 兼容 API、OpenRouter、DeepSeek 与本地 Ollama；另随 `Full` 版预置离线 `MinerU` PDF 解析与本地 `Whisper` 语音转写。

> ⚠️ **账号通道透明提示**：通过 Google Antigravity CLI 或个人订阅账号直连模型通道可能涉及上游平台的服务条款（ToS）灰区与风控波动；如果你用于商业项目或追求严格合规稳定，优先推荐使用官方 API Key 或 Google Vertex AI。
>
> 🔗 **延伸阅读** → [官网：模型连接与本地离线引擎指南](https://aoharucat.github.io/Closure/guide/models/) · [下载选型指南](https://aoharucat.github.io/Closure/guide/install/)

---

## 同类工具与开源先驱对比

### 一、与四类主流创作方案的横向对比

市面上的写作与 AI 工具各有所长，但在超长篇中文连载与私密主权场景下各有明显边界：
- **海外商业 AI 写作台**（`NovelCrafter`、`Sudowrite`）：英文词条（`Codex`）与交互成熟，但以西方单本小说与云端存稿为中心，缺乏中文连载防崩硬锁、本地明文主权与双轨尺度隔离。
- **国内商业网文 SaaS**（`蛙蛙写作`、`笔灵`、`彩云小梦`、`星火`）：上手快、开局模板丰富，但普遍采用会员叠加字数/算力包持续收费、手稿托管云端，黑盒提示词易同质化，且平台级强风控常把正常冲突戏一刀截断。
- **纯单轮聊天前端 / 传统编辑器 + 通用 AI**（`SillyTavern`、`Scrivener` + `Cursor`）：自由度与社区预设生态极其出色，但纯聊天前端本质上缺少百万字长篇的章节结构骨架、时间线与防剧透时序门控，通用代码编辑器也缺乏小说叙事状态机。**Closure 与酒馆生态化敌为友——不仅补齐了完整长篇骨架，更原生支持导入你自备的酒馆预设、正则与扩展脚本在沙盒中协同工作。**
- **开源一键写书脚本**（`AI_NovelGenerator`、`inkos`）：验证了自动化跑批成书的可行性，但偏向无人值守流水线，缺少人在环导演控制、护台词去八股引擎、多马甲封禁锁与拆书考据闭环。

Closure `0.5.0` 选择了另一条道路——**本地优先的全栈长篇叙事操作系统**：

| 对比维度 | 海外商业写作台<br>(`NovelCrafter` / `Sudowrite`) | 国内商业网文 SaaS<br>(`蛙蛙` / `笔灵` / `彩云` / `星火`) | 纯单轮聊天前端 / 通用编辑器<br>(`SillyTavern` / `Scrivener`+`Cursor`) | 开源一键写书脚本<br>(`AI_NovelGenerator` / `inkos`) | **Closure `0.5.0`**<br>（开源本地长篇叙事 OS） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **核心定位** | 云端英文小说辅助工作台 | 云端模板化快速出稿平台 | 单轮 RP 聊天前端 / 通用文档工具链 | 无人值守批量生成脚本 | **人类导演主导 · 百万字级全栈叙事 IDE** |
| **世界状态与防吃书** | 静态词条（`Codex` / `Story Bible`），无因果状态机 | 滚动摘要 + 基础人物表，长篇易失忆 | 关键词世界书，缺少长篇时序与因果骨架 | 单层 JSON 摘要回写或静态真相表 | **内置 SQLite 故事世界图谱 + 双层认知账本（客观真相 vs 读者所知）+ 设定涟漪追查** |
| **防剧透与视角门控** | 需手工维护词条进度，无严格 POV 资格锁 | 无严格视角与章序信息隔离 | 无章节时序概念，易提前漏底 | AI 常开全知上帝视角 | **写本章只看前文基线防剧透（`k-1` + `H/T/POV` 门控）+ 随章参考抽屉** |
| **反拒答、酒馆生态与防崩** | 英文叙事导向，无中文连载防崩锁 | 偏开局模板，缺中后期硬锁 | 社区预设极丰富，但缺长篇防崩状态机 | 泛化评分或反复抽卡 | **原生兼容自备酒馆预设/正则/脚本（BYO 沙盒）+ 反拒答直出兜底 + 可选 TVD 严格核验 + 六大防写崩护栏** |
| **文风、技能与深度推演** | 通用英文 Tone 改写 | 黑盒垂域提示词，易同质化 | 依赖手工维护单卡预设 | 极简提示词，文笔单薄 | **60 张白盒风格卡 + 20 本流派手册 + 19 项主动调用技能 + 真多开深度推演与影子 Git 分支合并** |
| **去 AI 味与复读治理** | 再耗一遍大模型 Token 重写 | 仍高频出现套话与车轱辘词 | 全局正则硬替，易误伤人物台词 | 无或粗糙词表替换 | **本地 0 费用去 AI 味（三层引号掩码护台词与专名）+ `<30ms` 跨章复读雷达** |
| **内容尺度与过审方案** | 受托管云平台内容策略强约束 | **一刀切强拦截**，高张力戏易断流 | 无分轨隔离，连载导出需手工删改 | 公开与番外混写会污染主线记忆 | **全年龄 / R18 物理分轨 + 双轨单向防回流 + 公开导出防漏安检 + 过审微创润色** |
| **拆书、资料与离线引擎** | 无拆书引擎；无内置本地 PDF 与考据台 | 少量模板素材，无深度本地文献解析 | 无拆书与结构化考据核查闭环 | 个别单本拆书脚本，无考据比对 | **拆书蒸馏 + `Full` 离线 MinerU PDF / 本地向量重排（闲置自动卸载省内存）+ 免 Key 联网考据** |
| **空间、关系与视觉配图** | 基础大纲卡片，地图需外接工具 | 纯文本大纲为主 | 无原生大纲、地图与关系图 | 纯文本或表单 | **同构锁步结构台 + `World Atlas` 架空地图 + 角色关系图 + Visual Studio `2.0.10` 三页签多图并行** |
| **主权、通道与成本** | 月费订阅（\$4–\$59/月）+ 云端锁稿 | **会员 + 字数/算力包收费 + 云端存稿** | 本地免费，依赖外部 API | 本地免费，全流程耗旗舰 Token | **100% 本地明文 + 多通道直连（含 AGY 定制隔离 Agent）+ 本地 `H2O-4B` 省费 + 双层净水器** |

### 二、站在开源巨人肩上的工程演进

Closure 深深受益于开源社区的先行探索，在严守开源许可证与净室（Clean-Room）工程边界的前提下，完成了面向长篇叙事领域的深度跨越：

| 开源基底 / 参考先驱 | 原项目提供的优秀起点 | 原有场景边界 | Closure `0.5.0` 的领域跨越进化 |
| :--- | :--- | :--- | :--- |
| **[OrisonSpace](https://github.com/LumenStorm/OrisonSpace)**<br>（Apache-2.0，直接 Fork 基底） | 本地优先 Electron + TipTap 编辑器、文件夹工程与 `isomorphic-git` 版本快照 | 面向通用文档辅助；无故事时间与视角隔离、无双层认知账本与长篇防崩硬锁 | 全面演进为 **36-Agent 叙事操作系统**：内置 `sqlite-vec` 故事世界图谱、双层认知状态机、世界模拟推演 V2、写章防剧透锁、BYO 酒馆兼容沙盒、19 项主动技能、60 张白盒风格卡、10 语界面与拆书考据闭环 |
| **[llmlint](https://github.com/notnotype/llmlint) + `story-deslop`**<br>（AGPL-3.0 / MIT，静态去味底座） | 极速零网络静态规则检测框架与基础句法处理器 | 全文直扫易**误伤人物对白口癖与专有名词**；缺中文网文八股与跨章复读感知 | **零侵入三层引号掩码包装层**：物理剥离外部联网接口，独创**旁白 / 对白 / 心声 Unicode 零偏移掩码**与设定专名豁免，融合 4 份 MIT 词表、12 族网文八股与 **`<30ms` 跨章复读雷达** |
| **[NovelAI Prompt Studio](https://github.com/LBEILC/NovelAIPromptStudio)**<br>（GPL-3.0，视觉工作台前端） | 成熟的二次元 Tag 词典补全、权重编排与参数面板（独立单机应用） | 与小说设定脱节，需跨软件手工复制外貌设定、手写英文 Tag，无剧情时期与防剧透概念 | 升级重构为 **Visual Studio `2.0.10`**（三页签工作流 + 多图并行标签页 + `packages/novelai-core` 自包含离线词典构建），打通角色多时期换装立绘、防剧透场景 CG、划词插图、书籍封面与多模态看图选片闭环 |
| **[NeuroBook](https://github.com/notnotype/neuro-book) / `NovWr`**<br>（开源 AI 小说探索同行） | 探索了世界状态切片、伏笔计划/事实双态、续写上下文回执与别名消歧思想 | 早期停留于局部审稿或单步候选续写，缺乏全章成稿修订闭环与完整桌面工程化 | 实装**动笔前 11 维细纲体检 → 两阶段核证成稿 → 8 维带原文引证细审 → 词级 LCS 保义修订 → 写后 15 项必落盘对等归并**全链路，落地写章防剧透随章参考抽屉 |
| **[Misaka-Agent](https://github.com/Luciole-Studio/Misaka-Agent) / [LangGraph](https://github.com/langchain-ai/langgraph) / [Strands](https://github.com/strands-agents/harness-sdk) / [Pi](https://github.com/earendil-works/pi)** | 深度追问图、Checkpointer 断点恢复、子代理上下文隔离与持久化执行底座 | 通用开发框架或命令行形态，无小说设定冲突仲裁，聊天人设易串味污染输出 | 基于 `Pi Durable 1.8.0` 实现断电/重启断点续跑与真多开深度推演/共读（单书最多 3 条独立影子 Git 分支 + 三路合并）；独创**双层净水器**确保鲜活陪伴搭档对正文 **0 字节污染** |
| **[SearchBoost](https://github.com/Mr-remon219/search-boost) + [lossless-claw](https://github.com/Martian-Engineering/lossless-claw) + [Azgaar](https://github.com/Azgaar/Fantasy-Map-Generator)** | 免 Key 多引擎聚合搜索协议、无损上下文压缩 DAG、顺坡水系与地形生成算法思想 | 缺少针对小说设定的信源分级与吃书拦截；地图与人物、章节彼此脱节 | 叠加 **7 大百科预设 + 信源分级徽章 + 导演设定冲突打回** 与随包本地 **MinerU PDF**；本地 SQLite 无损留存长篇决策链；确定性架空地图与设定卡双向锚定 |

---

## 长篇叙事核心能力导览（`0.5.0` 全景）

### 1. 立项起盘、20 本流派手册与六大防写崩护栏
- **一站式立项总览盘**：开书即定发行尺度（全年龄连载 / 双轨解限番外 / 原生 R18）、叙事人称与视角规则、主角聚焦及分卷章数配比；新建项目时**自动初始化本地 Git 版本库并预置推荐世界观防崩护栏**，从第一章起即享完整版本与设定保护。
- **20 本净室流派实战手册、19 项主动调用技能与 390 篇手艺知识库**：内置覆盖都市逆袭、规则怪谈、古典仙侠、冷硬悬疑、无限流智斗、西幻史诗、历史权谋、轻小说日常、细腻情感拉扯及高张力专属题材等 20 本结构化流派手册、**19 项写作全周期主动调用技能**（支持 `.closure/skills/` 扩展）与 **39 篇 × 10 语（390 篇）`craft-kb` 创作手艺库**。
- **六大网文防写崩护栏**：3 项全题材通用铁律（反派有限理性与配角独立诉求、配角立场反转刚性三条件、防机械降神与能力代价守恒）配合 3 类频道自适应专项锁，支持一键套用预设或唤醒「工作台 AI 五问定规」。
- **多马甲知情白名单与金手指封禁弧**：人物与道具卡原生支持**多重马甲揭露表**（逐马甲维护知情人白名单与预计掉马章）及**中盘能力封禁低谷弧**，从源头杜绝“刚封印的底牌下一章顺手放出来”或“不知情配角直接叫破真名”。

### 2. 空间、时间与双层叙事世界账本
- **同构锁步结构工作台**：上方因果骨架图与下方分卷章节编排台实时联动，叠加情绪曲线、节奏曲线与百章小地图；任意区域点选节点，关联场景卡片跨区同步高亮。
- **多层级架空世界地图（`World Atlas`）与角色关系图**：支持从「世界 → 区域 → 聚落 → 建筑 → 楼层 → 房间」的六级空间建模、确定性水系地形生成、底图导入导出与设定卡双向锚定，并配备按故事时间过滤的角色关系图与自定义历法伏笔轴。
- **内置故事世界图谱 + 双层事件账本与涟漪传播**：每章定稿后自动抽取物理、认知、情绪、关系、势力五类变化，分列「**客观事实真相**」与「**读者此刻所知**」两套账本——两者的差值即你的伏笔库存；依托默认开启的**内置 SQLite 多路向量图谱引擎**与叙事依赖图**涟漪传播**，改动前文设定可立即标出受波及的下游章节与线索。

### 3. 人类导演级写章链路、防剧透锁定与真多开深度推演
- **战略对话 + 战术契约链（36 专职 Agent 协同）**：主对话随时响应构思改向，底层契约链严密流转，单项目支持**多标签页真多开深度推演 / 共读**及至多 **3 条独立影子 Git 分支**并行试验、结构化三路合并而不污染主线；基于 `Pi Durable 1.8.0` 支持断电/重启断点续跑，并支持后台「世界模拟推演 V2」按设定规则演化势力与角色状态。
- **动笔前 11 维细纲体检 & 证据先行两阶段成稿**：落笔前先对本章细纲执行时间、位移、体力伤势、持有物与护栏等 11 维体检；写手先列上下文缺口交资料员核清事实后再行起草，完整链与轻量链均遵守 **15 项必落盘目标 100% 对等契约**，上下文超预算时按优雅降级梯裁剪，永不丢失全书骨架与核心设定锁。
- **写本章只看前文基线防剧透**：撰写第 `k` 章时，右侧随章参考抽屉默认锁死前文基线（`k-1` + `H/T/POV` 视角门控），自动隐去后续未发生剧透，实时呈现当前在场人物状态、马甲知情边界与待回收伏笔。
- **单卡双档保护锁与 `[AI 补充]` 一键撤回**：设定卡提供「保护核心人设」与「整卡冻结」双档锁定（仅约束 AI 自动写入，从不限制你的手动编辑）；AI 归纳的新增事实统一标注 `[AI 补充]`，支持一键筛选、转正或撤回。

> 🔗 **延伸阅读** → [官网：快速上手指南](https://aoharucat.github.io/Closure/guide/quick-start/) · [写作与审校全链路](https://aoharucat.github.io/Closure/guide/writing-workflow/) · [时间线与分支管理](https://aoharucat.github.io/Closure/guide/timeline/)

### 4. 白盒文风工作台与零 Token 本地去 AI 味
- **60 张五环节可混搭白盒风格卡**：将 **12 套标杆流派 × 5 个正交创作环节**（`开局切入 / 卷纲推进 / 章节起名 / 正文文笔 / 精修润色`）拆解为 **60 张全明文风格卡**。每张卡片均清晰列出正向动作指令与反例禁区，支持整套启用、跨流派单槽自由混搭、贴入样文提取自建卡片及跨书预设共享。
- **八大微观镜头纪律 & 分卷章名引擎**：独立调控叙事焦距、感官颗粒度、对白潜台词与动作分镜等八项微观笔法，并支持按卷定制章节命名体例与备选标题生成。
- **三层引号掩码本地 `llmlint` + `<30ms` 跨章复读雷达**：纯本地零 Token 静态扫描，独创**旁白 / 对白 / 心声三层引号状态机掩码**——精准保护人物台词口癖，自动豁免设定专名，融合 4 份开源去味词表与 12 族网文重灾八股；配合毫秒级**跨章复读词雷达**，即时揪出近章高频车轱辘词。
- **双层审核漏斗（8 维带引证细审）**：本地规则零命中稿件直接免费放行；存疑稿件进入 8 维语义细审，**每一条审稿意见均须附带原文引证**，分级展示并配合词级对比交由你逐处拍板。

### 5. 拆书技法蒸馏与免 Key 多源联网考据
- **全格式材料库与随包离线解析**：支持批量导入 PDF、Word（`.docx`）、Excel（`.xlsx/.csv`）、PPT（`.pptx`）、EPUB、HTML、TXT、音视频与字幕（`.srt/.ass/.vtt`）；PDF 优先调用随包本地 **MinerU** 还原多栏版面、表格与公式（轻量版未装离线权重时自动平滑回退内置文本层与系统离线 OCR），音视频素材支持本地 **Whisper** 转写。
- **免 Key 多引擎聚合检索 + 7 大百科预设**：开箱内置必应、百度、搜狗、Exa Free、AnySearch、DuckDuckGo 免费并行搜索，默认开启安全权威百科预设并内置萌娘百科（主站与镜像）、中文维基百科、英文 Wikipedia、明日方舟 PRTS Wiki、BWIKI、Fandom 等 7 大站点及隔离研究浏览器（亦可选配 Tavily / Bocha / SearXNG）；检索结果附**信源等级徽章**并由导演核对既有官设，发现冲突当场打回澄清。
- **拆书蒸馏引擎**：对导入参考佳作按档位逐层拆解世界设定、叙事读法、逐章细批与文笔指纹，一键沉淀为可复用的白盒风格卡与手艺卡。

![联网研究与文档解析中心](docs/assets/research-hub-0.5.webp)

### 6. Visual Studio 2.0.10 生图工作台、双层净水陪伴搭档与全通道模型路由
- **Visual Studio `2.0.10`（三页签重构 + 多图并行标签页）**：以三页签精简流与多图并行标签页打通**角色多时期换装立绘差分、绑定故事时间 `T` 与防剧透坐标 `H` 的场景 CG、正文划词插图与书籍封面**；支持从自然语言自动提取外貌特征生成多方向 Tag 方案，由**多模态视觉模型亲自看图质检选片**回写资产库，并严格执行全年龄 / R18 双轨隔离与 NovelAI `stopAnlas` 真实余额硬停保护（单次 `maxAttempts: 1`）。
- **多对话陪伴人设 + 双层净水器零串味**：内置四套性格鲜明的码字搭档（`可露希尔 · 罗德岛总工程师`、`猫娘搭档 · 琉璃幻梦`、`沉稳责编`、`温柔搭档`）并支持自定义人设、专属称呼与互动浓度；底层**双层净水器**在跨代理入参与落盘入口物理剥离一切聊天语气词，确保大纲、设定卡与正文 **0 字节口癖污染**。
- **全通道分档路由、轻量省内存与透明用量账本**：除 **Google Antigravity CLI（`agy` 定制隔离写作 Agent）** 外，全面支持原生 **ChatGPT 套餐登录**、**Claude Agent SDK `0.3.337`**、OpenAI / Anthropic / Gemini 兼容 API、OpenRouter、DeepSeek 与本地 Ollama；核心文学环节硬锁旗舰模型，高频初筛交由本地 `H2O-Lightning-4B` 小模型省费，本地模型与计算 Worker 闲置 5–10 分钟自动卸载省内存；内置连续失败自动熔断冷却、只读透明 Token / 费用统计与 NovelAI `stopAnlas` 真实余额硬停保护。
- **全球 10 语 LTR 界面、390 篇手艺知识库与本地安全加固**：完整支持简体中文、繁体中文、英文、日文、韩文、西班牙语、法语、德语、葡萄牙语与俄语共 **10 语本地化 UI**，内置 **39 篇 × 10 语（共 390 篇）`craft-kb` 创作手艺指南**与内置编号 `00000` 的只读零计费离线示范书《魔法少女米浴》；配套 **系统级密钥加密保险箱（Fail-Closed，故障默认拒写绝不明文落盘，且永不回流渲染进程）** 与**防误删安全删除协调器**（删除优先移入系统回收站，杜绝静默强删）。

> 🔗 **延伸阅读** → [官网：防写崩与双轨创作](https://aoharucat.github.io/Closure/guide/guardrails-and-dual-track/) · [模型分工与省费路由](https://aoharucat.github.io/Closure/guide/models/) · [常见问题 FAQ](https://aoharucat.github.io/Closure/guide/faq/)

---

## 结构页：整本书的全局驾驶舱

![结构页](docs/assets/structure-page.webp)

结构页让你在同一视野里同时把握“因果逻辑”与“连载排期”。上方**因果骨架**呈现多条故事线的交汇咬合，下方**章节编排工作台**按分卷色带排布场景卡片，辅以情绪曲线、节奏叠层与百章小地图。点选任意节点，**同构锁步**会让上下两区关联卡片同步高亮，追查一条跨越五十章的伏笔无需来回翻找；一旦改动上游设定，涟漪标记会直观标出下游受牵连的章节。

---

## 下载、选型与 3 步快速上手（`v0.5.0` 初次公开首发）

前往 **[GitHub Releases](https://github.com/AoharuCat/Closure/releases/latest)** 获取对应系统安装包，或阅读 **[官网下载与安装指南](https://aoharucat.github.io/Closure/guide/install/)**。`v0.5.0` Windows 首发同步提供 **Full（全套离线权重）**、**Lite（标准轻量安装）** 与 **Portable Lite（便携免装轻量版）** 三种形态，Linux 同步提供 **`x86_64.AppImage`** 与 **`.deb`** 安装包；界面与核心创作能力 100% 一致，请按自己的网络与离线考据习惯选择：

| 安装包档位 / 平台 | Release 文件名格式 | 适合谁 & 内置内容说明 |
| :--- | :--- | :--- |
| **Windows 全套离线版（`Full`）**<br>*(内置本地权重 · 离线开箱)* | `Closure-Full-Setup-0.5.0.exe`（Windows x64）<br>*（若产物触碰 GitHub 单文件 2 GiB 上限，将提供 `.7z.001/.002` 分卷包或「Lite + 独立离线模型扩展包」并在 Release Notes 附 SHA-256 校验）* | **推荐给弱网/离线、重度本地 PDF 考据与开箱即用用户**。除完整桌面 IDE 外，随包预置 **`EmbeddingGemma 2` 本地语义向量**、**`GTE` 多语种本地重排**、**`MinerU` 深度版面/表格/公式 PDF 离线解析引擎**与 **`llama.cpp` 本地推理运行时**（支持闲置 5–10 分钟自动卸载省内存），装完零二次配置即可满血离线运转（本地 4B 决策权重亦可一键挂载或导入 `.gguf`）。 |
| **Windows 标准轻量版（`Lite`）**<br>*(小包首装 · 支持自动更新)* | `Closure-Setup-0.5.0.exe`（Windows x64）<br>`Closure-Setup-0.5.0-win-arm64.exe`（ARM64 实验构建） | **推荐给大多数 Windows 用户**。体积轻快、极速安装，支持 Windows x64 **应用内自动更新**；完整内置 36-Agent 创作工作台、统一 `sqlite-vec` 故事世界图谱、BYO 酒馆兼容沙盒、19 项主动调用技能、60 张白盒风格卡、20 本流派手册、10 语界面与 390 篇 `craft-kb` 手艺指南、`00000` 离线示范书、本地 `llmlint` 去味引擎与免 Key 联网考据；大体积离线模型包可随时在「设置」中按需拉取。 |
| **Windows 便携轻量版（`Portable Lite`）** | `Closure-portable-v0.5.0-win-x64.zip`（Windows x64） | **推荐给移动固态硬盘、受限目录或多工作区隔离用户**。解压即用，不写入系统安装项；不含应用内自动更新（升级时解压新版覆盖程序目录即可，手稿与个人配置独立保留）。 |
| **macOS**（实验性） | `Closure-0.5.0-mac-arm64.dmg` / `.zip`（Apple Silicon）<br>`Closure-0.5.0-mac-x64.dmg` / `.zip`（Intel） | 跨平台桌面构建，已通过 CI 全仓测试与 Electron 首帧启动冒烟验证（首次打开未签名包请见下方说明）。 |
| **Linux**（实验性） | `Closure-0.5.0-linux-x86_64.AppImage`<br>`Closure-0.5.0-linux-amd64.deb` | 同时提供免安装单文件 `x86_64.AppImage`（`chmod +x` 直接运行）与 Debian/Ubuntu 系 `.deb` 标准安装包。 |

### 🚀 3 步快速上手（零配置开箱可试）

1. **安装或解压并启动**：运行 `Closure-Setup-0.5.0.exe`（或解压便携版运行 `Closure.exe`；若下载 Full 分卷包，下载全部分卷后右键用 7-Zip / Bandizip / WinRAR 解压 `.001` 即可）。首次启动如遇 Windows SmartScreen 提示，点击 **「更多信息」→「仍要运行」**（开源构建暂未购买商业代码签名证书，可对照 Release 页 `SHA256SUMS.txt` 核验完整性）。
2. **先逛内置 `00000` 离线示范书（无需 API Key）**：首页已内置编号 `00000` 的完整示范项目 **《魔法少女米浴》**（只读零计费沙盒），不填任何模型密钥也能直接体验同构结构工作台、人物关系图谱、架空地图、双层设定/伏笔/承诺账本、60 张白盒风格卡与 390 篇内置手艺知识库。
3. **接入你的 AI 通道并开启新书**：在「设置 → 模型连接」接入 Google Antigravity CLI（`agy` 免 Key 登录直连）、原生 ChatGPT 登录、Claude Code SDK、OpenAI / Anthropic / Gemini / DeepSeek / OpenRouter API 或本地 Ollama，即可立项开启自己的长篇连载。

### 平台支持与运行说明

- **Windows x64 为主力完整实测平台**：Windows、macOS、Linux 三平台均已接入每次提交的 CI 全量测试与 Electron 首帧启动冒烟验证，日常高频百万字创作实测重心在 Windows x64（`Full` 与 `Lite` 双旗舰包）。
- **macOS 未签名首次打开与升级**：当前开源构建暂未附加 Apple 付费开发者公证签名。首次打开若遇 Gatekeeper 提示，请将 `Closure.app` 拖入 `/Applications` 后右键选择「打开」，或在终端执行 `xattr -cr /Applications/Closure.app` 解除隔离属性；升级新版本时手动下载覆盖即可，作品与配置自动保留。
- **`arm64` 架构构建说明**：各平台 `arm64` 安装包已配齐原生模块预编译产物，因真机机型覆盖有限，如遇平台相关异常，欢迎[提交 Issue](https://github.com/AoharuCat/Closure/issues) 并附系统版本与芯片型号。

> 🔗 **延伸阅读** → [官网：详细安装与排障指南](https://aoharucat.github.io/Closure/guide/install/) · [五分钟快速上手](https://aoharucat.github.io/Closure/guide/quick-start/)

---

## 架构概览与仓库结构

### 技术栈

| 层级 | 核心技术选型 |
| :--- | :--- |
| **桌面壳与运行时** | Electron `45.6.1` · Node.js `>=24.22.3 <25` LTS · 多进程权限隔离、受控研究浏览器桥与系统级 `StrictSecretVault`（Fail-Closed） |
| **前端界面与可视化** | React 19 · TypeScript · Fluent UI 9 · Zustand · TipTap · Cytoscape / `World Atlas` 画布 · Visual Studio `2.0.10`（三页签 + 多图并行）· 10 语 LTR 预编译 i18n + 390 篇 `craft-kb` |
| **叙事编排与沙箱** | `Pi Durable 1.8.0` 持久化可恢复运行时 · 自研 **36-Agent** 叙事工作流引擎 · 19 项主动调用技能 · BYO 酒馆兼容隔离沙盒（`QuickJS-NG`）· `lossless-claw`（LCM）无损压缩 DAG |
| **本地存储、图谱与混合检索** | 明文 Markdown / YAML + `isomorphic-git`（含影子分支三路合并）· **内置 SQLite 统一向量与故事世界图谱**（`better-sqlite3` FTS5 + `sqlite-vec`，定期页缓存收缩）· `OpenCC.js` · 本地 `EmbeddingGemma 2` / `GTE` Reranker（闲置自动卸载） |
| **模型协议与离线引擎** | **Google Antigravity CLI（`agy` 定制隔离 Agent）** · 原生 ChatGPT / `Claude Agent SDK 0.3.337` · OpenAI / Anthropic / Gemini 统一适配 · 本地 `llama.cpp`（`H2O-Lightning-4B`）· 离线 `MinerU` PDF + 本地 `Whisper` + `SearchBoost` |
| **工程构建与质量门禁** | `pnpm 12.23.0` monorepo · Turborepo · electron-vite · Vitest · Playwright E2E · Biome · dependency-cruiser |

### 核心链路图解

以下三张 `0.5.0` 架构图的源数据定义位于 `docs/diagrams/*.json`；克隆仓库后，也可在本地浏览器直接打开对应的自包含 `docs/diagrams/*.html` 文件，零外链体验交互式缩放、浅色编辑部/深色夜览双主题切换与分步聚焦导览：

#### 总体架构（源定义：[closure-architecture.json](docs/diagrams/closure-architecture.json)）

![总体架构](docs/assets/closure-architecture.webp)

作品手稿始终是本机目录里的普通明文文件（`project.yaml`、`chapters/*.md`、设定卡 `.yaml` 与新书自动初始化的 `isomorphic-git` 版本树）；内置 SQLite 故事世界图谱（`better-sqlite3` FTS5 + `sqlite-vec` 四路混合 RRF 检索，默认开启、零外部数据库依赖）协同支持闲置自动卸载的本地 `EmbeddingGemma 2` / `GTE` / `H2O-Lightning-4B`、随包离线 `MinerU` PDF、本地 `Whisper` 与免 Key `SearchBoost` 考据。Electron `45.6.1` 安全主进程统一向 **36-Agent**、BYO 酒馆兼容隔离沙盒、反拒答直出与可选 TVD 严格核验运行时注入受控能力，原生支持 Google Antigravity CLI 定制隔离写作 Agent 与受控 MCP 工具桥——外部通道仅接收当轮最小上下文，绝不托管存稿。

#### 写章、双轨隔离与反拒答全流程（源定义：[write-chapter-chain.json](docs/diagrams/write-chapter-chain.json)）

![写章链](docs/assets/write-chapter-chain.webp)

写一章的完整导演闭环：多人设陪伴搭档经双层净水器剥离口癖后，先过导演 11 维细纲体检（设定矛盾当场挂起澄清）；随后按前文基线防剧透锁定（`k-1` + `H/T/POV` 门控）、六大防崩护栏、60 张白盒风格卡、19 项主动调用技能与「全年龄 / R18 物理分轨」装配最小上下文；写手经「缺口自查 → 图谱资料核实 → 草稿先行落盘」两阶段成稿，全年龄轨遇刻板拒答自动切无审查直出兜底、R18 轨在隔离沙盒运行自备酒馆预设与脚本（亦支持按需开启 **TVD 测试验证驱动严格核验**）；检查点人审拍板后进入双层细审、词级修订、写后 15 项必落盘对等归并与双层账本自动同步（`SDK-NWM` / `world-amender`）。

#### 双层审核漏斗与微创急救（源定义：[review-funnel.json](docs/diagrams/review-funnel.json)）

![审核漏斗](docs/assets/review-funnel.webp)

第一层执行 0 Token 纯本地三层引号掩码 `llmlint`（结合对白/心声豁免词表与设定专名白名单，融合 4 套去味与 12 族网文八股规则）及 `<30ms` 跨章复读词雷达，零命中干净稿经免费直通道直接落章；存疑稿对照 `k-1` 图谱基线进入第二层 8 维带原文引证语义细审（杜绝无据臆断与假通过），聚合为「阻断项 / 优化建议 / 观察记录」三级审稿单，支持词级 LCS 保义 Diff 拍板、公开连载 `Audit-Rescue` 锚点微创急救及公开导出自动物理隔离 R18 番外。

> 🔗 **延伸阅读** → [官网：系统架构深度解析](https://aoharucat.github.io/Closure/developers/architecture/) · [开发者文档中心](https://aoharucat.github.io/Closure/developers/)

### 仓库目录结构

```text
apps/
  desktop/
    agent/              — @closure/desktop-agent（36 专职 Agent 编排、19 项主动技能、写章/审稿/拆书/世界模拟链、三层掩码 llmlint）
    client/
      shell/            — @closure/desktop-shell（Electron 45.6.1 主进程、本地明文项目与 Git/影子分支管理、SQLite 统一图谱与离线引擎、Pi 1.8.0 运行时、BYO 酒馆沙盒、研究与 CLI 桥）
      ui/               — @closure/desktop-ui（React 19 渲染层、结构台/地图/关系图、真多开深度推演/共读与 Visual Studio 2.0.10）
    e2e/                — @closure/desktop-e2e（Playwright 桌面端到端自动化验证套件）
  diagnostics-worker/   — @closure/diagnostics-worker（可选匿名诊断接收端自托管参考实现）
packages/
  model-protocols/      — @closure/model-protocols（多通道模型协议统一适配、分档路由、BYO 酒馆桥接与熔断冷却）
  novelai-core/         — @closure/novelai-core（Visual Studio 2.0.10 核心编排与自包含离线视觉词典构建，便于 Fork 独立构包）
  shared-contracts/     — @closure/shared-contracts（跨进程 Zod 契约、叙事状态机、防崩护栏与白盒风格卡 Schema）
  story-sync/           — @closure/story-sync（五类世界事件抽取、双层状态归并与设定补丁逻辑）
docs/
  assets/               — 文档与界面展示图资产（详见 docs/assets/README.md）
  diagrams/             — 架构图结构化源数据（.json）与本地交互导览视图（.html）
  guides/               — 快速上手、长篇防写崩与双轨创作、时间线版本管理指南
LICENSES/               — 第三方开源许可证全文、字体声明与参考项目溯源清单
```

---

## 文档与使用指南

无论是直接查阅仓库随附文档，还是访问 **[Closure 官方在线文档站](https://aoharucat.github.io/Closure/guide/)**，都能获得完整的图文指引：

- 🌐 **[官方网站首页](https://aoharucat.github.io/Closure/)** · **[在线用户指南总览](https://aoharucat.github.io/Closure/guide/)** · **[常见问题解答（FAQ）](https://aoharucat.github.io/Closure/guide/faq/)**
- 📖 **[快速上手与双旗舰安装指南](docs/guides/快速上手与安装指南.md)**（在线版：[下载安装](https://aoharucat.github.io/Closure/guide/install/) · [五分钟上手](https://aoharucat.github.io/Closure/guide/quick-start/) · [模型与本地引擎](https://aoharucat.github.io/Closure/guide/models/)）— `Full` 满血版与 `Lite` 轻量版选型、Google Antigravity 免 Key 直连、本地 4B 省费路由、随包离线 MinerU 与免 Key 联网考据。
- 🛡️ **[长篇防写崩与双轨创作指南](docs/guides/长篇防写崩与双轨创作指南.md)**（在线版：[防写崩与双轨创作](https://aoharucat.github.io/Closure/guide/guardrails-and-dual-track/) · [写作工作流](https://aoharucat.github.io/Closure/guide/writing-workflow/)）— 60 张白盒风格卡与 20 本流派手册混搭、六大防写崩护栏与单卡双档锁、`k-1` 零剧透抽屉、原生 R18 与「公开主线 + R18 解限番外」双轨隔离、`Audit-Rescue` 微创急救与双层净水陪伴人设。
- 🕒 **[时间线 · 版本管理指南](docs/guides/时间线指南.md)**（在线版：[时间线指南](https://aoharucat.github.io/Closure/guide/timeline/)）— 自动与一键版本管理、保存时间节点、开启平行剧情支线、版本对比与恢复边界说明。
- 🛠️ **[开发者中心](https://aoharucat.github.io/Closure/developers/)**（[环境搭建](https://aoharucat.github.io/Closure/developers/setup/) · [架构详解](https://aoharucat.github.io/Closure/developers/architecture/) · [构建与测试](https://aoharucat.github.io/Closure/developers/build-and-test/) · [参与贡献](https://aoharucat.github.io/Closure/developers/contributing/)）· 📋 **[完整更新日志（CHANGELOG）](CHANGELOG.md)**

---

## 路线图

### 已交付（截至 `v0.5.0`）

- [x] 多线叙事结构、同构锁步结构工作台与涟漪影响追踪
- [x] 双层世界事件系统（客观世界真相 vs 读者所知）、信息差状态机与情绪闭环
- [x] 内置 SQLite + 多路向量故事世界图谱引擎（默认开启、零外部数据库依赖）与混合知识库检索（SQLite FTS5 + 简繁归一 + `EmbeddingGemma 2` + `GTE` 重排）
- [x] 多层级架空世界地图（`World Atlas`）、角色关系图可视化与自定义历法时间线伏笔追踪
- [x] 60 张五环节白盒风格卡（`开局切入 / 卷纲推进 / 章节起名 / 正文文笔 / 精修润色`）、八大微观镜头纪律、分卷章名引擎与 20 本净室流派手册
- [x] 六大网文防写崩护栏（新书自动预置）、多马甲防泄密白名单、金手指封禁弧、单卡双档保护锁与 `k-1` 零剧透随章参考抽屉
- [x] 原生 R18 成人向创作模式、「公开连载主线 + R18 解限番外」全链路物理分轨隔离、BYO 酒馆预设/正则/扩展脚本兼容沙盒、公开导出防漏安检与 `Audit-Rescue` 锚点微创急救
- [x] 三层引号掩码本地 `llmlint` 去 AI 味引擎 + `<30ms` 跨章复读词雷达 + 8 维带原文引证双层审核漏斗
- [x] 拆书技法蒸馏引擎 + 随包本地 MinerU PDF 深度解析 + 本地 Whisper 语音转写 + 免 Key 多引擎联网研究（7 大百科预设 + 信源分级 + 冲突打回）
- [x] Visual Studio `2.0.10`（三页签重构 + 多图并行标签页 + 角色多时期差分 / 防剧透场景 CG / 划词插图 / 书籍封面 / 多模态视觉看图选片导演）
- [x] 净室多对话陪伴人设（可露希尔 / 猫娘搭档·琉璃幻梦 / 沉稳责编 / 温柔搭档 / 自定义）与双层净水器正文零串味
- [x] 全年龄轨默认反拒答直出兜底 + 内置高阶可选 **TVD 测试验证驱动严格核验模式**，以及真多开深度推演 / 共读、独立影子 Git 分支三路合并与 19 项主动调用技能
- [x] Google Antigravity CLI 定制隔离写作 Agent、全通道模型分档路由、本地无审查 `H2O-Lightning-4B` 与闲置 5–10 分钟自动卸载省内存栈，以及 Windows `Full` / `Lite` / `Portable Lite` 与 Linux `x86_64.AppImage` / `.deb` 多形态打包
- [x] 全球 10 语 LTR 本地化界面与 39 篇 × 10 语（390 篇）`craft-kb` 创作手艺库、内置 `00000` 离线免配示范书《魔法少女米浴》、Fail-Closed 系统级密钥保险箱、防误删安全删除协调器、Onboarding v3 新手引导及后台世界模拟推演系统 V2

### 下一阶段演进（规划中）

- [ ] **同人创作完整防 OOC 管线**（原作全设定锚点深度对齐、受控剧情偏离度建模、角色声纹与动态防 OOC 专项审校）——项目的立项初心之一，持续深耕
- [ ] **交互式受控网页接管与视频分镜级多模态研究深化**（复杂动态站点人机协同采编与视听拉片分镜提炼运行时闭环）
- [ ] **完整统计文风指纹学习与多 POV 角色声纹对比分析**
- [ ] **拆书方法论与白盒风格预设社区共享生态**
- [ ] **跨分支平行世界线（Worldline）推演系统与多平台一键排版导出增强**

---

## 常见问题（FAQ）

**Q：全套离线模型增强版（`Full`）、标准轻量版（`Lite`）和便携轻量版（`Portable Lite`）有什么区别？我该选哪一版？**
三种形态的界面与核心创作能力 100% 一致：
- 想**一步到位、装完零下载即刻开启全套本地 AI**（含随包预置的 `EmbeddingGemma 2` 向量、`GTE` 重排、`MinerU` 深度版面/公式 PDF 离线引擎与 `llama.cpp` 本地推理运行时，并支持闲置自动卸载省内存），或常在弱网/离线环境处理大量参考资料，选 **Windows `Full` 全套离线版**（`Closure-Full-Setup-0.5.0.exe`；若单包超 GitHub 2 GiB 上限则提供 `.7z.001/.002` 分卷或「Lite + 独立离线模型扩展包」）。
- 想**安装包轻巧极速、支持应用内自动更新**，日常以云端 API 或 Google Antigravity / ChatGPT / Claude 等通道为主、后续按需在设置中一键加装离线模型，选 **Windows `Lite` 标准轻量版**（`Closure-Setup-0.5.0.exe`）。
- 想**免安装、放移动硬盘或受限目录隔离使用**，选 **Windows `Portable Lite` 便携轻量版**（`Closure-portable-v0.5.0-win-x64.zip`，升级时解压覆盖程序目录即可）。 Linux 用户可直接下载 `x86_64.AppImage` 或 `.deb` 安装包。

**Q：如何免费或低成本接入高质量大模型？**
推荐直接启用内置的 **Google Antigravity CLI（`agy`）免 Key 原生直连通道**（登录 Google 账号即可直连旗舰 Gemini 模型并默认打通本地写作工具桥），或复用已有的原生 ChatGPT 套餐、Claude Code SDK、OpenRouter、DeepSeek 及本地 Ollama。在「设置 → 模型分工」中，正文创作、导演规划与文学审读永久硬锁定给主力旗舰模型保上限，而高频尺度分级、全稿初筛、检索门控与同名消歧可交给免费的**本地 `H2O-Lightning-4B` 决策小模型**，把每一分算力都花在刀刃上。

**Q：原生 R18 或双轨番外的手稿安全吗？密钥与删除操作有防误删/防泄漏保护吗？**
**你的创作内容 100% 永不离机。** 无论是全年龄连载、双轨 R18 番外还是原生 R18 手稿，全部以普通明文文件保存在你指定的本机目录，无需注册 Closure 账号。所有 API Key 与敏感凭据均由 **Fail-Closed 系统级密钥保险箱**（OS 密钥链 / Electron `safeStorage`）加密托管且永不回流渲染进程；项目与文件删除统一经过**安全删除协调器**（优先移入系统回收站，杜绝静默 `rm -rf` 误删）。「设置 → 隐私与诊断」中的**自动错误报告默认关闭**，极简匿名功能统计在首次启动阅读透明提示并明确确认前**绝不发送**，且严禁采集任何小说正文、大纲、设定卡、拆书资料、聊天记录、提示词、API 密钥或本机个人路径；仅记录应用版本号、操作系统类型与脱敏摘要，支持随时一键关闭、生成预览导出本地诊断包或申请删除远端记录。

**Q：软件收费吗？开源协议是什么？**
Closure 100% 免费开源，无会员墙、无字数抽成、无内置商业计费，整体遵循 [AGPL-3.0-or-later](LICENSE) 协议发布（源自 OrisonSpace 的代码保留 Apache-2.0）。更多解答请参阅 **[官网完整常见问题（FAQ）](https://aoharucat.github.io/Closure/guide/faq/)**。

---

## 开源致谢与参考鸣谢

Closure 的诞生离不开众多优秀开源项目与研究先驱的铺路。完整许可证文本、提交哈希与离线致谢清单详见 [NOTICE](NOTICE)、[LICENSES/OPEN-SOURCE-CREDITS.md](LICENSES/OPEN-SOURCE-CREDITS.md) 与应用内「设置 → 关于 → 开源致谢」：

### 第一层：直接上游基底与内嵌 / 集成组件
- **[OrisonSpace](https://github.com/LumenStorm/OrisonSpace)**（Apache-2.0，© Saki / LumenStorm）— Closure 的直接代码基底，提供了现代本地优先桌面编辑器外壳、文件夹工程与 Git 时间线基础。
- **[llmlint](https://github.com/notnotype/llmlint)**（AGPL-3.0-only，© notnotype）与 **`oh-story-claudecode / story-deslop`**（MIT）及四份 MIT 开源中文去味词表 — 静态去 AI 味规则引擎底座（Closure 剥离全部外部联网与检测通道，外包三层引号掩码与网文规则集）。
- **[NovelAI Prompt Studio](https://github.com/LBEILC/NovelAIPromptStudio)**（GPL-3.0-only，© LBEILC）与 **[DanbooruSearchOnline](https://github.com/SuzumiyaAkizuki/DanbooruSearchOnline)**（GPL-3.0）— Visual Studio `2.0.10` 视觉资产工作台与离线词典底座。
- **[Pi Runtime](https://github.com/earendil-works/pi)**（MIT，© Mario Zechner）、**[lossless-claw](https://github.com/Martian-Engineering/lossless-claw)**（MIT，© Josh Lehman / Martian Engineering）与 **[SearchBoost](https://github.com/Mr-remon219/search-boost)**（MIT，© Mr-remon219）— 持久化可恢复 Agent 执行底座、无损上下文压缩 DAG 与多源搜索协议适配。
- **本地知识、解析与字体生态**：**[MinerU](https://github.com/opendatalab/MinerU)**、**sqlite-vec**、**[OpenCC.js](https://github.com/nk2028/opencc-js)**（MIT & Apache-2.0）、**llama.cpp**，以及内置开源字体 **Google Sans**、**Noto Sans SC** 与 **Google Sans Code**（SIL OFL 1.1）。
- **第三方角色立绘声明**：应用内可选展示的《明日方舟》「可露希尔」立绘版权归鹰角网络（上海鹰角网络科技有限公司）所有，仅作非商业同人致敬装饰，不适用本项目开源许可证，用户可在「设置 → 外观 → 显示立绘」随时关闭（详见 [docs/assets/README.md](docs/assets/README.md) 与 [NOTICE](NOTICE)）。

### 第二层：净室架构与算法设计致敬（详见 [SOURCES.json](LICENSES/reference-projects/SOURCES.json)）
- **[Misaka-Agent](https://github.com/Luciole-Studio/Misaka-Agent)**（Apache-2.0）— 深度创作推演图谱、并行跑卡调度与原文页码核验思想参考（由 Closure 以 Clean-Room TypeScript 独立重写）。
- **[NeuroBook](https://github.com/notnotype/neuro-book)**（AGPL-3.0）与 **[Hurricane0698/novelwriter](https://github.com/Hurricane0698/novelwriter)** — 世界状态切片、伏笔计划/事实双态、写作 Brief 分层与续写上下文回执思想参考。
- **[LangGraph](https://github.com/langchain-ai/langgraph)**（MIT）、**[Strands Agents](https://github.com/strands-agents/harness-sdk)**（Apache-2.0）与 **[OpenAI Agents SDK](https://github.com/openai/openai-agents-python)**（MIT）— Checkpointer 人在环中断恢复、`agents-as-tools` 子代理上下文隔离与节点风险审批模式参考。
- **[Azgaar's Fantasy Map Generator](https://github.com/Azgaar/Fantasy-Map-Generator)**（MIT）与 **[dagrejs/graphlib](https://github.com/dagrejs/graphlib)**（MIT）— 架空世界地图顺坡水系生成与有界最短路路由算法参考。

### 社区致谢

感谢真诚、友善、团结、专业的 [Linux DO 社区](https://linux.do)，让我学到了很多 AI 相关的知识和玩法。

> Linux DO — 学 AI，上 L 站

---

## 许可证、社区交流与参与贡献

### License

本项目整体以 **[AGPL-3.0-or-later](LICENSE)** 许可证开源发布；源自 OrisonSpace 的上游代码保留 [Apache-2.0](LICENSES/Apache-2.0.txt)。完整第三方归属声明请参阅 [NOTICE](NOTICE)。

### 社区交流与反馈

- **QQ 交流群**：**`1106823246`**（问题反馈、白盒风格卡交流与路线图讨论）
- **社区讨论**：[LinuxDO](https://linux.do/) · [GitHub Issues](https://github.com/AoharuCat/Closure/issues)
- **安全漏洞私密披露**：请参阅 [SECURITY.md](SECURITY.md)

### 本地开发快速开始（Contributing）

欢迎提交 Issue 与 Pull Request！参与开发前请先阅读仓库 [CONTRIBUTING.md](CONTRIBUTING.md) 或访问官网开发者文档（[环境搭建](https://aoharucat.github.io/Closure/developers/setup/) · [构建与测试](https://aoharucat.github.io/Closure/developers/build-and-test/) · [贡献指南](https://aoharucat.github.io/Closure/developers/contributing/)）。

- **环境要求**：Node.js **`>=24.22.3 <25`**（Node 24 LTS）与 `pnpm >=12.0.0`（建议执行 `corepack enable` 自动匹配 `package.json` 声明的 `pnpm@12.23.0`）。
- **常用开发命令**：

```bash
pnpm install              # 安装全工作区依赖
pnpm dev                  # 启动 Electron 桌面端开发环境（支持热重载）
pnpm test                 # 运行全仓单元与集成测试套件
pnpm typecheck            # 运行全工作区 TypeScript 类型检查
pnpm lint                 # 运行 ESLint 与 dependency-cruiser 架构边界门禁
pnpm credits:check        # 校验第三方开源许可证与致谢清单一致性
```

- **原生模块 `better-sqlite3` 说明**：`0.5.0` 采用基于 **N-API 预编译二进制**的 `better-sqlite3 13`，Node 24 与 Electron `45.6.1` 共享同一 N-API ABI，**无需再像早期版本那样跨运行时反复重编**。仅当切换操作系统/芯片架构，或本地缓存未解包 `.node` 二进制导致数据库测试成批跳过时，执行一次 `pnpm rebuild -r better-sqlite3` 即可恢复。
