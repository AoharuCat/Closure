/**
 * Task4（2026-10-21）检索证据源资格层：story 命中的当前源 hydration 资格。
 *
 * 复用 task2 S5 的 `qualifyChapterIndexStage`（章级索引行 × 当前章文件字节的确定性
 * 复算对照——同源 readChapterSource/readChapterSynopsis/computeChapterAssemblyHash，
 * 单源公式不另写）。本层只做读路径分诊映射：ChapterIndexStageQualification → 检索
 * 证据状态词汇（closed vocabulary），供 query_story 渲染与 metadata 如实报告。
 *
 * 模块图裁定：本文件除 `qualifyStoryChapterSources`（体内 lazy `import('./chapterIndexQualification')`
 * ——运行期才拉 db 链）外**全纯**，可被 handler 静态引入而不破坏纯 mock 测试面（type-only
 * import 编译期擦除；mirror collectMaterialSpanNotes 的 lazy 缝哲学反过来用）。
 *
 * 诚实边界（dispatch 裁定）：
 *  - 资格只证明「索引行与当前章源字节一致」（源新近），**不判定** H/T/POV/来源叙事
 *    资格——命中缺完整 H/T/POV/来源闭包时，仅凭 chapterId 不得升级为「已核验叙事证据」。
 *  - material / setting_md / chapter_summary 等非章源**无检索读路径源字节资格契约**
 *    （producer 未提供同源复算 helper——owner 见 ABSENT_CONTRACT_BY_KIND），本层不
 *    发明资格、不 blanket stub：如实报「未核验」并点名缺失契约与 owner。
 *  - stale/missing 命中的引文是**旧版本索引残留**：保留原文与段落/字符锚（原始证据
 *    不改写），但锚点不可套用于当前正文，绝不以旧偏移切新正文。
 *
 * 范式判据（ADR-3）：确定性 hash 对照 + 词汇映射，零语义判断、零模型调用。
 */
import type { EntryHit } from '@closure/shared-contracts';
import type { ChapterIndexStageQualification } from './chapterIndexQualification';

/** 检索证据源资格状态（closed vocabulary；与「无命中」「检索失败」天然区分）。 */
export type SourceEvidenceStatus =
  | 'verified-current' // 章索引行 hash 与当前章源字节复算一致（reindex 会 hash-skip）
  | 'stale' // 组料/行数分叉——旧版本索引残留，锚点对新正文失效
  | 'missing' // 章文件缺席（孤儿索引行）
  | 'partial' // 行在但 content_hash NULL（pending-embed）——无法证明当前
  | 'unverified' // 无读路径源资格契约（producer 未提供）或命中缺 chapterId 锚
  | 'check-failed'; // 资格层自身异常（基础设施失败）——不主张当前性

/** 单章（或单命中）的源资格分诊。 */
export interface SourceEvidenceQualification {
  status: SourceEvidenceStatus;
  /** 机械 reason（章路径沿用 ChapterIndexStageReason；unverified 用 absent-contract key）。 */
  reason?: string;
  /** 人读明细（分诊线索；判定以 status 为准）。 */
  detail?: string;
  /** 现存行存档 hash（partial 时 null；缺省 = 不可知）。 */
  storedHash?: string | null;
  /** 当前组料复算期望 hash（missing/file-absent 时缺省）。 */
  expectedHash?: string;
}

/**
 * 非章源的缺失契约点名（closed map——「name the exact absent field/owner and stop
 * that unsupported path safely」，不 blanket stub）。owner 均为本 slice 禁改的
 * producer/indexer 侧；补齐前检索读路径对这些源只报未核验。
 */
export const ABSENT_CONTRACT_BY_KIND: Readonly<Record<string, string>> = {
  material:
    'material 检索读路径无源字节资格契约（closure_material.content_hash 为登记组料指纹，无读路径同源复算 producer；owner: materialIndexer/材料生产者侧）',
  setting_md: 'setting_md 检索读路径无源字节资格契约（owner: settingMdIndexer/生产者侧）',
  chapter_summary:
    'chapter_summary 检索读路径无源字节资格契约（owner: chapterSummaryIndexer/生产者侧）',
};

/** 兜底缺失契约（未知/未来 source_kind——同「不发明资格」裁定）。 */
export const ABSENT_CONTRACT_DEFAULT =
  '该 source_kind 无检索读路径源资格契约（producer 未提供；本层不发明资格）';

/** 非章源命中取缺失契约说明（closed map 命中，未知 kind 用兜底）。 */
export function absentContractForKind(sourceKind: string): string {
  return ABSENT_CONTRACT_BY_KIND[sourceKind] ?? ABSENT_CONTRACT_DEFAULT;
}

/** task2 S5 资格 → 检索证据状态映射（纯函数，无 IO）。 */
export function fromStageQualification(
  stage: ChapterIndexStageQualification,
): SourceEvidenceQualification {
  switch (stage.status) {
    case 'current':
      return {
        status: 'verified-current',
        detail: stage.detail,
        storedHash: stage.storedHash,
        expectedHash: stage.expectedHash,
      };
    case 'stale':
      return {
        status: 'stale',
        reason: stage.reason,
        detail: stage.detail,
        storedHash: stage.storedHash,
        expectedHash: stage.expectedHash,
      };
    case 'missing':
      return { status: 'missing', reason: stage.reason, detail: stage.detail };
    case 'unavailable':
      // gate-v3 E4：源不可用（围界拒/越界/不可读/竞态）≠ 缺席——映射到既有 closed 词汇
      // `unverified`（不主张当前性、也不冒充 missing），reason 载明 source-unavailable。
      // 不引入新 SourceEvidenceStatus（公共枚举零扩张）。
      return {
        status: 'unverified',
        reason: 'source-unavailable',
        detail: stage.detail,
      };
    case 'partial':
      return {
        status: 'partial',
        reason: stage.reason,
        detail: stage.detail,
        expectedHash: stage.expectedHash,
      };
    default: {
      // CR-3b（review-fixes）：task2 S5 词汇演进/运行期分叉兜底——绝不返回 undefined
      //（否则该章命中静默失去证据行）。未知阶段 = 资格层自身异常，check-failed。
      const s: string = stage.status;
      return { status: 'check-failed', detail: `资格层未知阶段状态: ${s}` };
    }
  }
}

/**
 * 资格化 story 命中的章源（每唯一 chapterId 一次；同章多 chunk 共享一份分诊）。
 * 逐章 try/catch：单章资格层异常 → 该章 `check-failed`（基础设施失败与真实无命中/
 * 过期可区分），不影响其余章与命中返回。projectDir 由宿主调用方解析（真实宿主
 * membership——不按章号猜、不被模型参数放宽）。
 *
 * ⚠️ 唯一的 db 链入口：体内 lazy `import('./chapterIndexQualification')`——本模块其余
 * 导出保持纯（静态引入不拉 better-sqlite3）；无章命中时本函数不被调用，链不加载。
 */
export async function qualifyStoryChapterSources(
  projectId: string,
  projectDir: string,
  chapterIds: readonly string[],
  signal?: AbortSignal,
): Promise<Map<string, SourceEvidenceQualification>> {
  const { qualifyChapterIndexStage } = await import('./chapterIndexQualification');
  const byChapter = new Map<string, SourceEvidenceQualification>();
  for (const chapterId of chapterIds) {
    signal?.throwIfAborted();
    try {
      byChapter.set(
        chapterId,
        fromStageQualification(
          await qualifyChapterIndexStage(projectId, projectDir, chapterId, signal),
        ),
      );
    } catch (err) {
      signal?.throwIfAborted();
      byChapter.set(chapterId, {
        status: 'check-failed',
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }
  signal?.throwIfAborted();
  return byChapter;
}

/**
 * 命中 → 证据资格（渲染/元数据消费面）。章源按 byChapter 分诊；非章源与缺
 * chapterId 锚的病理章命中 → unverified + 缺失契约点名。返回 per-entryId 映射
 * （chapterId 维度的分诊在 byChapter 已去重；同章多 chunk 各自持有同一份）。
 */
export function resolveHitEvidence(
  hits: readonly EntryHit[],
  byChapter: ReadonlyMap<string, SourceEvidenceQualification>,
): Map<string, SourceEvidenceQualification> {
  const byEntry = new Map<string, SourceEvidenceQualification>();
  for (const h of hits) {
    if (h.sourceKind === 'chapter') {
      if (h.chapterId === undefined) {
        byEntry.set(h.entryId, {
          status: 'unverified',
          reason: 'missing-chapter-anchor',
          detail: 'chapter 命中缺 chapterId 锚（病理态），无法定位源文件核验',
        });
        continue;
      }
      const q = byChapter.get(h.chapterId);
      if (q !== undefined) {
        byEntry.set(h.entryId, q);
      } else {
        // CR-3a（review-fixes）：资格层未覆盖的 chapterId（分诊缺record）不得静默无证据
        // 行——显式 unverified，消费者可区分「未分诊」与其它状态（诚实分报）。
        byEntry.set(h.entryId, {
          status: 'unverified',
          reason: 'qualification-missing',
          detail: '章源未获分诊记录（资格层未覆盖该 chapterId）——不主张当前性',
        });
      }
      continue;
    }
    byEntry.set(h.entryId, {
      status: 'unverified',
      reason: h.sourceKind,
      detail: absentContractForKind(h.sourceKind),
    });
  }
  return byEntry;
}

/** metadata 投影（有界：状态/reason/hash，不复制正文）。null-prototype 宿主
 * （CR-5，review-fixes）：entry_id 为 '__proto__' 等原型键时普通对象字面量会把值
 * 写上原型而非自有键（JSON 序列化静默丢该证据行）——Object.create(null) 无此问题，
 * 对正常 id 的输出逐字节等价。 */
export function serializeEvidence(
  byEntry: ReadonlyMap<string, SourceEvidenceQualification>,
): Record<
  string,
  { status: string; reason?: string; storedHash?: string | null; expectedHash?: string }
> {
  const out: Record<
    string,
    { status: string; reason?: string; storedHash?: string | null; expectedHash?: string }
  > = Object.create(null);
  for (const [entryId, q] of byEntry) {
    out[entryId] = {
      status: q.status,
      ...(q.reason !== undefined ? { reason: q.reason } : {}),
      ...(q.storedHash !== undefined ? { storedHash: q.storedHash } : {}),
      ...(q.expectedHash !== undefined ? { expectedHash: q.expectedHash } : {}),
    };
  }
  return out;
}
