# 长跑后台管线编排纪律（IPC 触发的多 pass LLM 管线）

> 适用：「IPC 触发 → 后台跑多 pass、每 pass 含多次 awaited LLM/IO 调用、往 db job 行写进度/成本、可暂停/续跑/取消/删除」的管线。现役消费：decon 管线（`runDeconPassSequence`）。

## 在途执行租约 + 生命周期对账

- **在途注册表叶子模块**（`decon/deconInflight.ts` 形状）：零依赖（两侧消费防成环）、`jobId → 取消旗标`、register/release/cancelInflight/isInflight。管线编排处 register + finally release；pause/delete 先 cancelInflight。
- **启动对账**（main/index.ts whenReady）：`UPDATE <job 表> SET status='paused' WHERE status='running'`——kill/崩溃残留的 running 无任何进程持有，是假状态。
- **边界判别显式化**：loadRunningJob 返回 stop 原因枚举 `{paused|cancelled|stale|gone|invalid-status}` **非布尔**——runner 在每个 unit（章/域/批）边界查一次按原因停。pause 与 cancel 落在 await 窗口都在下个 unit 边界停，终态/事件按旗标如实区分（cancel 不误报 paused，pause 不误报 cancelled）。
- **cost 回写单源**：重读现值行再写；**行不存在 → 哨兵 → 管线静默退出零 upsert**——杀 `?? 快照` 复活路径（快照兜底 upsert 会复活已删僵尸 job + 并发翻态被旧快照覆写）。
- **start**：在途已注册 → no-op（防双管线并发重复烧 LLM）；状态 running 但注册表无项（假 running）→ 对账翻 paused 后照常跑（kill→重跑→done 路径）。
- **delete（job 级 / 上游实体级）**：先 cancelInflight 握手；**上游实体删除（如材料）的级联失败禁止裸 best-effort continue**——主行已删则重触发不可能，必须补偿（受影响 job 翻 failed + 清理指引 note，保 per-job 级联可重入收尾）。
- **budget 变更**：只对非 running 态窄 UPDATE 单列——不整行覆写（会回滚 await 窗口内累积的 cost / 复活并发翻态）。
- **progress**：best-effort 广播 + **逐 unit 发射 + elapsedMs**（千 unit 级小时静默 = 违运行相位可见纪律）；读侧 invoke get 兜底。
- runner 抛异常（SQLite/未知）try/catch → fail 转移，**永不吞掉卡 running**。

```ts
// ❌ upsert({ ...(getDeconJob(jobId) ?? jobSnapshot), cost }) — 删除后复活僵尸；并发翻态被旧快照覆写
// ✅ const live = getDeconJob(jobId); if (!live) return { status:'cancelled', silent:true }; upsertDeconJob({ ...live, cost });
```

## 断点产物完整性 = 写侧门 + hash 同基

断点重入靠 `output_hash` 门控（done + hash 一致 → skip）。若**落库产物与读侧投影不同基**——写侧放过 schema 违约行（如零锚条目）、读侧 rowToX 静默丢弃——重算 hash 永不等于存储 hash：该 unit 每次重入都重跑、永久重烧 LLM 且表面 done。修法：① 落库前 `schema.safeParse` 全量校验，无效行丢+计数（「校验在边界」的写侧版——读侧投影不是校验层）；② hash 取 sanitize 后的落库面（与读侧投影同基）；③ 同域自然键去重防 PK 炸事务。

## rerun 确认必须复位派生 pass 行

材料变更（校对/重摄取）→ job 翻 stale → 用户确认重跑时：只刷新指纹不复位 pass_state 会让旧产物 hash 照样匹配（它确实和库里一致）、六域全 skip、**旧材料产物终态 done**——stale 语义被架空。confirmRerun = 刷新指纹 + 清 job 级派生 pass_state 行 + 清对应产物行；材料级共享产物（键含指纹）由新指纹自然重算无需清。

## 成本预估与实跑同源

预估是用户预算决策面，数字错 = 决策面错：预估公式自造（如「每维 × 每章」flat 系数）而实跑按粒度登记执行（弧级维不跑章单元、开篇维只跑前 N 章）会虚增数百万 token。预估函数**必须消费实跑的粒度/范围登记**（同一常量如 `DECON_P4_GRANULARITY`，无环 import 路径：登记住契约或 runner 侧叶子，两边 import）；测试期望值按公式重算钉带，不「为容纳输出挪上界」——挪带须重算真实值。

## progress 事件 note 与 error 分离

常规预期态（人审闸门暂停「待人工确认」/ 跳过 / 计数类提示）走 additive `note?: string` 软提示通道；`error` 只留真失败（capped 达限 / failed / stale）——否则诊断/日志/告警面把预期态当真失败消费，污染错误面。发射侧与 UI 消费侧同步分立（横幅 note 子行渲染、error 仍走错误样式）。

## LLM 调用脚手架单源（截断升帽重试 + 材料读重试）

- **截断重试**：`finishReason=length` 的升帽重试一次（帽×2）住 `deconRun.runDeconLlmCall` 单源——**不得放 deconLlmCore 统一缝**（缝内隐藏重试绕 per-call est 预算门且少记 actual 记账）；每 attempt est 照样过门、actual 各记各的、发 notify note（相位可见）；重试仍截断由调用方按 pass 语义落 capped/failed。capped/failed 语义是 per-pass 裁决，缝层不统一。重试环内累计花费先记账再 continue（writeDeconCost 是覆写语义——纠偏重试以旧 cost 快照覆写会丢前一 attempt 花费）。
- **材料读点有限重试**（`loadExtractableMaterial` 单源）：行缺/零章且 status ∈ {pending, failed} = 重登记在途 → ~1s×10 轮询；status='failed' 零章且快照（contentHash+章数+状态）连续 3 次不变 = durable 终局 → 快败；ready/low-confidence 零章 = 终局即败。终读须复查章列表（收敛落在末次探针后不算失败）。

## pass_state 行形态纪律（防聚合化石）

- 材料级/整程前置失败只 `transitionDeconJob`（job 行 error 承载错误面），**不写 `(pass,'all',failed)` 聚合行**——'all' 仅是单 unit pass（p1a/p1c/p6/p4:style/p5:book_reading）的合法 unit；多 unit pass 的 'all' failed 行是化石（UI 分母+红点永久误报）。
- 非法 all-unit pass 清单 = 契约单源 `DECON_ILLEGAL_ALL_UNIT_PASSES` + 谓词（closure-decon contracts）——shell retry 清理 DELETE 与 UI 聚合过滤共同 import，**勿两端各写清单**；新增逐 unit pass 须同步该清单。

## Related

- [ipc-handlers](ipc-handlers.md)：run 租约闸同族思想（本文 = 多 pass 长跑版）。
- [db-repository](db-repository.md)：同事务纪律（pass_state 与产物同事务）、orphan 谓词按生产写点值域。
- core/creative-vs-mechanical.md：约束式缝分批纪律（本文管线的 LLM 调用形状）。
