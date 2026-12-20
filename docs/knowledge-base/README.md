# Closure 知识库与混合检索设计（Knowledge Base & Hybrid Retrieval）

> Closure 的**结构化世界观/角色/叙事状态知识库 + 混合检索 + 双用查询（命令栏 / AI）+ 多模型路由**设计。
> 基于 3 份研究（见同目录 `*-research.md`）+ 既有 OrisonSpace 架构的「增强」判定。
>
> - 状态：**设计草案，待评审**（2026-07-22）；分块方案已按 Story 8.3 实装修订（2026-09-02，见 §4.2 修订注记）
> - 作者：AoharuCat × Claude（brainstorming）
> - 关联：`architecture.md` ADR-1/3/5/6/7/12、epics.md（VS1 done + Epic 6 信息差召回臂 + Epic 8 检索规模）、[shell/](../architecture/shell/index.md) · [agent/](../architecture/agent/index.md) · [ui/](../architecture/ui/index.md)

---

## 0. TL;DR（核心定调）

1. **编译器层消解**：小说是文学创作 = 语义 = **LLM**。纯代码只在「不理解意义」的窄域有正当性——**结构化 KB + 混合检索 + 统计 stylometry + 确定性计算（涟漪传播/插值/排序）**。一切创造性/语义判断归 LLM agent（Writer / Reviewer / Reader-Audit / Director）。
2. **增强，不另建**：source of truth = 既有 `project.yaml` 文档模型（`asset_cards` / `relationship_graph` / `foreshadow_registry` + creative-field 版本/依赖图）；新增 = 同一 better-sqlite3 引擎里的 **`closure-*` 派生查询/检索索引**。不造平行实体模型。
3. **检索管线**：FTS5(trigram, zh) + sqlite-vec(`vec0`) + 结构化预过滤 + RRF(k=60) + cross-encoder rerank + parent-doc 返回。
4. **embedding/rerank 走云端 API**（不本地部署模型），**endpoint 可配置** → 用户可用其他软件本地部署后以 localhost IP 接入。扩展既有 `model-protocols`。
5. **多模型预设**：复用既有 `ApiKeyEntry` profile + per-session `modelRef`；新增「角色→模型」预设路由（Writer/Reviewer/Reader-Audit/Director/embedding/rerank 各指默认），多套命名预设。
6. **查询双用**：同一检索管线，给人（命令栏扩展）+ 给 AI（Writer/Reviewer function-call）。
7. **🔑 差异化**：cross-encoder rerank 阶段处于/高于已记录商业前沿——调研的 NovelCrafter / Sudowrite / PlotLens / Fabely 等无一公开此阶段。

---

## 1. 背景与重构定论（为何不是「编译器层」）

起点是 VS1「纯代码编译器层嫁接 skill VM」。深究后判定：**OrisonSpace skill VM 是 prompt-as-program 的图遍历机（节点词表 instruction/load_reference/run_script/delegate_skill/ask_user/spawn_agent/…，机制是可恢复游标 + ask_user 暂停 + 工具抑制）**，而 Closure 的「编译器」本质是**纯函数**（查询/汇编/插值/记账）——两者基质不同，「同构」只在哲学层（codify > prompting），机械层是范畴错配。

更根本地，从文学角度（《写作思维原理》四因说）：

| 维度 | 归属 | 理由 |
|---|---|---|
| 主题（目的因） | 作者 + LLM | 主题是种子，V1 仅参考分 |
| 创造性生成（事件/欲望内容/情绪目标/伏笔内容/高潮设计/正文） | **LLM agent** | 前向创造性判断，非状态外推（ADR-6） |
| 一致性/信息差/情绪的**语义裁判** | **LLM agent**（L2/Reader-Audit） | 词库命中是假信心门（AGENT-001） |
| 连续性记账 + 查询/汇编/插值/传播/存储检索 | **纯代码** | 不理解意义，确定性可测 |

→ **没有「纯代码编译叙事」的层**。纯代码合法核心收敛为：**KB + 检索 + 统计 + 确定性计算**。本设计聚焦前两块（KB + 检索）；统计 stylometry（10.5b/10.10）与确定性计算（涟漪/插值/slot 排序）见各 story。

codify > prompting 哲学**保留但重定义**：codify ≠ 纯代码编译，= **把叙事设计表示成结构化 schema，让 LLM 写入并对它负责**（四因 theory-schemas / 线索状态机 / CognitionGraph / InfoReleaseMap）。纯代码存查，LLM 写入 + 裁判。

---

## 2. 增强 vs 另建（判定：增强）

### 2.1 既有「文档型 KB」（源码核实）

数据住在 **`project.yaml`（每项目一文件）**，不是 SQLite。`local-bff/sync/localProjectRepository.ts` 的 `loadProject/saveProject` 整份读写。SQLite (`projects.db`) 只是**机器级注册表**（projects/tasks/assets 文件引用）。

10 个 creative field 挂在文档上（`creativeFieldKey`）：`creative_brief / world_setting / outline / episode_outlines / growth_curve / pacing_curve / emotion_curve / asset_cards / relationship_graph / foreshadow_registry`。

既有 schema 已富，且与目标 KB 模式**大面积重叠**：

| 既有 | 等价于 | 缺口 |
|---|---|---|
| `assetCardSchema`（type: character/location/prop/organization/rule/visual_motif/lore + `details: Record<string,unknown>` + tags + relationships） | entry + 类型 + 开放字段 + 关系 | details 无类型 JSON（不可查 EAV）；type 枚举无 `custom`；tags 是字符串数组非 M2M |
| `relationshipGraphSchema`（typed edges + `custom` relation + strength/polarity/visibility） | typed-edge 图 | JSON 不可图遍历；无时态 |
| `foreshadowRegistrySchema`（lifecycle pending→planted→resolved + category + subtlety/urgency） | 伏笔状态机 | JSON 不可按 lifecycle 过滤检索 |
| `fieldMetadataSchema` + `creativeRunContextSchema`（version/locked/dependsOn/stale + fieldVersions/dependencyGraph） | 字段版本 + 依赖图 | — （复用） |

### 2.2 判定：增强

另建 12 表平行 KB 会：(1) 重复 asset_cards/relationship_graph/foreshadow（违反 [[feedback-discover-zero-consumer-assets]]）；(2) 两套实体模型并存 → 漂移/双写；(3) 抛弃 field-versioning/sync。

**source of truth = `project.yaml` 文档；SQLite `closure-*` = 派生查询/检索索引。**

```
project.yaml (创作源 / 序列化面 — 既有，契约不动)
  asset_cards · relationship_graph · foreshadow_registry · world_setting · curves
      │  on-save: content-hash diff → 增量 reindex  (扩展 fieldSyncBridge)
      ▼
closure-* SQLite 派生索引 (同一 better-sqlite3 引擎; INDEX 层, 非平行 KB)
  物化既有 → 查询面:  entry / field_value(EAV) / entry_tag(M2M) / alias / relation(图遍历) / foreshadow(lifecycle)
  新增能力:           entry_type / property_def 注册表 (自定义类型+字段=自由空间)
                     progression(时态) · map/map_object(空间) · mention · check_result
  检索面:             entry_fts(FTS5) + entry_vec(vec0) + chunk/chunk_vec(叙事分块)
      ▲
      │  查询(双用): 人=命令栏(CommandPalette) · AI=Writer/Reviewer function-call
      │  结构化预过滤 + FTS5 bm25 + vec0 KNN → RRF(k=60) → cross-encoder rerank → parent-doc
```

> 注（2026-09-02）：上图的独立 `chunk/chunk_vec` 表已被 Story 8.3 实装取代——chunk 落地为 `closure_entry` 的 `source_kind='chapter'` 行（含 span 列），非独立表（见 §4.2 修订注记）。

**复用清单**：`project.yaml` 文档模型 / `fieldSyncBridge` 同步 / better-sqlite3 引擎（`initSchema` 加表 + 内省式 ALTER）/ creative-field 版本/依赖图 / 既有 db repository 纯函数 + Zod IPC 校验惯例。

---

## 3. KB 结构（结构化 + 自由空间）

业界 10 工具（World Anvil / Campfire / LegendKeeper / Obsidian+Dataview / NovelCrafter / Sudowrite / NovelAI / Notion + SQLite 图存储 ctxgraph/knowledge-graph-rdbms）的共识：**结构与自由空间来自不同层，叠加共存**。7 个机制：

| 层 | 机制 | 结构 | 自由空间 |
|---|---|---|---|
| typed core | `entry` + `entry_type`（四因 seed） | UI/查询/一致性针对已知类型 | 自定义 `entry_type` = INSERT（`is_system=0`） |
| 开放扩展 EAV | `property_def` + `field_value`（typed 列） | 可索引/约束 | 加字段 = INSERT 零 migration；缺字段 = 无行（稀疏容忍） |
| typed-edge 图 | `relation` + `relation_type` 注册表 | 递归 CTE 遍历 | 任意新关系类型；原创概念=可链接一等节点 |
| 正交 tag facet | `tag` + `entry_tag` M2M | 前缀查询（1.4ms） | 无限新 facet → **直接落地 orthogonal-form-function** |
| 自由正文 | `body_md` | — | 无约束散文/JSON（Braindump 种子） |
| 时态 progression | `progression`（effective_chapter） | 事实按故事时间版本化 | schema 不动，值加时间维（非线性填充） |
| 嵌套地图 | `map`(parent_map_id) + `map_object`(pin/region/path/LOD/linked_entry) | 空间层级 + LOD + 实体双向链接 | — |

**关键**：新分类维度 → 新 tag 路径 或 新 `property_def`，**正交共存，已有行不动**。这是「结构化同时又留下自由空间」的工程化解。

### 3.1 各用户例子的落地

- **世界观**：`entry_type=world.*`（8 类 seed 子类型，或 world 类型 + category tag）；WorldEntry = entry + body_md + 自定义 property_def（scope/atmosphere/rules）+ `located_in` relation + map_object 链接。
- **角色人物**：`entry_type=character`；9 维 = property_def；S/A/B/C 级 = prominence tag；speech pattern = property_def；关系 = relation 边；`alias` 表做 mention 触发。
- **原创概念**（独有魔法体系等）：`INSERT entry_type='magic_system'`（`is_system=0`）→ 一等公民（可查/可链/可校验），不被塞进「Other」。零 migration。
- **世界地图**：`map` 嵌套 + `map_object`（pin/region/path，LOD zoom，linked_entry_id 双向）。LegendKeeper 模式。

### 3.2 增强版 closure-* 表（要点；完整 SQL 见 `kb-structure-design-research.md`）

源 = `project.yaml` 的既有字段；派生索引物化 + 新增能力：

```
entry(entry_id, novel_id, entry_type_id, title, summary, body_md, status, ai_enabled)
  └─ 物化自 asset_cards
entry_type(id, novel_id, key, name, parent_type_id, is_system)  -- 四因 seed + 用户自定义
property_def(id, novel_id, entry_type_id?, key, datatype, config_json, ai_visible)  -- 开放字段注册
field_value(entry_id, property_def_id, value_text/number/date/bool/json)  -- EAV, typed 列可索引
relation(id, src, tgt, relation_type, valid_from/until, confidence, source_ref) + relation_type 注册表
  └─ 物化自 relationship_graph；递归 CTE 图遍历
tag(id, novel_id, path) + entry_tag(entry_id, tag_id)  -- M2M, 正交 facet
alias(entry_id, alias_text, case_sensitive)  -- mention 触发键
foreshadow(entry_id, lifecycle, category, subtlety, plant_ref, resolve_ref)  -- 物化自 foreshadow_registry
progression(entry_id, property_def_id?, effective_chapter, value_json)  -- 时态覆盖
map / map_object(parent_map_id, kind, geometry, zoom_min/max, linked_entry_id)
mention(entry_id, source_kind, source_id, position)  -- NovelCrafter mentions tracker
entry_fts(FTS5, trigram) / entry_vec(vec0, partition by entry_id) / chunk + chunk_vec
check_result(rule_key, severity, detail)  -- 一致性作 live query 面
hot_snapshot(novel_id, scope, payload_json)  -- pinned 编译子集（4.1 落地形态=settings_context artifact，非本表）
```

> 注（2026-09-02）：独立 `chunk + chunk_vec` 表已被 Story 8.3 实装取代——chunk 落地为 `closure_entry` 的 `source_kind='chapter'` 行（含 char/para span 列），非独立表（见 §4.2 修订注记）。

> **activation（关键词触发表）已否决（2026-08-18，Story 8.4 规划期用户拍板）**：①语义盲区——关键词命中≠理解语义（「押给柜上」匹配不到「当铺」），词面匹配判相关性是 ADR-3 假信心门同族；②一次生成时序悖论——写手一口气产整章，中途检测到关键词时正文已写完，注入无用。替代 = **写手节点内 agent 循环自查**（Story 8.4：十件只读工具，动笔前自己查，语义判断归 LLM）+ 扫描层目录（Story 8.7）。本表原 `activation` 行已删。

> 注：以上是**派生索引层**的形态，由 `project.yaml` 物化而来；`asset_cards`/`relationship_graph`/`foreshadow_registry` 仍是创作面的 source of truth。哪些字段「热」（进索引列 / hot_snapshot）由 Writer 实际拉取频率决定（dogfood 后定）。

### 3.3 关键约束（研究标的）

- **EAV 性能有争议**（Cybertec 称「最差设计」）但那是 high-write Postgres 场景；单用户离线 SQLite 万条级 OK（ctxgraph/knowledge-graph-rdbms 印证）。**热/查询字段必须提升为索引列或物化 lookup，不靠 EAV 扫描走 Writer 热路径**。
- **`json_each()` 查询是反模式**（55ms vs M2M 1.4ms）——查询路径必须维护 M2M/junction 表，JSON 只做序列化。
- **逐字段 token 预算未验证**——热层预算治理按 Story 8.4 落地（三条预算线分立+降级梯，见上方 activation 否决注记），非 activation 元数据驱动。

### 3.4 增强边界：schema 归属（file 为源，SQLite 派生）

原则：**所有「作者意图」（内容 + schema）= 文件（源）；SQLite = 纯派生索引，永不作源、永不反向。** 问题只是 `entry_type`/`property_def`/`relation_type`/tag 词表的**定义**住哪。

| 方案 | 做法 | 优 | 劣 |
|---|---|---|---|
| **A（推荐）** | 定义在 `project.yaml` 的 `kb_schema` 段，随内容同源 | 单一源；随稿件版本化（iso-git）；schema 跟项目走 | 改 schema 重写文档段 |
| B | 定义在 SQLite，yaml 存数据引用 | 关系化可查、UI 一等公民 | 分裂源→同步复杂；不随文件走 |
| C | 独立 `project.schema.yaml`（慢变 meta 单独） | schema/content 分离、皆版本化 | 两文件管理 |

**采 A**：schema 是作者意图一部分（「我的世界有 magic_system 这类概念」），与内容同源最自然；SQLite 的 `entry_type`/`property_def`/`field_value` 全部物化自 yaml。系统 seed（四因类型）= 代码内置（`is_system=1`）；项目自定义 = `project.yaml`（`is_system=0`）。`asset_cards.details` 的 JSON 按 `property_def` 解释为 typed fields → 物化进 `field_value` EAV 供查询。UI 改 schema → 写 yaml → `fieldSyncBridge` re-index SQLite（与内容变更同路径）。

---

## 4. 混合检索管线

> 详见 `hybrid-retrieval-sqlite-vec-research.md`。

### 4.1 sqlite-vec 选型（含关键纠错）

**`@photostructure/sqlite-vec`**（pin `^1.2.0`，2026-07-07 发布；装前 `npm view @photostructure/sqlite-vec version` 核实 npm 实际版本——GitHub tag 与 npm 快照有缓存差），SQLite **loadable extension**（`.dll/.dylib/.so`），**不是 `.node` addon** → **零 electron-rebuild 负担**（不进 `onlyBuiltDependencies` / `rebuild:native`；ABI 契约是 SQLite 的，better-sqlite3 运行时 `db.loadExtension()` 加载）。**地基已核实**：better-sqlite3 v12.10.0 内置 SQLite 3.53.1，issue #1065 确认 `db.loadExtension()` 默认可用（建连已设 `SQLITE_DBCONFIG_ENABLE_LOAD_EXTENSION`），无需手编译。

**选型经 2026-07-23 复核最终确认**（向量引擎选型复核结论）：sqlite-vec 是唯一同时满足「(a) 单库 vec0+FTS5+结构化表 RRF JOIN + (b) 真开源 AGPL 安全 + (c) 零 electron-rebuild」的选项。所有"更先进/更快"替代出局：sqliteai/sqlite-vector license 污染、libSQL/DuckDB 要换 better-sqlite3 引擎、usearch/hnswlib-node/vectra/LanceDB 是独立引擎破坏单库 JOIN（且 hnswlib-node 停更 2 年）。

- 唯一成本：打包 **asar-unpack + 路径解析**（PhotoStructure fork 自动解 `app.asar.unpacked`；用 ResearchClaw 式 `process.resourcesPath` resolver 作 loader）。**早期 spike 验证 win/mac/linux 打包**。
- **killer 特性**：与 FTS5 + 结构化表同库 → **单查询 RRF 混合 JOIN**（Alex Garcia 范式 / Simon Willison 背书）。
- **精确暴力 KNN**——upstream 2026-03-31 **已发 ANN alpha**（rescore/DiskANN/IVF，PR#276/277；1M×1024 flat 590ms→rescore int8 oversample=2 为 225ms、recall@10=1.0），但 (1) 仍 alpha（API 易变），(2) PhotoStructure 生产 fork 未合并，(3) 我们百万字约 5k–50k 向量在其甜区（100% recall、set-and-forget；暴力个位-几十 ms，int8/binary 量化后个位 ms，被同查询的云端 embed+rerank+LLM 数百 ms 淹没）。ANN 优势要到 >100k–1M 才显现，Closure 永不到；>100k 才是硬墙。
- **兜底**：BLOB + `vec_distance_cosine`（同扩展），单库混合 JOIN 不丢。
- `vec0` metadata `WHERE` 仅支持 `= != > >= < <=`（无 `IN`/`LIKE`/tag-set）→ 复杂结构化过滤先 SQL 再 KNN over 候选集。
- ⚠ **license 红线**：`sqliteai/sqlite-vector`（TurboQuant 量化）看似更先进，但 **Elastic License = source-available，污染 AGPL**——无论多先进都不能采用。

### 4.2 管线（chunk → index → query）

> **修订注记（2026-09-02）**：本节分块与 chunk 存储形态已按 **Story 8.3 用户拍板红线（实装）**修订——语义分块、无 overlap、chunk 落 `closure_entry` 行非独立表；实装见 `packages/shared-contracts/src/contracts/closure-retrieval.ts` 与 `chapter-chunking.ts`。

**Stage 0 索引表**（见 3.2）：`entry_vec USING vec0(entry_id partition key, chunk_id, entry_type, source_kind, visibility, embedding float[1024] distance_metric=cosine)`；**chunk 非独立表**——chunk = `closure_entry` 的 `source_kind='chapter'` 行（一行一 chunk，含 `chapter_id` + char/para span 列），检索管线 JOIN 天然含 chunk。

**Stage 1 叙事感知分块**（8.3 实装红线）：结构化条目 = 一条目一 chunk（title+summary+AI-visible details+aliases，<1k token）；章节正文 = **段落原子 + 转场标记（`---`/`***` 水平分隔线整段）硬边界 + 贪心聚合（目标 400 / 上限 500 / 下限 50 字符）+ 超长段句读递归降级（degenerate 诚实标注）+ 无 overlap——绝不固定窗口滑窗硬切**，每 chunk 保留 `(chapter, char/para span)`。

**Stage 2 索引写**（见 §8 同步）：embed 每 chunk → `entry_vec`；AI-visible 文本 → `entry_fts`；热过滤字段（entry_type/visibility/source_kind）denormalize 进 `vec0` metadata 列。

**Stage 3 查询**：
1. **结构化预过滤**（SQL）：按 entry_type / tag(M2M) / relation(递归 CTE) / lifecycle / visibility / 时态(progression) 解析候选 entry_id。
2. **dense + BM25**：vec0 KNN(top-20) + FTS5 `bm25()`(top-20) over 同候选集。
3. **RRF 融合**（k=60，权重按检索意图可调）：`score(d)=Σ 1/(60+rank_i(d))`。
4. **Rerank**（§5）：cross-encoder rescore → top-5。
5. **parent-doc 返回**：chunk 命中 → 经行内 `chapter_id` 返回父章（返回父非片段），可选扩展邻居句窗。

---

## 5. Embedding / Rerank（云端 API + 可配置 endpoint）

> 详见 `rerank-embedding-commandbar-research.md`。

### 5.1 决策：云端 API，不本地部署

**不打包本地模型**（不上 node-llama-cpp/transformers.js/onnxruntime-node）。embedding/rerank 走**云端 API**。用户可用其他软件（TEI / Ollama / 自建服务）本地部署后，**把 endpoint baseUrl 指向 localhost IP 接入**——与 LLM provider 同一套机制（见 §6）。

含义：省掉模型量化/GGUF/ONNX 打包、本地推理线程、冷启动；索引/查询经异步批量云调用。**索引仍须移出 UI 线程 + 进度 UI**（弱机/限速下首索引分钟级）。

### 5.2 Rerank 选择空间（不替你选；CMTEB-R zh，vendor 自报同 retriever）

| 模型 | 参数 | zh | ctx | 备注 |
|---|---|---|---|---|
| gte-multilingual-reranker-base | 0.3B | **74.08** | — | zh 最强小模型；zh 专精 |
| bge-reranker-v2-m3 | 0.6B | 72.16 | 8192 | 务实默认；采用最广 |
| Qwen3-Reranker-0.6B | 0.6B | 71.31 | **32K** | 多语最强@0.6B，长文不截断 |
| Qwen3-Reranker-4B/8B | 4B/8B | 75.94/77.45 | 32K | 质量天花板（RAM 充裕） |

- **判定**：**专用 cross-encoder 默认第二阶段；LLM judge 仅在 top-k 幸存者上可选第三阶段**。Wizard AI 实测：LLM judge 幻觉+不稳+慢 → 蒸馏成 cross-encoder 后 **8× 低延迟**。**但叙事推理类**（连续性/OOC/情绪）cross-encoder 做不了 → 归 LLM（你既有 client）。
- **RAG-paradox**：rerank 省 LLM context（50→5 chunk），**净延迟反降**——永远 rerank。
- 云端 rerank API 候选：Cohere Rerank 3.5 / Jina / Voyage / ZeroEntropy（~100-150ms）；或本地部署 TEI/Jina endpoint 经 localhost。

### 5.3 Embedding 选择空间

| 模型 | 参数 | dim | ctx | 备注 |
|---|---|---|---|---|
| bge-m3 | 568M | 1024 | 8192 | dense+sparse+ColBERT（但云端 API 须支持 sparse/ColBERT 端点；多数只给 dense） |
| Qwen3-Embedding-0.6B | 0.6B | 1024(MRL) | 32K | 多语强于 bge-m3@同参数；MRL 可截 dim |
| bge-large-zh-v1.5 | 0.3B | 1024 | 512 | zh 专精小模型 |
| Qwen3-Embedding-4B/8B | 4B/8B | 2560/4096 | 32K | 质量天花板 |

- V1 用 **dense + FTS5(trigram BM25) + RRF** 已是强混合。sparse/ColBERT 列为 power-user（须云端 API 支持 + 自处理）。
- schema 每行存 `model`+`dim` → 选型可撤销（换模型 = 重 embed）。
- 云端 embed API：OpenAI `/v1/embeddings` 兼容（多家）/ 智谱 / 阿里 DashScope / Cohere / 本地 TEI。MRL 截 dim 省 storage。

### 5.4 ⚠ 必做：中文虚构 prose eval 集

**最大证据缺口**：所有 CMTEB 分数是通用事实 QA，叙事散文（实体密集/对话/情绪/隐含）是不同分布。**别让 benchmark 替你选模型**——用真实章节分块 + 作者查询（如「某人物上次哭」）建小 eval 集，对 shortlist 重测。

### 5.5 离线降级（graceful degradation，非「离线模式」）

**主次先厘清**：云端 API 下，**离线首先 = 无 LLM = 无生成/审核**（Writer/Reviewer 全停）。检索降级是次要。

- **离线仍可用（纯本地）**：结构化 SQL（entry_type/tag/relation/lifecycle）+ FTS5(trigram BM25) + 所有确定性计算 + L1 纯代码审核 + 命令栏 NL 查询（走 FTS5+结构化，无向量）。
- **离线失效**：向量语义召回（query 须 embed）+ cross-encoder rerank + LLM 生成/审核。

**难度：低，基本免费**——只要检索管线本就把 vector/rerank 设计为**可选阶段**（它们本就依赖云端 endpoint）。降级 = 「端点不可用就跳过该阶段，用剩下的」。这是抗端点故障的好架构，不是额外特性：
- 查询侧：embed 不可用 → 跳向量，FTS5+结构化+RRF；rerank 不可用 → 跳 rerank，用 RRF-of-FTS5。几个 conditional。
- 索引侧：离线时 embed 推迟（chunks 标 `pending_embed`），FTS5 立即索引，上线后补 embed + rerank。需 pending 队列（中等复杂度）。
- 检测：endpoint 健康探针（小 embed/rerank 调用 fallback）或连通性标志。

**效果差多少**（估算，须 fiction eval 实测）：
- 关键词/实体明确查询（「德克萨斯」「银色打火机」）：FTS5+结构化 **~80-90% 好**。
- 语义/释义查询（「主角何时示弱」未必命中「哭/崩溃」）：掉到 **~40-60%**（向量召回强项丢失）。
- 「某人物上次哭」= 结构化预过滤（entity mentions 时序）+ FTS5(哭) + 时序，**无 rerank 也相当可用**。

**结论：值得，但换框架**——(a) 检索管线可选阶段 + 优雅降级（免费）；(b) **app 全支持 localhost endpoint（LLM+embed+rerank 三者，§6）**→ 用户要真离线就自部署接 localhost；(c) **不为离线单建分支**。→ 有网云端 / 无网降级 / 用户自部署全离线，三种自然覆盖。

---

## 6. 多模型预设与按 agent 路由（model routing）

### 6.1 既有系统（源码核实，已很完整）

- `ModelConfig.keys: ApiKeyEntry[]` = **多 profile**，每个 = `{ id, name, protocol: 'openai-compatible'|'anthropic-compatible', baseUrl, apiKey, models: [{id, alias, capability, enabled}] }`。`baseUrl` **已支持 localhost**（本地部署 = 改 baseUrl）。
- `modelRef = { keyId, modelId }` = 定位某 profile 下某模型。
- **agent session 已有 `modelRef`**：`createAgentSession({ agentName, projectPath, mode, modelRef })` + `setAgentSessionModel` + `pendingModelRef`（运行中切换，idle 生效）。→ **每个 agent 已能单独指定模型**。
- models 带 `capability` 标签。
- `model-protocols`：`ResolvedModel{baseUrl, apiKey, modelId}` + `normalizeBaseUrl`（归一 `/v1`）+ OpenAI/Anthropic 双格式 + `createProvider()` + `generate` + `listModels` + image。**无 embed/rerank 端点**。

### 6.2 扩展（增强，不另建）

**(a) embedding/rerank 端点作为可分配「模型」**：扩展 `model-protocols` 加 `embed(input[], model) → number[][]` + `rerank(query, docs[], model) → score[]`。复用 `ApiKeyEntry{baseUrl, apiKey}` + `normalizeBaseUrl`。endpoint 形态：
- 云端：OpenAI 兼容 `/v1/embeddings`；rerank 用 Cohere/Jina/Voyage/ZeroEntropy 风格 endpoint。
- 本地：用户 baseUrl 指 `http://localhost:PORT`（TEI / Ollama-with-rerank / 自建）。**与 LLM provider 同一套 baseUrl 配置**。
- profile 的 `capability` 枚举扩 `embedding` / `rerank`（除现有 LLM generate）。

**(b) 「角色→模型」预设路由**（新增配置层，复用既有 modelRef）：

```
RoleRouting = {
  writer:       modelRef,   // 强模型（正文创作）
  reviewer_l1:  modelRef?,  // L1 纯代码（无 LLM）—— 不占
  reviewer_l2:  modelRef,   // 便宜模型（语义裁判）
  reader_audit: modelRef,   // 便宜模型（per-scene 读者 pass）
  director:     modelRef,   // 强推理（操控指令/情绪目标生成）
  embedding:    endpointRef,// 向量
  rerank:       endpointRef,// 重排
}
Preset = { id, name, routing: RoleRouting }   // 多套命名预设（"经济"/"质量"/"全本地"）
```

- **持久化 + 多套预设**：用户存多套（如 cloud-cheap / cloud-quality / all-localhost），一键切换。
- **per-agent 默认 + per-session 覆盖**：预设给各 agent 默认 modelRef；既有 per-session `modelRef`/`setAgentSessionModel` 仍可临时覆盖（保留现行为）。
- **逐环节投入**（ADR-12 / AGENT-001）：确定性环节（L1 纯代码、检索、rerank 算术）不调 LLM；语义环节按角色路由到合适价位模型。

### 6.3 UI 集成（既有 `features/model-settings/`）

- `ModelSettingsPage` + `ProfileList` + `ProfileEditor`：扩 profile 的 `capability`（加 embedding/rerank），让一个 profile 既可是 LLM 也可是 embed/rerank endpoint（或独立 endpoint profile）。
- **新增「预设/角色路由」编辑区**（新 tab 或新页面）：每角色一个 modelRef 选择器（复用 `NovelModelSelector` 的 `listNovelTextModelRefs` 模式，扩为按 capability 过滤）；多套预设 CRUD。
- `NovelModelSelector` 泛化为 per-role 选择器的参考实现。

---

## 7. 双用查询 API（命令栏 + AI）

> 详见 `rerank-embedding-commandbar-research.md` §3。

**同一检索管线，两个前端**：

- **给人（命令栏）**：扩 `features/command-palette/CommandPalette.tsx` + `commandRegistry.ts` 加 **`@`-触发 NL-query**（详见 §7.4）；结果落 `features/search-panel/SearchPanel.tsx` + 引用跳转。
- **给 AI（function-call）**：Writer 写作时、Reviewer 审稿时经 agent 工具层调查询工具（`query_world_setting` / `query_character_context` / `query_raw_text` / 新增 `query_story_nl`）。经 `features/agent-panel/AgentPanel.tsx` 驱动。

### 7.1 5 阶 NL 查询管线

```
NL 问 (e.g. @"某人物上次哭是什么时候？")
  → 1. intent 解析(LLM 或规则) → 结构化 facets: entity=X · event=crying · temporal=last · scope=manuscript
  → 2. 结构化预过滤(SQL): alias/name 解析 entity→entry_id; entry_type/tag/relation/lifecycle; mention 时序
  → 3. 候选检索(时序序 mention 集): FTS5(trigram) + vec0 KNN + RRF(k=60)
  → 4. rerank(cross-encoder) → top-5 段
  → 5. LLM 答 + 引用 + 跳转源文 (PlotLens 模式: "Source: 第7章 p.89")
```

**「某人物上次哭」** = 时序-实体-事件查询。最便宜正确实现 = 复用 `mention` 表（按 chapter/scene 排序 = 该角色出场时序）+ rerank 事件词（哭）。**无需新 schema**。

### 7.2 商业先例（调研）

- 用户记得的 = **NovelCrafter**（Chat + @-mention + name/alias 关键键检测 + Mentions Tracker）+ **Sudowrite Chat**（"knows your manuscript"）。**但两者都不是向量 RAG**——是关键词注入 + 长上下文 LLM。
- 真正做语义 RAG 的 2026 新一波：**PlotLens**（实体抽取 + page 级 provenance + 跳转 + 矛盾检测，最干净「抽取→卡→引用→跳转」）/ **Fabely**（"Search with AI" 召回 agent）/ **lore-weave**（AGPL RAG 词典）/ **Inxtone**（⚠ **同栈：better-sqlite3+FTS5+React+Zustand**，Story Bible Q&A 模式，但用长上下文 stuffing 非向量 RAG）。
- **🔑 差异化**：调研无一工具公开 cross-encoder rerank 阶段。Closure 管线（结构化预过滤+FTS5+向量+RRF+rerank+引用）**处于/高于已记录前沿**。

### 7.3 缺口感知（push/pull 难点）

LLM「不知道自己不知道」→ 纯 pull 会漏。解法：纯代码给缺口信号（「场景涉及地点 X 但温层无细节」「角色 Y 反应但缺 knows_at_time_t」）→ LLM 据此触发拉取（呼应 epics 10.12）。命令栏 NL 查询是**人主动拉**的补集。

### 7.4 命令栏 UX：`@` + 色分候选弹窗 + Tab 补全

模式 = Notion/Linear/Discord 的 @-mention / slash-command，但命令**短英文 + 按检索类型分色 + 每条带作用与格式提示**，且**弹窗纯辅助、直接手打照认**。

**命令词汇（7 条，精简；颜色 = 检索类型语义）：**

| 命令 | 色 | 格式 | 作用 |
|---|---|---|---|
| `ask` | 🟢 | `<问题>` | 自然语言提问（万能·全套检索+rerank+引用答案）。主力 |
| `who` | 🔵 | `<角色>` | 查角色档案 + 当前状态（欲望/情绪/认知） |
| `where` | 🔵 | `<地点>` | 查地点 + 氛围 + 意义 |
| `what` | 🔵 | `<概念/物品/势力>` | 查任意条目（原创概念/物品/势力/规则） |
| `find` | 🟡 | `<原文片段>` | 正文全文检索（FTS5 精确/分词） |
| `clue` | 🟣 | `[筛选]` | 未回收伏笔 / 待埋线索清单 |
| `use` | ⬜ | `<条目>` | 拉进当前上下文（给 Writer/Reviewer，AI 侧） |

色义：🟢 NL 语义 / 🔵 结构化条目 / 🟡 正文文本 / 🟣 叙事状态 / ⬜ 注入。who/where/what 用疑问词一眼懂；`ask` 兜底，其余是「知道要什么」的快捷结构化路径。

**候选弹窗（`@` 触发，输入框上方浮出，边打边过滤）：**

```
@▎
╭─ @ 命令 ──────────────────────────────────────────╮
│ 🟢 ask   <问题>          自然语言提问（推荐·全套检索）│
│ 🔵 who   <角色>           查角色档案 + 当前状态       │
│ 🔵 where <地点>           查地点 + 氛围 + 意义        │
│ 🔵 what  <概念/物品/势力> 查任意条目                 │
│ 🟡 find  <原文片段>       正文全文检索（精确/分词）   │
│ 🟣 clue  [筛选]           未回收伏笔 / 待埋线索       │
│ ⬜ use   <条目>           拉进当前上下文（写作/审稿） │
╰── Tab 补全 · ↑↓ 选择 · Enter 执行 · Esc 关闭 ──────╯
```

**行为：**
- **Tab 补全**：补到「最长无歧义前缀」；唯一则补全 + 尾空格跳参数。`as`+Tab→`ask `（唯一）；`wh`+Tab→选中 `who` 高亮，再 Tab/↑↓ 循环 who/where/what，Enter 确认。
- **可不候选、直接手打**：弹窗纯辅助。直接敲 `@ask 德克萨斯上次哭是什么时候？` 回车 → 解析器照认（**解析器是唯一真相，弹窗只提速**）。无 `@` 纯 NL → 默认按 `ask`。
- **↑↓ 导航 · Enter 执行 · Esc 关闭**。
- **实体名补全（二级）**：吃实体参数的命令（`@who `/`@what `/`@use `）后输入触发实体名补全（复用 `alias` 表，NovelCrafter 式别名匹配：`@who 德`→德克萨斯/德狗子…）。
- **编辑器内同款**：`TiptapEditor` inline `@`（Tiptap `suggestion`/`mention` 扩展）→ 写作中直接查/拉。
- 实现：复用 `commandRegistry.ts`（命令源）+ 新增 **@-popup 组件**（combobox：过滤 + 键盘导航 + 色块 + 格式提示）。成熟模式，不另造轮子。
- **命令集 V1 = 7 条；`commandRegistry` 可扩展**——后续按需加（如 `@rel`/`@when`/`@goto`/`@tag`）不改架构。

---

## 8. 文档 → 索引同步

source of truth 是**文件**（`project.yaml`），故 FTS5 经典「SQLite 源表 trigger 同步」不直接适用 YAML→index 跳，但适用 index 内部 `entry→entry_fts` 跳。

**模式（on-save reconcile + index 内 triggers）**：
1. **on-save**（YAML 写）：parse → 对比上次索引版本算 **content-hash diff**（per-entry/per-field）。
2. **增量 reindex** 只 dirty 条目：upsert `entry/field_value/relation/entry_tag`；只对变更的 AI-visible 文本 re-embed → upsert `entry_vec`；DB trigger 刷新 `entry_fts`。**避免每次 save 全量 re-embed**（embed 是最贵步骤，尤其云端 API）。
3. **`entry`→`entry_fts`**：FTS5 external-content triggers（AFTER INSERT/UPDATE/DELETE；bulk 导入后 `VALUES('rebuild')`；定期 `VALUES('optimize')`）。**zh-CN tokenizer：`trigram`**（语言无关、BM25 好、索引大 2-3× 可接受；dogfood 验证）。
4. **`entry`→`entry_vec`**：不能 trigger 驱动（vec0 需 embed 调用）→ indexer 模块 owning，每行存 `model`+`dim`（换模型不静默损坏）。
5. **FTS5↔vec0 一致性**：同 `rowid`/`entry_id`/`chunk_id`，indexer 在**一个 SQLite 事务（WAL）**写两者 → 崩溃不会 FTS5/vec0 中途分叉。
6. **移出 UI 线程 + 进度 UI**：embed/rerank 云调用异步批量；弱机/限速首索引分钟级 → Electron utilityProcess/worker + 进度展示。

扩展点：`fieldSyncBridge.ts`（现做 creative-field 同步）→ 加「文档变 → 索引同步」。

---

## 9. 既有管理页面接入与增强（不另建 UI）

| 既有页面 | 增强 |
|---|---|
| `features/assets/AssetsPanel.tsx` | asset_cards → typed entries；加自定义 entry_type/字段编辑、tag facet、relation 编辑、AI-visible 开关 |
| `features/memory/MemoryPanel.tsx` | flat story-memory → 结构化检索索引视图（mention 时间轴、按 lifecycle/tag 过滤） |
| `features/overview/OverviewPage.tsx` | 世界/角色/情节卡片 → entry 视图 + 关系图/地图链接 |
| `features/command-palette/CommandPalette.tsx` + `commandRegistry.ts` | 加 NL-query 模式（`@` 触发）→ 检索管线 → 结果 |
| `features/search-panel/SearchPanel.tsx` | 检索结果面 + 引用跳转 + 重排可視化 |
| `features/agent-panel/AgentPanel.tsx` | Writer/Reviewer 调查询工具的展示（工具卡已有 `AgentToolCard`） |
| `features/model-settings/ModelSettingsPage.tsx` + `ProfileEditor.tsx` | profile 加 embed/rerank capability；新增「预设/角色路由」编辑区（§6.3） |
| `features/timeline/TimelinePanel.tsx` | mention 时序 / 伏笔甘特叠加 |
| `features/novel-workbench/NovelModelSelector.tsx` | per-role 选择器参考实现 |

---

## 10. 必做项（研究标的硬约束）

1. **中文虚构 prose eval 集**（§5.4）——最大证据缺口；别让 benchmark 替你选模型。
2. **sqlite-vec 打包 spike**（§4.1）——早期验 win/mac/linux 打包 + asar-unpack + loader；pin `@photostructure/sqlite-vec@^1.1.1`。
3. **索引移出 UI 线程 + 进度 UI + 云 API 批处理/限流/成本**（§5/§8）——弱机首索引分钟级；rerank/embed 云调用须批 + 缓存 + 成本上限（复用 ADR-12 网关 ledger）。
4. **reranker 量化**（若走本地 TEI）：Q6_K 是下限，IQ3/IQ4 损害排序（云端 API 不涉此）。

---

## 11. 开放决议与默认值（可审改）

> **已定**（见各节）：增强边界 = 方案 A·file 为源（§3.4）/ 离线 = 优雅降级 + localhost 自部署（§5.5）/ 命令栏 = `@`+补全弹窗+方向键（§7.4）/ 预设粒度 = per-role（下表 ✅）。下表为剩余默认值。

| 项 | 推荐默认 | 备注 |
|---|---|---|
| 自定义类型机制 | assetCardType 加 `custom` + entry_type registry | 原创概念一等公民 |
| 时态 | 先单轴 `effective_chapter` progression | 认知 at-time-t 真需要再上双时态边 |
| 中文 FTS5 tokenizer | `trigram` | dogfood 验证；备选 unicode61+jieba |
| rerank 默认 | cross-encoder（云端 API）+ LLM judge on survivors | 叙事推理归 LLM |
| embedding 默认 | dense + FTS5 + RRF（云端 API） | sparse/ColBERT 列 power-user |
| 预设路由粒度 | ✅ per-role（writer/reviewer_l2/reader_audit/director/embedding/rerank） | 已确认够用；per-session 覆盖保留 |
| 向量规模预期 | ≤50k/百万字 | 超 100k 才需 ANN（ unlikely） |

---

## 12. 迁移 / Rollout（从现状出发）

现状：flat `StoryMemoryEntry`（预留 embedding 字段未用）+ FTS5-capable better-sqlite3（无 FTS5 索引/向量/分块）+ `project_assets` flat 表 + 既有 asset/memory/model-settings 面。

1. **sqlite-vec 集成 spike**（loader + asar-unpack + 打包验证）。
2. **model-protocols 扩 embed/rerank** + profile capability 扩 + **预设/角色路由**配置 + UI。
3. **closure-* 派生索引表**（`initSchema` 加表）+ `entry_fts`(trigram) + `entry_vec`(vec0) + `chunk`。
4. **fieldSyncBridge 扩** on-save 增量 reindex（content-hash diff）。
5. **查询管线**（结构化预过滤 + FTS5 + vec0 + RRF + rerank + parent-doc）+ agent 工具（`query_story_nl` 等）。
6. **命令栏 NL 模式**（CommandPalette + SearchPanel）。
7. **管理面增强**（AssetsPanel/MemoryPanel/ModelSettings 等）。
8. **fiction eval 集** + dogfood（实写验证检索质量）。

每步可独立验证；步骤 1-2 不依赖 KB 表，可先行。

---

## 13. Flags / 已知风险

- **sqlite-vec-in-Electron 成熟度集中在一个维护者**（PhotoStructure，fork 活跃：v1.2.0, 2026-07-07）。Mitigation：pin fork + 早期 spike + BLOB+cosine 兜底。
- **npm 版本待核实**：GitHub tag v1.2.0 vs npm registry 仍显 1.1.1（缓存差）→ 装前 `npm view @photostructure/sqlite-vec version` 确认实际发布版本再 pin。
- **sqlite-vec 暴力 KNN**（upstream ANN 已发 alpha 但 fork 未合并 + Closure 5k–50k 规模用不上；>100k 向量才需 ANN）——百万字不会到；多小说跨搜才需重估。
- ⚠ **license 红线 sqliteai/sqlite-vector**（Elastic License，污染 AGPL）——禁用，无论量化多先进。
- **vec0 metadata 无 `IN`/`LIKE`** → 复杂过滤先 SQL。
- **无中文虚构 prose benchmark** → 必建 eval 集。
- **云端 API 限流/成本/延迟** → 批 + 缓存 + ledger + 成本上限；离线时降级（无 embed = 无向量召回，仅 FTS5+结构化）。
- **云端 rerank API 无统一标准**（Cohere/Jina/Voyage 各异）→ model-protocols 须适配多格式或先支持一种 + 可配置。
- **EAV 查询性能** → 热字段提升索引列 / hot_snapshot。
- **`json_each()` 查询反模式** → 查询路径维护 M2M。
- **逐字段 token 预算未验证** → Story 8.4 三条预算线 + 降级梯（activation 已否决，见 §3.2 注记）。

---

## 14. 研究索引（同目录）

- `kb-structure-design-research.md` — 10 工具 KB 结构调研 + 7 机制 + 增强版 schema + SQLite 图存储先例。
- `hybrid-retrieval-sqlite-vec-research.md` — sqlite-vec 选型 + Electron 集成 + RRF 混合 JOIN + 替代方案对比 + 文档→索引同步。
- `rerank-embedding-commandbar-research.md` — rerank/embedding 选择空间 + 本地运行 + cheap-LLM vs cross-encoder + 命令栏商业先例 + 5 阶 NL 管线。

关键外部来源：Alex Garcia（sqlite-vec RRF）、Simon Willison（SQLite tags benchmark / hybrid search）、PhotoStructure（sqlite-vec fork + node-vector-bench）、NovelCrafter/Sudowrite/PlotLens/Fabely/Inxtone（商业先例）、Qwen3-Embedding/Reranker 博客与 model cards、Wizard AI（cross-encoder vs LLM judge 蒸馏）。
