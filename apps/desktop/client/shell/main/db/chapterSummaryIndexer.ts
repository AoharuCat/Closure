import {
  qualifyWriterEntries,
  captureVectorSource,
  prepareWriterVectors,
  pendingWriterVectors,
  hasCurrentVectorProjection,
  VECTOR_POLICIES,
  type PreparedVectors,
} from './vectorIntegration';
import { createHash } from 'node:crypto';
import type { ChapterStateSummary } from '@closure/shared-contracts';

import { vectorWriterDb as getDb } from './vectorIntegration';

import { listChapterSummaries } from './worldStateRepository';

import {
  reindexChapter,
  resolveChapterIdForEpisodeInProject,
  truncateSynopsisForSummary,
  type ChapterReindexDeps,
} from './chapterChunkIndexer';

import { getLogger } from '@closure/shell-core/logger';

// ── Story 8.3 S3：章摘要检索行索引器（design §3 / prd Requirement 3）──
//
// closure_chapter_summary（8.1 六字段状态账）物化一行进共享 closure_entry/entry_vec：
// source_kind='chapter_summary'，body = synopsis + 六字段名词性拼料（语义正文以 synopsis 为主——
// LLM 申报产物；状态账提供实体名词召回面：角色终态名/关系对/伏笔/承诺名），单 #body 向量。
// 目录/摘要/正文三层召回互补（NWM + Anthropic contextual retrieval 双证据，research §6.9）。
//
// 挂点 = 章摘要物化点（worldStateMaterialize.materializeChapterSummaryCore 成功路径——rebuild
// 路径经其内部调用同点覆盖）+ rebuildChapterSummaries 尾部 orphan 清扫。**synopsis 联动**：摘要行
// 重索引后顺路触发该章 chunk 重索引（episodeId 反解 chapterId 走 resolveChapterIdForEpisodeInProject
// 单源）——chunk 组料 hash 含 synopsis，幂等防重嵌（只有梗概真变才重嵌，design 复审缺漏 #3）。
//
// hash 覆盖「影响存储态的字段」（mirror setting_md 惯例）：episodeIndex（name/排序）+ 拼料 body
// （synopsis + 六字段名词面）。**语义化哈希而非 raw JSON 字符串哈希**：synopsis 经 json_set 回填
// （mentionLedgerMaterialize）后键序与 assemble 全量重写不同，raw 字符串哈希会对逻辑等价内容虚假
// 重嵌；拼料哈希对键序免疫。
//
// 范式判据（ADR-3）：取数（summary 行）+ 名词拼料 + 哈希 + 落表 = 纯代码机械；synopsis/六字段本体
// 是 LLM 已产结构化数据。

/** 章摘要检索行的 source_kind（目录面排除 + orphan 清扫 scope，S4 消费）。 */
export const CHAPTER_SUMMARY_SOURCE_KIND = 'chapter_summary';

/** 摘要行 entry_id：`${projectId}:${episodeId}#summary`（跨项目命名空间，mirror chunk 行惯例）。 */
export function chapterSummaryEntryId(projectId: string, episodeId: string): string {
  return `${projectId}:${episodeId}#summary`;
}

/**
 * 摘要行 body 拼料（纯函数，导出供单测）：synopsis 领衔（语义主体）+ 六字段名词性内容（实体名词
 * 召回面）。**oracleDormant 不进拼料**——dormant 是「谁没出场」的否定性标记且 cap 高达 50000
 * （8.2 回填的防爆上限），塞进检索正文是召回噪音 + 体量炸弹；dormant 角色的召回走 chunk/目录面。
 * 空字段跳过；空摘要 → 空串（调用方按 orphan 语义处理——物化链恒产非空 body，空 = 数据面异常）。
 */
export function buildChapterSummaryBodyText(summary: ChapterStateSummary): string {
  const parts: string[] = [];
  const synopsis = summary.synopsis?.trim();
  if (synopsis) parts.push(synopsis);

  const cast = summary.characterEndStates.map((c) => c.name ?? c.subjectId);
  if (cast.length > 0) parts.push(`出场角色：${cast.join('、')}`);

  const rels = summary.relationshipChanges.map((r) =>
    r.summary?.trim() ? `${r.subjectId}：${r.summary.trim()}` : `${r.subjectId}${r.path}`,
  );
  if (rels.length > 0) parts.push(`关系变化：${rels.join('；')}`);

  const foreshadow = summary.foreshadowChanges.map(
    (f) => `${f.title}（${f.stageChange.from}→${f.stageChange.to}）`,
  );
  if (foreshadow.length > 0) parts.push(`伏笔进展：${foreshadow.join('；')}`);

  const fresh = summary.newEntities.map((n) => `${n.name ?? n.subjectId}（${n.type}）`);
  if (fresh.length > 0) parts.push(`新登场：${fresh.join('、')}`);

  const open = summary.openPromises.map((o) => o.title);
  if (open.length > 0) parts.push(`未决承诺：${open.join('、')}`);

  const next = summary.nextChapterPayoffs.map((n) => n.title);
  if (next.length > 0) parts.push(`下章回收：${next.join('、')}`);

  return parts.join('\n');
}

/**
 * DI seam（与 chapterChunkIndexer.ChapterReindexDeps 同形——embedBatch 批量面让 synopsis 联动的
 * chunk 重索引可以原样透传 deps，测试零网络）。摘要行只 embed 一条 body。
 */
export type ChapterSummaryReindexDeps = ChapterReindexDeps;

/** 缺省批量 embed（mirror chapterChunkIndexer.defaultEmbedBatch，独立定义避免跨模块私有耦合）。 */

/** 删除一章摘要检索行（closure_entry 触发器清 FTS）+ entry_vec 行。单事务。非 chapter_summary
 *  行占据同 entry_id（病理态）→ warn 跳过不 clobber（mirror setting_md F9 不对称 guard）。 */
function deleteChapterSummaryEntry(projectId: string, episodeId: string): void {
  const entryId = chapterSummaryEntryId(projectId, episodeId);
  const db = getDb();
  db.transaction(() => {
    const existing = db
      .prepare('SELECT source_kind FROM closure_entry WHERE entry_id=?')
      .get(entryId) as { source_kind: string } | undefined;
    if (existing && existing.source_kind !== CHAPTER_SUMMARY_SOURCE_KIND) {
      getLogger().warn(
        { entryId, projectId, sourceKind: existing.source_kind },
        'chapter summary reindex: entry_id collides with a non-chapter_summary row - skipping delete',
      );
      return;
    }
    db.prepare('DELETE FROM closure_entry WHERE entry_id=?').run(entryId);
  })();
}

/**
 * 重索引一章摘要检索行（物化点 hook 入口）+ synopsis 联动 chunk 重索引。
 *
 * - 无摘要行 / 摘要 JSON 损坏（listChapterSummaries 容错跳过）→ orphan 清行返回。
 * - hash skip（episodeIndex + 拼料未变 **且存量模型 == resolved**，CR-T2-001）→ no-op
 *   **且不触发联动**：chunk 组料只依赖 synopsis + 正文，而 synopsis 变更必改拼料（拼料以
 *   synopsis 领衔）→ hash-skip 时联动必是 no-op，省一次 loadProject + 全文重读。同维换模型
 *   下 hash 相等但存量模型是旧模型 → **不 skip**（重嵌到新几何空间，见函数体内 CR-T2-001 注）。
 * - embed 单条（best-effort 家族惯例：无模型/失败/维度/prevailing-model 不匹配 → pending_embed
 *   FTS-only，hash NULL 下次重试）。
 * - 联动失败只 warn（摘要行已落，chunk 重索引由下次 watcher/backfill 兜底）。
 */
export async function reindexChapterSummaryEntry(
  projectId: string,
  projectDir: string,
  episodeId: string,
  deps: ChapterSummaryReindexDeps = {},
): Promise<void> {
  const db = getDb();

  // 1. 取摘要行（source of truth = closure_chapter_summary，8.1 物化产物）。
  const record = listChapterSummaries(projectId, { episodeIds: [episodeId] })[0];
  if (record === undefined) {
    deleteChapterSummaryEntry(projectId, episodeId);
    return;
  }

  // 2. 拼料 + 检索行形态。B4E8（CR 2026-08-20）：空 body（六字段全空 + 无 synopsis——schema 可达，
  //    物化链正常恒产非空，空 = 数据面异常）违 orphan 契约：落行会造成 content_hash 恒 NULL 的
  //    每次物化重写 churn + 空 FTS 行 + index-status pending 永久虚挂。走 orphan 删除路径（删不落空）。
  const bodyText = buildChapterSummaryBodyText(record.summary);
  if (!bodyText.trim()) {
    deleteChapterSummaryEntry(projectId, episodeId);
    return;
  }
  const name =
    record.episodeIndex !== null ? `第${record.episodeIndex + 1}章摘要` : `${episodeId} 摘要`;
  const hashPayload = JSON.stringify({ index: record.episodeIndex, body: bodyText });

  const entryId = chapterSummaryEntryId(projectId, episodeId);
  const existing = db
    .prepare('SELECT content_hash, model FROM closure_entry WHERE entry_id=?')
    .get(entryId) as { content_hash: string | null; model: string | null } | undefined;
  const hash = createHash('sha256').update(hashPayload).digest('hex');
  const readOriginal = () => listChapterSummaries(projectId, { episodeIds: [episodeId] })[0];
  const originalSnapshot = JSON.stringify(record);
  const readProjection = () =>
    db.prepare('SELECT * FROM closure_entry WHERE entry_id=?').get(entryId);
  const projectionSnapshot = JSON.stringify(readProjection());
  if (
    !deps.force &&
    existing?.content_hash === hash &&
    (await hasCurrentVectorProjection('entry', entryId, VECTOR_POLICIES.summaries)) &&
    (await qualifyWriterEntries('entry', [entryId])).length === 1
  )
    return;
  const assertOriginal = () => {
    if (JSON.stringify(readOriginal()) !== originalSnapshot)
      throw new Error('summary-vector/source-changed');
  };
  let prepared: PreparedVectors;
  try {
    const source = await captureVectorSource(projectId, [
      { domain: 'chapter-summary', sourceId: episodeId },
    ]);
    assertOriginal();
    prepared = await prepareWriterVectors(source, VECTOR_POLICIES.summaries, hash, [
      {
        entryId,
        vectorId: `${entryId}#body`,
        kind: 'body',
        title: '',
        text: bodyText,
        occurrence: episodeId,
      },
    ]);
  } catch (error) {
    prepared = pendingWriterVectors(assertOriginal, String(error));
  }
  try {
    try {
      const vec = prepared.vectors?.[0] ?? null;
      const modelId = prepared.modelId;
      // 4. 单 WAL 事务：closure_entry upsert（触发器同步 FTS）+ entry_vec delete-then-insert。
      db.transaction(() => {
        prepared.assertCurrent();
        assertOriginal();
        if (JSON.stringify(readProjection()) !== projectionSnapshot) return;
        if (!prepared.vectors && existing?.content_hash === hash) {
          db.prepare(
            'UPDATE closure_entry SET entry_type=?,name=?,body_text=?,summary_text=? WHERE project_id=? AND entry_id=? AND source_kind=?',
          ).run(
            CHAPTER_SUMMARY_SOURCE_KIND,
            name,
            bodyText,
            truncateSynopsisForSummary(record.summary.synopsis),
            projectId,
            entryId,
            CHAPTER_SUMMARY_SOURCE_KIND,
          );
          prepared.publish(hash);
          return;
        }

        db.prepare(
          `INSERT INTO closure_entry
             (entry_id, project_id, entry_type, source_kind, name, body_text, visibility, status,
              summary_text, content_hash, model, dim, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))
           ON CONFLICT(entry_id) DO UPDATE SET
             entry_type=excluded.entry_type,
             source_kind=excluded.source_kind,
             name=excluded.name,
             body_text=excluded.body_text,
             summary_text=excluded.summary_text,
             content_hash=excluded.content_hash,
             model=excluded.model,
             dim=excluded.dim,
             updated_at=datetime('now')`,
        ).run(
          entryId,
          projectId,
          CHAPTER_SUMMARY_SOURCE_KIND, // entry_type = 'chapter_summary'（来源即类型，design §3）
          CHAPTER_SUMMARY_SOURCE_KIND,
          name,
          bodyText,
          'known',
          null, // 摘要行无卡状态（closure_entry.status NULL；vec 侧 '' sentinel）
          truncateSynopsisForSummary(record.summary.synopsis),
          vec ? hash : null, // pending_embed：向量落齐才写 hash
          modelId,
          vec ? vec.length : null,
        );

        prepared.publish(hash);
      })();
    } finally {
      prepared.dispose();
    }

    // 5. synopsis 联动：该章 chunk 重索引（hash 幂等——组料含 synopsis，梗概未变零重嵌）。
    //    必须在 prepared.dispose() 释放外层向量写租约之后执行，避免同线程重入 prepareWriterVectors 死锁。
    try {
      const chapterId = await resolveChapterIdForEpisodeInProject(projectDir, episodeId);
      if (chapterId !== undefined) {
        await reindexChapter(projectId, projectDir, chapterId, {
          resolveModel: deps.resolveModel,
          embedBatch: deps.embedBatch,
          force: deps.force,
        });
      }
    } catch (err) {
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err), projectId, episodeId },
        'chapter summary reindex: synopsis-linked chunk reindex failed - watcher/backfill will reconcile',
      );
    }
  } finally {
    // outer guard retained for symmetry; inner finally already disposed `prepared`.
  }
}

/**
 * 清扫 orphan 摘要检索行：closure_entry 有 chapter_summary 行但 closure_chapter_summary 已无该
 * episode 行（级联失效删除 / resetWorldState 清库后未重物化的遗留）。挂 rebuildChapterSummaries
 * 尾部（rebuild 循环本身经 materializeChapterSummaryCore 内 hook 逐章重索引，本函数兜「物化集
 * 之外」的 stale 行）。返回删除数。
 */
export function pruneOrphanChapterSummaryEntries(projectId: string): number {
  const db = getDb();
  const rows = db
    .prepare(
      "SELECT entry_id FROM closure_entry WHERE project_id=? AND source_kind='chapter_summary'",
    )
    .all(projectId) as Array<{ entry_id: string }>;
  if (rows.length === 0) return 0;

  const live = new Set(
    (
      db
        .prepare('SELECT episode_id FROM closure_chapter_summary WHERE project_id=?')
        .all(projectId) as Array<{ episode_id: string }>
    ).map((r) => r.episode_id),
  );

  const suffix = '#summary';
  let pruned = 0;
  db.transaction(() => {
    const delEntry = db.prepare('DELETE FROM closure_entry WHERE entry_id=?');

    for (const { entry_id } of rows) {
      // entry_id = `${projectId}:${episodeId}#summary`——projectId 5 位无 ':'，slice 安全
      //（mirror setting_md orphan 惯例）。
      const rest = entry_id.slice(projectId.length + 1);
      if (!rest.endsWith(suffix)) continue;
      const episodeId = rest.slice(0, -suffix.length);
      if (episodeId.length === 0 || live.has(episodeId)) continue;
      delEntry.run(entry_id);

      pruned++;
    }
  })();
  return pruned;
}
