# 数据流不变式 — 保存确认 / 作用域 / 五态权限 / project.yaml / 创作三段闭环与写后回流

> 跨层（`desktop-ui` store + `desktop-shell` IPC/runtime + `desktop-agent`）数据流一致性不变式。每个持久化结果须能回答「写入了哪个快照、属于哪个项目/运行、派生状态是否仍与真源一致」。
> 关联 0.5.0 硬契约：[creation-loop-and-tools-contract.md](../agent/creation-loop-and-tools-contract.md)、[storage-lifecycle-bundle-contract.md](../shell/storage-lifecycle-bundle-contract.md)、[security-vault-sandbox-contract.md](../shell/security-vault-sandbox-contract.md)。

## ① 保存确认（snapshot + dirty）

- `saveFile` 发起写入时**捕获 tab id + 路径 + 内容快照**；成功后只把该快照记为 `savedContent`；等待期间内容变化则 tab 保持 dirty。
- `flushDirty(): Promise<{ failed: string[]; error?: string }>` 是 UI 的统一保存边界：按文本 tab → 章节元数据 → 项目 meta 收敛。手动保存、自动保存、刷新字数、窗口关闭、项目切换/关闭及状态栏重试都消费它；同项目并发调用共享一次在途尝试。保存失败不得发布「已保存」、刷新基于磁盘的数据或静默清空项目状态。

## ② 项目作用域（epoch + token）

- 项目相关异步请求捕获 project id/path + 单调 epoch/token；`await` 后 scope 与 token 都匹配才回写 store。
- 后台任务可为原项目继续执行和持久化，但不得污染当前项目；重开原项目时从持久层恢复。项目 reset 清全部项目级 UI 快照并使旧 token 失效（见 [state-management](../ui/state-management.md) resetRegistry）。

## ③ Agent 会话、五态权限与取消（`SessionPermissionMode` 单源契约）

- 创建/加载/切换会话与流事件均校验项目 epoch（`agentSessionSlice`），切会话异步回流须经会话守卫防串台。
- **权威五态权限模型**：权限模式是 **session 级持久化属性**（`permissionMode: SessionPermissionMode`），全仓统一使用五态枚举：`discussion`（讨论态） | `execution`（执行态，已获本轮工作台授权） | `readonly`（只读态） | `suggest`（建议态，产 diff/patch 人审） | `auto`（全权态，经自审闸门直落盘）。切换必须 runtime IPC 成功后才成为 UI 真相（失败回滚）。
- **`execution` 与 `auto` 落盘对等不变量**：对于 **Director 规划落盘** 与 **E9 `applyStorySyncFeedback`**，`execution` 与 `auto` 具备等价的授权落盘语义，必须统一复用单源判定 helper，**严禁一处硬判 `=== 'auto'`、另一处硬判 `=== 'execution'` 制造互斥死锁**。`readonly` / `discussion` 严禁直写，`suggest` 严禁绕过 PatchReview；同时全程服从 `AgentCapabilityMode` 只读单调守恒红线（迁移/恢复绝不升权）。
- `AbortSignal` 从 runtime 贯穿 shell 模型网关、CLI 桥与工具处理器；模型返回后、持久化 assistant 前再次检查取消。每次运行持唯一身份令牌（`runId` / `expectedRunId`），旧运行结束不得覆盖新运行状态。

## ④ `project.yaml` 所有权（structured IPC + `withProjectLock`）

- `project.yaml` 是受管配置（`managedProjectDocument.ts`），只允许**结构化项目 IPC 在 `withProjectLock(projectDir, ...)` 内完成完整读-改-写并递增 `meta.version`**；通用文件写入/重命名/删除与 agent `write_file` 一律拒绝操作该文件；编辑器只读展示。
- 纯读 `loadProject()` 严格**零磁盘副作用**（严禁静默改名、重写或隔离原文件）；格式迁移落盘与损坏隔离仅发生在显式写路径。
- 章节同步返回明确 mutation result，renderer 必须等待并处理失败。外部有效变更触发统一重新水合；解析失败保留内存态 + 展示错误（`FileConflictBanner`）。

## R5 场景：项目元数据保存与外部新增章并发

### 1. Scope / Trigger

作者编辑项目资料、章卡或正文时，任何保存/关闭入口都须保存同一项目的当前快照；`project.yaml` 的重复回声和无变化手动保存不得制造版本或备份。工具在 UI 待存章列表之后新增章节时，章索引不得被旧 UI 快照静默删掉。

### 2. Signatures

- `ProjectSlice.saveProject(): Promise<{ ok: boolean; error?: string }>`：只保存待存项目 meta。
- `ProjectSlice.flushDirty(): Promise<{ failed: string[]; error?: string }>`：统一收敛文本、章元数据、项目 meta。
- `NovelChapterSlice.flushChaptersMeta(): Promise<{ ok: boolean; error?: string }>`：章节列表待存版本落盘。
- `ClosureDesktopApi.syncChaptersMeta(projectDir, chapters, baseChapterIds?: string[]): Promise<ProjectMutationResult & { mergedChapterIds?: string[] }>`；`ProjectMutationResult = { ok: true } | { ok: false; error: string }`。

### 3. Contracts

- UI 只经 `updateProjectMeta` 标记 meta 待存版本；无待存版本时 `saveProject` **零 IPC**。`setNovelChapters` 的盘上水合/回声要比较真实列表差异，不能因 `outline:changed` 无条件回写。
- `flushDirty` 同项目单飞，并有界补写保存中到达的新编辑；跨项目结果只可更新原项目对应的 scope。全部待存清零后才设置保存时间与 `saved`。失败保持待存态供重试；窗口关闭失败默认留窗，只有用户明确选择强制关闭才可丢弃。
- `baseChapterIds` 是 renderer **已见过的盘上**章 ID，不是本次 payload 的 ID。shell 在 `withProjectLock` 内读盘、合并、比较、写入：只把盘上存在、payload 缺席且 base 从未见过的章合回；已见章从 payload 删除是用户意图，不复活。省略第三参保留旧全量覆盖语义。返回 `mergedChapterIds` 让 renderer 更新已见集；合并结果已等于盘上时仍返回这些 ID 并触发 `outline:changed` 读侧收敛，不能虚写 `project.yaml`。
- `project.yaml` 真正写入须经原子写；`EPERM`/`EBUSY` 重试耗尽回 `{ok:false,error}`，旧文件字节完整，不广播成功事件；UI 只展示安全的简短提示，不展示临时路径。Git 自动备份仅消费真实数据变更，概览健康提示在 `git:changed` 后刷新。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 文本、章节、meta 均无待存 | `flushDirty` 成功空跑；`saveProject` 不发 IPC；YAML 版本/时间不变 |
| 文本 tab 保存失败 | `failed` 列出文件；后续步骤不宣布成功，保留脏态 |
| 章节或 meta IPC 返回 `{ok:false}` / 抛错 | `error` 传播到统一保存状态；待存版本保留，重试可再次写 |
| 保存中切换项目 | 旧结果不得写新项目状态，也不得误报成功 |
| 工具新增从未见过的章 | shell 锁内保留该章并回报 ID；无写盘时也触发读侧收敛 |
| 用户删除已见章 | 不被外部新增保护逻辑复活 |
| 原子 rename 失败且重试耗尽 | 原 YAML 可读且内容不变；无成功广播或空备份 |

### 5. Good / Base / Bad Cases

- Good：真实修改 logline → 一次项目 meta 写入 → 内容差异进入自动备份，UI 显示已保存。
- Base：打开作品、空章收敛回声、重复手动保存 → 零额外 YAML 写入/版本递增。
- Bad：待存章快照覆盖工具刚新增的章，或 `{ok:false}` 后仍显示已保存/直接关闭窗口。

### 6. Tests Required

- UI：空章及已有章回声不触发写入；meta/章节失败保持待存并可重试；并发 `flushDirty` 加保存中编辑仍收敛；窗口关闭的 metadata-only 失败留窗；候选章失败徽标在后续保存成功后清除。
- shell：语义相同列表零写；工具新增章合并、已见章删除及省略 `baseChapterIds` 的旧语义分别断言；实际 rename `EPERM`/`EBUSY` 重试耗尽后旧 YAML 字节完整、无成功广播。
- 真实数据隔离副本：无编辑超过自动备份 maxWait 不产生纯版本节点；一次受控内容编辑仍产生内容备份；原始作品不动。

### 7. Wrong vs Correct

```ts
// Wrong: 回声即写、无视结果；旧快照直接替换盘上章节。
await api.syncChaptersMeta(projectPath, chapters);
setSaveStatus('saved');
// Correct: 已见集随请求发送，失败留待存；全部保存边界收敛后再宣布成功。
const result = await api.syncChaptersMeta(projectPath, chapters, [...knownDiskChapterIds]);
if (!result.ok) return { failed: [], error: result.error };
// flushDirty 的文本/章节/meta 全部收敛且无新待存版本后，才更新 saved 状态。
```

## ⑤ 章文件 frontmatter 契约（`order` = 登记载体）

`chapters/*.md` 的 frontmatter `order:` 是章注册唯一排序源（磁盘派生 `deriveChaptersFromDisk` → `sync-chapters-meta` 落 yaml）；任何写入面抹掉它 = 派生重排错位 → episode↔chapter 映射断裂。四个写入面全守：

1. **编辑器（ui）**：tab 模型恒存**全文**（含 frontmatter）；`MarkdownEditor` 只在喂 Tiptap 时剥（`shared/utils/frontmatter.ts` 单源，保序保 CRLF），只在 `handleChange` 唯一写点回拼。对账 = 全文对全文。
2. **accept 落盘（`shell/main/sync`）**：候选 `candidate.content` 必须**完整文件形态**（`acceptChapterCandidate` 是整文覆盖写，body-only 抹 order）；再叠 `preserveChapterFrontmatter(existing, newContent)`（shared-contracts `chapter-integration.ts`：旧有 frontmatter 且新无 → 旧块回拼）——standalone accept / `applyFieldPatches` `chapter_candidate` / shell `chapter_write` 三个覆写路径写盘前统一过它。
3. **链自动建章**：`autoCreatedChapterFileContent` 模式门——direct 车道全文 / review 车道骨架（frontmatter+标题无正文，「写内容须人批」不破）。
4. **派生排序单源**：shared-contracts `chapter-ordering.ts`（`sortChapterOrderingEntries`/`landingIndexOfChapter`/`wouldChapterLandAtOrder`），ui `chapterDiskDerivation` import 单源；自动建章落位守卫消费同组谓词。

测试锚：frontmatter 剥/拼恒等双射（CRLF/BOM/EOF 无尾换行）+ autoSave 四条路（keystroke debounce/blur/unmount/save-time flush）落盘参数含完整 frontmatter + 覆写保序（`preserveChapterFrontmatter` 单测 + 三路径集成）。

## ⑥ 派生 `.md` 章标记契约（`mat-chapter` = 章界登记载体）

`materials/.derived/*.md` 的 `<!-- mat-chapter ... -->` 行是章界/方法/置信度登记载体——标记丢失 = 重摄取回落正则重切 + 章界静默漂移。往返契约 = frontmatter 同款（tab 恒存全文、单源剥、唯一写点回拼）：

1. **编辑器（ui）**：`MarkdownEditor` 喂 Tiptap 前经 `shared/utils/chapter-markers.ts` 单源 strip（锚 = 标记行后首条非空内容行；恒等双射保 CRLF/无尾换行），`handleChange` 唯一写点按锚回拼；锚内容被用户删除 → 该标记退役交 reingest 收敛。与 frontmatter 剥/拼串联顺序固定：剥 frontmatter→markers，拼 markers→frontmatter。
2. **转义往返恒等**：markdown 序列化器对 `_`/`=` 的转义在共享实例 `escape` 边界感知覆盖（`_` 词内不转义——CommonMark 词内 `_` 不构成强调；`=` 仅整行 run 转义）——不能一刀切关闭，否则用户字面 `\_` 输入被反转义。
3. **材料层 belt（shell）**：reingest 装配遇 markers=0 且既有行章界非空 → 保留既有 chapters/chapterDetection（防清哲学），不落空章中间行；重索引相 B autoResplit 读磁盘派生重切后事务覆写收敛。durable 失败行（status='failed' 零章）不适用 belt——诚实态。

测试锚：剥/拼恒等双射（CRLF/无尾换行/锚删除/锚重复）+ autoSave 全四路落盘参数含完整标记 + 转义往返字节恒等（`book_id=`/整行 `=` 样本）。

## ⑦ 端到端创作主循环三段闭环与写后 2A 三层防遗忘回流（0.5.0 已落地：2026-11-24）

> 与 [creation-loop-and-tools-contract.md](../agent/creation-loop-and-tools-contract.md) 保持单一真源对齐；任何一环不得形成孤岛、双入口漂移或静默丢同步。

```
[1. 资产真源]  project.yaml / settings / maps/atlas.json / research / materials / craft-kb
      │  (六大统一只读门面 + 单源写前装配 prepareChapterChainSession)
      ▼
[2. 23 步写章链]  A 段规划环(禁伪场/结构硬伤早退/裁决零工具) → B/C 段起草自审(cap 3) → 终稿人审 → E 段沉淀(10-23)
      │  (全资产同步：5轴世界 / 伏笔+occurrences / 弧 / 摘要 / 出场账 / StorySync+关系图+Atlas / SDK-NWM+sqlite-vec)
      ▼
[3. 写后二次编辑 2A 三层防遗忘回流]  编辑器手改 / chapter_write / rewrite_passage / AuditRescue
      ├─ 第 1 层：即时索引与图谱刷新（chapterChunkWatcher + SDK-NWM post-write refresh + stale 标记）
      ├─ 第 2 层：与 E 段等价的状态回流（reExtractChapter / sync_chapter_state + 显式同步入口）
      └─ 第 3 层：独立已写章重审入口（Reader-Audit + Lint，无需重跑整条生成链）
```

1. **第一段：资产真源 → 六大统一读面 & 单源写前装配**
   - Leader 与只读子代理全量只读严格收口在 **Wave 6 六大统一只读门面**（`recall_story` / `read_chapters` / `inspect_world` / `inspect_plot` / `inspect_atlas` / `search_craft`），禁止新增散只读工具或保留幽灵白名单。
   - `list_files` / `search` 命中 `readContext` 过滤时**严禁静默返空**，必须返回结构化过滤原因；命中 `source-changed` 时完整透传原因码并附 `ask_author(readContextChoices)` 重绑指引。
   - 写前上下文装配由 **`prepareChapterChainSession`** 单源承接（Leader `write_chapter` 与 UI `closureChainIpc` 共享）：必须将 `relationship_graph` 装入 `loadChainProjectInput` → `compileSettingContext` + `character_graph_edges`；`promise_registry` 合并消费 `beats` 与 `arrangements`；`worldSimV2` 补注 `world_sim_story_time_days`；`growth_curve`、Director 与会诊结论两条入口完全一致。
2. **第二段：23 步写章链与 E 段沉淀**
   - **诚实规划环**：严禁构造内存瞬态伪场 `auto-ep-scene-*` 暗中绕过 `PreWriteReadinessValve`；确定性编译器遇无法自愈的结构硬伤且重编译指纹无变化时**立即停损早退**，直出结构化缺口清单交回上游修补；`adjudicator-agent` 严格零工具单轮纯文本裁决（严禁列入 `M2_SPECIALIST_LOOP_ROLES`）。
   - **只读子代理统一收敛**：全部只读子代理复用 `childAndBgRuntime` 三件套（`N-2`/`N-1` 收敛提示 + 末轮禁工具强制总结 + 超限实证兜底）。
   - **E 段写后沉淀**：关系增量经 `relationship_graph_apply` 原生命令回流（不再撞 `fieldSyncIpc` 硬拦）；E4 伏笔兑现同步关联 `occurrences`；E9 `applyStorySyncFeedback` 与 Director 遵守 `execution` ≡ `auto` 对等落盘不变量；Atlas 三步回流与 SDK-NWM / `sqlite-vec` 刷新联动。
   - **检查点暂停与冷重启复水**：`currentChapterReview` 允许 `brief`/planEscalate 阶段按 `episodeId` 与 `parent_session_id` 合法匹配 `paused`/`unanswered` 检查点；`agent:get-session` 附带 `pi-durable.sqlite` checkpoint 进度供 `ChainRunCard` 复水 `completedNodes`；`agent:recover-interrupted-work` 入队前先校验 `execution` 权限并在 `discussion` 态给出合法续跑通道。
3. **第三段：落盘后二次编辑的 2A 三层防遗忘回流**
   - 覆盖全部四类写后修改路径：**编辑器手工保存**（`projectFileIpc.ts`）、**`chapter_write`**、**`rewrite_passage`**、**`AuditRescue`**。
   - **第 1 层（即时刷新与过期感知）**：任何一类写盘后统一触发向量切片重建（`chapterChunkWatcher`）、`scheduleBestEffortSdkNwmPostWriteRefresh`、`reportChapterFileWritten` 及衍生状态 `stale` 标记，消除“编辑器手改漏刷 SDK-NWM”断链。
   - **第 2 层（等价状态回流）**：`reExtractChapter` 与主链 E 段保持等价（接入 `publishWorldGeneration`、终稿 Lint 账、`runArcAuditPostSettle`）；对外通过 Leader 工具 `sync_chapter_state` 与写作页显式「同步本章设定与状态」按钮（对任何已修改章常驻可见）提供一键状态回流。
   - **第 3 层（独立已写章重审）**：保持独立的已写章重审入口（不重跑 23 步生成链即可单独运行 `Reader-Audit + Lint` 诊断），补全写后精修闭环。

## Closure 嫁接

新模块遵守上述全部契约：project-scoped slice 注册 reset + 异步带 epoch/token；改 `project.yaml` 走结构化 IPC + `withProjectLock`；新 agent 能力继承五态 `permissionMode` + `AbortSignal` + 运行身份令牌；写后修改正文必须接入三层防遗忘回流链路，不留静默漂移孤岛。
