<div align="center">

<img src="docs/assets/logo.png" alt="Closure — 开源免费、本地优先的 AI 长篇小说创作 IDE" width="120" />

# Closure

> **「即使未来的曙光早已破碎，也请您加冕为自己故事的王。」**
>
> 开源免费、本地优先的 AI 长篇小说创作 IDE —— 让人类当导演，让 AI 查设定、写正文、做审校。

[English](README.en.md)

[![Version](https://img.shields.io/badge/version-v0.5.4-2ea44f.svg)](https://github.com/AoharuCat/Closure/releases/latest)
[![License](https://img.shields.io/badge/license-AGPL--3.0--or--later-blue.svg)](LICENSE)
[![Fork](https://img.shields.io/badge/forked%20from-OrisonSpace-orange.svg)](https://github.com/LumenStorm/OrisonSpace)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20(Exp)%20%7C%20Linux%20(Exp)-lightgrey.svg)
![Electron](https://img.shields.io/badge/Electron-45.8.2-47848F.svg)

[**🌐 官方网站**](https://aoharucat.github.io/Closure/) · [**📖 在线文档**](https://aoharucat.github.io/Closure/guide/) · [**⬇ 下载指南**](https://aoharucat.github.io/Closure/guide/install/) · [**❓ 常见问题**](https://aoharucat.github.io/Closure/guide/faq/) · [📦 GitHub Releases](https://github.com/AoharuCat/Closure/releases/latest) · [📋 更新日志](CHANGELOG.md)

![访问计数](https://count.getloli.com/@Closure?theme=booru-lewd&padding=7&offset=0&align=top&scale=1.5&pixelated=1&darkmode=auto)

</div>

---

> 📌 **这是 Closure** — 源自 [OrisonSpace](https://github.com/LumenStorm/OrisonSpace)（Apache-2.0）、免费开源、本地优先的 AI 长篇小说创作 IDE。你的手稿永远以普通 Markdown / YAML 文件和本地 Git 历史留在自己的硬盘里，不锁云端、不收会员费、不抽字数钱。在这里，**人类把握方向和审美当导演，AI 负责查设定、防吃书、打草稿与逐段自审**。
>
> 🚀 **零密钥 1 分钟上手试玩**：打开软件即可直接点开内置 **`00000`《魔法少女米浴》离线零计费示范书**——不填任何 API Key，也能完整体验结构大纲、人物关系图、架空地图、风格卡和全套写作工作台。
>
> Closure 整体以 **[AGPL-3.0-or-later](LICENSE)** 发布；源自 OrisonSpace 的代码保留 [Apache-2.0](LICENSES/Apache-2.0.txt)。归属与溯源详见 [NOTICE](NOTICE) 与 [OPEN-SOURCE-CREDITS.md](LICENSES/OPEN-SOURCE-CREDITS.md)。

> [!WARNING]
> **v0.5.x 实验性版本提示（当前 `v0.5.4`）**：Closure 仍处于高速迭代期，相当一部分能力尚未经过超大规模真实长篇连载的长期实测，使用中可能遇到意想不到的 Bug。非常欢迎通过 **[GitHub Issues](https://github.com/AoharuCat/Closure/issues)** 提交复现步骤反馈问题，也欢迎基于 `dev` 分支提交聚焦的 **Pull Request** 一起把它打磨得更稳（单仓协作规范见 [CONTRIBUTING.md](CONTRIBUTING.md)）。

---

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/overview-setup-0.5.webp" alt="立项总览盘：全年龄、双轨解限番外与原生 R18 三种模式及视角规划" />
      <br />
      <sub><b>立项总览盘</b> · 开书选好创作尺度（全年龄 / 双轨番外 / 原生 R18）、人称视角与分卷规划</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/tavern-dual-track-0.5.webp" alt="自备酒馆预设兼容与全年龄 / R18 物理分轨设置" />
      <br />
      <sub><b>酒馆预设兼容 × 全年龄 / R18 分轨</b> · 在隔离沙盒里运行自备酒馆预设，主线与番外互不串扰</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/genre-guardrails-0.5.webp" alt="题材承诺矩阵与六大防写崩护栏" />
      <br />
      <sub><b>防写崩护栏</b> · 提前立下世界铁律与故事承诺，避免中后期配角降智或战力崩盘</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/persona-studio-0.5.webp" alt="陪伴码字搭档与正文零串味隔离工作台" />
      <br />
      <sub><b>陪伴码字搭档</b> · 聊天有四套性格搭档陪你脑暴，语气词绝不串进小说正文</sub>
    </td>
  </tr>
</table>

---

## 用 Closure 写完一章的 5 步闭环

从开书到定稿，每一步都透明可控，不靠玄学抽卡：

1. **立项定规** — 选定创作尺度（全年龄 / 双轨解限番外 / 原生 R18）、人称视角、世界铁律与六大防写崩护栏，自动建好本地 Git 历史，随时可回退。
2. **写前核对前文 & 锁定防剧透** — 细纲先过 11 维冲突体检（时间、位置、伤势、道具、人物是否知情）；右侧随章参考抽屉默认只看前文基线，不让 AI 提前剧透或开上帝视角。
3. **两阶段起草** — 写手先列出自己拿不准的信息缺口，向本地世界图谱核实后再落笔成稿；可按需搭配 60 张白盒风格卡、自备酒馆预设或反拒答直出兜底。
4. **0 费用本地去 AI 味 + 词级 Diff 审批** — 先跑纯本地引号掩码去味（保护角色台词口癖与专名）和跨章复读雷达，再进 8 维带原文引证细审；每处修改都有词级对比，你可以逐段拍板或一键回退。
5. **写完自动更新世界账本** — 每章定稿自动同步事件、人物状态与伏笔变化；以后只要改动前文任意一条设定，系统会自动标出后面哪几章会吃书。

## 适合谁

以下四类创作者处于同等第一梯队，同样也适合所有重视长篇设定严密性与本地数据主权的小说作者：

- **网文连载作者** — 扛住日更节奏与 30 万字冷启动考验：靠自动防吃书、多马甲防掉马、防战力与配角写崩护栏、白盒风格卡，以及公开连载过审微创急救稳稳托底。
- **同人 / 轻小说创作者** — 导入原作资料拆书考据、免 Key 百科查官设防冲突、管控人物声口与马甲知情边界，并持续推进专属同人防 OOC 管线。
- **嫌酒馆（SillyTavern）写长篇太乱的进阶玩家** — 既能导入自己惯用的酒馆预设、正则与扩展脚本在受控隔离沙盒运行，又补齐百万字章节骨架、时间线、防剧透与全年龄 / R18 物理分轨。
- **有审美判断的零基础写作者** — 心中有故事，哪怕没系统学过写作、暂时不是合格作家，只要能做合格读者分辨好坏、握住导演方向盘，就能跳过漫长枯燥的修辞与记忆维护门槛，把故事落地成章。

> **明确不服务**：输入一句话就全自动量产整本书、不在乎文本质量只想刷字数的内容农场。

---

## 四大王牌能力

### 01. 百万字防吃书、防掉马：改一条设定，自动标出受波及章节

把长篇稳定性建立在可靠的本地账本上，而不是赌 AI 记性好：

- **两套账本防吃书，写本章防剧透** — 系统把「客观发生了什么」和「读者此刻知道什么」分开记录（两者差值就是你的伏笔库存）；写第 `k` 章时默认只给前文基线（`k-1` + `H/T/POV` 门控），配合多马甲知情白名单和能力封禁低谷弧，堵死掉马与提前漏底。
- **改一条前文设定，自动追踪连锁影响** — 基于内置故事世界图谱与依赖追查（`world-amender`），只要修改前文设定或人物命运，后面哪几章会被牵连、哪些伏笔需要同步修改，一眼标清。
- **0 费用护台词去味 + 作者灵魂引擎 + 断电续跑** — 内置 `@closure/native-core`（Rust napi-rs）加速的去 AI 味扫描（`llmlint` 三层引号掩码护住台词与专名）与 `<30ms` 跨章复读雷达；配合三轨情绪时间轴与作者情绪流、新鲜度与描绘曝光台账、作者底味与反口味学习及独立 L1–L4 / L5 宏观审阅中心；底层采用 `canon/*.yaml` v2 分片、统一 `workspace.sqlite`、两阶段异步切页、断电/重启断点续跑（`Pi Durable 1.11.0`）、长对话无损记忆（`LCM`）与故障默认拒写的系统级密钥保险箱（`StrictSecretVault`）。

> 🔗 [写作与审校全链路](https://aoharucat.github.io/Closure/guide/writing-workflow/) · [架构文档](docs/architecture/README.md)

### 02. 自备酒馆预设兼容（BYO 沙盒）× 全年龄 / R18 物理分轨

成年创作者的正常戏剧冲突与 R18 表达，不该被一刀切拦截，也不必在“酒馆好文风”和“长篇不吃书”之间二选一：

- **全年龄轨默认反拒答直出兜底** — 遇到冷硬悬疑、激烈交锋或高张力情感戏被模型刻板拒答时，默认自动切换无审查直出模型（`tagged-direct`）无缝接续；同时保留内置 **TVD（测试验证驱动增强生成）** 作为高阶可选严格核验模式，供硬核场景按需开启。
- **自备酒馆预设隔离沙盒** — 支持跨项目全局复用与导入你自己的 SillyTavern 预设、正则与扩展脚本在受控沙盒（`tavern-compat` / `QuickJS-NG`）运行，配套单源 Dry-Run 预检、75/25 智能适配工作台与 8 标记上下文适配；**零内置第三方预设或破限资产**，密钥由主进程盲注入防脚本窃密，打通 ACP/CLI L1+L2 协议桥，并自动剥离 RP 聊天口癖避免串味。
- **一书双轨单向防回流 + 公开导出安检** — 开书可选「公开主线 + R18 解限番外」：番外可单向读主线前情，底层物理阻断番外事实与亲密状态回流主线；一键导出公开连载稿自动剔除全部番外，遇机审卡点可用 `Audit-Rescue` 局部微创润色。

> ⚠️ **本地创作与合规提示**：Closure 100% 本地明文存稿、不托管内容亦不内置成人向或破限预设；启用 R18 / 双轨模式及导入自备酒馆资产时，请遵守所在地法律法规并自行承担合规责任。
>
> 🔗 [官网：防写崩与双轨创作](https://aoharucat.github.io/Closure/guide/guardrails-and-dual-track/) · [仓库内指南](docs/guides/长篇防写崩与双轨创作指南.md)

### 03. 多条脑洞独立试写，不弄脏主线手稿

想试几种不同走向、又怕把写好的主线改乱？直接多开独立试验场：

- **多标签页真多开推演与长文共读** — 同时打开多个深度推演（Deep Inquiry）与长文共读（Deep Reading）标签页并行运转，切项目或后台续跑互不阻塞；深度共读支持对话优先工具与任意文件选取收件箱。
- **独立影子 Git 分支 + 一键三路合并** — 每条推演都在专属隔离影子 Git 分支（单书最多 3 条并发）上试验改动，满意就通过结构化三路合并合入主线，不满意随手丢弃，主线手稿零污染；搭配**开局竞技场多方案比稿**帮你快速挑定最佳开篇。
- **19 项自动触发技能 + 自定义扩展** — 内置 19 项覆盖立项、拆书、细纲、文风、伏笔、修订与世界观体检的专业技能，按上下文需要自动调用，也支持在项目 `.closure/skills/` 下扩展专属技能。

> 🔗 [官网：时间线与影子分支管理](https://aoharucat.github.io/Closure/guide/timeline/) · [仓库内时间线指南](docs/guides/时间线指南.md)

### 04. 多通道直连（含 Google Antigravity 免 Key 通道）× 轻量省内存本地 AI 栈

既能零配置接上旗舰模型，又能在普通家用电脑上顺滑编辑千章大书：

- **内置 `sqlite-vec` + 闲置自动卸载省内存** — 统一使用内置 SQLite（`better-sqlite3` FTS5 + `sqlite-vec`）四路混合检索，零外置数据库依赖并定期收缩页缓存；本地向量（`EmbeddingGemma 2`）、重排（`GTE`）、`H2O-Lightning-4B` 小模型与计算 Worker **闲置 5–10 分钟自动卸载释放内存**。
- **全通道模型直连 + AGY 定制隔离写作 Agent** — 支持 **Google Antigravity CLI（`agy`）免 Key 定制隔离写作 Agent**（零污染本机全局 CLI 配置、默认打通受控工具桥）、原生 ChatGPT 登录、`Claude Agent SDK 0.3.358`、OpenAI / Anthropic / Gemini / OpenRouter / DeepSeek API、手动录入自定义模型 ID（不依赖 `/models` 接口）、本地 Ollama、仅本地模型组与项目级仅本地约束及三档请求超时策略；`Full` 版预置 `EmbeddingGemma 2`、`GTE` 重排与 `llama.cpp` 运行时，离线 `MinerU` PDF 解析与本地 `Whisper` 语音转写支持在应用内一键补齐或本地导入。

> ⚠️ **账号通道透明提示**：通过 Google Antigravity CLI 或个人订阅账号直连可能涉及上游平台的服务条款（ToS）灰区与风控波动；商业项目或追求严格合规稳定时，优先建议使用官方 API Key 或 Google Vertex AI。
>
> 🔗 [官网：模型连接与本地离线引擎](https://aoharucat.github.io/Closure/guide/models/) · [下载选型指南](https://aoharucat.github.io/Closure/guide/install/)

---

## 按需启用的扩展工作台

除了核心写章闭环，其他模块都按需打开，不打扰码字：

| 工作台 / 能力 | 帮你解决什么问题 |
| :--- | :--- |
| **写作工作区与工作台融合** | 整合写章链实时进度、中途纠偏指令、单章 3 档 / 批量 4 档自动化、默认静默 5 信号审稿托盘与导演参考面板，支持写章自动跳转与一键专注写作。 |
| **结构页与世界沙盒** | 四标签结构工作台（叙事流、情绪与信息流、故事时序、伏笔与弧光，含统一承诺账本与章节 POV 核查）、因果骨架联动与独立全屏世界沙盒，改动上游即标涟漪。 |
| **架空地图与角色关系图 v2** | `World Atlas` 六级空间建模（世界 → 房间）与零模型水文/地形生成，和设定卡双向锚定；人物关系图谱 v2 与自定义历法支持按故事时间过滤。 |
| **首页全局入口与白盒文风工作台** | 首页直达全局材料库、拆书与手艺面板；60 张五环节明文风格卡、20 本净室流派手册、角色设计管线、文风范段提取 v2、9 套章节标题预设与 **39 篇 × 10 语（390 篇）`craft-kb` 手艺库**。 |
| **超长篇拆书与免 Key 联网考据** | 支持 300 万字以上小说合批拆书（GB18030、AI 章节正则、按卷审读）与 PDF/Word/EPUB/音视频导入（离线 `MinerU` / `Whisper`）；内置 6 大免 Key 搜索与 7 大百科预设。 |
| **视觉插画台（Visual Studio `2.0.10`）** | 三页签精简流 + 多图并行标签页，做角色多时期立绘、防剧透场景 CG、划词插图与封面；带多模态看图选片与 NovelAI `stopAnlas` 硬停保护。 |
| **陪伴码字搭档与云同步备份** | 四套内置人设与自定义库，聊天口癖与正文物理隔离；可选 S3 兼容（R2 / MinIO / OSS）与 Git / GitHub 私有仓库跨设备云同步和不可变快照。 |
| **10 语界面与安全加固** | 完整 10 语 LTR 界面（核心 + 懒加载分片）、`00000` 离线示范书、回收站优先防误删协调器（绝不静默强删）及本地诊断可控开关。 |

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/structure-page.webp" alt="结构页：因果骨架与章节卡片同构锁步" />
      <br />
      <sub><b>结构与排期台</b> · 因果骨架与分卷章节联动高亮，追踪伏笔与设定涟漪</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/research-hub-0.5.webp" alt="联网研究与离线文档解析中心" />
      <br />
      <sub><b>拆书与联网考据中心</b> · 免 Key 百科检索、信源分级与离线 MinerU PDF 解析</sub>
    </td>
  </tr>
</table>

<details>
<summary><b>展开查看：与主流写作工具横向对比 & 开源先驱工程演进</b></summary>

#### 一、与四类主流创作方案横向对比

| 对比维度 | 海外商业写作台<br>(`NovelCrafter` / `Sudowrite`) | 国内商业网文 SaaS<br>(`蛙蛙` / `笔灵` / `彩云` / `星火`) | 纯聊天前端 / 通用编辑器<br>(`SillyTavern` / `Scrivener`+`Cursor`) | 开源一键写书脚本<br>(`AI_NovelGenerator` / `inkos`) | **Closure `v0.5.4`**<br>（开源本地长篇创作 IDE） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **核心定位** | 云端英文小说辅助台 | 云端模板化出稿平台 | 单轮 RP 聊天前端 / 通用工具 | 无人值守批量生成脚本 | **人类导演主导 · 百万字级长篇 IDE** |
| **防吃书与世界账本** | 静态词条，无因果状态机 | 滚动摘要 + 人物表，长篇易失忆 | 关键词世界书，缺时序骨架 | 单层 JSON 摘要回写 | **内置 SQLite 图谱 + 双层账本（客观真相 vs 读者所知）+ 涟漪追查** |
| **防剧透与视角** | 需手工维护进度 | 无严格章节视角隔离 | 无章节时序概念，易漏底 | 常开全知上帝视角 | **写本章只看前文基线（`k-1` + `H/T/POV`）+ 随章参考抽屉** |
| **酒馆生态与防崩** | 英文导向，无连载防崩锁 | 偏开局模板，缺中后期硬锁 | 预设丰富，但缺长篇防崩锁 | 泛化评分或反复抽卡 | **BYO 酒馆沙盒 + 反拒答直出兜底 + 可选 TVD + 六大防写崩护栏** |
| **文风与脑洞推演** | 通用英文 Tone 改写 | 黑盒垂域提示词，易同质化 | 手工维护单卡预设 | 极简提示词，文笔单薄 | **60 张白盒风格卡 + 20 本手册 + 19 项技能 + 多开推演/影子分支合并** |
| **去 AI 味与复读** | 再耗 Token 重写 | 套话与车轱辘词高频 | 全局正则硬替，易伤台词 | 粗糙词表替换或无 | **本地 0 费用 `llmlint`（三层引号护台词）+ `<30ms` 跨章复读雷达** |
| **尺度与过审** | 受云平台策略强约束 | **一刀切强拦截**，易断流 | 无分轨隔离，导出需手删 | 番外混写污染主线 | **全年龄 / R18 物理分轨 + 单向防回流 + 导出剔除 + `Audit-Rescue`** |
| **拆书与离线栈** | 无拆书；无本地 PDF | 少量模板，无深度解析 | 无拆书与考据核查闭环 | 单本拆书，无考据比对 | **拆书蒸馏 + 离线 MinerU / 本地向量重排（闲置卸载）+ 免 Key 考据** |
| **结构、地图与视觉** | 基础卡片，外接地图 | 纯文本大纲为主 | 无原生大纲/地图/关系图 | 纯文本或表单 | **联动结构台 + `World Atlas` + 关系图 + Visual Studio `2.0.10`** |
| **主权与成本** | 月费（\$4–\$59/月）+ 云锁稿 | **会员 + 字数包 + 云存稿** | 本地免费，依赖外置 API | 本地免费，全耗旗舰 Token | **100% 本地明文 + 多通道（含 AGY）+ 本地 `H2O-4B` 省费** |

#### 二、站在开源巨人肩上的工程演进

| 开源基底 / 参考先驱 | 原项目提供的优秀起点 | 原有场景边界 | Closure 的领域跨越进化 |
| :--- | :--- | :--- | :--- |
| **[OrisonSpace](https://github.com/LumenStorm/OrisonSpace)**<br>（Apache-2.0，直接 Fork 基底） | 本地优先 Electron + TipTap 编辑器、文件夹工程与 `isomorphic-git` 快照 | 通用文档辅助；缺故事时间、视角隔离与双层账本 | 演进为 **36-Agent 叙事工作台**：内置 `sqlite-vec` 图谱、双层账本、世界模拟 V2、防剧透锁、BYO 酒馆沙盒、19 项技能、60 张风格卡、10 语界面与拆书考据闭环 |
| **[llmlint](https://github.com/notnotype/llmlint) + `story-deslop`**<br>（AGPL-3.0 / MIT） | 零网络静态规则检测框架与基础句法处理器 | 全文直扫易**误伤台词口癖与专名**；缺网文八股与复读感知 | **零侵入三层引号掩码包装**：剥离外网接口，独创旁白/对白/心声零偏移掩码与专名豁免，融合 4 份 MIT 词表、12 族网文八股与 **`<30ms` 复读雷达** |
| **[NovelAI Prompt Studio](https://github.com/LBEILC/NovelAIPromptStudio)**<br>（GPL-3.0） | 成熟二次元 Tag 词典补全、权重编排与参数面板 | 与小说设定脱节，无剧情时期与防剧透概念 | 重构为 **Visual Studio `2.0.10`**（三页签 + 多图并行 + `packages/novelai-core` 离线词典），打通多时期立绘、防剧透 CG、插图、封面与看图选片 |
| **[NeuroBook](https://github.com/notnotype/neuro-book) / `NovWr`**<br>（开源同行） | 世界状态切片、伏笔双态、续写回执与别名消歧思想 | 停留于局部审稿或单步续写，缺全章修订闭环 | 实装 **11 维细纲体检 → 两阶段成稿 → 8 维引证细审 → 词级 LCS 修订 → 写后 15 项对等归并**全链路与防剧透随章抽屉 |
| **[Misaka-Agent](https://github.com/Luciole-Studio/Misaka-Agent) / [LangGraph](https://github.com/langchain-ai/langgraph) / [Strands](https://github.com/strands-agents/harness-sdk) / [Pi](https://github.com/earendil-works/pi)** | 深度追问图、Checkpointer 断点恢复、子代理隔离与持久化底座 | 通用开发框架，无小说冲突仲裁与人设防串味 | 基于 `Pi Durable 1.11.0` 实现断点续跑与多开推演（最多 3 条影子分支 + 三路合并）；**双层净水器**保正文 **0 字节口癖污染** |
| **[SearchBoost](https://github.com/Mr-remon219/search-boost) + [lossless-claw](https://github.com/Martian-Engineering/lossless-claw) + [Azgaar](https://github.com/Azgaar/Fantasy-Map-Generator)** | 免 Key 聚合搜索、无损压缩 DAG、顺坡水系地形算法 | 缺设定信源分级与吃书拦截；地图与设定脱节 | 叠加 **7 大百科预设 + 信源分级 + 冲突打回** 与离线 **MinerU PDF**；本地 SQLite 无损记忆；地图与设定卡双向锚定 |

</details>

---

## 下载、选型与 3 步快速上手

前往 **[GitHub Releases](https://github.com/AoharuCat/Closure/releases/latest)** 下载，或查阅 **[官网安装指南](https://aoharucat.github.io/Closure/guide/install/)**。各版本界面与核心创作能力 100% 一致，Windows 主推 **`Full`（全套离线开箱）** 与 **`Lite`（轻量自动更新）** 双主力形态：

| 档位 / 平台 | Release 文件名格式 | 适合谁 & 内置内容 |
| :--- | :--- | :--- |
| **Windows `Full`（全套离线版）** | `Closure-Full-Setup-0.5.4.exe`（x64）<br>*（若超 GitHub 2 GiB 上限，提供 `.7z.001/.002` 分卷或独立扩展包并附 SHA-256）* | **弱网/离线、开箱即用本地语义检索用户**。随包预置 `EmbeddingGemma 2` 向量、`GTE` 重排与 `llama.cpp` 运行时（闲置 5–10 分钟自动卸载）；离线 `MinerU` PDF 解析与本地 `Whisper` 语音转写支持在应用内一键补齐或本地导入。 |
| **Windows `Lite`（标准轻量版）** | `Closure-Setup-0.5.4.exe`（x64）<br>`Closure-Setup-0.5.4-win-arm64.exe`（ARM64 Exp） | **大多数 Windows 用户首选**。体积轻快，支持 x64 **应用内自动更新**；完整内置全部写作工作台、酒馆沙盒、图谱、风格卡、`00000` 示范书与免 Key 考据，离线模型包可在「设置」按需拉取。 |
| **Windows `Portable Lite`（便携版）** | `Closure-portable-v0.5.4-win-x64.zip`（x64） | **移动固态硬盘 / 受限目录 / 多工作区隔离用户**。解压即用，不含自动更新（新版覆盖程序目录即可，手稿与配置独立保留）。 |
| **macOS**（实验性） | `Closure-0.5.4-mac-arm64.dmg` / `.zip`（Apple Silicon）<br>`Closure-0.5.4-mac-x64.dmg` / `.zip`（Intel） | 已通过 CI 测试与 Electron 首帧冒烟；未公证包首次打开请见下方说明。 |
| **Linux**（实验性） | `Closure-0.5.4-linux-x86_64.AppImage` / `Closure-0.5.4-linux-arm64.AppImage`<br>`Closure-0.5.4-linux-amd64.deb` / `Closure-0.5.4-linux-arm64.deb` | 提供 x64 与 ARM64 免安装单文件 `AppImage`（`chmod +x` 运行）及 Debian/Ubuntu `.deb` 包。 |

### 3 步快速上手

1. **安装并启动**：运行安装包或解压便携版（Full 分卷包下载齐全后用 7-Zip / Bandizip / WinRAR 解压 `.001`）。遇 Windows SmartScreen 提示点 **「更多信息」→「仍要运行」**（开源构建暂未购商业签名，可核对 `SHA256SUMS.txt`）。
2. **先玩 `00000` 离线示范书（无需 API Key）**：首页直点《魔法少女米浴》（只读零计费沙盒），免配置体验结构台、关系图、架空地图、风格卡与 390 篇内置手艺库。
3. **接入 AI 通道并开书**：在「设置 → 模型连接」接入 Google Antigravity CLI（`agy` 免 Key 登录）、原生 ChatGPT、Claude Agent SDK、OpenAI / Anthropic / Gemini / DeepSeek / OpenRouter API 或本地 Ollama，即可立项创作。

> **平台说明**：Windows x64 为主力完整实测平台，三端均跑 CI 全量测试与首帧冒烟。macOS 暂未附加 Apple 付费公证，遇 Gatekeeper 提示请拖入 `/Applications` 右键「打开」，或执行 `xattr -cr /Applications/Closure.app`；各平台 `arm64` 若遇机型异常欢迎提交 Issue 附芯片型号。

---

## 架构概览、公开架构文档与仓库结构

| 层级 | 核心技术栈 |
| :--- | :--- |
| **桌面壳与安全** | Electron `45.8.2` · Node.js `>=24.24.0 <25` LTS · 多进程隔离 · Fail-Closed `StrictSecretVault` |
| **前端与可视化** | React 19 · TypeScript · Fluent UI 9 · Zustand · TipTap · Cytoscape / `World Atlas` · Visual Studio `2.0.10` · 10 语 LTR i18n |
| **编排与沙箱** | `Pi Durable 1.11.0` · **36-Agent** 叙事引擎 · 19 项主动技能 · BYO 酒馆沙盒（`QuickJS-NG`）· `lossless-claw`（LCM） |
| **存储、检索与加速** | `canon/*.yaml` v2 分片 + `isomorphic-git`（影子分支合并）· 统一 `workspace.sqlite`（`better-sqlite3` FTS5 + `sqlite-vec`）· `@closure/native-core`（Rust napi-rs）· 本地 `EmbeddingGemma 2` / `GTE` |
| **模型与离线引擎** | **Google Antigravity CLI（`agy` 隔离 Agent）** · ChatGPT / `Claude Agent SDK 0.3.358` · 主流 API · `llama.cpp`（`H2O-Lightning-4B`）· `MinerU` / `Whisper` / `SearchBoost` |
| **工程门禁** | `pnpm 12.30.1` monorepo · Turborepo · electron-vite · Vitest · Playwright E2E · Biome · ESLint · dependency-cruiser |

**公开架构契约文档**：参与开发或理解模块边界，可直接阅读仓内公开架构中心：
- **[docs/architecture/README.md](docs/architecture/README.md)** — 架构与工程契约总入口（含 L2 模块档案与安全/存储/创作循环/UI/10 语硬契约）
- **[docs/architecture/architecture-map.md](docs/architecture/architecture-map.md)** — L1 架构总图：18 个功能域导航与改动防漏矩阵（T1–T7）
- **[docs/architecture/code-standards.md](docs/architecture/code-standards.md)** — 7 支柱工程标准与 22 条 AST 质量门禁规则

#### 总体架构（源定义：[closure-architecture.json](docs/diagrams/closure-architecture.json)）

![总体架构](docs/assets/closure-architecture.webp)

克隆仓库后可离线打开 `docs/diagrams/*.html` 体验交互缩放与双主题切换。

<details>
<summary><b>展开查看：写章闭环与双层审核漏斗深层链路图</b></summary>

#### 写章、双轨隔离与反拒答全流程（源定义：[write-chapter-chain.json](docs/diagrams/write-chapter-chain.json)）

![写章链](docs/assets/write-chapter-chain.webp)

陪伴搭档经双层净水器去口癖后，先过 11 维细纲体检 → 前文基线防剧透锁定与分轨上下文装配 → 两阶段核证成稿（全年龄轨默认反拒答直出兜底、R18 轨走 BYO 酒馆隔离沙盒，可选 TVD 严格核验）→ 检查点人审、双层细审、词级修订与写后双层账本同步。

#### 双层审核漏斗与微创急救（源定义：[review-funnel.json](docs/diagrams/review-funnel.json)）

![审核漏斗](docs/assets/review-funnel.webp)

第一层 0 Token 本地三层引号掩码 `llmlint` + `<30ms` 复读雷达，干净稿直接放行；存疑稿对照 `k-1` 基线进 8 维带引证细审，按三级审稿单逐处词级 Diff 拍板，支持 `Audit-Rescue` 锚点微创急救与导出自动剔除 R18 番外。

</details>

```text
apps/desktop/
  agent/              — @closure/desktop-agent（36 专职 Agent、19 项技能、写章/审稿/拆书/世界模拟链、三层掩码 llmlint）
  client/shell/       — @closure/desktop-shell（Electron 45.8.2 主进程、分片存储/Git/影子分支、SQLite 图谱、Pi 1.11.0、酒馆沙盒、CLI 桥）
  client/ui/          — @closure/desktop-ui（React 19 界面、写作/四标签结构台/世界沙盒/关系图 v2、多开推演与 Visual Studio 2.0.10）
  e2e/                — @closure/desktop-e2e（Playwright 端到端测试）
apps/diagnostics-worker/ — 可选匿名诊断接收端参考实现
packages/
  creative-domains/   — 创作子域共享逻辑与规则编排
  media-research/     — 文档解析、联网研究与多模态资料处理
  model-protocols/    — 多通道协议适配、分档路由、酒馆桥接与熔断冷却
  native-core/        — @closure/native-core（Rust napi-rs 查重、去 AI 味与向量加速核）
  novelai-core/       — Visual Studio 2.0.10 核心与自包含离线词典构建
  pi-runtime-host/    — Pi 1.11.0 运行时宿主集成层
  shared-contracts/   — 跨进程 Zod 契约、叙事状态机、防崩护栏与风格卡 Schema
  shell-core/         — 桌面壳核心基础能力
  storage-engine/     — canon/*.yaml v2 分片与统一 workspace.sqlite 存储引擎
  story-sync/         — 五类世界事件抽取、双层状态归并与设定补丁逻辑
docs/
  architecture/       — 公开架构总图、工程规范与分域契约文档（入口见 docs/architecture/README.md）
  assets/             — 文档与界面展示图资产（详见 docs/assets/README.md）
  diagrams/           — 架构图结构化源数据（.json）与本地交互视图（.html）
  guides/             — 快速上手、长篇防写崩与双轨创作、时间线版本管理指南
LICENSES/             — 第三方开源许可证全文、字体声明与参考项目溯源清单
```

**文档与使用指南**：[官网首页](https://aoharucat.github.io/Closure/) · [在线指南](https://aoharucat.github.io/Closure/guide/) · [FAQ](https://aoharucat.github.io/Closure/guide/faq/) · [快速上手与安装指南](docs/guides/快速上手与安装指南.md)（[安装](https://aoharucat.github.io/Closure/guide/install/) · [五分钟上手](https://aoharucat.github.io/Closure/guide/quick-start/) · [模型与离线引擎](https://aoharucat.github.io/Closure/guide/models/)） · [长篇防写崩与双轨创作指南](docs/guides/长篇防写崩与双轨创作指南.md) · [时间线指南](docs/guides/时间线指南.md) · [开发者中心](https://aoharucat.github.io/Closure/developers/)（[环境搭建](https://aoharucat.github.io/Closure/developers/setup/) · [架构详解](https://aoharucat.github.io/Closure/developers/architecture/) · [构建与测试](https://aoharucat.github.io/Closure/developers/build-and-test/) · [参与贡献](https://aoharucat.github.io/Closure/developers/contributing/)） · [CHANGELOG](CHANGELOG.md)

---

## 为什么做 Closure & 名字的由来

**先亮明立场：创意写作，归根结底是人类的工作。**

我们首先向每一位一字一句手写耕耘的普通人类作家致敬。长年累月磨出的文学素养、语感与手写佳作，始终是整个创作生态最宝贵的财富与审美根基，我们绝不否定他们的作用与价值。同时我们也坚持底线：输入一句话就全自动量产整本废稿的内容农场毫无灵魂，Closure 绝不做那种工具，也明确不服务只想刷字数的用户。

但现实同样摆在眼前。当下的网文市场持续收紧，对新人越来越不友好：曾经能边连载、边靠读者反馈撑下去的通道正在收窄，如今许多新手动辄必须先写完一整本才能签约，甚至连“半连载”起步都要独自硬扛完三十万字。漫长孤寂的前期，消耗掉了无数原本滚烫的故事构想。

不少闭源商业写作平台趁势收割这份焦虑——内建封闭 AI 接口、层层套娃的会员体系、字数包与高昂定价，一边把手稿锁在云端，一边随时以一刀切风控截断正常创作。**Closure 与这条路线彻底切割**：遵循 AGPL-3.0 全量开源、完全免费、本地运行，零会员体系、零字数抽成、不在模型 API 上加价。你的手稿永远以明文留在自己的硬盘里，接哪家模型、用免费通道、复用订阅额度还是跑本地离线引擎，全部自主权归作者本身。

Closure 面向所有心怀故事的人——无论是**专业小说作家**、**网文作者**，还是**从未系统学过写作的普通非专业用户**。我们想让每个人都能跳过最消耗热情的原始积累期（苦练修辞、维护百万字记忆与繁琐考据），把心中的故事写出来。用好 Closure 真正的前提是**审美能力**：**你暂时不是一个合格的作家没关系，但起码要做一个合格的读者**——能分辨一段戏是否动人、人物是否立得住、哪句该留、哪段该砍。你握着审美裁决权和方向盘当导演，Closure 负责考据、续笔、修辞与自审。

促使我们重做整套架构的，还有三个顽疾：1）**主流工具仍在「先出废稿再打补丁」**（调研中 67% 的写作者拒绝 AI 辅助，正是因为“改 AI 的稿比重写还累”）；2）**长篇「中盘塌房」与「黑盒抽奖」**（过三十万字配角失忆、旁白漏底、黑盒预设一改全崩、强风控随时截断冲突戏，靠堆大上下文根本无解）；3）**同人创作者缺乏原生考据与防跑偏工作台**。Closure 的解法很直接：**先在结构化叙事状态机上核清事实，再落笔成文**——以亚里士多德四因说（材料 × 形式 × 动力 → 目的）拆解世界、结构、欲望与主题，文学环节硬锁旗舰模型不暗中降级，高频机械检查交由本地规则或 4B 小模型免费分担。愿你在自己的硬盘与字句之间，稳稳加冕为自己故事的王。

**名字的由来**：Closure（可露希尔）是《明日方舟》里的罗德岛工程系统负责人。立项之初市面上找不到真正对同人创作友好的写作软件，而我们恰巧想写《明日方舟》同人；恰逢游戏七周年、可露希尔卡池开启，便把她的名字赋予了这个项目。面向同人创作的深度防 OOC 管线仍在[路线图](#路线图)上持续推进，这份初心我们会一直做透。

---

## 路线图

### 已交付（截至 `v0.5.4`）

- [x] 写作页与工作台融合（实时进度、中途纠偏、单章/批量自动化档位、默认静默 5 信号审稿托盘、导演参考面板、专注写作）；四标签结构页、独立全屏世界沙盒与人物关系图谱 v2
- [x] 作者情绪流与作者灵魂引擎（三轨情绪时间轴、重点章判定、新鲜度与描绘曝光台账、作者底味与反口味学习、独立 L1–L4 / L5 宏观审阅中心）
- [x] 首页全局入口、300 万字以上超长篇合批拆书、文风范段提取 v2、角色设计管线、9 套章节标题预设与全应用去 AI 味白话清洗
- [x] 多线叙事、同构锁步结构台与涟漪追查；双层世界账本（客观真相 vs 读者所知）与内置 `sqlite-vec` 四路混合图谱
- [x] `World Atlas` 六级架空地图、自定义历法伏笔轴；60 张五环节白盒风格卡、八大微观镜头与 20 本流派手册
- [x] 六大防写崩护栏、多马甲白名单、金手指封禁弧、单卡双档锁与 `k-1` 防剧透随章参考抽屉
- [x] 全年龄 / R18 物理分轨、跨项目全局酒馆预设与 Dry-Run / 75/25 智能适配 / 8 标记沙盒、导出剔除番外、`Audit-Rescue` 与全年龄默认反拒答直出（含可选 **TVD**）
- [x] `@closure/native-core`（Rust napi-rs）加速本地三层引号掩码 `llmlint` + `<30ms` 复读雷达 + 8 维带引证细审；离线 `MinerU` / `Whisper` + 免 Key 多引擎考据
- [x] Visual Studio `2.0.10`（三页签 + 多图并行 + 看图选片 + `stopAnlas` 硬停）；四套陪伴人设隔离与可选 S3 / Git 云同步备份
- [x] 真多开深度推演 / 对话优先共读与任意文件收件箱、影子 Git 分支三路合并与 19 项主动技能；手动自定义模型 ID、仅本地模型组与项目级仅本地约束、三档超时、AGY 隔离 Agent 与多平台打包
- [x] 10 语 LTR 界面（核心 + 懒加载分片）与 390 篇 `craft-kb` 手艺库、两阶段异步切页、`canon/*.yaml` v2 分片与统一 `workspace.sqlite`、`00000` 离线示范书、Fail-Closed 密钥保险箱与防误删协调器

### 下一阶段演进（规划中）

- [ ] **同人创作完整防 OOC 管线**（原作全设定锚点深度对齐、受控剧情偏离度建模、角色声纹与动态防 OOC 专项审校）——项目的立项初心之一，持续深耕
- [ ] **交互式受控网页接管与视频分镜级多模态研究深化**（复杂动态站点人机协同采编与视听拉片分镜提炼运行时闭环）
- [ ] **完整统计文风指纹学习与多 POV 角色声纹对比分析**
- [ ] **拆书方法论与白盒风格预设社区共享生态**
- [ ] **跨分支平行世界线（Worldline）推演系统与多平台一键排版导出增强**

---

## 常见问题（FAQ）

**Q：`Full`（全套离线版）、`Lite`（标准轻量版）和 `Portable Lite`（便携版）有什么区别？**
三版界面与核心功能 100% 一致：想装完即开本地语义检索与运行底座（预置 `EmbeddingGemma 2`、`GTE` 重排与 `llama.cpp` 运行时，离线 `MinerU` PDF 与本地 `Whisper` 支持应用内一键补齐或本地导入）选 **Windows `Full`**（`Closure-Full-Setup-0.5.4.exe`，超 2 GiB 则提供 `.7z.001/.002` 分卷）；想轻巧极速并支持应用内自动更新、离线模型按需在设置加装，选 **Windows `Lite`**（`Closure-Setup-0.5.4.exe`）；想放移动硬盘免装隔离使用，选 **Windows `Portable Lite`**（`Closure-portable-v0.5.4-win-x64.zip`）。Linux 提供 `x86_64` / `arm64` 的 `AppImage` 与 `.deb`。

**Q：如何免费或低成本接入高质量大模型？**
推荐启用内置 **Google Antigravity CLI（`agy`）免 Key 直连通道**（登录账号直连旗舰 Gemini 并默认打通受控工具桥），或复用原生 ChatGPT 套餐、Claude Agent SDK、OpenRouter、DeepSeek 与本地 Ollama。核心文学环节硬锁旗舰模型保上限，高频初筛/分级/消歧交由免费本地 **`H2O-Lightning-4B`**，好钢用在刀刃上。

**Q：原生 R18 或双轨番外安全吗？密钥与删除操作有保护吗？**
**你的创作内容 100% 永不离机。** 所有手稿均以明文保存在本机目录，无需 Closure 账号。API Key 由 **Fail-Closed 系统级密钥保险箱**（OS 密钥链 / Electron `safeStorage`）加密托管且永不回流渲染进程；删除统一走**回收站优先安全删除协调器**，杜绝静默 `rm -rf`。自动错误报告默认关闭，极简匿名功能统计在首次确认前绝不发送，且严禁采集正文、大纲、设定卡、资料、聊天、提示词、密钥或个人路径；随时可一键关闭、预览导出本地诊断包或申请删除远端记录。

**Q：软件收费吗？开源协议是什么？**
100% 免费开源，无会员墙、无字数抽成，整体遵循 [AGPL-3.0-or-later](LICENSE)（源自 OrisonSpace 代码保留 Apache-2.0）。更多详见 **[官网 FAQ](https://aoharucat.github.io/Closure/guide/faq/)**。

---

## 开源致谢与参考鸣谢

完整许可证文本、提交哈希与离线致谢清单详见 [NOTICE](NOTICE)、[LICENSES/OPEN-SOURCE-CREDITS.md](LICENSES/OPEN-SOURCE-CREDITS.md) 与应用内「设置 → 关于 → 开源致谢」：

### 第一层：直接上游基底与内嵌 / 集成组件
- **[OrisonSpace](https://github.com/LumenStorm/OrisonSpace)**（Apache-2.0，© Saki / LumenStorm）— Closure 的直接代码基底，提供现代本地优先桌面编辑器外壳、文件夹工程与 Git 时间线基础。
- **[llmlint](https://github.com/notnotype/llmlint)**（AGPL-3.0-only，© notnotype）与 **`oh-story-claudecode / story-deslop`**（MIT）及四份 MIT 开源中文去味词表 — 静态去 AI 味规则引擎底座（Closure 剥离全部外部联网与检测通道，外包三层引号掩码与网文规则集）。
- **[NovelAI Prompt Studio](https://github.com/LBEILC/NovelAIPromptStudio)**（GPL-3.0-only，© LBEILC）与 **[DanbooruSearchOnline](https://github.com/SuzumiyaAkizuki/DanbooruSearchOnline)**（GPL-3.0）— Visual Studio `2.0.10` 视觉资产工作台与离线词典底座。
- **[Pi Runtime](https://github.com/earendil-works/pi)**（MIT，© Mario Zechner）、**[lossless-claw](https://github.com/Martian-Engineering/lossless-claw)**（MIT，© Josh Lehman / Martian Engineering）与 **[SearchBoost](https://github.com/Mr-remon219/search-boost)**（MIT，© Mr-remon219）— 持久化可恢复 Agent 执行底座、无损上下文压缩 DAG 与多源搜索协议适配。
- **本地知识、解析与字体生态**：**[MinerU](https://github.com/opendatalab/MinerU)**、**sqlite-vec**、**[OpenCC.js](https://github.com/nk2028/opencc-js)**（MIT & Apache-2.0）、**llama.cpp**，以及内置开源字体 **Google Sans**、**Noto Sans SC** 与 **Google Sans Code**（SIL OFL 1.1）。
- **第三方角色立绘声明**：应用内可选展示的《明日方舟》「可露希尔」立绘版权归鹰角网络（上海鹰角网络科技有限公司）所有，仅作非商业同人致敬装饰，不适用本项目开源许可证，用户可在「设置 → 外观 → 显示立绘」随时关闭（详见 [docs/assets/README.md](docs/assets/README.md) 与 [NOTICE](NOTICE)）。

### 第二层：净室架构与算法设计致敬（详见 [SOURCES.json](LICENSES/reference-projects/SOURCES.json)）
- **[Misaka-Agent](https://github.com/Luciole-Studio/Misaka-Agent)**（Apache-2.0）— 深度创作推演图谱、并行跑卡调度与原文页码核验思想参考（以 Clean-Room TypeScript 独立重写）。
- **[NeuroBook](https://github.com/notnotype/neuro-book)**（AGPL-3.0）与 **[Hurricane0698/novelwriter](https://github.com/Hurricane0698/novelwriter)** — 世界状态切片、伏笔计划/事实双态、写作 Brief 分层与续写上下文回执思想参考。
- **[LangGraph](https://github.com/langchain-ai/langgraph)**（MIT）、**[Strands Agents](https://github.com/strands-agents/harness-sdk)**（Apache-2.0）与 **[OpenAI Agents SDK](https://github.com/openai/openai-agents-python)**（MIT）— Checkpointer 人在环中断恢复、`agents-as-tools` 子代理上下文隔离与节点风险审批模式参考。
- **[Azgaar's Fantasy Map Generator](https://github.com/Azgaar/Fantasy-Map-Generator)**（MIT）与 **[dagrejs/graphlib](https://github.com/dagrejs/graphlib)**（MIT）— 架空世界地图顺坡水系生成与有界最短路路由算法参考。

### 社区致谢

感谢真诚、友善、团结、专业的 [Linux DO 社区](https://linux.do)，让我学到了很多 AI 相关的知识和玩法。

> Linux DO — 学 AI，上 L 站

---

## 许可证、社区交流与参与贡献

- **许可证**：整体以 **[AGPL-3.0-or-later](LICENSE)** 发布；源自 OrisonSpace 的代码保留 [Apache-2.0](LICENSES/Apache-2.0.txt)，详见 [NOTICE](NOTICE)。
- **社区交流**：QQ 群 **`1106823246`** · [LinuxDO](https://linux.do/) · [GitHub Issues](https://github.com/AoharuCat/Closure/issues) · 安全私密披露见 [SECURITY.md](SECURITY.md)。
- **单公开代码仓协作（`AoharuCat/Closure`）**：`main` 跟踪稳定发布，`dev` 用于日常开发。当前项目高速迭代，非常欢迎提交 Issue 附复现步骤，也欢迎基于 `dev` 分支提交聚焦的 Pull Request！动手前请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [docs/architecture/README.md](docs/architecture/README.md)。
- **环境要求**：Node.js **`>=24.24.0 <25`**（Node 24 LTS）与 `pnpm >=12.0.0`（建议 `corepack enable` 匹配 `pnpm@12.30.1`）。

```bash
pnpm install                     # 安装全工作区依赖
pnpm dev                         # 启动 Electron 桌面端开发模式（热重载）
pnpm test                        # 运行全仓单元与集成测试套件
pnpm typecheck                   # 全工作区 TypeScript 类型检查
pnpm format:check                # Biome 代码格式化检查（仅管格式，与 ESLint 零重叠）
pnpm lint                        # ESLint 代码规范 + dependency-cruiser 架构与安全边界
pnpm check:standards             # 22 条 AST 规则、10 语一致与文档卫生门禁
node scripts/check-sanitized.mjs # 公开仓零隐私与零本地路径扫描
pnpm credits:check               # 校验第三方开源许可证与致谢清单一致性
```

> **关于 `better-sqlite3` 原生模块**：`v0.5.4` 使用基于 N-API 预编译二进制的 `better-sqlite3 13`，Node 24 与 Electron `45.8.2` 共享同一 ABI，通常无需跨运行时重编；仅在切换系统/架构或缓存未解包 `.node` 二进制时执行 `pnpm rebuild -r better-sqlite3`。
