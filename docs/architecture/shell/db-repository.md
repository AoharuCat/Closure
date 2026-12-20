# db 层 — SQLite 注册库、派生索引与 `sqlite-vec` 单一向量引擎（Closure 0.5.0+）

> Closure `@closure/desktop-shell` 持久化与派生索引契约。源码：`apps/desktop/client/shell/main/db/`。须与 [storage-lifecycle-bundle-contract.md](storage-lifecycle-bundle-contract.md)（工厂/清库/关闭序/零 LanceDB 红线）及 [data-model.md](data-model.md) 同读。
>
> **状态说明**：本文件章节 `stale` 持久化、`relationship_graph` 原生命令回流与 `promise_registry` 双字段兼容等 0.5.0 契约均已于 **2026-11-24 全量落地**，遇任何历史实现缺口须以本现行契约为准。

---

## 1. 引擎、统一工厂与原生依赖

- **统一打开工厂 `openManagedSqliteDatabase`（`no-bare-sqlite-database = 0` 硬锁）**（`main/db/index.ts`）：除 `main/db/index.ts` 单源外全仓严禁裸写 `new Database(...)`（AST 门禁归零硬锁 `0`），统一经 `openManagedSqliteDatabase` 打开并断言：
  - `PRAGMA journal_mode = WAL`
  - `PRAGMA busy_timeout = 5000`
  - `PRAGMA foreign_keys = ON`
- **单项目统一派生库与派生总线（W3 升级 Schema v2 · 17 表，W3B 已在协创内核生产挂载、W4 已接入前端 UI）**：每项目统一派生库 `<projectDir>/.closure/project.sqlite`（`main/db/projectDatabase.ts`，`PROJECT_SQLITE_SCHEMA_VERSION = 2`，`openProjectSqliteDatabase`）现承载 **17 张可重建派生表**（原 10 张底座表 + W3A 7 张账本/时态/POV/伏笔/复盘/故事图谱表，全部已登记进 `PROJECT_SCOPED_SQLITE_TABLES`），配套唯一 `DerivedIndexBus`（`main/db/derivedIndexBus.ts`）+ `SharedEmbeddingCache`（`main/db/sharedEmbeddingCache.ts`，Single-Flight + RAM LRU/SQLite + 双轨隔离）；W3B `cocreationKernelIpc.ts` / `cocreationKernelService.ts` 已在 `main/index.ts` 生产挂载 `projectDatabase` 与 `DerivedIndexBus`，前端已于 W4 经 `shared/api/cocreationKernel.ts` 与 `features/cocreation/**` 接入消费，其余既有 `projects.db` 业务索引写面分阶段迁入该单库总线。
- **单例与退出序**：注册库单例经 `getDb()` 懒加载，启动期在 `registerAllIpc()` 与 `createWindow()` 之前完成 `initSchema(db)` 与启动对账；退出时由 `MainShutdownCoordinator`（`will-quit`）停接纳 → 触发 `AbortSignal` → `disposeDerivedIndexBus()` → `closeAllDbs()` + `closeDb()`（关闭前 best-effort `PRAGMA wal_checkpoint(TRUNCATE)`）；**严禁在 `will-quit` 或 `closeAllDbs()`/`closeDb()` 之后懒开任何连接**。
- **per-project 耐久库例外**：`.closure/runtime/pi-durable.sqlite`（v18 单轨收编，旧独立 `runs.sqlite` 已退役）同样经 `openManagedSqliteDatabase` / 受控连接并执行 `BEGIN IMMEDIATE` + `WAL` + `synchronous=FULL` + `FK`（见 [pi-durable-runtime.md](pi-durable-runtime.md) 与 [durable-runtime.md](durable-runtime.md)）。
- **原生依赖与单一向量引擎红线**：
  - 全仓向量引擎**唯一收敛至 `sqlite-vec`**（`@photostructure/sqlite-vec` → `db/sqliteVecVectorStore.ts` + `db/sqliteVecLoader.ts` → `VectorStore` → `vectorIntegration.ts`）；**严禁引入或回流 `@lancedb` / `apache-arrow`**。
  - 原生模块分两类：① node-gyp（`better-sqlite3`、`@photostructure/sqlite-vec`）须 `pnpm rebuild:native`；② NAPI-RS（`@node-rs/jieba`）经 `asarUnpack` 打包，装载失败 graceful 降级不崩主链。

---

## 2. Schema 迁移、单源清库与启动期大小写去重

- **幂等迁移**：全部表与列写入 `initSchema(db)`（`CREATE TABLE IF NOT EXISTS` + `db.pragma('table_info(tbl)')` 内省条件 `ALTER TABLE ADD COLUMN`），多语句用 `db.transaction` 包裹；面向老库开启外键或改结构前须先自动备份与幂等孤儿清理。
- **项目派生表单源注册 `PROJECT_SCOPED_SQLITE_TABLES`**（`main/db/projectScopedTables.ts`，由 `main/db/projectRepository.ts` 重导出）：
  - 凡新增按 `project_id` 或 `material_ref` 归属项目的 SQLite 派生表（含 `projects.db` 与单项目 `<projectDir>/.closure/project.sqlite` 派生表），**必须同步登记进 `projectScopedTables.ts` 的 `PROJECT_SCOPED_SQLITE_TABLES`**；
  - 删除项目、退出 `'00000'` 示范书沙盒与启动期丰富度比较统一复用该单源清单，受 `sqlite_master` 完整性单测把关。
- **启动事务去重 `reconcileLegacyCaseDuplicateProjects`**（0.5.0 U3 落地，`main/db/projectRepository.ts`）：
  - 启动 `getDb()` 阶段在 `db.transaction(...).immediate()` 内执行；
  - 对 Windows 盘符大小写不一致产生的重复活跃行（`deleted_at IS NULL` 且 `project_id != '00000'`），按 `PROJECT_SCOPED_SQLITE_TABLES` 关联记录总数择优保留胜出行（同数比 `last_opened_at`/`updated_at`、规范盘符大写、较早 `project_id`）；
  - 统一以 `normalizeProjectRegistryPath(winner.local_fingerprint)` 同步 `winner.local_fingerprint` 与 `winner.project_path`；其余重复行及同路径冲突软删行改墓碑指纹 `__archived__:<id>:case_merged:<ts>:<seq>` 并置 `deleted_at`（不物理删除以守 FK）；
  - 严格幂等（二次启动零写入），**绝不触碰 `'00000'` 示范书沙盒**。

---

## 3. Repository 模式、SQL 惯式与校验边界

- 一表一文件导出同步纯函数（`projectRepository.ts`、`assetRepository.ts`、`taskRepository.ts` 等），保持同步以维持 `better-sqlite3` 事务语义；统一 `SELECT_COLS` 与 `rowToRecord` 集中转换器，新列全链路（CREATE / ALTER / INSERT / SELECT / rowToRecord + db round-trip 测试）同步透传。
- Upsert 走 `INSERT ... ON CONFLICT(...) DO UPDATE SET ..., version = version + 1, updated_at = datetime('now')`；枚举加 `CHECK` 约束；软删除用 `deleted_at` 列 + 墓碑指纹释放唯一约束。
- Zod 校验守在 IPC handler 边界，repository 信任类型化输入；区分注册库 5 位 `projectId`（如 `'00002'`）与 `project.yaml` 的 UUID `meta.id`——所有 `project-scoped` 索引与查询**必须用 5 位注册库 `projectId`**。

---

## 4. `closure-*` 派生索引、多向量 `vec0` 与双轨过滤纪律

> 全部 `closure-*` 表为 DERIVED 可重建；`project.yaml` / `.md` / `maps/atlas.json` 为磁盘唯一真源。

- **双轨隔离物理列 `rating_scope`**：`closure_entry` 与全局材料索引维护物理 `rating_scope` 列并执行结构化块级过滤；导入全局材料严禁硬编码 `'general'`，检索端严格服从主进程单源 `EffectiveRatingTrack`（Fail-Closed）。
- **`asset_cards` 规范 JSON 表示**：`db/assetCardRepresentation.ts` 单源定义规范卡 JSON 与 UTF-16 span；作者档案仅进入合格作者计划域，不泄漏进 reader/character 检索或 SDK 视图。
- **索引触发与串行化**：目录 watcher（递归 + 500ms debounce，无自写抑制，材料管线用 `.derived/` 路由闸 + hash-skip + 跳写闸防双事件）+ 打开期 backfill；`inflightReindexes: Map<projectPath, Promise>` 串行化防竞态；`entry_id` 跨项目命名空间 `${projectId}:${id}`；orphan 清扫谓词按生产 INSERT 实际值域（禁按 schema DEFAULT）。
- **`vec0` 三处 DDL 同步与查询纪律**：
  - `vec0` `CREATE VIRTUAL TABLE` 存在于三处（`initSchema`、`closureIndexer.ensureEntryVecDim`、`closureCraftIndexer.reindexAllCraft`），改结构必须三处逐列同步；
  - `vec0` DROP/重建必须同步 `UPDATE closure_entry SET content_hash = NULL WHERE model IS NOT NULL` 触发重嵌；清理用 `vector_id` 前缀 `LIKE ... ESCAPE '\'`；
  - `vec0` KNN 只允许单 `ORDER BY distance`，须用 `vec_rows AS MATERIALIZED (...)` 隔离外层分组/排序；TEXT metadata 列用 `''` 哨兵替代 `NULL`。
- **真实章标单源**：`db/chapterHeadings.ts` 统一提取章标（含 10 语 `# H1` 派生与回写），严禁 `index ± 1` 序号算术。
- **策展值防清与多步写事务**：可编辑策展字段入 `preserveCuratedProvenance` 白名单且预填落盘→登记零 `await`；跨多表业务动作收进 repository `db.transaction`（终事务内重读基行防并发覆写）。

---

## 5. 世界状态、出场账、关系图与伏笔回流（0.5.0 已落地：2026-11-24）

### 5.1 `closure_world_state` 事件溯源与二级缓存
- 3 表事件溯源：`closure_world_subject`（复合 PK `(project_id, id)`）、`closure_world_slice`、`closure_world_patch`（`source IN ('derived','amendment')`）；读序严格 `story_time ASC, CASE WHEN source='derived' THEN 0 ELSE 1 END, rowid ASC`，reduce 统一调用 shared-contracts `reduceSubject`（`CognitionGraph` 为 `axis='cognitive'` 纯投影，不另建表）。
- 2 表二级缓存：`closure_world_checkpoint`（显式失效 + 高水位 + rowid 回卷守卫；读路径恒 `writeCheckpoint: false`）与 `closure_chapter_summary`（三档级联失效）。`LIKE` 必须经 `escapeLike` + `ESCAPE '\'`。
- 列表/统计聚合走 SQL `GROUP BY`，严禁拉全明细行内存 reduce；投影层用 direct 字段抽取 + per-element `safeParse`。

### 5.2 `closure_mention` 出场共现账与章节 `stale` 持久化状态
- `closure_mention` + `closure_mention_signals` 分表，四通道汇账（写手申报 / 在场升格 / 最长匹配粗筛 / 计划对拍）；`coarse_hit` 不升档。
- 章 `.md` 落盘汇聚点（`chapter_write` / `write_file` / `project:write-file` / `AuditRescue`）统一执行 best-effort `degradeMentionLedgerForChapterFile`（链内 accept 有意不接）。
- **章节 `stale` 持久化状态**：
  - 上述所有落盘后编辑入口同步写入持久化的章节衍生过期状态（记录 `project_id`、`chapter_id`/`episode_id`、`stale_reason`、`chapter_content_hash`、`updated_at`，并登记进 `PROJECT_SCOPED_SQLITE_TABLES`）；
  - 冷重启后主进程与 UI 据此驱动右下角同步提醒、写作页「同步本章设定与状态」常显按钮及 Leader 对话提醒；仅在 `reExtractChapter` / `sync_chapter_state` 完整落账后清除。

### 5.3 `relationship_graph` 原生命令回流与 `promise_registry` 双字段兼容
- **关系图派生与原生回流**：
  - `relationship_graph.edges` 物化派生索引时，必须经 `graph.nodes[]` 将 `edge.from/to` 解析为 `assetCardId` 对齐 `closure_entry.entry_id`（存裸 node id 为反模式），重复 PK 用 `ON CONFLICT DO UPDATE`；图遍历用应用层 BFS + `visited` 双向邻接表（禁用递归 CTE 防 OOM）；
  - 写后 E1 关系增量经受控 `relationship_graph_apply` 原生命令在 `withProjectLock` 内安全回写 `project.yaml` 的 `relationship_graph` 并触发增量派生刷新，不再只写 SQLite 或撞 `fieldSyncIpc` 硬拦。
- **伏笔 `promise_registry` 双字段兼容**：
  - `promise_registry` 主存位于 `project.yaml`，SQLite 派生索引与 `compilePromiseTasks` / 重要度评估双端**同时兼容并合并读取 `beats` 与 `arrangements` + `occurrences`**，按 `(promiseId, episodeId/sceneRef)` 去重且保留计划态语义；E4 兑现同步关联 `occurrences`；
  - `loadProject` 解析前仍保留旧 `foreshadow_registry` → `promise_registry` 幂等迁移。

---

## 6. `closure_pi_chapter_checkpoints` 与 `closure_llm_log`

- **`closure_pi_chapter_checkpoints` 与 `closure_pi_gateway_*`**（per-project `pi-durable.sqlite`，当前 `CLOSURE_PI_HOST_SCHEMA_VERSION = 18`）：
  - 与 `closure_pi_chapter_current` 成对保存不可变章节链检查点版本；只读查询入口（`currentChapterReview.ts`、`interruptedChapterChains.ts`、`agent:get-session` 进度复水）**严禁写库、claim 或触发迁移**。
- **`closure_llm_log` 计量台账（纯观测统计，非预算硬拦）**：
  - 发射点闭集：`generate.ts` wrapper 族 + `usageSink.ts`（embed/rerank/image）+ `usageIpc.ts` 桥适配；`insertUsageLog` 唯一装配于 `usageIpc`；
  - token 字段采用条件展开两态（unknown 缺席而非伪造 0）；`task_type` 对齐既有自由值词表（`kb-index/query-embed`、`craft-index/query-embed`、`chapter-summary/chunk-embed`、`material-embed`、`reconcile-embed`、`distill-embed`、`renderer-embed`、`kb-rerank`、`craft-rerank`、`renderer-rerank`、`image-gen`、`bridge-dialogue`、`research-precheck` 等）；
  - 按 2026-11-21 契约，该表仅用于本地观测与统计展示，**不再驱动任何文本月度金额预算硬拦截**。

---

## 7. 验证命令

```bash
pnpm rebuild:native
pnpm --filter @closure/desktop-shell typecheck
```
