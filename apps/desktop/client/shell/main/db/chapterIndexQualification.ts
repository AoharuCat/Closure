/**
 * task2 S5（2026-10-21）：chapter-chunk 索引阶段的资格判定（index-stage qualified reader）。
 *
 * root source-update 裁定："Completed world generation with missing index means index only /
 * Summary/research/index stages remain unavailable until their actual producer/version qualification
 * exists; counting rows/void returns or another world's receipt cannot prove current." 本叶子给索引
 * 阶段补上真实 producer 资格：以 **reindexChapter 完全相同的确定性组料**（同源 readChapterSource
 * 归一 + 同源 readChapterSynopsis + resolveEpisodeMetaForChapter 章序）复算期望 content_hash，
 * 对照 closure_entry 现存行——不重写、不 embed、不落库（纯读；模型面零调用）。
 *
 * 判定（对齐 reindexChapter 的幂等语义，closed reason 词汇）：
 *  - `missing/file-absent`：章文件缺席（下一轮 reindex 按 orphan 清行——索引事实是「无行」）。
 *  - `missing/never-indexed`：文件在但 closure_entry 无行（从未索引）。
 *  - `current`：现存行 hash 全等于期望 hash 且行数 = 期望 chunk 数（组料未变——reindex 会
 *    hash-skip 的行才是 current；这正是「exact still-qualified successful payload」的复用判据）。
 *  - `partial/pending-embed`：行在但 content_hash NULL（FTS-only 降级——确定性部分完成，向量面
 *    pending；retry 语义归 reindexChapter，本层只如实报告）。
 *  - `stale/*`：hash 分叉（content-drift：正文/synopsis/章序变了）/ 行数分叉（row-count-drift：
 *    分块漂移或残行）/ 空章残留行（empty-chapter-residual-rows）。
 *
 * 范式判据（ADR-3）：确定性组料复算 + 行对照，零语义判断、零模型调用。
 */
import { chunkChapterNative } from '@closure/native-core';
import { getDb } from '@closure/storage-engine/db';
import {
  computeChapterAssemblyHash,
  readChapterSourceCheckedAsync,
  readChapterSynopsis,
  resolveEpisodeMetaForChapter,
} from './chapterChunkIndexer';

/**
 * 索引阶段资格状态（closed 词汇；missing 含 file-absent/never-indexed 两个 reason）。
 * gate-v3 E4：新增 `unavailable`——源**不可用**（围界拒/物理越界/不可读/swap 竞态检出）≠ 已证
 * 缺席；不清行、不冒充 missing/current，读取可重试。
 */
export type ChapterIndexStageStatus = 'current' | 'stale' | 'partial' | 'missing' | 'unavailable';

/** 可分诊 reason（机械判定产物，非自由文本）。 */
export type ChapterIndexStageReason =
  | 'file-absent'
  | 'never-indexed'
  | 'content-drift'
  | 'row-count-drift'
  | 'pending-embed'
  | 'empty-chapter-residual-rows'
  | 'source-unavailable';

export interface ChapterIndexStageQualification {
  chapterId: string;
  status: ChapterIndexStageStatus;
  reason?: ChapterIndexStageReason;
  /** 期望 content_hash（当前确定性组料复算；file-absent 时缺省）。 */
  expectedHash?: string;
  /** 现存行存档 hash（任一行为 pending-embed NULL 时为 null；无行时缺省）。 */
  storedHash?: string | null;
  /** 期望 chunk 数（当前组料分块；file-absent 时 0）。 */
  expectedChunkCount: number;
  /** 现存 closure_entry 行数。 */
  storedRowCount: number;
  /** 人读明细（分诊线索；判定以 status/reason 为准）。 */
  detail: string;
}

/**
 * 资格判定一章的 chunk 索引行（纯读）。组料与 reindexChapter 单源同源（readChapterSource /
 * readChapterSynopsis / resolveEpisodeMetaForChapter / chunkChapter / hash 公式逐位一致——两处各读
 * 会漂移，漂移 = 假 current）。
 */
export async function qualifyChapterIndexStage(
  projectId: string,
  projectDir: string,
  chapterId: string,
  signal?: AbortSignal,
): Promise<ChapterIndexStageQualification> {
  signal?.throwIfAborted();
  const db = getDb();
  const rows = db
    .prepare(
      "SELECT content_hash FROM closure_entry WHERE project_id=? AND source_kind='chapter' AND chapter_id=?",
    )
    .all(projectId, chapterId) as Array<{ content_hash: string | null }>;
  const storedRowCount = rows.length;

  const source = await readChapterSourceCheckedAsync(projectDir, chapterId, undefined, signal);
  if (source.kind === 'unavailable') {
    // gate-v3 E4：读失败 ≠ 已证缺席——围界拒/越界/不可读/竞态检出如实报 unavailable（残行
    // 不是孤儿、不能证明 current；重读可恢复）。**不产生 expectedHash**（无任何外部字节消费）。
    return {
      chapterId,
      status: 'unavailable',
      reason: 'source-unavailable',
      storedRowCount,
      expectedChunkCount: 0,
      detail: `chapter source unavailable (${source.reason}): ${source.detail}; absence not proven - rows kept, read may retry`,
    };
  }
  if (source.kind === 'absent') {
    return {
      chapterId,
      status: 'missing',
      reason: 'file-absent',
      storedRowCount,
      expectedChunkCount: 0,
      detail: `chapter file absent (chapters/${chapterId}.md); residual index rows are orphans cleared by the next reindex`,
    };
  }
  const text = source.text;
  // gate-v4：FD teardown 失败（closeWarning）在资格面如实可见——字节已验证有效、不改变判定，
  // 但 current 认证的 detail 必须载明（不谎称干净关闭）；读者层已同步 warn 日志。
  const closeNote =
    source.closeWarning !== undefined ? `; source read close warning: ${source.closeWarning}` : '';

  const { episodeId, episodeIndex } = await resolveEpisodeMetaForChapter(projectDir, chapterId);
  signal?.throwIfAborted();
  const synopsis = readChapterSynopsis(projectId, episodeId);
  const chunks = chunkChapterNative(text);
  if (chunks.length === 0) {
    // 空章/纯标记章：零 chunk 是合法终态——终态判据 = 无行（reindex 语义清行）。
    if (storedRowCount === 0) {
      return {
        chapterId,
        status: 'current',
        expectedChunkCount: 0,
        storedRowCount,
        detail: 'empty/marker-only chapter with no index rows (empty is the terminal state)',
      };
    }
    return {
      chapterId,
      status: 'stale',
      reason: 'empty-chapter-residual-rows',
      expectedChunkCount: 0,
      storedRowCount,
      detail:
        'empty/marker-only chapter still carries residual index rows (terminal state is zero rows)',
    };
  }

  // hash 单源公式（task2 S5 review AA#8）：与 reindexChapter 第 4 步共用 computeChapterAssemblyHash
  // ——两处各写公式会漂移，漂移 = 假 current。
  const expectedHash = computeChapterAssemblyHash(synopsis, text, episodeIndex);

  if (storedRowCount === 0) {
    return {
      chapterId,
      status: 'missing',
      reason: 'never-indexed',
      expectedHash,
      expectedChunkCount: chunks.length,
      storedRowCount,
      detail: 'chapter file present but no closure_entry chapter rows (never indexed)',
    };
  }
  if (rows.some((row) => row.content_hash === null)) {
    // pending_embed：content_hash 只在整章向量落齐时写（NULL = FTS-only 降级，章级重试粒度）。
    return {
      chapterId,
      status: 'partial',
      reason: 'pending-embed',
      expectedHash,
      storedHash: null,
      expectedChunkCount: chunks.length,
      storedRowCount,
      detail:
        'index rows present but content_hash NULL (FTS-only; embedding not landed at chapter granularity)',
    };
  }
  // CR-35（S5 review）：**全行同质校验**——不采样 rows[0]（查询无 ORDER BY，行序任意）；部分
  // reindex 残留/手工修复可产生混合 hash 行，采样命中时假 current 正是本函数要抓的漂移。异质行
  // 折叠为 row-count-drift（机械可分诊；行修复语义同「行数与组料不匹配」）。
  const storedHash = rows[0]!.content_hash;
  if (rows.some((row) => row.content_hash !== storedHash)) {
    return {
      chapterId,
      status: 'stale',
      reason: 'row-count-drift',
      expectedHash,
      storedHash,
      expectedChunkCount: chunks.length,
      storedRowCount,
      detail: `stored rows carry heterogeneous content_hash values (partial reindex residue or manual repair); first row ${storedHash} vs expected ${expectedHash}`,
    };
  }
  if (storedHash !== expectedHash) {
    return {
      chapterId,
      status: 'stale',
      reason: 'content-drift',
      expectedHash,
      storedHash,
      expectedChunkCount: chunks.length,
      storedRowCount,
      detail: `stored content_hash ${storedHash} != expected ${expectedHash} (chapter text/synopsis/order drifted)`,
    };
  }
  if (storedRowCount !== chunks.length) {
    return {
      chapterId,
      status: 'stale',
      reason: 'row-count-drift',
      expectedHash,
      storedHash,
      expectedChunkCount: chunks.length,
      storedRowCount,
      detail: `stored row count ${storedRowCount} != expected chunk count ${chunks.length} (chunker drift or residual rows)`,
    };
  }
  return {
    chapterId,
    status: 'current',
    expectedHash,
    storedHash,
    expectedChunkCount: chunks.length,
    storedRowCount,
    detail: `all ${storedRowCount} chunk row(s) match the current deterministic assembly (reindex would hash-skip)${closeNote}`,
  };
}
