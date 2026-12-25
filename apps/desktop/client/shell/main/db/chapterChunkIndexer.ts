import type Database from 'better-sqlite3';
import {
  captureVectorSource,
  prepareWriterVectors,
  hasCurrentVectorProjection,
  qualifyWriterEntries,
  VECTOR_POLICIES,
} from './vectorIntegration';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  promises as fsPromises,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
const { lstat: lstatAsync, open: openAsync, realpath: realpathAsync, stat: statAsync } = fsPromises;
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import path from 'node:path';
import { chunkChapterNative } from '@closure/native-core';
import type { RatingScope, ResolvedModel } from '@closure/shared-contracts';
import {
  chapterChunkSchema,
  foldPathForDenyOrKey,
  isMacosSystemJunkName,
  resolveChapterIdForEpisode,
  resolveEpisodeIdForChapter,
  sameWorkIdentity,
  shouldExcludeChapterFromTrack,
} from '@closure/shared-contracts';
import { buildChunkIndexText } from '@closure/shared-contracts/server';

import { vectorWriterDb as getDb } from './vectorIntegration';
import { getProject, getProjectById } from '@closure/storage-engine/db/projectRepository';
import {
  hasDocumentAdultFrontmatter,
  hasDocumentAuthorOnlyFrontmatter,
  sanitizeIndexableTextForScope,
} from '@closure/storage-engine/db/settingMd';
import { listChapterSummaries } from './worldStateRepository';
import { getLogger } from '@closure/shell-core/logger';
import { readProjectChapterTrackMetadata } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { readNativeChapterProjectDocumentWithSha } from '@closure/storage-engine/fs/nativeProjectDocument';
import { invalidateSdkNwmProject } from '@closure/storage-engine/db/sdkNwmSchema';
import { readCachedRawProjectYamlWithSha } from '../sync';

function resolveChapterIndexContent(
  projectDir: string,
  chapterId: string,
  rawText: string,
): { ratingScope: RatingScope; indexableText: string } {
  if (hasDocumentAuthorOnlyFrontmatter(rawText))
    return { ratingScope: 'general', indexableText: '' };
  const ratingScope: RatingScope =
    shouldExcludeChapterFromTrack(
      readProjectChapterTrackMetadata(projectDir, chapterId),
      'dual_track_public',
    ) || hasDocumentAdultFrontmatter(rawText)
      ? 'adult_only'
      : 'general';
  return { ratingScope, indexableText: sanitizeIndexableTextForScope(rawText, ratingScope) };
}

const migratedClosureEntryRatingScopeDbs = new WeakSet<object>();

/**
 * Wave A1 · 根治 M-P0-06 路径 A：为 `closure_entry` 幂等补齐物理 `rating_scope` 列与索引
 * （向后兼容旧库，不触碰 `db/index.ts`）。非成人轨检索在 SQL 层直接隔离 `'adult_only'` 间章块。
 */
export function ensureClosureEntryRatingScopeColumn(db: Database.Database = getDb()): void {
  if (migratedClosureEntryRatingScopeDbs.has(db)) return;
  try {
    const cols = db.prepare('PRAGMA table_info("closure_entry")').all() as Array<{ name: string }>;
    if (!Array.isArray(cols) || cols.length === 0) return;
    if (!cols.some((c) => c.name === 'rating_scope')) {
      db.exec("ALTER TABLE closure_entry ADD COLUMN rating_scope TEXT NOT NULL DEFAULT 'general'");
    }
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_closure_entry_rating_scope ON closure_entry (project_id, rating_scope, source_kind)',
    );
    migratedClosureEntryRatingScopeDbs.add(db);
  } catch {
    // Partial test mock DB without PRAGMA table_info support — degrade safely
  }
}

// ── Story 8.3 S3：章正文 chunk 索引器（chapters/{chapterId}.md → closure_entry source_kind='chapter'）──
// 🔑 entry_id = `${projectId}:${chapterId}#c${n}`；embed 在事务外，单 WAL 事务 DELETE 旧章行 + INSERT 新行。

/** 章正文 chunk 行的 source_kind（与既有 asset_card/setting_card/setting_md 同表共存）。 */
export const CHAPTER_SOURCE_KIND = 'chapter';

/**
 * chunk 行 entry_id（= entry_vec 行 vector_id）。`${projectId}:${chapterId}#c${n}`——projectId
 * 前缀防跨项目 PK 碰撞（mirror setting_md 惯例），`#c${n}` 是 8.7 vec0 预留的 chunk 向量形态。
 */
export function chapterEntryId(projectId: string, chapterId: string, chunkIndex: number): string {
  return `${projectId}:${chapterId}#c${chunkIndex}`;
}

/**
 * 检索分诊三级变焦的摘要层文本（design §2.2「chunk 行 = 章 synopsis 截断」）：给 chunk/摘要行
 * summary_text 列的截断梗概。160 字硬帽是「一行简述」量级的工程锚点（dogfood 校准点，同 S2 尺寸
 * 常量族）——synopsis 本体（写手申报，median ~1310 token 摘要中的一句话级字段）不受影响。
 */
export function truncateSynopsisForSummary(synopsis: string | undefined): string | null {
  const trimmed = synopsis?.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 160) return trimmed;
  // E7（CR 2026-08-20）：160 位若落在高代理对（0xD800-0xDBFF）首位，切它会留下孤立代理
  // （呈现层乱码）——边界回退一字（159），surrogate pair 整对让给「…」前的末字符。
  const boundary = trimmed.charCodeAt(159);
  const cut = boundary >= 0xd800 && boundary <= 0xdbff ? 159 : 160;
  return `${trimmed.slice(0, cut)}…`;
}

/**
 * DI seam（mirror closureIndexer.ReindexDeps / settingMdIndexer.SettingReindexDeps）。测试注入
 * stub 使 db 集成 suite 零网络；生产缺省走 resolveEmbeddingModel + generateEmbeddings。
 */
export type ChapterReindexDeps = {
  /** Resolve the embedding model; null → FTS-only（pending_embed）。缺省 resolveEmbeddingModel。 */
  resolveModel?: () => ResolvedModel | null;
  /**
   * 批量 embed（**一章一次调用**，input = 全部 chunk 组料，design §2.3「批量 embed 单调用」——
   * 非逐 chunk）。缺省 generateEmbeddings 包装（60s 超时，mirror defaultEmbed CR-06；批量比单条
   * 慢，放宽到 60s）。
   */
  embedBatch?: (model: ResolvedModel, texts: string[]) => Promise<number[][]>;
  /**
   * 绕过 content-hash skip（模型/维度迁移的 reindexAll 家族授权路径）。日常 watcher/backfill 路径
   * 不传（hash skip 让未变章零成本）。
   */
  force?: boolean;
  /** 可选取消信号（Stage 2B 项目切换/关闭时即时中止后台重索引）。 */
  signal?: AbortSignal;
  /** 可选逐章进度回调（current 为 1-based 已处理章数，total 为本次总章数）。 */
  onProgress?: (current: number, total: number) => void;
};

/**
 * task2 S5（2026-10-21 review）：章级确定性组料 hash 单源公式（正文 + synopsis + 章序三维）。
 * reindexChapter 第 4 步与资格层（chapterIndexQualification）共用——两处各写公式会漂移，
 * 漂移 = 假 current（mirror readChapterSynopsis 单源导出的同一裁定）。
 */
export function computeChapterAssemblyHash(
  synopsis: string | null | undefined,
  text: string,
  episodeIndex: number | null | undefined,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify({ synopsis: synopsis ?? null, text, chapterIndex: episodeIndex ?? null }),
    )
    .digest('hex');
}

/** 缺省批量 embed：单次 generateEmbeddings 调用，embeddings 按 input 序返回（zip by index）。 */
/**
 * 章源 id 词法/物理围界（task2 gate-v2 2026-10-22，chapter containment——root cross-owner
 * trace 确认 DB/YAML 路径可达）。chapterId 来自 DB/YAML（非受控输入面）：
 *  - 词法：必须单一路径段——拒绝对 `.`/`..`/空、含 `/`、`\`（Windows 分隔符）、`:`（盘符与
 *    ADS）、控制字符/NUL 的 id。**不做 ch-\* 白名单**——合法 Unicode/自由命名章原样保留。
 *  - 物理：resolve 后必须仍落在 resolve 后的 `chapters/` 目录内（win32 大小写折叠比较）；终段
 *    不得为 symlink/junction/reparse 别名（lstat + realpath 对拍，mirror researchSourceBridge
 *    CR-33 的 resolve+realpath 同源判定）。
 * 任何拒收 → false：**在外部字节读出/observeRaw 回调之前**裁定（无越界读副作用）。
 */
export function chapterSourceIdContained(projectDir: string, chapterId: string): boolean {
  if (!chapterSourceIdLexical(chapterId)) {
    return false;
  }
  try {
    // gate-v3（consumer-02）：resolved chapters 根必须仍在 resolved **项目根**之下——
    // 旧实现只对拍「目标 ∈ realpath(chapters)」，chapters-only junction 会让章外目录成为被
    // 信任的物理根。整项目别名（realpath(projectDir) 解析后包含 chapters）依然合法。
    const { realProject, realChapters } = resolveBoundedChaptersRoot(projectDir);
    const fold = winFoldPath();
    const foldedProject = fold(realProject);
    if (
      !fold(realChapters).startsWith(
        foldedProject.endsWith('/') ? foldedProject : `${foldedProject}/`,
      )
    )
      return false;
    const stat = lstatSync(path.join(realChapters, `${chapterId}.md`));
    // 终段必须是普通文件本体：symlink/junction/reparse 别名拒（lstat 不跟链接——只看最后一段）。
    return stat.isFile();
  } catch {
    // 不存在/不可 lstat：词法已围界，读取语义（absent/unavailable）由 readChapterSourceChecked 兜底。
  }
  return true;
}

/** win32/darwin 路径折叠比较（大小写不敏感 FS + NFC）；linux 原样。 */
function winFoldPath(): (p: string) => string {
  return (p: string) => foldPathForDenyOrKey(p);
}

/**
 * 词法围界（单段、无穿越/分隔符/控制字符；win32 盘符/ADS 冒号与保留设备名——含 `CON.md` 扩展
 * 形态，Win32 设备名翻译对最后一个扩展名前的段生效；POSIX 冒号是合法文件名字符原样保留）。
 */
function chapterSourceIdLexical(chapterId: string): boolean {
  if (
    chapterId.length === 0 ||
    chapterId === '.' ||
    chapterId === '..' ||
    chapterId.includes('/') ||
    chapterId.includes('\\') ||
    // `:` 只在 win32 是危险字符（盘符/ADS）；POSIX 合法文件名字符原样保留（review B13/A7）。
    (process.platform === 'win32' && chapterId.includes(':')) ||
    // eslint-disable-next-line no-control-regex -- Chapter IDs must reject these control characters.
    /[\u0000-\u001f\u007f]/.test(chapterId)
  ) {
    return false;
  }
  return !(
    process.platform === 'win32' && /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(chapterId)
  );
}

/**
 * 解析并围界 chapters 物理根：realpath(projectDir) 得 canonical 项目根（**整项目别名合法**——
 * OneDrive/企业 home 重定向/subst 下的访问路径照常工作）；realpath(chapters) 解析 junction/
 * symlink 后必须仍在 canonical 项目根之下（chapters-only 逃逸拒，gate-v3 consumer-02）。
 */
function resolveBoundedChaptersRoot(projectDir: string): {
  realProject: string;
  realChapters: string;
} {
  const realProject = realpathSync(projectDir);
  const realChapters = realpathSync(path.resolve(projectDir, 'chapters'));
  return { realProject, realChapters };
}

/**
 * stats 严格文件身份键：dev/ino（**bigint 精确值**——Node Number 表示会在 >2^53 时精度塌陷，
 * 大卷/大 file-id 会伪相等；`{bigint:true}` 的 BigInt 值经 toString 无损）。必须 dev 与 ino
 * 双双非零——ino==0 时 `${dev}:0` 让同设备所有文件共享同一"身份"（root gate-v4 澄清：非零
 * dev 单独不构成身份）；任一为零 = 本平台/文件系统不提供完整真身份（size+mtime 也不是身份）
 * → 返回 undefined，调用方落 checked `unavailable`（gate-v4：不近似边界/对拍证明）。正常本地
 * NTFS/ext4 双字段皆有精确值，照常工作。
 */
function provenStatIdentity(stat: { dev: bigint; ino: bigint }): string | undefined {
  return stat.dev !== 0n && stat.ino !== 0n
    ? `${stat.dev.toString()}:${stat.ino.toString()}`
    : undefined;
}

/** 章源单文件分配上限（checked size conversion 的一部分——损坏 stat 见证不触发荒谬分配）。 */
const CHAPTER_SOURCE_MAX_BYTES = 512 * 1024 * 1024;

/** BigInt size → Number 必须无损往返且在上限内，否则 undefined（调用方拒为 unavailable）。 */
function checkedSizeNumber(size: bigint): number | undefined {
  const n = Number(size);
  if (!Number.isSafeInteger(n) || n < 0 || n > CHAPTER_SOURCE_MAX_BYTES || BigInt(n) !== size) {
    return undefined;
  }
  return n;
}

/**
 * 章源读取的诚实结果（gate-v3 E4）：**读失败 ≠ 已证缺席**——
 *  - `text`：围界+身份校验全过后从**已验证 FD** 读出的归一化正文；
 *  - `absent`：确认 ENOENT（章文件真不在——orphan 清行语义的唯一依据）；
 *  - `unavailable`：围界拒/物理越界/不可读（EACCES/EBUSY）/swap 竞态检出——**不清行、不冒充
 *    缺席**（reason 机械可分诊；下次读取可重试）。
 */
export type ChapterSourceReadOutcome =
  | { kind: 'text'; text: string; closeWarning?: string }
  | { kind: 'absent' }
  | {
      kind: 'unavailable';
      reason: 'guard-refused' | 'boundary' | 'unreadable' | 'race-detected';
      detail: string;
    };

/**
 * 围界 + FD 钉定的章源读取（gate-v3 2026-10-22，consumer-02/toctou-01 修复——共享读路径单点），
 * readChapterSource / reindexChapter / qualifyChapterIndexStage 全走本函数：
 *  1. 词法围界（毒 id 在任何字节读出/observeRaw 之前拒）；
 *  2. canonical 项目边界：resolved chapters 根必须在 resolved 项目根之下（整项目别名合法）；
 *  3. 终段 lstat 必须是普通文件（symlink/junction/special 拒）；
 *  4. **FD 钉定**：open 后 fstat 对拍 lstat 身份（dev/ino/size——打开与校验之间路径被换即拒），
 *     并在读取前复验 chapters 根与目标身份（check→use 窗口内 rename+junction swap 拒——
 *     toctou-01）；读取消费**已验证 FD**，不是路径名重读。Windows 无 O_NOFOLLOW，不假设其存在。
 *  5. 全路径关闭句柄；observeRaw 只在校验全过后触发。
 *  6. gate-v4：身份/稳定性不可证即拒——dev/ino 全零的 FS 不用 size+mtime 近似身份（checked
 *     `unavailable`）；读取前后对同一 FD 复核 size/身份见证，并发 in-place append/truncate 的
 *     不稳定快照在 observeRaw **之前**拒；close 失败不静默（warn + 并入结果，不谎称已关闭）。
 *  7. gate-v4：`absent` 只保留给「根仍合格前提下的单章确认 ENOENT」——项目根/chapters 根缺失
 *     或不可建立（root-unavailable）一律 `unavailable`，不据此清行。
 */
export async function readChapterSourceCheckedAsync(
  projectDir: string,
  chapterId: string,
  observeRaw?: (
    bytes: Buffer,
    source: import('@closure/shared-contracts').PiNativeConsumedFileState,
    sourcePath: string,
  ) => void,
  signal?: AbortSignal,
): Promise<ChapterSourceReadOutcome> {
  signal?.throwIfAborted();
  if (!chapterSourceIdLexical(chapterId)) {
    return {
      kind: 'unavailable',
      reason: 'guard-refused',
      detail: `chapter id fails lexical containment (traversal/separator/ADS/control-char${process.platform === 'win32' ? '/reserved device name' : ''})`,
    };
  }
  const fold = winFoldPath();
  let realChapters: string;
  let chaptersIdentity: string;
  {
    let realProject: string;
    try {
      realProject = await realpathAsync(projectDir);
    } catch (err) {
      if (err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        return {
          kind: 'unavailable',
          reason: 'boundary',
          detail:
            'registered project root missing/unresolvable - chapter absence not provable (root-unavailable)',
        };
      }
      return {
        kind: 'unavailable',
        reason: 'unreadable',
        detail: `project root resolution failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    try {
      const resolved = await realpathAsync(path.resolve(projectDir, 'chapters'));
      const foldedProject = fold(realProject);
      if (
        !fold(resolved).startsWith(
          foldedProject.endsWith('/') ? foldedProject : `${foldedProject}/`,
        )
      ) {
        return {
          kind: 'unavailable',
          reason: 'boundary',
          detail:
            'resolved chapters directory escapes the registered project root (chapters-only junction/alias is not a whole-project alias)',
        };
      }
      realChapters = resolved;
    } catch (err) {
      if (err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        return {
          kind: 'unavailable',
          reason: 'boundary',
          detail:
            'chapters root missing under the registered project - chapter absence not provable (root-unavailable)',
        };
      }
      return {
        kind: 'unavailable',
        reason: 'unreadable',
        detail: `chapters root resolution failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    let chaptersStat;
    try {
      chaptersStat = await statAsync(realChapters, { bigint: true });
    } catch {
      return {
        kind: 'unavailable',
        reason: 'race-detected',
        detail:
          'chapters root vanished after resolution (rename/swap detected) - chapter absence not proven',
      };
    }
    if (!chaptersStat.isDirectory()) {
      return {
        kind: 'unavailable',
        reason: 'boundary',
        detail: 'resolved chapters path is not a directory',
      };
    }
    const provenChaptersIdentity = provenStatIdentity(chaptersStat);
    if (provenChaptersIdentity === undefined) {
      return {
        kind: 'unavailable',
        reason: 'unreadable',
        detail:
          'chapters root file identity not provable on this platform/filesystem (dev/ino unavailable) - refusing approximate boundary proof',
      };
    }
    chaptersIdentity = provenChaptersIdentity;
  }
  const target = path.join(realChapters, `${chapterId}.md`);
  let fh: Awaited<ReturnType<typeof openAsync>> | undefined;
  let closeFailure: string | undefined;
  let observerThrew = false;
  let mutableOutcome:
    | { kind: 'text'; text: string; closeWarning?: string }
    | {
        kind: 'unavailable';
        reason: 'guard-refused' | 'boundary' | 'unreadable' | 'race-detected';
        detail: string;
      }
    | undefined;
  const refuse = (
    reason: 'boundary' | 'unreadable' | 'race-detected',
    detail: string,
  ): ChapterSourceReadOutcome => {
    const outcome: ChapterSourceReadOutcome = { kind: 'unavailable', reason, detail };
    mutableOutcome = outcome;
    return outcome;
  };
  try {
    let targetStat;
    try {
      targetStat = await lstatAsync(target, { bigint: true });
    } catch (err) {
      if (err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        try {
          if (
            provenStatIdentity(await statAsync(realChapters, { bigint: true })) !== chaptersIdentity
          ) {
            return refuse(
              'race-detected',
              'chapters root changed while reading (rename/swap detected) - source absence not proven',
            );
          }
        } catch {
          return refuse(
            'race-detected',
            'chapters root vanished while reading (rename/swap detected) - source absence not proven',
          );
        }
        return { kind: 'absent' };
      }
      throw err;
    }
    if (!targetStat.isFile()) {
      return refuse(
        'boundary',
        `final chapter path is a ${targetStat.isSymbolicLink() ? 'symlink/junction' : 'non-regular entry'} (reparse alias refused)`,
      );
    }
    const targetIdentity = provenStatIdentity(targetStat);
    if (targetIdentity === undefined) {
      return refuse(
        'unreadable',
        'chapter file identity not provable on this platform/filesystem (dev/ino unavailable) - refusing approximate boundary proof',
      );
    }
    fh = await openAsync(target, 'r');
    const fdStat = await fh.stat({ bigint: true });
    if (!fdStat.isFile()) {
      return refuse('boundary', 'opened chapter source is not a regular file');
    }
    const fdIdentity = provenStatIdentity(fdStat);
    if (fdIdentity === undefined) {
      return refuse(
        'unreadable',
        'opened chapter file identity not provable on this platform/filesystem (dev/ino unavailable) - refusing approximate boundary proof',
      );
    }
    if (fdIdentity !== targetIdentity || fdStat.size !== targetStat.size) {
      return refuse(
        'race-detected',
        'opened file identity differs from the validated target (path swapped between check and open)',
      );
    }
    try {
      const realChaptersNow = await realpathAsync(path.resolve(projectDir, 'chapters'));
      if (
        fold(realChaptersNow) !== fold(realChapters) ||
        provenStatIdentity(await statAsync(realChaptersNow, { bigint: true })) !== chaptersIdentity
      ) {
        return refuse(
          'race-detected',
          'chapters root was replaced after validation (rename/junction swap) - refusing pathname-derived read',
        );
      }
      if (provenStatIdentity(await lstatAsync(target, { bigint: true })) !== fdIdentity) {
        return refuse(
          'race-detected',
          'chapter target identity changed after open (path swapped) - refusing pathname-derived read',
        );
      }
    } catch {
      return refuse(
        'race-detected',
        'post-open identity revalidation failed (rename/swap detected)',
      );
    }
    const intendedSize = checkedSizeNumber(fdStat.size);
    if (intendedSize === undefined) {
      return refuse(
        'unreadable',
        `chapter source size not exactly convertible/allocatable (corrupt or absurd stat witness: ${fdStat.size}B)`,
      );
    }
    const buffer = Buffer.alloc(Math.max(intendedSize, 1));
    let total = 0;
    for (;;) {
      signal?.throwIfAborted();
      const { bytesRead } = await fh.read(
        buffer,
        total,
        Math.min(64 * 1024, buffer.length - total),
        total,
      );
      signal?.throwIfAborted();
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total === buffer.length) break;
    }
    const postStat = await fh.stat({ bigint: true });
    const postIdentity = provenStatIdentity(postStat);
    const timestampWitnessChanged =
      postStat.mtimeNs !== fdStat.mtimeNs || postStat.ctimeNs !== fdStat.ctimeNs;
    if (
      postIdentity !== fdIdentity ||
      postStat.size !== fdStat.size ||
      timestampWitnessChanged ||
      total !== intendedSize
    ) {
      return refuse(
        'race-detected',
        `chapter source changed while being read from the pinned FD (intended ${intendedSize}B, consumed ${total}B, fd now ${postStat.size}B${timestampWitnessChanged ? ', same-FD mtimeNs/ctimeNs witness changed (in-place rewrite detected)' : ''}) - unstable snapshot refused before any raw consumption`,
      );
    }
    signal?.throwIfAborted();
    const bytes = buffer.subarray(0, total);
    try {
      observeRaw?.(
        bytes,
        {
          sha256: createHash('sha256').update(bytes).digest('hex'),
          fingerprint: {
            dev: String(postStat.dev),
            ino: String(postStat.ino),
            size: String(postStat.size),
            mtimeNs: String(postStat.mtimeNs),
            ctimeNs: String(postStat.ctimeNs),
          },
        },
        target,
      );
    } catch (err) {
      observerThrew = true;
      throw err;
    }
    signal?.throwIfAborted();
    const raw = bytes.toString('utf-8');
    const stripped = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    const textOutcome: { kind: 'text'; text: string; closeWarning?: string } = {
      kind: 'text',
      text: stripped.replace(/\r\n/g, '\n'),
    };
    mutableOutcome = textOutcome;
    return textOutcome;
  } catch (err) {
    if (observerThrew) throw err;
    signal?.throwIfAborted();
    const code = err instanceof Error ? (err as NodeJS.ErrnoException).code : undefined;
    if (code === 'ENOENT')
      return refuse('race-detected', 'chapter source vanished mid-read (absence not proven)');
    return refuse(
      'unreadable',
      `chapter source read failed (${code ?? 'unknown'}): ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    if (fh !== undefined) {
      try {
        await fh.close();
      } catch (err) {
        closeFailure = `fd close failed: ${err instanceof Error ? err.message : String(err)}`;
        getLogger().warn(
          `chapterSourceReadAsync close failure (${projectDir} chapters/${chapterId}.md): ${closeFailure}`,
        );
      }
      if (closeFailure !== undefined && mutableOutcome !== undefined) {
        if (mutableOutcome.kind === 'text') {
          mutableOutcome.closeWarning = closeFailure;
        } else {
          mutableOutcome.detail = `${mutableOutcome.detail}; ${closeFailure}`;
        }
      }
    }
  }
}

export function readChapterSourceChecked(
  projectDir: string,
  chapterId: string,
  observeRaw?: (
    bytes: Buffer,
    source: import('@closure/shared-contracts').PiNativeConsumedFileState,
    sourcePath: string,
  ) => void,
  signal?: AbortSignal,
): ChapterSourceReadOutcome {
  signal?.throwIfAborted();
  if (!chapterSourceIdLexical(chapterId)) {
    return {
      kind: 'unavailable',
      reason: 'guard-refused',
      detail: `chapter id fails lexical containment (traversal/separator/ADS/control-char${process.platform === 'win32' ? '/reserved device name' : ''})`,
    };
  }
  const fold = winFoldPath();
  let realChapters: string;
  let chaptersIdentity: string;
  {
    // gate-v4：根不可建立 ≠ 章缺席——项目根/chapters 根缺失或解析失败一律 unavailable
    // （root-unavailable）；`absent` 只保留给「根仍合格前提下的单章确认 ENOENT」。
    let realProject: string;
    try {
      realProject = realpathSync(projectDir);
    } catch (err) {
      if (err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        return {
          kind: 'unavailable',
          reason: 'boundary',
          detail:
            'registered project root missing/unresolvable - chapter absence not provable (root-unavailable)',
        };
      }
      return {
        kind: 'unavailable',
        reason: 'unreadable',
        detail: `project root resolution failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    try {
      const resolved = realpathSync(path.resolve(projectDir, 'chapters'));
      const foldedProject = fold(realProject);
      if (
        !fold(resolved).startsWith(
          foldedProject.endsWith('/') ? foldedProject : `${foldedProject}/`,
        )
      ) {
        return {
          kind: 'unavailable',
          reason: 'boundary',
          detail:
            'resolved chapters directory escapes the registered project root (chapters-only junction/alias is not a whole-project alias)',
        };
      }
      realChapters = resolved;
    } catch (err) {
      if (err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        return {
          kind: 'unavailable',
          reason: 'boundary',
          detail:
            'chapters root missing under the registered project - chapter absence not provable (root-unavailable)',
        };
      }
      return {
        kind: 'unavailable',
        reason: 'unreadable',
        detail: `chapters root resolution failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    let chaptersStat;
    try {
      chaptersStat = statSync(realChapters, { bigint: true });
    } catch {
      return {
        kind: 'unavailable',
        reason: 'race-detected',
        detail:
          'chapters root vanished after resolution (rename/swap detected) - chapter absence not proven',
      };
    }
    if (!chaptersStat.isDirectory()) {
      return {
        kind: 'unavailable',
        reason: 'boundary',
        detail: 'resolved chapters path is not a directory',
      };
    }
    const provenChaptersIdentity = provenStatIdentity(chaptersStat);
    if (provenChaptersIdentity === undefined) {
      return {
        kind: 'unavailable',
        reason: 'unreadable',
        detail:
          'chapters root file identity not provable on this platform/filesystem (dev/ino unavailable) - refusing approximate boundary proof',
      };
    }
    chaptersIdentity = provenChaptersIdentity;
  }
  const target = path.join(realChapters, `${chapterId}.md`);
  let fd: number | undefined;
  let closeFailure: string | undefined;
  let observerThrew = false;
  let mutableOutcome:
    | { kind: 'text'; text: string; closeWarning?: string }
    | {
        kind: 'unavailable';
        reason: 'guard-refused' | 'boundary' | 'unreadable' | 'race-detected';
        detail: string;
      }
    | undefined;
  // FD 打开后的拒收走 refuse()：登记 mutableOutcome，finally 里把 close 失败如实并入结果。
  const refuse = (
    reason: 'boundary' | 'unreadable' | 'race-detected',
    detail: string,
  ): ChapterSourceReadOutcome => {
    const outcome: ChapterSourceReadOutcome = { kind: 'unavailable', reason, detail };
    mutableOutcome = outcome;
    return outcome;
  };
  try {
    let targetStat;
    try {
      targetStat = lstatSync(target, { bigint: true });
    } catch (err) {
      if (err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        // 目标缺席：chapters 根身份仍完好才是真缺席；根同时被动过 = swap 竞态（缺席未证明）。
        try {
          if (provenStatIdentity(statSync(realChapters, { bigint: true })) !== chaptersIdentity) {
            return refuse(
              'race-detected',
              'chapters root changed while reading (rename/swap detected) - source absence not proven',
            );
          }
        } catch {
          return refuse(
            'race-detected',
            'chapters root vanished while reading (rename/swap detected) - source absence not proven',
          );
        }
        return { kind: 'absent' };
      }
      throw err;
    }
    if (!targetStat.isFile()) {
      return refuse(
        'boundary',
        `final chapter path is a ${targetStat.isSymbolicLink() ? 'symlink/junction' : 'non-regular entry'} (reparse alias refused)`,
      );
    }
    const targetIdentity = provenStatIdentity(targetStat);
    if (targetIdentity === undefined) {
      return refuse(
        'unreadable',
        'chapter file identity not provable on this platform/filesystem (dev/ino unavailable) - refusing approximate boundary proof',
      );
    }
    fd = openSync(target, 'r');
    const fdStat = fstatSync(fd, { bigint: true });
    if (!fdStat.isFile()) {
      return refuse('boundary', 'opened chapter source is not a regular file');
    }
    const fdIdentity = provenStatIdentity(fdStat);
    if (fdIdentity === undefined) {
      return refuse(
        'unreadable',
        'opened chapter file identity not provable on this platform/filesystem (dev/ino unavailable) - refusing approximate boundary proof',
      );
    }
    if (fdIdentity !== targetIdentity || fdStat.size !== targetStat.size) {
      return refuse(
        'race-detected',
        'opened file identity differs from the validated target (path swapped between check and open)',
      );
    }
    // toctou-01 复验：打开后、读取前——chapters 根与目标身份必须仍是校验时的同一实体。
    try {
      const realChaptersNow = realpathSync(path.resolve(projectDir, 'chapters'));
      if (
        fold(realChaptersNow) !== fold(realChapters) ||
        provenStatIdentity(statSync(realChaptersNow, { bigint: true })) !== chaptersIdentity
      ) {
        return refuse(
          'race-detected',
          'chapters root was replaced after validation (rename/junction swap) - refusing pathname-derived read',
        );
      }
      if (provenStatIdentity(lstatSync(target, { bigint: true })) !== fdIdentity) {
        return refuse(
          'race-detected',
          'chapter target identity changed after open (path swapped) - refusing pathname-derived read',
        );
      }
    } catch {
      return refuse(
        'race-detected',
        'post-open identity revalidation failed (rename/swap detected)',
      );
    }
    // 读取已验证 FD（不重走路径名）。缓冲按校验时 size 预留（BigInt→Number 无损受检转换），读到 EOF 为止。
    const intendedSize = checkedSizeNumber(fdStat.size);
    if (intendedSize === undefined) {
      return refuse(
        'unreadable',
        `chapter source size not exactly convertible/allocatable (corrupt or absurd stat witness: ${fdStat.size}B)`,
      );
    }
    const buffer = Buffer.alloc(Math.max(intendedSize, 1));
    let total = 0;
    for (;;) {
      signal?.throwIfAborted();
      const n = readSync(fd, buffer, total, Math.min(64 * 1024, buffer.length - total), total);
      signal?.throwIfAborted();
      if (n === 0) break;
      total += n;
      if (total === buffer.length) break;
    }
    // Re-check pinned FD size, identity, and mtimeNs/ctimeNs before consuming raw bytes.
    const postStat = fstatSync(fd, { bigint: true });
    const postIdentity = provenStatIdentity(postStat);
    const timestampWitnessChanged =
      postStat.mtimeNs !== fdStat.mtimeNs || postStat.ctimeNs !== fdStat.ctimeNs;
    if (
      postIdentity !== fdIdentity ||
      postStat.size !== fdStat.size ||
      timestampWitnessChanged ||
      total !== intendedSize
    ) {
      return refuse(
        'race-detected',
        `chapter source changed while being read from the pinned FD (intended ${intendedSize}B, consumed ${total}B, fd now ${postStat.size}B${timestampWitnessChanged ? ', same-FD mtimeNs/ctimeNs witness changed (in-place rewrite detected)' : ''}) - unstable snapshot refused before any raw consumption`,
      );
    }
    signal?.throwIfAborted();
    const bytes = buffer.subarray(0, total);
    try {
      observeRaw?.(
        bytes,
        {
          sha256: createHash('sha256').update(bytes).digest('hex'),
          fingerprint: {
            dev: String(postStat.dev),
            ino: String(postStat.ino),
            size: String(postStat.size),
            mtimeNs: String(postStat.mtimeNs),
            ctimeNs: String(postStat.ctimeNs),
          },
        },
        target,
      );
    } catch (err) {
      observerThrew = true;
      throw err;
    }
    signal?.throwIfAborted();
    const raw = bytes.toString('utf-8');
    const stripped = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    const textOutcome: { kind: 'text'; text: string; closeWarning?: string } = {
      kind: 'text',
      text: stripped.replace(/\r\n/g, '\n'),
    };
    mutableOutcome = textOutcome;
    return textOutcome;
  } catch (err) {
    if (observerThrew) throw err;
    signal?.throwIfAborted();
    const code = err instanceof Error ? (err as NodeJS.ErrnoException).code : undefined;
    if (code === 'ENOENT')
      return refuse('race-detected', 'chapter source vanished mid-read (absence not proven)');
    return refuse(
      'unreadable',
      `chapter source read failed (${code ?? 'unknown'}): ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch (err) {
        // Surface fd close failures via warn + closeWarning/unavailable detail instead of swallowing.
        closeFailure = `fd close failed: ${err instanceof Error ? err.message : String(err)}`;
        getLogger().warn(
          `chapterSourceRead close failure (${projectDir} chapters/${chapterId}.md): ${closeFailure}`,
        );
      }
      if (closeFailure !== undefined && mutableOutcome !== undefined) {
        if (mutableOutcome.kind === 'text') {
          mutableOutcome.closeWarning = closeFailure;
        } else {
          mutableOutcome.detail = `${mutableOutcome.detail}; ${closeFailure}`;
        }
      }
    }
  }
}

/**
 * 读章正文源文件（`chapters/{chapterId}.md`；legacy 便捷包装——`string | undefined`）。内部走
 * readChapterSourceChecked 的全部围界/FD 校验；`text` → 归一化正文（BOM strip + CRLF→LF，mirror
 * setting-md 读取惯例 CR-08-16-104），`absent`/`unavailable` → undefined。**需要区分「确认缺席」
 * 与「不可用」（gate-v3 E4：不可用不得清行）的调用方请直用 readChapterSourceChecked**。
 */
export function readChapterSource(
  projectDir: string,
  chapterId: string,
  observeRaw?: (
    bytes: Buffer,
    source: import('@closure/shared-contracts').PiNativeConsumedFileState,
  ) => void,
): string | undefined {
  const outcome = readChapterSourceChecked(projectDir, chapterId, observeRaw);
  if (outcome.kind === 'text') return outcome.text;
  if (outcome.kind === 'unavailable') {
    getLogger().warn(
      { projectDir, chapterId, reason: outcome.reason, detail: outcome.detail },
      'chapter source read unavailable (guard/boundary/unreadable/race) - legacy wrapper folds to undefined; indexing paths must use the checked outcome',
    );
  }
  return undefined;
}

// ── episode ↔ chapter 映射（canonical 单源取数，mirror mentionLedgerDegrade 抽取形态）──

/** Readonly native parser projection; no migration or corrupt-file quarantine. */
interface EpisodeChapterIndex {
  episodes: Array<{ id: string; index: number }>;
  chapters: Array<{ id: string; sort_order?: number }>;
}

interface EpisodeChapterIndexSnapshot {
  index: EpisodeChapterIndex | null;
  statKey: string | null;
}

function projectYamlStatKey(projectDir: string): string | null {
  try {
    const st = statSync(path.join(projectDir, 'project.yaml'), { bigint: true });
    return `${st.dev.toString()}:${st.ino.toString()}:${st.size.toString()}:${st.mtimeNs.toString()}`;
  } catch {
    return null;
  }
}

export function loadEpisodeChapterIndex(projectDir: string): EpisodeChapterIndex | null {
  const cachedRaw = readCachedRawProjectYamlWithSha(projectDir, { populateOnMiss: true });
  const doc = cachedRaw ? cachedRaw.doc : readNativeChapterProjectDocumentWithSha(projectDir).doc;
  if (doc === null) return null;
  const rawEpisodes = doc.episode_outlines;
  const rawChapters = (doc.novel as { chapters?: unknown } | undefined)?.chapters;
  if (!Array.isArray(rawEpisodes) || !Array.isArray(rawChapters)) return null;
  const episodes = rawEpisodes
    .map((ep) => ep as { id?: unknown; index?: unknown })
    .filter(
      (ep): ep is { id: string; index: number } =>
        typeof ep.id === 'string' && typeof ep.index === 'number',
    );
  const chapters = rawChapters
    .map((ch) => ch as { id?: unknown; sort_order?: unknown })
    .filter((ch): ch is { id: string; sort_order?: number } => typeof ch.id === 'string');
  return { episodes, chapters };
}

function captureEpisodeChapterIndexSnapshot(projectDir: string): EpisodeChapterIndexSnapshot {
  try {
    const statKey = projectYamlStatKey(projectDir);
    const index = loadEpisodeChapterIndex(projectDir);
    return { index, statKey };
  } catch {
    return { index: null, statKey: null };
  }
}

function readEpisodeMetaForChapter(
  projectDir: string,
  chapterId: string,
  preloaded?: EpisodeChapterIndexSnapshot,
): { episodeId?: string; episodeIndex: number | null } {
  let idx: EpisodeChapterIndex | null;
  if (
    preloaded &&
    preloaded.statKey !== null &&
    projectYamlStatKey(projectDir) === preloaded.statKey
  ) {
    idx = preloaded.index;
  } else {
    idx = loadEpisodeChapterIndex(projectDir);
  }
  if (idx === null) return { episodeIndex: null };
  const episodeId = resolveEpisodeIdForChapter(idx.episodes, idx.chapters, chapterId);
  if (episodeId === undefined) return { episodeIndex: null };
  const episodeIndex = idx.episodes.find((ep) => ep.id === episodeId)?.index ?? null;
  return { episodeId, episodeIndex };
}

export async function resolveEpisodeMetaForChapter(
  projectDir: string,
  chapterId: string,
  preloaded?: EpisodeChapterIndexSnapshot,
): Promise<{ episodeId?: string; episodeIndex: number | null }> {
  try {
    return readEpisodeMetaForChapter(projectDir, chapterId, preloaded);
  } catch {
    return { episodeIndex: null };
  }
}

/**
 * episodeId → chapterId（synopsis 联动的反向映射，chapterSummaryIndexer 消费）。
 * resolveChapterIdForEpisode 单源；映射失败 → undefined（联动 no-op，不猜）。
 */
export async function resolveChapterIdForEpisodeInProject(
  projectDir: string,
  episodeId: string,
): Promise<string | undefined> {
  try {
    const idx = await loadEpisodeChapterIndex(projectDir);
    if (idx === null) return undefined;
    return resolveChapterIdForEpisode(idx.episodes, idx.chapters, episodeId);
  } catch {
    return undefined;
  }
}

/**
 * 读该章 synopsis（chunk contextual prefix 的来源，design §2.1）。closure_chapter_summary 经
 * listChapterSummaries（坏 JSON 行跳过——CR-E6 容错）→ summary.synopsis。无摘要行/无 synopsis/
 * 空白 → undefined（prefix 退化，纯代码不合成梗概——mirror degradedNote 哲学）。
 *
 * task2 S5（2026-10-21）导出：chapterIndexQualification 以**同源 synopsis 取数**复算期望
 * content_hash（资格判定与 reindexChapter 组料必须单源，两处各读会漂移）。
 */
export function readChapterSynopsis(
  projectId: string,
  episodeId: string | undefined,
): string | undefined {
  if (episodeId === undefined) return undefined;
  const rows = listChapterSummaries(projectId, { episodeIds: [episodeId] });
  const synopsis = rows[0]?.summary.synopsis;
  const trimmed = typeof synopsis === 'string' ? synopsis.trim() : '';
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * reindexChapter 结果（watcher/backfill 观测 + 测试断言面）。
 * task2（2026-10-22 channel fix，auditor6）：`superseded` = embed await 期间源/装配已变或另一轮
 * 索引已发布——本次迟到结果不落库（不把旧组料发布成当前、不覆写更新一代）；触发方自己的后续
 * reindex 会按新组料走全路径，无自动重跑（不产生未预算的付费重嵌）。
 */
export type ChapterReindexOutcome =
  'written' | 'hash-skip' | 'missing' | 'empty' | 'superseded' | 'unavailable';

export interface ChapterReindexResult {
  outcome: ChapterReindexOutcome;
  /** 分块器产出的 chunk 数（missing 时 0）。 */
  chunkCount: number;
}

// ── E5（CR 2026-08-20）：vec 清理改 vector_id 前缀删 ──
//
// 旧实现先查 closure_entry 旧行 entry_id 再逐行点删 entry_vec——依赖「entry 行与 vec 行同生共死」。
// 该依赖在 vec 扩展不可用窗口期被打破：清理门控 isSqliteVecAvailable（扩展缺失时 entry_vec 表本身
// 不存在，跳过删除），entry 行照删 → 扩展恢复后同章 reindex INSERT 同 vector_id PK → **UNIQUE 冲突
// 使该章索引永久失败循环**。前缀删不依赖 closure_entry 查询：`LIKE '${projectId}:${chapterId}#c%'`
// 恰覆盖该章全部 chunk 向量（vector_id = entry_id = `${projectId}:${chapterId}#c${n}`），残留孤儿
// vec 行一并清掉。⚠️ LIKE 通配符转义：chapterId 约定 [\w-]+ 含 `_`（单字符通配符）——未转义的
// `ch_001` 会误删 `chX001` 的行（Electron 探针实证 + escapeLike 惯例，worldStateRepository CR-7）。
// ⚠️ 病理残留面：另一章 stem 字面以 `<本章stem>#c` 开头（如文件名 `ch_001#c5.md`）会被本前缀误删
// ——病理性文件名 + 下轮 rebuild 自愈，接受（dispatch 处方形态）。
type ChapterWorkRefusal = 'superseded' | 'unavailable';
type ChapterWorkAdmission = (() => ChapterWorkRefusal | undefined) & { readonly root?: string };

/** Capture once before source consumption/queueing; keep the synchronous F1 resolver for SQL. */
async function captureChapterWorkAdmission(
  projectId: string,
  projectDir: string,
): Promise<ChapterWorkAdmission> {
  // Lazy loading avoids an eager indexer -> observer -> model/config -> indexer cycle.
  const { resolveProjectWorkIdentity } = await import('../fs/sourceObserver');
  const fold = winFoldPath();
  const read = () => {
    try {
      const registration = getProjectById(projectId);
      if (registration?.path === undefined || registration.deletedAt !== undefined)
        return undefined;
      const current = resolveProjectWorkIdentity(registration.path);
      if (!current.ok) return undefined;
      const realProject = realpathSync(projectDir);
      const realRegistered = realpathSync(registration.path);
      const projectStat = statSync(realProject, { bigint: true });
      const registeredStat = statSync(realRegistered, { bigint: true });
      const rootIdentity = provenStatIdentity(projectStat);
      const registeredIdentity = provenStatIdentity(registeredStat);
      if (
        !projectStat.isDirectory() ||
        !registeredStat.isDirectory() ||
        rootIdentity === undefined ||
        registeredIdentity === undefined
      )
        return undefined;
      return {
        identity: current.identity,
        root: fold(realProject),
        rootIdentity,
        registeredRoot: fold(realRegistered),
        registeredIdentity,
        directRegistryId: getProject(path.resolve(projectDir))?.projectId,
      };
    } catch (err) {
      getLogger().warn(
        { projectId, err: (err instanceof Error ? err.message : String(err)).slice(0, 1024) },
        'chapter chunk work admission: identity read failed - existing rows preserved',
      );
      return undefined;
    }
  };
  const original = read();
  if (original === undefined) return () => 'unavailable';
  const boundToWriter = (value: typeof original) =>
    value.identity.registryId === projectId &&
    (value.directRegistryId === undefined || value.directRegistryId === projectId) &&
    value.root === value.registeredRoot &&
    value.rootIdentity === value.registeredIdentity;
  if (!boundToWriter(original)) return () => 'superseded';
  return Object.assign(
    (): ChapterWorkRefusal | undefined => {
      const current = read();
      if (current === undefined) return 'unavailable';
      if (
        !boundToWriter(current) ||
        !sameWorkIdentity(original.identity, current.identity) ||
        current.root !== original.root ||
        current.rootIdentity !== original.rootIdentity
      )
        return 'superseded';
      return undefined;
    },
    { root: original.root },
  );
}

/** 删除一章的全部 chunk 行（closure_entry 触发器同步清 entry_fts）+ 对应 entry_vec 行。单事务。 */
function deleteChapterChunkRows(
  projectId: string,
  projectDir: string,
  chapterId: string,
  admission: ChapterWorkAdmission,
  premise: 'missing' | 'empty' | 'orphan',
): ChapterWorkRefusal | undefined {
  const db = getDb();
  return db.transaction(() => {
    const refused = admission();
    if (refused !== undefined) return refused;
    const source = readChapterSourceChecked(projectDir, chapterId);
    if (source.kind === 'unavailable') return 'unavailable';
    if (premise === 'empty') {
      if (
        source.kind !== 'text' ||
        chunkChapterNative(
          resolveChapterIndexContent(projectDir, chapterId, source.text).indexableText,
        ).length !== 0
      )
        return 'superseded';
    } else {
      if (source.kind !== 'absent') return 'superseded';
      if (premise === 'orphan') {
        try {
          if (readChapterStems(projectDir).includes(chapterId)) return 'superseded';
        } catch (err) {
          getLogger().warn(
            {
              projectId,
              chapterId,
              err: (err instanceof Error ? err.message : String(err)).slice(0, 1024),
            },
            'chapter chunk rebuild: orphan source enumeration unavailable - existing rows preserved',
          );
          return 'unavailable';
        }
      }
    }
    // E5：vec 清理走 vector_id 前缀删（不依赖 closure_entry 旧行查询——孤儿 vec 行也清）。
    invalidateSdkNwmProject(db, projectId, Date.now());

    db.prepare(
      "DELETE FROM closure_entry WHERE project_id=? AND source_kind='chapter' AND chapter_id=?",
    ).run(projectId, chapterId);
  })();
}

/**
 * 重索引一章正文（watcher / backfill / synopsis 联动的公共入口）。幂等 + content-hash skip：
 * 组料（正文 + synopsis）未变 → no-op（`hash-skip`，零 embed 成本——synopsis 是组料维度，梗概
 * 变更同样触发重嵌，design §2.1 复审缺漏 #3）。
 * - outcome 语义：`written` = 行已（重）写；`hash-skip` = 组料未变 no-op；`missing` = 文件不存在
 * （orphan 清行，mirror reindexAssetDelete）；`empty` = 空章/纯标记章（零 chunk 合法，清行）。
 *
 * embed 批量单调用（整章组料一次 embedBatch）；无模型/失败/维度不符/prevailing-model 不匹配 →
 * FTS-only（pending_embed：content_hash NULL，下次调用重试）。永不因 embed 抛（log + 降级）；
 * db 写错误向上传播由调用方（watcher/backfill 的 per-chapter try/catch）容错。
 */
export async function reindexChapter(
  projectId: string,
  projectDir: string,
  chapterId: string,
  deps: ChapterReindexDeps = {},
): Promise<ChapterReindexResult> {
  const admission = await captureChapterWorkAdmission(projectId, projectDir);
  return reindexAdmittedChapter(projectId, projectDir, chapterId, deps, admission);
}

async function reindexAdmittedChapter(
  projectId: string,
  projectDir: string,
  chapterId: string,
  deps: ChapterReindexDeps,
  admission: ChapterWorkAdmission,
  preloadedIndex?: EpisodeChapterIndexSnapshot,
): Promise<ChapterReindexResult> {
  deps.signal?.throwIfAborted();
  const refused = admission();
  if (refused !== undefined) return { outcome: refused, chunkCount: 0 };

  const db = getDb();
  ensureClosureEntryRatingScopeColumn(db);

  // 1. 读源文件（归一后全文——分块/hash 基准一致；围界+FD 校验见 readChapterSourceChecked）。
  //    gate-v3 E4：确认 ENOENT（absent）→ orphan 清行；围界拒/越界/不可读/竞态检出
  //    （unavailable）→ **不清行**（读失败 ≠ 已证缺席），outcome 'unavailable' 如实上报。
  const source = await readChapterSourceCheckedAsync(projectDir, chapterId, undefined, deps.signal);
  if (source.kind === 'unavailable') {
    getLogger().warn(
      { projectId, chapterId, reason: source.reason, detail: source.detail },
      'chapter chunk reindex: source unavailable (guard/boundary/unreadable/race) - existing rows preserved',
    );
    return { outcome: 'unavailable', chunkCount: 0 };
  }
  if (source.kind === 'absent') {
    const refused = deleteChapterChunkRows(projectId, projectDir, chapterId, admission, 'missing');
    return { outcome: refused ?? 'missing', chunkCount: 0 };
  }
  const text = source.text;

  // 2. 章元数据（episode 映射 + synopsis 组料维度 + 双轨隔离 rating_scope + 写前剥离内联受限块）。
  const { episodeId, episodeIndex } = await resolveEpisodeMetaForChapter(
    projectDir,
    chapterId,
    preloadedIndex,
  );
  const { ratingScope: chapterRatingScope, indexableText } = resolveChapterIndexContent(
    projectDir,
    chapterId,
    text,
  );
  const rawSynopsis = readChapterSynopsis(projectId, episodeId);
  const synopsis = rawSynopsis
    ? sanitizeIndexableTextForScope(rawSynopsis, chapterRatingScope) || undefined
    : undefined;
  const hash = computeChapterAssemblyHash(synopsis, indexableText, episodeIndex);
  // Synchronous observation after metadata awaits and after the final work-admission read.
  const assemblyCurrent = (): ChapterWorkRefusal | undefined => {
    try {
      const currentMeta = readEpisodeMetaForChapter(projectDir, chapterId, preloadedIndex);
      const currentSource = readChapterSourceChecked(projectDir, chapterId, undefined, deps.signal);
      if (currentSource.kind === 'unavailable') return 'unavailable';
      if (currentSource.kind !== 'text' || currentMeta.episodeId !== episodeId) return 'superseded';
      const curResolved = resolveChapterIndexContent(projectDir, chapterId, currentSource.text);
      const curRawSyn = readChapterSynopsis(projectId, currentMeta.episodeId);
      const curSyn = curRawSyn
        ? sanitizeIndexableTextForScope(curRawSyn, curResolved.ratingScope) || undefined
        : undefined;
      if (
        curResolved.ratingScope !== chapterRatingScope ||
        computeChapterAssemblyHash(curSyn, curResolved.indexableText, currentMeta.episodeIndex) !==
          hash
      )
        return 'superseded';
      return undefined;
    } catch (err) {
      if (deps.signal?.aborted) throw err;
      getLogger().warn(
        {
          projectId,
          chapterId,
          err: (err instanceof Error ? err.message : String(err)).slice(0, 1024),
        },
        'chapter chunk reindex: assembly read failed - existing rows preserved',
      );
      return 'unavailable';
    }
  };
  const afterMetadata = admission() ?? assemblyCurrent();
  if (afterMetadata !== undefined) return { outcome: afterMetadata, chunkCount: 0 };

  // 3. 分块（S2 纯函数）+ schema 校验。
  const chunks = chunkChapterNative(indexableText).map((c, i) => {
    const parsed = chapterChunkSchema.safeParse(c);
    if (!parsed.success) {
      throw new Error(
        `chapter chunk reindex: chunker produced a schema-invalid chunk (chapter=${chapterId}, position=${i}): ${parsed.error.issues
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join('; ')}`,
      );
    }
    return parsed.data;
  });
  if (chunks.length === 0) {
    // 空章/纯标记章：零 chunk 合法，但旧 chunk 行必须清（重写成空 = 旧段全 stale）。
    const refused = deleteChapterChunkRows(projectId, projectDir, chapterId, admission, 'empty');
    return { outcome: refused ?? 'empty', chunkCount: 0 };
  }

  // 4. 章级组料 hash（正文 + synopsis + 章序）。B3E3（CR 2026-08-20）：**chapterIndex 进 hash**——
  //    大纲重排/插章后 chapter_index 列与 name（`第N章·段M`）会 stale，rebuild 的 hash-skip 修不了
  //    （组料未变即跳过）——章序维度入 hash 让重排触发重嵌（mirror 摘要行 hashPayload 的 index
  //    维度，chapterSummaryIndexer）。hash 只在整章向量落齐时写，pending_embed NULL 语义 = 章级
  //    重试粒度。
  // task2 S5 review（AA#8）：公式单源化——资格层（chapterIndexQualification）复用本 helper，
  //    两处各写公式会漂移，漂移 = 假 current。
  const existing = db
    .prepare(
      "SELECT content_hash, rating_scope FROM closure_entry WHERE project_id=? AND source_kind='chapter' AND chapter_id=? LIMIT 1",
    )
    .get(projectId, chapterId) as
    | { content_hash: string | null; rating_scope?: string | null }
    | undefined;
  const ratingScopeConverged = (existing?.rating_scope ?? 'general') === chapterRatingScope;
  let currentVectors = !deps.force && existing?.content_hash === hash && ratingScopeConverged;
  for (let i = 0; currentVectors && i < chunks.length; i++)
    currentVectors = await hasCurrentVectorProjection(
      'entry',
      chapterEntryId(projectId, chapterId, i),
      VECTOR_POLICIES.chapters,
    );
  if (
    currentVectors &&
    (
      await qualifyWriterEntries(
        'entry',
        chunks.map((_, i) => chapterEntryId(projectId, chapterId, i)),
      )
    ).length === chunks.length
  ) {
    const refused = admission() ?? assemblyCurrent();
    return refused === undefined
      ? { outcome: 'hash-skip', chunkCount: chunks.length }
      : { outcome: refused, chunkCount: 0 };
  }

  // 5. 批量 embed——事务外、best-effort（mirror 家族：模型门 + 维度门 + 全章 all-or-nothing）。
  const indexTexts = chunks.map((c) => buildChunkIndexText(c.text, synopsis));
  const vectorSource = await captureVectorSource(projectId, [
    { domain: 'chapter-file', sourceId: chapterId },
    ...(synopsis && episodeId ? [{ domain: 'chapter-summary' as const, sourceId: episodeId }] : []),
  ]);
  const prepared = await prepareWriterVectors(
    vectorSource,
    VECTOR_POLICIES.chapters,
    hash,
    chunks.map((chunk, i) => ({
      entryId: chapterEntryId(projectId, chapterId, i),
      vectorId: chapterEntryId(projectId, chapterId, i),
      kind: 'chunk',
      title: '',
      text: indexTexts[i]!,
      occurrence: String(i),
      provenance: {
        chapterId,
        chapterIndex: episodeIndex,
        charStart: chunk.charStart,
        charEnd: chunk.charEnd,
        paraStart: chunk.paraStart,
        paraEnd: chunk.paraEnd,
      },
    })),
  );
  try {
    const vectors = prepared.vectors;
    const modelId = prepared.modelId;
    // ── 5b. 发布边界复验（task2 2026-10-22 channel fix，auditor6）──
    // embed 是真实异步窗口（网络付费调用）：期间章文件可能被编辑/删除、synopsis/章序变更、或
    // 另一轮 reindex 已把更新组料发布落库。迟到结果无条件发布会把旧组料冒充当前事实、或覆写
    // 更新一代（A→B→A 交错）。发布事务前绑定真实消费源复核：
    //  - 文件已删 → 按 missing 清行（诚实缺源）；
    //  - 边界组料 hash ≠ 步骤 4 消费 hash → superseded（本次作废，触发方后续 reindex 走全路径）；
    //  - 章行基线变了（另一轮已发布：行内容 hash 或行存在性翻转）→ superseded（不覆写更新一代）。
    //  无自动重跑（不产生未预算的付费重嵌）；source receipts/pending_embed 语义不变。
    {
      const boundaryAdmission = admission();
      if (boundaryAdmission !== undefined) return { outcome: boundaryAdmission, chunkCount: 0 };
      const boundary = readChapterSourceChecked(projectDir, chapterId);
      if (boundary.kind === 'unavailable') {
        // gate-v3 E4：边界读不可用 ≠ 缺席——不清行、不发布迟到结果（readChapterSourceChecked 的
        // FD 身份复验同时把 rename+junction swap（toctou-01）折叠进同一 unavailable 判定）。
        getLogger().warn(
          { projectId, chapterId, reason: boundary.reason, detail: boundary.detail },
          'chapter chunk reindex: boundary source unavailable during embed await - late result discarded, existing rows preserved',
        );
        return { outcome: 'unavailable', chunkCount: 0 };
      }
      if (boundary.kind === 'absent') {
        const refused = deleteChapterChunkRows(
          projectId,
          projectDir,
          chapterId,
          admission,
          'missing',
        );
        return { outcome: refused ?? 'missing', chunkCount: 0 };
      }
      const boundaryResolved = resolveChapterIndexContent(projectDir, chapterId, boundary.text);
      const boundaryMeta = await resolveEpisodeMetaForChapter(
        projectDir,
        chapterId,
        preloadedIndex,
      );
      const boundaryRawSyn = readChapterSynopsis(projectId, boundaryMeta.episodeId);
      const boundarySynopsis = boundaryRawSyn
        ? sanitizeIndexableTextForScope(boundaryRawSyn, boundaryResolved.ratingScope) || undefined
        : undefined;
      const boundaryHash = computeChapterAssemblyHash(
        boundarySynopsis,
        boundaryResolved.indexableText,
        boundaryMeta.episodeIndex,
      );
      if (boundaryResolved.ratingScope !== chapterRatingScope || boundaryHash !== hash) {
        getLogger().warn(
          { projectId, chapterId, consumedHash: hash, boundaryHash },
          'chapter chunk reindex: assembly changed during embed await - late result discarded (superseded)',
        );
        return { outcome: 'superseded', chunkCount: 0 };
      }
      const existingAtBoundary = db
        .prepare(
          "SELECT content_hash FROM closure_entry WHERE project_id=? AND source_kind='chapter' AND chapter_id=? LIMIT 1",
        )
        .get(projectId, chapterId) as { content_hash: string | null } | undefined;
      if (existingAtBoundary?.content_hash !== existing?.content_hash) {
        getLogger().warn(
          {
            projectId,
            chapterId,
            baselineHash: existing?.content_hash ?? null,
            boundaryRowHash: existingAtBoundary?.content_hash ?? null,
          },
          'chapter chunk reindex: another publication landed during embed await - late result discarded (superseded)',
        );
        return { outcome: 'superseded', chunkCount: 0 };
      }
    }

    // 6. 单 WAL 事务：DELETE 旧章行（entry + vec）+ INSERT 新行。⚠️ S10 教训：INSERT 多列逐列点数
    //    ——closure_entry 现 20 列（本 INSERT 显式列 19 + updated_at），entry_vec 9 列，用显式列名
    //    清单常量核对。
    const namePrefix = episodeIndex !== null ? `第${episodeIndex + 1}章` : chapterId;
    const summaryZoom = truncateSynopsisForSummary(synopsis);
    const publicationRefusal = db.transaction(() => {
      const refused = admission() ?? assemblyCurrent();
      if (refused !== undefined) return refused;
      prepared.assertCurrent();
      invalidateSdkNwmProject(db, projectId, Date.now());
      if (!deps.force && !vectors && existing?.content_hash === hash) {
        const refresh =
          db.prepare(`UPDATE closure_entry SET entry_type='chapter',name=?,body_text=?,summary_text=?,
          chapter_index=?,char_start=?,char_end=?,para_start=?,para_end=?,index_text=?,rating_scope=?
          WHERE project_id=? AND entry_id=? AND source_kind=? AND chapter_id=?`);
        for (const [i, chunk] of chunks.entries())
          refresh.run(
            `${namePrefix}·段${i + 1}`,
            chunk.text,
            summaryZoom,
            episodeIndex,
            chunk.charStart,
            chunk.charEnd,
            chunk.paraStart,
            chunk.paraEnd,
            indexTexts[i]!,
            chapterRatingScope,
            projectId,
            chapterEntryId(projectId, chapterId, i),
            CHAPTER_SOURCE_KIND,
            chapterId,
          );
        prepared.publish(hash);
        return;
      }
      // E5：vec 清理走 vector_id 前缀删（同 deleteChapterChunkRows——孤儿 vec 行也清，防 PK 冲突
      // 死循环）。

      db.prepare(
        "DELETE FROM closure_entry WHERE project_id=? AND source_kind='chapter' AND chapter_id=?",
      ).run(projectId, chapterId);

      // 列序：entry_id, project_id, entry_type, source_kind, name, body_text, visibility, status,
      // summary_text, content_hash, model, dim, chapter_id, chapter_index, char_start, char_end,
      // para_start, para_end, index_text, rating_scope, updated_at（= 20 绑定 + datetime('now')）。
      const insertEntry = db.prepare(
        `INSERT INTO closure_entry
           (entry_id, project_id, entry_type, source_kind, name, body_text, visibility, status,
            summary_text, content_hash, model, dim,
            chapter_id, chapter_index, char_start, char_end, para_start, para_end, index_text, rating_scope, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))`,
      );
      // 列序：vector_id, project_id, entry_id, entry_type, source_kind, vector_kind, status,
      // visibility, embedding（= 9 绑定）。CR-005：status/visibility 物化 metadata——chunk 行
      // closure_entry 侧 status 为 NULL（正文无卡状态），vec0 TEXT 列拒 NULL → '' sentinel（S1
      // 探针定论：'' 在 `= '具体值'` 下与 SQL NULL 同为不匹配，belt 语义对齐）。
      for (const [i, chunk] of chunks.entries()) {
        // B5：数组位 i 是唯一寻址键（chunks[i] → indexTexts[i] → vectors[i] 按位 zip；entry_id 也
        // 用位序）——上游 fail-loud schema 门保证 chunks 数组与组料/向量逐位对齐，不再消费
        // chunk.index 字段（错位面清零）。
        const entryId = chapterEntryId(projectId, chapterId, i);
        insertEntry.run(
          entryId,
          projectId,
          'chapter', // entry_type = 'chapter'（来源即类型，design §2.2）
          CHAPTER_SOURCE_KIND,
          `${namePrefix}·段${i + 1}`,
          chunk.text,
          'known',
          null,
          summaryZoom,
          vectors ? hash : null,
          modelId,
          vectors && vectors[i] ? vectors[i]!.length : null,
          chapterId,
          episodeIndex,
          chunk.charStart,
          chunk.charEnd,
          chunk.paraStart,
          chunk.paraEnd,
          indexTexts[i]!,
          chapterRatingScope,
        );
      }
      prepared.publish(hash);
    })();
    return publicationRefusal === undefined
      ? { outcome: 'written', chunkCount: chunks.length }
      : { outcome: publicationRefusal, chunkCount: 0 };
  } finally {
    prepared.dispose();
  }
}

/**
 * 全量重建一章索引底座（项目打开 backfill / 手动 rebuild / 测试）：扫 chapters/*.md 逐章
 * reindexChapter + orphan 清理（db 有章行但文件不在）。hash skip 让未变章零成本——全量重扫的
 * 取舍：免 db 行 ↔ 文件 mtime/hash 预对照的复杂度（分块 + 哈希本身是纯内存快操作，贵的是 embed
 * 而 skip 已挡住）。
 */
function readChapterStems(projectDir: string): string[] {
  const dir = path.join(projectDir, 'chapters');
  return existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => !isMacosSystemJunkName(f) && f.toLowerCase().endsWith('.md') && f.length > 3)
        .map((f) => f.slice(0, -3))
        .sort()
    : [];
}

async function runRebuildChapterChunks(
  projectId: string,
  projectDir: string,
  deps: ChapterReindexDeps,
  admission: ChapterWorkAdmission,
): Promise<{ reindexed: number; orphaned: number }> {
  deps.signal?.throwIfAborted();
  if (admission() !== undefined) return { reindexed: 0, orphaned: 0 };
  const db = getDb();
  let stems: string[];
  try {
    stems = readChapterStems(projectDir);
  } catch (err) {
    getLogger().warn(
      { projectId, err: (err instanceof Error ? err.message : String(err)).slice(0, 1024) },
      'chapter chunk rebuild: chapter enumeration unavailable - existing rows preserved',
    );
    return { reindexed: 0, orphaned: 0 };
  }
  const onDisk = new Set(stems);

  // 入口一次性捕获 episode ↔ chapter 索引快照并透传给逐章重索引（若中途 project.yaml stat 指纹变化则自动失效重读）。
  const preloadedIndex = captureEpisodeChapterIndexSnapshot(projectDir);

  // orphan 清理：db 章行（chapter_id 列非 NULL）不在盘上 → 清行（含 entry_vec）。
  let orphaned = 0;
  const indexed = db
    .prepare(
      "SELECT DISTINCT chapter_id FROM closure_entry WHERE project_id=? AND source_kind='chapter' AND chapter_id IS NOT NULL",
    )
    .all(projectId) as Array<{ chapter_id: string }>;
  for (const { chapter_id } of indexed) {
    deps.signal?.throwIfAborted();
    if (onDisk.has(chapter_id)) continue;
    try {
      const refused = deleteChapterChunkRows(
        projectId,
        projectDir,
        chapter_id,
        admission,
        'orphan',
      );
      if (refused !== undefined) return { reindexed: 0, orphaned };
      orphaned++;
    } catch (err) {
      if (deps.signal?.aborted) throw err;
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err), projectId, chapterId: chapter_id },
        'chapter chunk rebuild: orphan delete failed - continuing',
      );
    }
  }

  // 逐章重索引（hash skip 未变章 no-op；每章 setImmediate 让步 + signal 守卫；单章失败 warn 继续）。
  let reindexed = 0;
  const total = stems.length;
  for (let i = 0; i < total; i++) {
    const chapterId = stems[i]!;
    await yieldToEventLoop(undefined, deps.signal ? { signal: deps.signal } : undefined);
    deps.signal?.throwIfAborted();
    try {
      if (admission() !== undefined) break;
      const result = await reindexAdmittedChapter(
        projectId,
        projectDir,
        chapterId,
        deps,
        admission,
        preloadedIndex,
      );
      if (result.outcome === 'written') {
        reindexed++;
      }
      deps.onProgress?.(i + 1, total);
    } catch (err) {
      if (deps.signal?.aborted) throw err;
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err), projectId, chapterId },
        'chapter chunk rebuild: per-chapter reindex failed - continuing',
      );
      deps.onProgress?.(i + 1, total);
    }
  }
  return { reindexed, orphaned };
}

/**
 * Per-project 串行化包装（mirror reindexAllSettingMd F5/EDGE-2）：并发 **rebuild** 经 in-flight
 * Map 链到前一个 promise 后（settle 后重扫最新盘面），防 stale 复活（同 project 双 rebuild 并发
 * 时后者看到前者的落行）。
 *
 * 串行化范围如实声明（B2E2，2026-08-20 用户裁决重定性）：**仅 rebuild↔rebuild** 经本链串行。
 * watcher flush / 摘要物化 synopsis 联动的 reindexChapter 与 rebuild 可并行——产品不预设用户
 * API 并发限制（「串行化守 API 并发」的原声明撤回：那是开发过程的 subagent 纪律，非产品约束）。
 * 并发写同章的 stale 复活窗口（A 读旧 → B 读新 → B 写 → A 写旧）由 watcher 下轮文件事件收敛
 * （hash skip 幂等，同内容重写零成本）；Linux fs.watch 降级场景存活到下次项目打开 backfill
 * ——deferred 观察点（dogfood 数据驱动，真出问题再修）。
 */
const inflightRebuilds = new Map<string, Promise<{ reindexed: number; orphaned: number }>>();

export async function rebuildChapterChunks(
  projectId: string,
  projectDir: string,
  deps: ChapterReindexDeps = {},
): Promise<{ reindexed: number; orphaned: number }> {
  const resolved = path.resolve(projectDir);
  const admission = await captureChapterWorkAdmission(projectId, resolved);
  const queueKey = admission.root;
  if (queueKey === undefined || admission() !== undefined) return { reindexed: 0, orphaned: 0 };
  const prior = inflightRebuilds.get(queueKey);
  if (prior) {
    const chained = prior.then(
      () => runRebuildChapterChunks(projectId, resolved, deps, admission),
      () => runRebuildChapterChunks(projectId, resolved, deps, admission),
    );
    inflightRebuilds.set(queueKey, chained);
    // B1：清理由 `.then(clear, clear)` 承接（mirror enqueueWork 的 then(run,run) 模式）——
    // `.finally()` 的派生 promise 在外层 reject 时自身 reject 且无人 await = unhandled rejection。
    const clearChained = () => {
      if (inflightRebuilds.get(queueKey) === chained) inflightRebuilds.delete(queueKey);
    };
    chained.then(clearChained, clearChained);
    return chained;
  }
  const current = runRebuildChapterChunks(projectId, resolved, deps, admission);
  inflightRebuilds.set(queueKey, current);
  const clearCurrent = () => {
    if (inflightRebuilds.get(queueKey) === current) inflightRebuilds.delete(queueKey);
  };
  current.then(clearCurrent, clearCurrent);
  return current;
}
