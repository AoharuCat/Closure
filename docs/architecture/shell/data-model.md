# 数据模型 — per-project 文件、机器级 SQLite 与模型/偏好配置（Closure 0.5.0+）

> Closure `@closure/desktop-shell` 持久化数据结构总览。源码：`main/db/index.ts`、`main/db/projectDatabase.ts`、`main/db/projectScopedTables.ts`、`main/db/projectRepository.ts`、`main/runtime/piDurable/hostSchema.ts`、`main/sync/localProjectRepository.ts`、`main/ipc/modelProviderIpc.ts`。配合 [storage-lifecycle-bundle-contract.md](storage-lifecycle-bundle-contract.md)、[db-repository.md](db-repository.md) 与 [fs-layer.md](fs-layer.md) 阅读。
>
> **状态说明**：本文件核心创作字段、章节 `stale` 持久化、`relationship_graph` 原生命令回流、`promise_registry` 双字段兼容与检查点复水等 0.5.0 契约均已于 **2026-11-24 全量落地**，遇任何历史实现缺口须以本现行契约为准。

---

## 1. 数据边界总览

```text
本地项目目录（per-project，创作唯一真源）            机器级用户数据目录（profile / userData，注册 + 派生 + 配置）
<project>/                                           <closure-home>/ （兼容历史 ~/.orison/ 目录布局）
├─ project.yaml              结构化创作真源            ├─ data/projects.db             SQLite 注册库 + closure-* 派生索引 + sqlite-vec
├─ chapters/*.md             章节正文                  ├─ model/keys/*.yaml            模型提供商配置（StrictSecretVault 加密凭据）
├─ settings/*.md             设定文档与文风            ├─ model/task-models.yaml       任务档模型指派 sidecar
├─ settings/writing-rules.json 文风规则 JSON           ├─ model/task-model-presets/    任务档预设 sidecar
├─ maps/atlas.json           世界图册与微空间          ├─ craft-kb/                    用户自定义手艺指南（覆盖内置 10 语种子）
├─ research/ & materials/    考据与参考资料            ├─ user/preferences.yaml        用户偏好（含 10 语 locale / 双轨 / 材质等）
├─ memory/story-memory.yaml  长期记忆索引              ├─ logs/                        Pino 轮转日志
├─ temp/images/generation/   待确认生成图              └─ skills/ + skills.json        全局技能包配置
├─ assets/images/            已确认图资产
└─ .closure/（及历史 .orison/，git 忽略）
   ├─ project.sqlite             单项目统一派生 SQLite（projectDatabase.ts Schema v2：17 张表，含 W3A 7 张账本/时态/POV/伏笔/复盘/故事图谱表）
   ├─ runtime/pi-durable.sqlite  Pi Durable 1.6.0 单轨耐久事实库（v18，含 closure_pi_gateway_* 与 closure_pi_chapter_checkpoints）
   ├─ chapter-archive/           章研究档案与提示快照
   ├─ sessions/ / history/       会话索引与本地覆盖快照
```

- **唯一真源（Source of Truth）**：per-project 磁盘文件（`project.yaml`、`chapters/*.md`、`settings/*`、`maps/atlas.json`、`research/`、`materials/`、`memory/`）；机器级 `projects.db` 为现行注册表与既有派生索引，单项目 `.closure/project.sqlite`（Schema v2，17 张表）与 `DerivedIndexBus` + `SharedEmbeddingCache` 已于 W3B 在协创内核（`cocreationKernelIpc.ts` / `cocreationKernelService.ts`）生产挂载并已于 W4 接入前端 UI（其余旧索引写面分阶段迁移）；per-project `pi-durable.sqlite`（v18，W2 已全量生效）为唯一原生执行/网关收据/检查点耐久事实库（旧 `runs.sqlite` 已于 W2A 彻底退役）。
- **老用户兼容护栏**：项目工作区元数据目录与机器级目录解析尊重历史 `orison` 兼容路径/环境变量（见 [../i18n/multilingual-contract.md](../i18n/multilingual-contract.md) 兼容键清单），但所有新增文档、表与契约一律使用 Closure 命名。
- **受管配置文件 `project.yaml`**：
  - 纯读 `loadProject()` **零副作用**（禁静默改名/隔离）；
  - 任何读-改-写**必全程包在 `withProjectLock(projectDir, ...)` 内**（锁内读 + 递增 `meta.version` & `updated_at` + 锁内写）；
  - 通用 `write_file` / `rename` / `delete` 拒绝操作 `project.yaml`。

---

## 2. `project.yaml` 核心创作字段与 0.5.0 兼容契约

| 字段域 | 作用与关键结构 | 0.5.0 现行契约要点（已落地） |
|---|---|---|
| `meta` & `creative_brief` & `genre_tags` | 项目标识、版本号、创作简报、题材标签与分级分布配置（`bookDistributionProfile`） | 全龄/R18 双轨由主进程据此经 `EffectiveRatingTrack` 单源裁决（Fail-Closed）；`creative_brief_update` 支持 `genre_tags` |
| `outline_v2` / `episode_outlines` | 卷纲与分集大纲 | `inspect_plot(episodes)` 完整只读返回 |
| `scene_graph` | 分场图与 `narrativeTime` | `scene_graph_update` 支持按 `episodeId` 更新；**严禁**写章链构造瞬态 `auto-ep-scene-*` 伪场绕过 `PreWriteReadinessValve` |
| `asset_cards[]` & `card-schema.yaml` | 角色/地点/道具/势力等设定卡 | 索引层以 `assetCardRepresentation.ts` 单源规范 JSON + UTF-16 span 表示；作者档案仅限合格作者态 |
| `relationship_graph` | 人物关系图节点与有向边 | 三段贯通：写前 `loadChainProjectInput` 读取 → `compileSettingContext` + `character_graph_edges` 投影 → 写后 E1 经 `relationship_graph_apply` 原生命令回流至 `project.yaml`（破除 `fieldSyncIpc` 硬拦） |
| `promise_registry` | 伏笔与承诺台账（替代历史 `foreshadow_registry`） | **双字段兼容**：统一合并消费 `beats`（工具/E4 写面）与 `arrangements` + `occurrences`（UI 伏笔台写面），按 `(promiseId, episodeId/sceneRef)` 去重保留计划态语义，E4 兑现时同步回写 `occurrences`；读侧仍保留旧 `foreshadow_registry` 迁移逻辑 |
| `growth_curve` / `pacing_curve` / `emotion_curve` | 成长弧、节奏与情绪曲线 | 单源 `prepareChapterChainSession` 统一注入 `growth_curve`（消除 `write_chapter` 与 `closureChainIpc` 漂移） |
| `novel.chapters[]` | 已发布章节索引（`id` / `title` / `status` / `word_count` / `distributionMode` / `sections[].content_file` → `chapters/*.md`） | 支持 10 语 `# H1` 标题自动派生与回写；章节级 `stale` 过期状态须持久化（见 §4） |
| `novel.story_decisions[]` | 创作决策 ADR（`open`/`decided`/`superseded`/`dropped`） | 定稿自动登记，规划环消费 `open`；经 `inspect_plot(decisions)` 全量只读暴露 |
| `fieldMetadata` | 字段 `version`/`source`/`locked`/`dependsOn`/`stale` | 由结构化写入与锁内同步统一维护 |

---

## 3. 机器级 SQLite（`projects.db`）与单一向量引擎 `sqlite-vec`

### 3.1 注册表（4 表）与启动期大小写去重
| 表 | 主键 | 核心用途 |
|---|---|---|
| `projects` | `project_id`（5 位零填充，`'00000'` 保留给只读示范书沙盒） | `name`、`type`（`novel`\|`script`）、`local_fingerprint`（UNIQUE 路径去重）、`project_path`、`cover_image`、`last_opened_at`、`deleted_at`（软删） |
| `tasks` | `task_id` | `project_id`（FK）、`task_type`、`status`（`queued`\|`running`\|`completed`\|`failed`）、输出与错误 |
| `task_asset_refs` | `(task_id, asset_id)` | 任务-资产多对多关联（FK 级联） |
| `project_assets` | `(project_id, asset_id)` | 图片资产元数据与乐观 `version` |

- **启动事务去重 `reconcileLegacyCaseDuplicateProjects`（0.5.0 U3 落地）**：
  - 在 `db/index.ts` 启动初始化期于 `db.transaction(...).immediate()` 内幂等运行；
  - 针对 Windows 盘符大小写分裂的历史重复活跃行（如 `00001` = `c:\...` 与 `00002` = `C:\...`），按单源 `PROJECT_SCOPED_SQLITE_TABLES` 统计派生数据丰富度择优保留胜出行（同丰富度依次比 `last_opened_at`/`updated_at`、规范大写、`project_id`），同步归一 `local_fingerprint` 与 `project_path`，其余重复行改墓碑指纹并置 `deleted_at` 软删（保 FK 完整）；
  - **严格幂等且永不触碰 `'00000'` 示范书沙盒**。

### 3.2 `closure-*` 派生索引与 `sqlite-vec` 单一向量引擎（零 LanceDB）
- **全仓向量引擎统一红线**：全部语义检索与多向量存储统一收敛至 **`sqlite-vec`**（`@photostructure/sqlite-vec`，实现在 `db/sqliteVecVectorStore.ts` + `sqliteVecLoader.ts`，经 `VectorStore` 抽象接入 `vectorIntegration.ts`）；**严禁引入或回流 `@lancedb` / `apache-arrow`**（见 [storage-lifecycle-bundle-contract.md](storage-lifecycle-bundle-contract.md) §3）。
- **核心派生表族**（全部可 drop 重建，新增项目归属表必须同步登记 `PROJECT_SCOPED_SQLITE_TABLES`）：
  - `closure_entry`（含物理 `rating_scope` 列支持全龄/R18 块级隔离）+ `entry_fts`（FTS5 trigram）+ `entry_vec`（`vec0`）；
  - `closure_craft_entry` + `craft_fts` + `craft_vec`（全局无 `project_id`，种子源自 10 语内置 `process.resourcesPath/craft-kb/<locale>/` 与用户目录覆盖）；
  - `closure_world_subject` / `closure_world_slice` / `closure_world_patch` / `closure_world_checkpoint` / `closure_chapter_summary`；
  - `closure_mention` / `closure_mention_signals`；
  - `closure_world_sim_*`（世界模拟 V2 暗流、时钟与推演态）；
  - `closure_llm_log`（全调用面计量台账）。
- **向量臂降级单源判定**：`isVectorArmDegraded`（shared-contracts 纯谓词）为唯一真源；`embeddingIndexReconcile.ts` 启动对账 + `runWithEmbeddingSweepGate` 互斥闸 + `hash + model` 双比 skip 谓词；未加载 `sqlite-vec` 或未配模型时安全降级为 FTS-only 并保持 UI 可观测。

---

## 4. Per-Project 耐久检查点与章节 `stale` 持久化状态

### 4.1 `closure_pi_chapter_checkpoints` 与 `closure_pi_gateway_*`（`pi-durable.sqlite` v18）
- 归属 per-project 原生耐久库（当前 `CLOSURE_PI_HOST_SCHEMA_VERSION = 18`，见 `runtime/piDurable/hostSchema.ts` 与 `gatewaySchema.ts`），与 `closure_pi_chapter_current` 成对存储每条写章链的不可变检查点版本，并在 W2A 新增 6 张 `closure_pi_gateway_*` 单轨网关收据/锁/outbox 表（淘汰旧独立 `runs.sqlite`）：
  - 核心列：`(project_path, parent_session_id, run_id, revision)`、`snapshot_hash`、`snapshot_json`（含 `status`、`currentNodeId`、`completedNodes`、`pendingNodes`、`artifacts`、`review`、`escalatePause`）、`operation_json`、`binding_hash`、`actor`、`deadline_ms`、`created_at_ms`。
  - 消费面：支撑 `currentChapterReview` 只读暂停审阅投影、`interruptedChapterChains` 恢复枚举，以及 `agent:get-session` 附带进度字段直喂 `ChainRunCard` 冷重启复水。

### 4.2 章节 `stale` 持久化状态（0.5.0 已落地：2026-11-24）
- **问题背景**：此前编辑正文后仅在内存中触发提示或仅给摘要/出场账打局部标记，冷重启后右下角提示与 Leader 写前提醒易失忆。
- **现行数据模型契约**：
  - 任意落盘后修改路径（编辑器手改 `project:write-file`、`chapter_write`、`rewrite_passage`、`run_audit_rescue`）落盘成功后，必须把受影响章节/集的派生过期状态（`stale` 标记、触发来源、正文内容哈希/时间戳及待同步维度）**持久化落库**（`projects.db` 章节衍生状态表 / `sourceObserver` 衍生状态账，随 `PROJECT_SCOPED_SQLITE_TABLES` 管控）；
  - **跨重启可观测**：冷重启打开项目后，右下角「未同步章节」通知、写作页工具栏「同步本章设定与状态」按钮（对所有已修改章节常显不再隐藏）以及 Leader 写前/对话上下文提醒均从此持久化状态读取；
  - 仅当等价 `reExtractChapter` / `sync_chapter_state` 完整落账并核验正文哈希一致后，才清除对应 `stale` 标记。

---

## 5. 模型配置、安全凭据与用户偏好

- **模型提供商与凭据（`model/keys/*.yaml`）**：
  - 全部 API Key、代理密码、OAuth Token 的持久化加解密**唯一经 `StrictSecretVault`**（`csv1:<base64>` 密文帧、Fail-Closed、零明文 DTO 回传，详 [security-vault-sandbox-contract.md](security-vault-sandbox-contract.md) §2）；
  - `keys` 字段二分类：**派生字段**（`alias`/`capability`）读时 `healDerivedModelFields` 自愈不覆写盘文件，**用户态字段**（`enabled`/指派）原样透传绝不重算复活。
- **任务档 sidecar（`model/task-models.yaml`）与预设（`model/task-model-presets/<name>.yaml`）**：
  - `ModelConfig.taskModels` 四处同步面（schema + read + write + redact/resolver）；
  - 思考策略两轴分离（registry 能力轴 vs sidecar 策略轴，`selfcheck ?? draft` 整 assignment 成对回退）；
  - `activePreset` 保持「load 面有 / save 面无」，预设读旁路主 sidecar 缓存，删活动预设须先确保主档可读。
  - **文本月度金额预算字段已废除**：不再在配置模型中保留或强校验文本月度金额硬上限（仅保留纯查看用本地用量统计）。
- **用户偏好（`user/preferences.yaml`）**：
  - 键集与缺省单源 `DEFAULT_USER_PREFERENCES`（含 0.5.0 10 语 `locale`、双轨增强生成开关、`windowMaterial`、`themePalette`、`interfaceScale`、`contextCompaction.redlinePercent` 等）；
  - 坚持「加键零迁移」与三层钳制（读盘归一 + 写盘钳制 + UI slice 水合钳制）。

---

## 6. 验证命令

```bash
pnpm rebuild:native          # better-sqlite3 / @photostructure/sqlite-vec 针对 Electron 重建
pnpm --filter @closure/desktop-shell typecheck
```
