# 摄取提取器插件接口契约（Extractor Interface）

> **文档状态**：契约设计文档——**零代码承诺**：本文档描述的提取器接口（StoryEvent / SourceDescriptor / capabilities / 注册表 / L0-L2 分层等）**不进 V1 代码**；V1 只实装小说文本路径（prose 材料管线）。Story 10.1 AC 核心要点：「提取器插件接口形状（能力声明 + 归一化事件流 + 降级字段 + 强制出处——**契约留设计文档，V1 代码只走小说文本路径**，游戏对话/立绘多模态/视频提取器留接口给同人实施，不提前烧进代码）」。
>
> **产出锚**：Epic 10 Story 10.1（FR-513），日期 2026-09-02。
>
> **引用约定**：「R1」= 游戏剧情提取内部调研报告（2026-08-20，引用格式 R1 §节号(:行号)）；本文档一切形状引用均回 R1 原文核实。
>
> **概念与实装的区分纪律**：本文档一切接口形状均为**契约概念**（R1 自注「概念形状（非最终 schema）」，R1 §6.1(:244)）；凡涉及 V1 已实装面（材料 schema / 分块策略 seam / 解析内核），标注【V1 实装】并引 design。代码落地发生在同人期（Epic 同人 1.1）。

## 1. 定位与边界（ADR-10 / ADR-15 附则）

### 1.1 架构锚

提取器插件接口的架构定位锚是 **ADR-10（可扩展性）** 与 **ADR-15（拆书引擎）**：

- **ADR-10** 核心原文：「`SkillRegistry` 热插拔 scope（全局 `~/.closure/skills/` + 项目 `.closure/skills/`，包级 + skill 级开关）= Closure 的 skill 扩展机制。**摄取提取器接口（V1 开放）**。Closure 新能力以新 agent / 新 AgentNode / 新工具 / 新 slice 扩展……**不改 VM 核心循环**。」——提取器接口是 Closure 声明的开放扩展点，扩展方式=新增插件，不改核心。
- **ADR-15**（architecture.md:167-173）把摄取基座列为拆书引擎四件套之首：「**摄取基座**（通用格式 → 材料〔干净文本+分章+出处+质量元数据〕+ 提取器插件接口——**V1 只走小说文本路径，游戏对话/立绘多模态/视频提取器留接口给同人实施**）」，并钉两条质量红线与一条产品红线：①「归因归 LLM、呼应验证归纯代码（伏笔必须找到回收点才算数，孤证不立说）」；②「无锚即丢（提取条目指不出原文 span 直接丢弃）」；产品红线「AI 可消费过滤——人类写作教学法不进产品……一切产物须被系统内 AI 消费」。
- ⚠ **stale 引用澄清**：R1 §6.4-6(R1:323) 自注「本节形状应映射到 architecture.md 的 ADR-8（摄取 extractor 接口）」——该编号已过时：现行 architecture.md 中 **ADR-8 = 写作工作流**（architecture.md:135），**提取器接口在 ADR-10**（epics.md:887/1127 的「ADR-10 提取器接口」为正确编号）。本文档一律以 ADR-10 为锚。

### 1.2 为什么需要这个接口：缺的是归一化层

R1 的核心调研结论（R1 §0-2, R1:12）原文：

> 「每条路线都有活跃的开源生态，没有任何环节需要 Closure 从零造轮子。**最缺的不是工具，而是归一化层**：把不同来源对齐到同一套『说话人 / 台词 / 画面引用 / 场景边界 / 出处』事件流。这正好是 Closure 该写的部分。」

即：四条游戏提取路线（资源解包 / 社区转写 / 截图 OCR / 视频，另加钩子兄弟路线）的工具生态全部齐备（详 §11），Closure 该写的不是采集工具，而是**把异构来源对齐成统一事件流并强制带出处**的归一化层——本契约就是这一层的形状定义。Story 10.1 Then 同语（epics.md:890）：「未来游戏路线由接口形状保证兼容（R1：全路线工具生态齐备，唯缺归一化层=本基座该写的部分）」。

### 1.3 接口设计哲学

R1 §0-5(R1:15) 原文：

> 「接口设计的核心结论：插件契约应该是『**能力声明 + 归一化事件流 + 强制出处**』，而不是『统一输入格式』。不同来源天然拿不到的字段（如视频路线拿不到立绘差分 ID）用**降级字段**（画面描述文本）+ **能力声明**表达，让下游知道自己在消费什么质量的数据。」

四根支柱与本文章节对应：能力声明→§2；归一化事件流→§4/§5；强制出处→§4（provenance 必填）；降级字段→§2（矩阵）。**不做「统一输入格式」**——不同 medium 的源形态天然异构（游戏档案/网页/截图/视频），强行统一输入只会造假象；统一的是**出口**（事件流 + 出处 + 质量声明）。

### 1.4 零代码承诺与四砍令

「StoryEvent 游戏契约不进 V1 代码」是 2026-08-20 Epic 10 重规划时的「过度设计四砍」决策原文：

> 「**过度设计四砍**（用户『反省』令）：全书段批句批→名场面局部细批；跨书五标签图谱→defer（词目聚合替代）；**StoryEvent 游戏契约不进 V1 代码**；金标全书标注→抽样（名场面+实体，两三百条内）。」

落实为本 task prd 的两条验收（prd R4/AC10）：本文档独立成篇，完整吸收 R1 §6 形状 + 假想提取器走查锚 + 同人实施指引；**全库 grep 零 StoryEvent / 游戏提取器代码**。

### 1.5 契约面与 V1 实装面的分界

| 面 | 内容 | 状态 |
|---|---|---|
| **契约面（本文档）** | capabilities / SourceDescriptor / StoryEvent / 事件流 / fail-fast 注册表 / L0-L2 分层 / 对拍钩子——未来任意载体提取器的接入形状 | 设计完成，零代码 |
| **V1 实装面（10.1 主体）** | materials/ 双轨目录 + 解析内核（txt/md/docx/pdf/epub）+ 两段式分章 + closure_material 登记 + 双车道检索索引——即「小说文本提取器」的实装形态（见 §9） | 【V1 实装】design §1-§5 |

两面的接点是 design §2.1 的 **D6 三预留**（medium 开放词表 / kind 开放 / 分块策略 seam），映射详附录 A。

## 2. 能力声明（capabilities）与降级字段矩阵

### 2.1 capabilities 形状

R1 §6.4-1(R1:315)：「每个提取器声明 `capabilities: { fields: [...], quality: ... }`（对应上表列），**调度层据此决定『这条路线的产物能喂给哪些下游』**」。

```ts
// 概念形状（非最终 schema）——字段取值对应 §2.2 矩阵
interface ExtractorCapabilities {
  fields: string[];               // 能产出的字段族（§2.2 矩阵列名的子集）
  quality: Record<string, string>; // 各字段的质量档（对应矩阵 ✅/🟡/❌/➖ 语义）
}
```

「fields / quality」的取值集合以 §2.2 矩阵为规范参照（矩阵列=字段族，矩阵值=质量档）。quality 的具体取值形状 R1 未细化，列入开放问题（附录 B-5）。

### 2.2 五路线字段可得性矩阵（降级设计依据）

R1 §6.3(R1:299-309) 全表照录（行=字段族，列=来源路线）：

| 字段 | 资源解包 | 社区转写 | 钩子 | 截图序列 | 视频 |
|---|---|---|---|---|---|
| 台词文本 | ✅ 精确 | ✅（人工校对） | ✅ 精确 | 🟡 OCR（VLM/传统） | 🟡 CC字幕/ASR/硬字幕OCR |
| 说话人 | ✅ 脚本指令 | ✅（可能有别名噪音） | 🟡 常缺或需第二 hook | 🟡 名牌区域识别 | 🟡 VLM+名牌 |
| 立绘差分 ID | ✅ 文件级精确 | 🟡 部分站点嵌立绘模板 | ❌ | 🟡 图库匹配 | ❌ |
| 背景/CG 引用 | ✅ | 🟡 | ❌ | 🟡 | ❌ |
| 画面描述 | ➖（不需要） | ➖ | ➖ | ✅ VLM | ✅ VLM |
| 场景边界 | ✅ 脚本 scene/文件 | 🟡 按章节页 | 🟡 靠静默/时间 | 🟡 靠背景变化检测 | 🟡 PySceneDetect |
| 选项/分支 | ✅ | 🟡 视转写质量 | 🟡 | 🟡 选项画面识别 | 🟡 |
| 语音文件 | ✅（解包音频） | ❌ | ❌ | ✅（GSM 式 VAD 录音） | ✅（音轨即源） |
| 时间轴 | ❌（无时间概念） | ❌ | ✅ 实时 | ✅ | ✅ |

（✅=可得；🟡=降级可得；❌=拿不到；➖=该路线不需要。图例为本文档依矩阵语义补注，表体照录原文。）

### 2.3 降级原则

R1 §6.3(R1:311) 原文——整个降级设计的规范句：

> 「**降级原则**：拿不到的强字段（spriteRef 等）置空并**能力声明给出来源质量**，同时允许弱字段（screenDesc）补偿。**禁止用 VLM 幻觉伪造强字段**（如编造差分 ID）。」

配套硬约束（R1 §5.4-5, R1:233）：「**台词永远以 OCR/ASR/字幕/解包文本为准，VLM 只负责画面侧信息**——这是硬架构约束，不是优化项」。

## 3. SourceDescriptor（来源描述符）

### 3.1 接口形状

R1 §6.2(R1:281-293) 全形状照录：

```ts
// 概念形状（非最终 schema）
interface SourceDescriptor {
  game: { title: string; platform?: string; engine?: string; version?: string };
  medium: 'game_files'      // 安装目录/资源包（本地）
        | 'community_data'  // 社区数据仓库/转写 wiki（本地镜像）
        | 'runtime_hook'    // 运行时钩子（Textractor 等）
        | 'screen_capture'  // 截图序列（+对齐文本/音频）
        | 'video';          // 本地视频文件
  locator: string | string[];      // 路径/URL/文件夹/文件列表
  lang?: string;                   // 目标语言（unrpyc 可借 game/tl 直接换语言〔实证〕）
  options?: Record<string, unknown>; // 提取器私有参数（如 arc_unpacker 的 --plugin、字幕歌词过滤阈值）
}
```

- **medium 五值**是来源路线的规范分类（R1 §1-§4 四路线 + 钩子即五值）。它在本库的落点是材料 provenance 的开放词表（【V1 实装】design §2.1：materialProvenanceSchema.medium 词表 V1 值为 novel_text/lecture/interview/criticism/wiki/other，**预留 R1 五值——词表可扩、schema 不封闭枚举**；映射详附录 A）。
- **locator** 与 provenance 定位符的四种形态对应（R1 §6.1-4, R1:277）：文件+行号 / URL+时间戳 / 帧号 / 章节关卡 ID。
- **options** 是提取器私有参数的逃生门——公共出口只统一「能力声明 + 事件流 + 出处」，路线特有参数（解密插件名、歌词过滤阈值等）留在 options，不污染公共形状。

### 3.2 sourceFeatures 质量元数据（VGDC 直抄）

R1 §6.2(R1:295) 原文：

> 「**质量元数据直接抄 VGDC 的 sourceFeatures**〔实证〕：`sourceType ∈ {game data, fan transcript, wiki}` + `completeness ∈ {sample, high, complete}` + `dialogueOrder: bool` + `choices 覆盖 ∈ {NA, not included, partial, complete}`。这四个字段让下游（写手/审核）知道手里的剧情流是『全本精确』还是『热门章节转写』——对 E10 的『事实层 vs 手艺层』分层学习是前置条件。」

出处背书：Video Game Dialogue Corpus（Cardiff）每游戏 meta.json 标注 source 类型为 `'fan transcript' / 'game data' / 'wiki'` 三类（R1 §2.1, R1:99）；R1 §0-3(R1:13) 定性它为「几乎可以直接抄的学术先例」。sourceFeatures 随 SourceDescriptor 一起由提取器产出，语义=**这份来源的完整度与保真度声明**——区别于 capabilities 的「该提取器能产什么字段」：前者关于源，后者关于提取器（见 §10 走查中两者的分工）。

## 4. StoryEvent（归一化剧情事件——概念形状）

### 4.1 接口形状

R1 §6.1(R1:243-269) 全形状照录（R1 自注「概念形状（非最终 schema）」，R1:244）：

```ts
// 概念形状（非最终 schema）
interface StoryEvent {
  id: string;                    // 提取器内单调序号
  kind: 'dialogue' | 'narration' | 'action' | 'screen_text'
      | 'choice' | 'scene_mark' | 'cg' | 'bg_change';
  speaker?: {
    raw: string;                 // 源里的原始名（"???"、"Flower girl"、立绘文件名）
    canonical?: string;          // 别名表归一后的正式名
    confidence: 'exact' | 'inferred' | 'unknown';
  };
  text?: {
    raw: string;                 // 原文（含标记）
    normalized?: string;         // 去标签规范化
    lang?: string;
  };
  visual?: {
    spriteRefs?: { characterId: string; variant?: string; }[];   // 立绘差分 ID（资源路线）
    bgRef?: string; cgRef?: string;                               // 背景/CG 资源引用
    frameRef?: string;            // 截图/关键帧文件引用（截图与视频路线必有）
    screenDesc?: string;          // VLM 画面描述（降级字段）
  };
  audio?: { voiceFile?: string; bgmRef?: string };
  choice?: { options: string[]; branches?: StoryEvent[][] };     // 选项与分支子树
  timing?: { startMs?: number; endMs?: number; frame?: number }; // 视频/截图路线
  provenance: Provenance;        // 必填，见下
}
```

- **kind 八值**：dialogue（对白）/ narration（旁白）/ action（动作演出）/ screen_text（屏幕字）/ choice（选项）/ scene_mark（场景边界标记）/ cg / bg_change（画面切换）。
- **provenance 必填**（R1 §6.1-4, R1:277）：「来源类型 + 定位符（文件+行号 / URL+时间戳 / 帧号 / 章节关卡 ID）+ 提取器名与版本 + 置信度」——强制出处是四支柱之一，无出处的事件不进流。与 ADR-15 质量红线②「无锚即丢」（architecture.md:169）同构：下游一切「提取条目指不出原文 span 直接丢弃」的闸门，都以事件自带 provenance 为前提。

### 4.2 四条关键设计判断（R1 §6.1, R1:272-277）

1. **ACTION/旁白与对白平级**（R1:274）：「Video Game Dialogue Corpus 用保留键 ACTION 表示非对白描述〔实证〕；ark-text-extractor 把 Sticker/Subtitle 等演出指令也转成事件〔实证〕。Closure 的拆书两层（作品事实 + 写作手艺）都需要旁白与演出信息，**不能只留对白**。」
2. **选项是一等公民**（R1:275）：「`CHOICE` 嵌套序列可表对话树〔实证 VGDC〕；明日方舟 Decision/Predicate、Ren'Py menu 同构。同人/多线分析靠它。」
3. **`speaker.raw` 永不丢弃**（R1:276）：「VGDC 的 aliases 机制证明转写源的说话人名脏是常态：化名、未揭示名（"???"）、简称、错字、**齐声（"Cloud & Aerith" 拆成两条）**、**按台词内容消歧**（『???』根据台词前缀映射回真名，配 default 兜底）〔实证 README，细节丰富到可直接抄成 Closure 的 speaker 归一化规则集〕。」
4. **provenance 必填**（R1:277）：「ark-text-extractor 的 JSONL（章节/关卡/源文件/原始行号/原文/规范化文本双保存）与 video-text-extract 的『坐标+置信度』JSONL 是两个极端路线的现成范本〔均实证〕。」

### 4.3 Zod 正式化时点

本节形状在 V1 不落任何代码（§1.4 四砍令）。字段取舍与 Zod schema 的正式化发生在同人期实施时（R1:244 自注「概念形状（非最终 schema）」），未定细节见附录 B-2。

## 5. 归一化事件流（流式输出形态）

### 5.1 流式产出

R1 §6.4-2(R1:316)：「**流式输出**：`async generator<StoryEvent>`——视频/截图路线耗时长，边采边产出边入库（贴合 OrisonSpace runLoop 的注入 seam 思想）。」

即提取器的出口是流式概念签名 `async function* extract(source: SourceDescriptor): AsyncGenerator<StoryEvent>`——不是「跑完返回一个大数组」。理由：①视频/截图路线单源可达小时级，流式让摄取进度可见、可中断续跑（对齐 10.3 断点续跑要求）；②贴合 ADR-2 注入 seam（R1:316 原文「贴合 OrisonSpace runLoop 的注入 seam 思想」——管线逐事件消费，不整块驻留内存）。

### 5.2 序列化先例（两极端范本）

R1 §6.1-4(R1:277) 把两个 JSONL 产物并置为「两个极端路线的现成范本」：

- **资源解包端**：ark-text-extractor 把明日方舟 `gamedata/story/` AVG 脚本解析为语义事件，「输出 TXT（连续阅读）+ **JSONL（逐事件记录章节、关卡、角色、选项、分支、源文件+原始行号+原文与规范化文本**），自称『供个人阅读和大模型分析使用』」（R1 §1.3, R1:56）——provenance 定位符=「文件+行号」形态。
- **视频端**：video-text-extract 管线「ffmpeg fps=1 抽帧→裁字幕带→Vision OCR→**带坐标与置信度的 JSONL**→时间轴去重合并」（R1 §4.1, R1:162）——provenance 定位符=「坐标+置信度+时间戳」形态。

事件流的持久化形态（如 jsonl 落盘）属同人期实施细节（附录 B-3）。

## 6. fail-fast 与显式注册表

R1 §6.4-3(R1:317) 原文：

> 「**fail-fast + 显式注册表**：ark-text-extractor 的做法值得照搬——『未注册指令、纯控制指令携带正文、未知类型**立即终止**』，配合集中维护的已知噪音清单（其 `known_warnings.py` 精确到源文件相对路径+完整原始行，上游更新自动重新报警）〔实证 README〕。这能把『静默丢台词』这类最危险的失败变成显式错误。」

三个要点：

1. **未知类型立即终止**：提取器遇到指令注册表未覆盖的类型时**显式失败**，绝不跳过继续——「静默丢台词」是本域最危险的失败模式（丢一段剧情而下游无从察觉），fail-fast 把它变成显式错误。
2. **指令注册表显式集中**：每类源指令→事件的映射在注册表中显式声明（明示哪些指令提取、哪些是已知噪音不提取），而非散落在解析代码里。
3. **已知噪音清单**：噪音指令集中列清单并精确到源位置；上游（游戏版本更新）带来新指令时自动重新报警。配套旁证：ArkPlotWpf README「随游戏更新 AVG 会添加新 tag，未收入 tags.json 的语句不处理」（R1 §1.3, R1:57）证明剧情脚本即标签驱动指令流，注册表是长期维护面。

与降级原则（§2.3）的分工：**拿不到的字段**走降级（置空 + 声明）；**没见过的输入**走 fail-fast（终止 + 报错）。二者不混。

## 7. L0 采集 / L1 归一化 / L2 语义补全三层分层

R1 §6.4-4(R1:318-321) 原文（对齐 Closure 范式判据 ADR-3，architecture.md:90）：

- **L0 采集 adapter（per-source 插件）**：「只管把源变成原始事件（解包/hook/OCR/ASR/字幕下载）——**纯代码，不含语义判断**」（R1:319）；
- **L1 归一化（纯代码单源）**：「指令注册表、别名表、选项树、provenance 装配——**确定性变换**」（R1:320）；
- **L2 语义补全（LLM/VLM，云端可配 endpoint）**：「说话人消歧（"???"）、画面描述、情绪标注、场景边界复核——**凡需『理解意义』的全部在这里**」（R1:321）。

分层即 ADR-3 范式判据的映射：凡需「理解意义」的归 LLM（L2）；「不理解意义」的采集/查表/装配归纯代码（L0/L1）。两条实施纪律：

- **L2 只补不改**：台词文本永远以 L0 采集的 OCR/ASR/字幕/解包文本为准，L2/VLM 只产出画面侧信息与归一化建议（§2.3 硬约束，R1:233）——说话人消歧产出的是 canonical 建议值，raw 永不覆盖（§4.2-3）。
- **「当前谁在说话」以名牌/文本引擎为准**：「『当前谁在说话』必须以名牌/文本引擎为准，立绘状态只能当情绪/在场信号」（R1 §5.2, R1:214；画外音与同屏多人仅一人说话的坑同节）——L0 文本源携带的 speaker 信号优先级高于视觉推断。

## 8. 对拍质检钩子

R1 §6.4-5(R1:322) 原文：

> 「**对拍质检钩子**：VGDC 的『YouTube 实况随机抽样 5 处对拍』〔实证〕值得做成 E10 的验收工具：两个独立来源（如解包流 vs 视频流）互相校验覆盖率与转写准确率。」

出处：Video Game Dialogue Corpus 官方 README 要求「找 YouTube 实况视频随机抽样 5 处，与语料对拍验证（『视频里的台词在不在语料里、转写准不准、结构对不对』）」（R1 §4.3, R1:179）——学术界把游戏视频用作**对拍真相源**。

要点：①对拍=**两个独立来源**互相校验（如解包流 vs 视频流、社区转写 vs 解包流），不是自我校验；②抽样制（VGDC 取 5 处）而非全量对拍；③校验目标=覆盖率与转写准确率。对拍工具的落点与运行时机（验收工具 vs 每次摄取跑）R1 未定，列开放问题（附录 B-4）。

## 9. V1 小说文本提取器规格

R1 §7(R1:327-331) 全文三条：

1. **「小说提取器」是 `medium` 最简形态**（其实可视为 `community_data` 的特例）：「说话人/台词/旁白/章节边界 + provenance，无 visual/audio/timing」（R1:329）。
2. **兼容性关键点**：「**visual/audio/timing 全部 optional + capabilities 声明**，V1 的小说插件就是『capabilities 里只声明文本字段』的提取器。反过来切忌把『章节层级』烧死成接口预设——**游戏路线的场景边界是镜头/脚本级，比小说章节细两级**」（R1:330）。
3. **本机采集与网关**：钩子/截图/视频路线全部是「用户本机运行时采集」，与本地优先约束天然一致；「LLM/VLM 环节走 ADR-12 网关（endpoint 可 localhost，Qwen3-VL 已验证可本地部署〔实证〕）」（R1:331；Qwen3-VL 见 R1 §4.2, R1:171）。

### 9.1 V1 实装形态（【V1 实装】）

V1 的「小说文本提取器」**不走事件流代码**，实装形态=10.1 材料管线的 prose 路径（design §1/§4.2）：materials/ 目录 → parseDocumentToMarkdown 解析 → 两段式分章 → closure_material 登记（provenance/质量元数据/分章边界）→ 双车道检索索引。对照契约四支柱：

| 契约支柱 | V1 实装对应（design §2.1） |
|---|---|
| 提取器身份 | materialProvenanceSchema.extractor，V1 恒 `'builtin-text'` |
| capabilities（只声明文本字段） | 材料 quality 元数据（scanned / nonUtf8 / parseNotes / chapterDetection 置信分级）——无 visual/audio/timing 字段即「未声明」 |
| 归一化产物 | 干净文本 + 分章边界（materialChapterSpanSchema）+ provenance.via（解析路径六值 + 'builtin-epub'） |
| 强制出处 | 章级 char/para span（半开区间）+ chunk span（materialChunkSpanSchema）——「无锚即丢」的 V1 形态 |
| 章层级不烧死接口 | 分章是**材料层能力**（materialChapterSpanSchema：可缺失/伪章/人工校对），不是提取器接口预设字段——游戏事件流的边界单位是 scene_mark（镜头/脚本级），两者互不预设 |

即：V1 prose 路径=「capabilities 只声明文本字段」的最简提取器实装；事件流形态（StoryEvent）留待 kind='event_stream' 材料（附录 A）。

## 10. 假想提取器走查——明日方舟式对话提取器（同人期验收基准）

> 本节为 prd R4 拍板的「假想游戏提取器走查锚」：**设计层面**完整走一遍「接入注册 → 能力声明 → 事件流产出 → 降级字段 → provenance 标注」，验证同人-1（Story 同1.1）「经 10.1 接口实施特化提取器而**不改基座**」（epics.md:1131：游戏等多源载体「经 10.1 提取器插件接口在本 Epic 实施特化提取器——R1 调研已记档四路线……具体设计留同人开工时做」）。**本走查是同人期验收基准，不是实施规范。**

### 10.0 场景设定

以 R1 §1.3 记档的明日方舟生态为底：ArknightsGameData 数据仓库（本地镜像，README 明言基于 MooncellWiki/OpenArknightsFBS 解析，R1:55）+ ark-text-extractor 式「只提取可读文本、明确不还原立绘/镜头/声音」的取舍（R1:62）。AVG 脚本是单行指令流，指令类型含 `name`（说话人）、正文、`Decision`（选项）、`Predicate`（条件分支）、`Sticker`/`spellsticker`（贴图演出）、`Subtitle`（屏幕字）、`animtext` 等（R1:62）。

### 10.1 走查步骤

**① 接入注册**：同人期新增一个「明日方舟 AVG 提取器」插件——声明自身（名称+版本）、支持的 medium、capabilities、事件流产出函数，经显式注册表接入（§6）。基座侧（材料 schema / 索引器 / 检索管线）**零文件改动**（验收断言见 §10.2）。

**② SourceDescriptor 构造**（走查示例，概念）：

```ts
{
  game: { title: '明日方舟', engine: 'Unity' },
  medium: 'game_files',
  locator: '<本地镜像>/gamedata/story/',   // 文件夹
  lang: 'zh-CN',
  sourceFeatures: {                        // §3.2 VGDC 直抄
    sourceType: 'game data',
    completeness: 'complete',
    dialogueOrder: true,
    choices: 'complete',
  },
}
```

sourceFeatures 依据：AVG 脚本指令流含 Decision/Predicate（R1:62）→ choices='complete'；数据仓库随版本更新覆盖全部主线剧情（R1:55）→ completeness='complete'。

**③ 能力声明**（对照 §2.2 矩阵·资源解包列，按 ark-text-extractor 取舍收窄）：fields = 台词文本（精确）/ 说话人（脚本指令）/ 选项分支 / 场景边界（脚本文件）；**不声明** 立绘差分 ID / 背景 CG 引用 / 语音文件 / 画面描述 / 时间轴——ark-text-extractor「只提取可读文本，明确不还原立绘/镜头/声音」（R1:62）：资源路线拿得到的 visual/audio 强字段，本提取器不产出，置空即降级（§2.3）。

**④ 事件流产出**（指令→StoryEvent 映射，走查示例）：

| AVG 指令（R1:62） | StoryEvent |
|---|---|
| `name`（说话人指令） | 与后续正文合成 `dialogue`：speaker.raw=指令值，confidence='exact' |
| 正文行 | dialogue.text.raw（含标记）/ text.normalized（剥指令） |
| 无 name 前导的叙述正文 | `narration` |
| `Decision`（选项） | `choice`：options |
| `Predicate`（条件分支） | choice.branches（§4.2-2 选项一等公民） |
| `Subtitle` / `animtext`（屏幕字） | `screen_text` |
| `Sticker` / `spellsticker`（贴图演出） | `cg`（visual.cgRef 置空——本提取器不还原演出资源） |
| 文件/关卡边界 | `scene_mark` |
| 未注册指令 | **fail-fast 立即终止**（§6），报源文件+行号 |

形态：`async generator<StoryEvent>` 逐指令产出（§5.1）——AVG 脚本逐行解析天然流式。

**⑤ L1 归一化（纯代码）**：每事件装配 provenance——来源类型=game_files、定位符=**源文件+原始行号**（ark-text-extractor JSONL 先例，R1:56）、提取器名与版本、置信度（§4.1）；speaker.raw 原样保留。

**⑥ L2 语义补全（可选，同人期决定开不开）**：speaker.canonical 别名表归一（「???」按台词内容消歧、齐声拆条——VGDC 规则集，R1:276）；情绪标注走 LLM（R1:321）。硬约束：台词文本永不改写（R1:233）。

**⑦ 降级字段与补偿**：visual/audio/timing 全置空且 capabilities 已声明不产出（②③）；若同人期需要画面侧（立绘情绪等），走**独立**的截图/视频路线提取器补 screenDesc（弱字段补偿，R1:311），或资源解包侧另做立绘图库提取器——**不伪造 spriteRef**（§2.3 禁令）。

**⑧ 产物落点（材料层）**：事件流落为材料 kind='event_stream'（materialSchema.kind 开放字符串，schema 不拒——design §2.1 D6 预留②、prd AC9）；provenance.medium='game_files'（词表预留值，design §2.1 D6 预留①）；分块经 MATERIAL_CHUNK_STRATEGIES **新增**对话分块策略注册项（design §2.1 D6 预留③原文：「索引器经注册表取策略，游戏对话到时加策略不改索引器」）；登记进材料库——对应同1.1 Then「多源材料入库（closure-material）+ provenance 标注」（epics.md:1129）。

### 10.2 验收断言：「不改基座」清单

走查成立的判定=同人期实施的全部基座侧触点不超过 **D6 三预留的启用**：

| 触点 | 性质 | 基座改动 |
|---|---|---|
| provenance.medium 加 'game_files' 等值 | 开放词表加值（design §2.1 明文预留） | 零 schema 改动 |
| 材料 kind='event_stream' | 开放字符串不拒绝（design §2.1、prd AC9） | 零 schema 改动 |
| MATERIAL_CHUNK_STRATEGIES 注册对话策略 | 注册表加项（design §2.1 明文「不改索引器」） | 索引器零改动 |
| 提取器插件本体 + 事件流消费代码 | 新增代码（同人期） | 不在基座内 |

closure_material 表 / materialIndexer / 检索管线 / IPC——零改动。**若同人期实施发现三预留不够用（须改基座才能接入），即为契约设计缺陷，回本文档修订。**另：明日方舟：终末地同类数据仓库（EndfieldGameData）已出现（R1:60）——「接口必须游戏无关」的旁证，走查结论不绑定单一游戏。

## 11. 同人实施指引（四路线成熟度 + 版权姿势）

### 11.1 四路线成熟度排序

R1 §0-1(R1:11) 原文：

> 「四条路线的成熟度排序：**资源解包 ≈ 社区转写 > 截图/OCR > 视频**。前两条是『拿现成结构化数据』，字段全、噪音低；后两条是『从画面反推』，每一步都有精度损失，但胜在万能兜底。」

| 路线（medium） | 一句话定性 | 关键生态（详 R1 §1-§4 工具表 + §9 来源清单） |
|---|---|---|
| 资源解包（game_files） | 粒度天花板=完整演出指令流（Ren'Py 最典型）；难点=加密档案+格式碎片化（250+ 格式）——「这正是『插件化』的理由：每个引擎一个提取器，Closure 只定义公共出口」（R1 §1.1 小结, R1:36） | GARbro / arc_unpacker / unrpa+unrpyc / KrkrExtract / UnityPy（Python 库可内嵌）/ Ark-Unpacker 等 |
| 社区转写（community_data） | 「别人已经替你跑完了资源解包路线，还做了校对」（R1 §2.3, R1:109）；代价=更新滞后/覆盖不全/格式给人读 | PRTS / blue-archive.io / 汉化组存档（原文+译文对照）；GitHub 数据仓库是「比 wiki 更好的来源」（R1 §2.2, R1:105）；MediaWiki 家族可走 `api.php` 拿 wikitext（R1:104） |
| 文本钩子（runtime_hook，被低估的兄弟路线） | 「文本 100% 准（直接读引擎字符串），但通常只有正文」（R1 §3.1, R1:124）；天然一行一事件 | Textractor（社区 fork 持续发版）/ MisakaHookFinder / LunaTranslator（HOOK+OCR 双模） |
| 截图/OCR（screen_capture） | 从画面反推，精度损失换万能兜底；最完整参考实现=GameSentenceMiner（R1 §3.3, R1:141） | PaddleOCR / manga-ocr / Umi-OCR / VLM 直接当 OCR 用（R1 §3.2, R1:135）；说话人识别三条路（R1 §3.4, R1:148） |
| 视频（video） | 「拼图块全在且都开源/可自部署，但没人拼过『游戏剧情』这一块」（R1 §4.3, R1:184）——组合成熟组件即差异化空间 | BBDown / faster-whisper / VSE 硬字幕 OCR / PySceneDetect / Qwen3-VL（endpoint 可 localhost，R1:171） |

实施次序建议（R1 成熟度序的自然推论）：优先 game_files / community_data（字段全、噪音低），截图/视频作兜底与对拍真相源（§8）。

### 11.2 版权姿势（红线）

Story 10.1 And（epics.md:891）：「版权姿势：只内置解析器、永不内置/分发第三方版权内容，提取产物默认留用户本地」。展开自 R1 §8(R1:337-345)：

1. **只内置解析器**：「游戏文本/资源的著作权属于厂商……**Closure 作为 AGPL 开源工具，只应内置『解析器』，绝不内置/分发任何游戏内容**」（R1:337）。
2. **提取产物默认留本地**：「提取产物（含入库的剧情流）默认留在用户本地项目内，导出/分享功能对『第三方版权内容』显式警示」（R1:341）。自我保护先例：Uma-Carotene-TL 只发布译文、不含日文原文（R1:339）；PygmalionAI visual-novels 数据集整段免责声明「内容绝大多数受版权保护，不构成授权，用户自负合规责任」（R1:340）。
3. **社区 wiki 的 NC 相容性**：「PRTS 等社区 wiki 是 CC BY-NC-SA 4.0——对 AGPL 的 Closure 而言，**抓取 wiki 内容再分发有 NC 相容性问题**——正确姿势是『解析器支持 MediaWiki 导入，内容由用户自抓自用于本地』，与工具本体隔离」（R1:342）。
4. **B站 CC 字幕**：字幕版权归上传者/UP，「个人存档分析可接受，**产品不得内置『在线搬运』**」（R1:343）。
5. **游戏 ToS**：反编译/内存钩子/模拟器自动化可能违反具体游戏服务条款——「Closure 的运行时采集路线应默认『用户自担、文档明示』，不做任何自动联机行为」（R1:344）。
6. **质量诚实**：「视频路线台词必须以 CC 字幕/ASR/OCR 文本为准、VLM 只补画面侧；时间戳精度受限于模型……剧情对齐用『台词序列对齐』而非『时间戳精确同步』」（R1:345；Gemini 时间戳精度坑 R1:170）。

配套 prd AC11：提取产物默认留本地；不内置/不分发任何第三方版权内容；测试 fixtures 用自制样文。

## 12. 硬骨头格式分期记档（格式路线与游戏路线分区）

两类「以后再做」须分区：**格式路线**=既有文本材料（prose 消费）的解析格式扩展（老 doc / chm / 录音）；**游戏载体路线**=§1-§11 的 medium 提取器（event_stream 消费）。前者扩展解析内核的格式覆盖，后者是全新载体接入——接线形状不同，勿混。

### 12.1 格式路线（design §4.5 表并入，均不进 V1 代码）

| 路线 | 方案 | 工具引入策略 |
|---|---|---|
| 老 doc | antiword 直转文本，或 LibreOffice headless `soffice --convert-to docx` 走既有 mammoth | 外部二进制**用户自备 + 启动检测**（不打包：本地优先 / AGPL / 打包复杂度）；检测结果进质量 notes |
| chm | chmlib/7z 解包 → pandoc 转 md | 同上 |
| 录音转写 | whisper 系本地（faster-whisper/whisper.cpp）或云端端点 | 本地自备同上；云端走 doc-parser sidecar 同型端点配置 |

- 出处：design §4.5（prd R1 指派分期记档）；epics.md:889 When 原文「老 doc/chm/录音转写列硬骨头分期：antiword/libreoffice 转 docx、chm 解包→pandoc、whisper 系转写」。
- 接入形状：design §4.5——「均不进 V1 代码；**实施时经提取器契约文档的注册表形状接入（与 D6 同构）**」。即老 doc/chm/录音转写实施时也以「提取器插件」形态接入本契约（capabilities 声明文本字段、fail-fast 注册表、provenance 记档），而非直接改 parseDocumentToMarkdown 内核——**格式扩展与游戏扩展共用同一注册表形状**。
- 不打包的理由（design §4.5 / Q8 拍板）：本地优先（NFR-1 全离线可选——外部二进制用户自备而非随包分发）/ AGPL（NFR-4 不接 license 污染依赖）/ 打包复杂度（外部二进制跨三平台打包负担）。

### 12.2 游戏载体路线

见 §1-§11 全文与 §10 走查；同人期（同1.1）经本接口实施特化提取器（epics.md:1131）。

## 附录 A：D6 三预留映射表（契约 ↔ V1 材料 schema）

> prd D6（2026-09-02 拍板）：「同人基底 = 契约 + schema 开放性 + 走查锚；零代码烧入（四砍令不变）；**provenance 开放词表 / kind 开放 / 分块策略 seam 三预留**」。三预留=「同1.1 经接口实施而不改基座」的全部基座侧触点（§10.2 验收断言同源）。

| # | 契约要素（本文档） | V1 材料 schema 预留（design §2.1） | V1 现值 | 同人期启用 |
|---|---|---|---|---|
| ① | SourceDescriptor.medium 五值：game_files / community_data / runtime_hook / screen_capture / video（§3.1, R1:285-288） | materialProvenanceSchema.medium——开放受控词表，**词表可扩、schema 不封闭枚举** | novel_text / lecture / interview / criticism / wiki / other | 提取器登记时落对应 medium 值（如 'game_files'） |
| ② | StoryEvent 归一化事件流（§4/§5） | materialSchema.kind——开放字符串，不拒绝 event_stream 等未来值 | 恒 'prose'（V1 只走小说文本路径） | kind='event_stream' 登记 schema 不拒（prd AC9），事件流消费代码同人期实施 |
| ③ | 事件流材料的分块策略 | MATERIAL_CHUNK_STRATEGIES: Record<string, (text) => ChapterChunk[]>——索引器经注册表取策略 | 仅注册 prose: chunkChapter（语义分块红线复用，禁另写切分器） | 游戏对话到时**加策略不改索引器**（design §2.1 原文） |

## 附录 B：开放问题（R1/design 未定的实施细节，非新机制）

按「不发明 R1 没有的机制」纪律，以下实施细节 R1/design 均未定，集中列此、不混入正文；同人期开工时定：

1. **提取器注册表的代码形态**：R1 只定「fail-fast + 显式注册表」原则（R1:317）；插件声明格式 / 文件落点 / 加载方式（skill VM 旁 or 独立 registry）未定。
2. **StoryEvent 的 Zod 正式化**：R1 自注概念形状非最终 schema（R1:244）；字段取舍（如 visual 内部结构、choice.branches 形态）在实施时定。
3. **event_stream 材料的登记 / 索引 / 检索消费路径**：design §2.1 只预留 kind 与策略 seam；对话分块策略的具体形状、事件→chunk 的 span 语义、检索命中如何渲染事件流，均留同人期。
4. **对拍质检工具的落点与运行时机**：R1 建议「做成 E10 的验收工具」（R1:322）；验收期工具 vs 每次摄取跑未定。
5. **capabilities.quality 的取值形状**：R1 只给概念 `{ fields: [...], quality: ... }`（R1:315）；quality 值域未细化（§2.2 矩阵的 ✅/🟡/❌/➖ 语义如何入字段）。
6. **provenance.tier 与 sourceFeatures.sourceType 的关系**：tier（original/community/criticism，10.4 三级来源预留，design §2.1）描述内容立场，sourceType（game data / fan transcript / wiki，§3.2）描述来源形态——二者近义但不同轴，具体映射（如「社区镜像的原作文本」tier 取值）留 10.4 / 同人期定。

## 附录 C：引用出处

| 键 | 文档 | 说明 |
|---|---|---|
| R1 | 游戏剧情提取内部调研（2026-08-20） | 一手实证标注 |
| ADR | 架构决策摘要 | ADR-3 / ADR-8（stale 澄清）/ ADR-10 / ADR-12 / ADR-15 |
| Story 10.1 | Epic 10 规划摘要 | 提取器接口契约设计（零代码承诺）与 V1 小说文本路径分界 |

（完）
