/**
 * File tool handlers — read_file, write_file, list_files, search
 */
import { createHash } from 'node:crypto';
import {
  existsSync,
  readFileSync,
  lstatSync,
  mkdirSync,
  promises as fsPromises,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import {
  scanAndHashDirectoryAsync,
  searchProjectContentAsync,
  searchProjectContentSync,
} from '@closure/native-core';
import {
  WORKSPACE_DIRECTORY_NAME,
  LEGACY_WORKSPACE_DIRECTORY_NAME,
} from '@closure/shared-contracts';
import {
  assertNotDangerousExecutableFile,
  assertNotInternalProjectMetadataPath,
  assertWithinProject,
  isSafePath,
} from '@closure/shell-core/core/pathGuard';
import { notifyUI } from '@closure/shell-core/core/toolNotify';
import { snapshotToLocalHistory } from '@closure/storage-engine/fs/localHistory';
import type { ToolHandler } from './types';
import {
  chapterReadEligibility,
  foldPathForDenyOrKey,
  isMacosSystemJunkName,
  resolveChapterIdForEpisode,
  shouldExcludeChapterFromTrack,
  type ChapterTrackMetadata,
  type EffectiveRatingTrack,
  type NativeReadContext,
  type ProjectSearchResult,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { decodeFileToUtf8 } from '@closure/shared-contracts/fs/decodeText';
import {
  assertNotManagedProjectDocument,
  isManagedProjectDocumentPath,
} from '@closure/storage-engine/ipc/managedProjectDocument';
import {
  chapterIdOfChapterFilePath,
  degradeMentionLedgerForChapterFile,
} from '../../db/mentionLedgerDegrade';
import { computeChapterGateFromReadContext } from './closureHandlers';
import { enrichFactsWithEpisodeRefs } from '../../db/narrativeReadQualification';
import { readReadContextProjectFacts } from '@closure/storage-engine/fs/readContextProjectFacts';
import { getProject, listProjects } from '@closure/storage-engine/db/projectRepository';
import { getDb, openManagedSqliteDatabase } from '@closure/storage-engine/db';
import { qualifySettingLinkIndex } from '../../db/settingLinkQualification';
import { deriveSettingId, parseSettingMd } from '@closure/storage-engine/db/settingMd';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import { effectApplied } from './effectEvidence';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { READ_CONTEXT_UNBOUND_GUIDANCE } from '../readContextRefusalGuidance';
import { nativeEnhancedFileVisible } from '../../runtime/piDurable/nativeEnhancedVisibility';
import { consumeNativeEnhancedDynamicMaterialFile } from '../../runtime/piDurable/nativeEnhancedDynamicMaterial';
import {
  buildProjectChapterTrackMap,
  isShowcaseSandboxTarget,
  readProjectChapterTrackMetadata,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { getLogger } from '@closure/shell-core/logger';
import {
  collectProjectAdultMaterialRelKeys,
  collectProjectAdultVisualAssetRelKeys,
  hasRestrictedFrontmatterDocument,
  isProjectFileAdultRestricted,
  isRestrictedJsonRecord,
  isWriteTargetAdultRestricted,
  pruneRestrictedJsonValue,
  resolveRealPathWithAncestors,
  stripRestrictedTextBlocks,
} from '@closure/shell-core/core/restrictedBlockSanitizer';

/** 批量遍历目录界内判定单点（realpath 前缀比对，与 read_file assertWithinProject 同内核）。 */
function entryWithinProject(projectDir: string, dir: string, name: string): boolean {
  return isSafePath(projectDir, path.join(dir, name));
}

// ── Raw-read operand classification（raw-read scope macro 2026-10-23，required behaviors 1–2）──
// read_file / search 按路径触原始字节。三类操作数是叙事原始源：章文件（chapters/<stem>.md——
// stem 即 chapterId，canonical 映射单源）、聚合文档（project.yaml——编码含未来章在内的全部
// episode 结构）、宿主内部叙事库（当前/旧内部工作区——receipts/captures 携带章字节）。
// r6 root 残差修正：settings/** 不再视为已证非叙事域——settingMdPaths producer 递归索引的
// 是**项目长篇设定散文**（settings/magic/…、settings/lore/… 均为叙事材料），与散记/草稿/
// 任意文件同属未分类操作数。未分类操作数没有已证有界投影：唯一合格形态 = 整书作者计划
// ×作者视角（作者自己的项目材料）；无范围一律拒；有界范围（含作者 POV）也拒——不伪造投影。
// （r5 的「settings 托管 craft-config 域无范围可读」按 root 对 settingMdPaths.ts 实源的
// 判定撤销；旧合成 style/rules fixture 不是安全域证明。）
// 有界范围下聚合/内部文件同样没有已证的有界投影——显式不可用（行为 2）；人物视角没有经
// 证实的披露跨度——不读叙述者的整章原始字节（行为 3）。
type RawOperandDecision = { eligible: true } | { eligible: false; reason: string };

const RAW_READ_GUIDANCE = READ_CONTEXT_UNBOUND_GUIDANCE;
const RAW_READ_BOUNDED_AGGREGATE_GUIDANCE =
  '当前阅读范围为有界范围，该聚合/内部文件没有已证实的有界投影——本次不可读。请通过作者问题选择目标章、视角与时间后按合格来源逐项查证。';

/**
 * 操作数路径解析单点：分类在**解析后真实路径**上。win32 `realpathSync.native` 归一
 * 大小写（.ORISON/.MD/8.3/尾点形态）且符号链接别名解析到真实位置——词法分类会把
 * `notes/alias.md → chapters/future.md` 的界内链接别名当非叙事放行（r4 P2）。
 * 残差（已记录）：硬链接别名 realpath 不解析，按链接位置分类；inode（dev/ino）比对是
 * 后续加固方向。读侧仍打开请求的 fullPath（解析后同一文件）。
 */
function resolveOperand(projectDir: string, fullPath: string) {
  const projectRoot = existsSync(projectDir)
    ? realpathSync.native(path.resolve(projectDir))
    : path.resolve(projectDir);
  const resolvedPath = existsSync(fullPath) ? realpathSync.native(fullPath) : fullPath;
  const firstSeg = path.relative(projectRoot, resolvedPath).split(path.sep)[0];
  const internalRoot = process.platform !== 'linux' ? firstSeg?.toLowerCase() : firstSeg;
  return {
    projectRoot,
    resolvedPath,
    chapterId: chapterIdOfChapterFilePath(resolvedPath, projectRoot),
    managed: isManagedProjectDocumentPath(resolvedPath),
    internalStore:
      internalRoot === WORKSPACE_DIRECTORY_NAME || internalRoot === LEGACY_WORKSPACE_DIRECTORY_NAME,
  };
}

function isApprovedBoundedAuthorSettingFile(
  rawProjectDir: string,
  projectRoot: string,
  resolvedPath: string,
  cachedLinks: { value?: ReturnType<typeof qualifySettingLinkIndex> },
): boolean {
  const rel = path.relative(projectRoot, resolvedPath).replace(/\\/g, '/');
  if (!rel || rel.startsWith('../') || path.isAbsolute(rel)) return false;
  const normalizedRel = process.platform !== 'linux' ? rel.toLowerCase() : rel;
  if (!normalizedRel.startsWith('settings/') || !normalizedRel.endsWith('.md')) return false;
  try {
    const stat = lstatSync(resolvedPath);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    const normKey = (p: string) => {
      const target = existsSync(p) ? realpathSync.native(path.resolve(p)) : path.resolve(p);
      return foldPathForDenyOrKey(target);
    };
    const rootKey = normKey(projectRoot);
    const project =
      getProject(rawProjectDir) ??
      getProject(path.resolve(rawProjectDir)) ??
      getProject(projectRoot) ??
      getProject(path.resolve(projectRoot)) ??
      listProjects().find((item) => normKey(item.path ?? item.localFingerprint) === rootKey);
    if (!project?.projectId) return false;
    const canonicalProjectDir = project.path ?? project.localFingerprint ?? rawProjectDir;
    const read = readNativeConsumedFile(resolvedPath, projectRoot);
    if (!read.bytes) return false;
    const parsed = parseSettingMd(read.bytes.toString('utf8'));
    const settingId = deriveSettingId(path.basename(resolvedPath), parsed.frontmatter);
    if (!settingId) return false;
    const entryId = `${project.projectId}:${settingId}`;
    const db = getDb();
    cachedLinks.value ??= qualifySettingLinkIndex(db, canonicalProjectDir, project.projectId);
    if (cachedLinks.value.documentQualifications.get(entryId)?.status === 'current') return true;
    const row = db
      .prepare(
        "SELECT body_text, visibility FROM closure_entry WHERE project_id = ? AND entry_id = ? AND source_kind = 'setting_md'",
      )
      .get(project.projectId, entryId) as { body_text: string; visibility: string } | undefined;
    return !!row && row.visibility !== 'future' && row.body_text === parsed.body;
  } catch {
    return false;
  }
}

function isRegularNonSymlinkProjectFile(
  projectRoot: string,
  resolvedPath: string,
): string | undefined {
  const rel = path.relative(projectRoot, resolvedPath).replace(/\\/g, '/');
  if (!rel || rel.startsWith('../') || path.isAbsolute(rel)) return undefined;
  try {
    const stat = lstatSync(resolvedPath);
    if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
    return rel;
  } catch {
    return undefined;
  }
}

const AUTHOR_REFERENCE_MATERIAL_PREFIXES = ['research/', 'materials/', 'references/'] as const;

/**
 * 合法作者视角（含 chapter-bounded）放行的作者考据参考文件（research/、materials/、references/）。
 * 路径已先经 resolveOperand realpath 解析与 pathGuard 校验；未来章节（chapters/**）不会进入此分支。
 */
function isAuthorReferenceMaterialFile(projectRoot: string, resolvedPath: string): boolean {
  const rel = isRegularNonSymlinkProjectFile(projectRoot, resolvedPath);
  if (!rel) return false;
  const normalizedRel = process.platform !== 'linux' ? rel.toLowerCase() : rel;
  return AUTHOR_REFERENCE_MATERIAL_PREFIXES.some((prefix) => normalizedRel.startsWith(prefix));
}

/**
 * 合法作者视角（含 chapter-bounded）放行的只读写作规则配置文件（settings/writing-rules.json）。
 */
function isAuthorWritingRulesFile(projectRoot: string, resolvedPath: string): boolean {
  const rel = isRegularNonSymlinkProjectFile(projectRoot, resolvedPath);
  if (!rel) return false;
  const normalizedRel = process.platform !== 'linux' ? rel.toLowerCase() : rel;
  return normalizedRel === 'settings/writing-rules.json';
}

function resolveScopeFilterBucket(projectDir: string, fullPath: string): string | undefined {
  const projectRoot = existsSync(projectDir)
    ? realpathSync.native(path.resolve(projectDir))
    : path.resolve(projectDir);
  const rel = path.relative(projectRoot, fullPath).replace(/\\/g, '/');
  if (!rel || rel.startsWith('../') || path.isAbsolute(rel)) return undefined;
  const segments = rel.split('/').filter(Boolean);
  if (segments.length === 0) return undefined;
  const first = segments[0]!;
  if (first.startsWith('.')) return undefined;
  const comparableFirst = process.platform !== 'linux' ? first.toLowerCase() : first;
  if (comparableFirst === 'project.yaml' && segments.length === 1) return 'project.yaml';
  if (segments.length > 1) return `${first}/`;
  return '项目根目录文件';
}

function recordScopeFilter(
  projectDir: string,
  fullPath: string,
  reason: string,
  filteredReasons: Set<string>,
  filteredBuckets: Set<string>,
): void {
  // Solver visibility & dual-track adult exclusions remain strictly silent (zero existence oracle).
  if (
    reason === 'native-enhanced-source-not-visible' ||
    reason === 'rating-track-restricted' ||
    reason.includes('dual-track-isolated')
  )
    return;
  filteredReasons.add(reason);
  const bucket = resolveScopeFilterBucket(projectDir, fullPath);
  if (bucket) filteredBuckets.add(bucket);
}

function buildScopeFilterNotice(
  readContext: NativeReadContext | undefined,
  filteredReasons: ReadonlySet<string>,
  filteredBuckets: ReadonlySet<string>,
  options: { tool: 'list_files' | 'search'; hasVisibleResults: boolean },
): { notice?: string; outputNotice?: string; reasons: string[] } {
  if (filteredReasons.size === 0) return { reasons: [] };
  const reasons = [...filteredReasons];

  if (readContext !== undefined && readContext.pov.kind !== 'author') {
    if (options.hasVisibleResults) {
      // Preserve anti-spoiler silence when non-author POV already has visible matches.
      return { reasons: [] };
    }
    const genericNotice =
      '提示：当前阅读范围（视角或章节边界）已过滤部分范围外项目资料；如需查看更多项目资料，请先通过 ask_author（传 readContextChoices）重新确认阅读范围，或使用六大统一只读门面（recall_story / read_chapters / inspect_world / inspect_plot / inspect_atlas / search_craft）查证。';
    return { notice: genericNotice, outputNotice: genericNotice, reasons };
  }

  if (!readContext) {
    // Zero existence oracle: without a bound readContext, never reveal project directory names.
    const noScopeNotice =
      '提示：当前尚未绑定阅读范围（readContext 缺失），已过滤部分范围外项目资料。请优先使用六大统一只读门面（recall_story / read_chapters / inspect_world / inspect_plot / inspect_atlas / search_craft）查询设定、大纲、规则与参考资料，或调用 ask_author（传 readContextChoices）选择/切换阅读范围后再重试。';
    const outputNotice = options.hasVisibleResults
      ? '_提示：当前尚未绑定阅读范围，另有部分范围外项目资料已按阅读范围过滤；如需查看设定卡、大纲、规则或整书目录，请使用六大统一只读门面（recall_story / inspect_world / inspect_plot 等）或调用 ask_author（传 readContextChoices）绑定阅读范围。_'
      : noScopeNotice;
    return { notice: noScopeNotice, outputNotice, reasons };
  }

  const buckets = [...filteredBuckets].sort();
  const bucketLabel = buckets.length > 0 ? buckets.join('、') : '部分项目文件';
  const scopeDesc =
    readContext.h.kind === 'chapter-bounded'
      ? '当前为章节有界阅读范围（chapter-bounded）'
      : '当前阅读范围限制';
  const detailedNotice = `提示：${scopeDesc}，已过滤项目内真实存在的文件范围（${bucketLabel}）。请优先使用六大统一只读门面（recall_story / read_chapters / inspect_world / inspect_plot / inspect_atlas / search_craft）查询设定、大纲、规则与参考资料，或调用 ask_author（传 readContextChoices）选择/切换阅读范围后再重试。`;
  if (options.hasVisibleResults) {
    // Keep non-empty author bounded listing concise and free of hidden directory name leakage.
    const compactFooter =
      '_提示：当前为章节有界阅读范围，另有部分范围外项目资料已按阅读范围过滤；如需查看设定卡、大纲、规则或整书目录，请使用六大统一只读门面（recall_story / inspect_world / inspect_plot 等）或调用 ask_author（传 readContextChoices）切换阅读范围。_';
    return { notice: detailedNotice, outputNotice: compactFooter, reasons };
  }

  return { notice: detailedNotice, outputNotice: detailedNotice, reasons };
}

function createRawOperandClassifier(
  projectDir: string,
  readContext: NativeReadContext | undefined,
) {
  let gate: ReturnType<typeof computeChapterGateFromReadContext> | undefined;
  let trackState:
    | {
        track: EffectiveRatingTrack;
        allowAdult: boolean;
        trackMap?: Map<string, ChapterTrackMetadata>;
      }
    | undefined;
  let adultMaterialKeys: Set<string> | undefined;
  let adultVisualKeys: Set<string> | undefined;
  const cachedLinks: { value?: ReturnType<typeof qualifySettingLinkIndex> } = {};
  const getTrackState = () =>
    (trackState ??= (() => {
      const d = resolveProjectEffectiveRatingTrack(projectDir, { readContext });
      return {
        track: d.track,
        allowAdult: d.allowAdult,
        ...(d.allowAdult ? {} : { trackMap: buildProjectChapterTrackMap(projectDir) }),
      };
    })());
  const dbDeps = {
    getDb,
    getProject,
    listProjects,
    warn: (m: Record<string, unknown>, msg: string) => getLogger().warn(m, msg),
  };
  const checkNonChapterAdult = (
    op: ReturnType<typeof resolveOperand>,
    fullPath: string,
  ): RawOperandDecision => {
    if (getTrackState().allowAdult) return { eligible: true };
    return isProjectFileAdultRestricted({
      projectDir,
      projectRoot: op.projectRoot,
      fullPath,
      resolvedPath: op.resolvedPath,
      getAdultMaterialKeys: () =>
        (adultMaterialKeys ??= collectProjectAdultMaterialRelKeys(
          projectDir,
          op.projectRoot,
          dbDeps,
        )),
      getAdultVisualKeys: () =>
        (adultVisualKeys ??= collectProjectAdultVisualAssetRelKeys(
          projectDir,
          op.projectRoot,
          dbDeps,
        )),
    })
      ? { eligible: false, reason: 'rating-track-restricted' }
      : { eligible: true };
  };
  const chapterGate = () =>
    (gate ??= computeChapterGateFromReadContext(
      readContext!,
      enrichFactsWithEpisodeRefs(projectDir, readReadContextProjectFacts(projectDir)) ?? {
        episodeOutlines: undefined,
        novelChapters: undefined,
      },
      { projectDir },
    ));
  const checkChapterEligibility = (chapterId: string): RawOperandDecision => {
    const ts = getTrackState();
    if (!ts.allowAdult && shouldExcludeChapterFromTrack(ts.trackMap?.get(chapterId), ts.track))
      return { eligible: false, reason: 'chapter-not-eligible:not-eligible:dual-track-isolated' };
    const chapter = chapterGate();
    if (chapter.allowedChapterIds !== undefined && !chapter.allowedChapterIds.includes(chapterId))
      return {
        eligible: false,
        reason: `chapter-not-eligible:${chapter.byChapterId.get(chapterId) ?? chapter.fallbackChapterLabel}`,
      };
    return { eligible: true };
  };
  return (fullPath: string): RawOperandDecision => {
    if (!nativeEnhancedFileVisible(projectDir, fullPath))
      return { eligible: false, reason: 'native-enhanced-source-not-visible' };
    const op = resolveOperand(projectDir, fullPath);
    const unclassified = op.chapterId === undefined && !op.managed && !op.internalStore;
    if (!readContext) {
      // Wave 6B: 静态考据资料（materials/、research/、references/）与写作规则配置文件（settings/writing-rules.json）
      // 无未来章节剧透风险，冷启动/未绑定 readContext 时直接放行（仍严守 pathGuard、非符号链接与 Fail-Closed 双轨成人隔离）。
      if (
        unclassified &&
        (isAuthorReferenceMaterialFile(op.projectRoot, op.resolvedPath) ||
          isAuthorWritingRulesFile(op.projectRoot, op.resolvedPath))
      ) {
        return checkNonChapterAdult(op, fullPath);
      }
      return {
        eligible: false,
        reason: unclassified ? 'operand-domain-unverified' : 'read-context-missing',
      };
    }
    if (readContext.pov.kind === 'character')
      return { eligible: false, reason: 'character-disclosure-span-unverified' };
    if (readContext.h.kind === 'whole-book-author-plan') {
      if (readContext.pov.kind !== 'author')
        return { eligible: false, reason: 'author-plan-scope-required' };
      return op.chapterId !== undefined
        ? checkChapterEligibility(op.chapterId)
        : checkNonChapterAdult(op, fullPath);
    }
    if (unclassified) {
      if (
        readContext.h.kind === 'chapter-bounded' &&
        readContext.pov.kind === 'author' &&
        (isAuthorReferenceMaterialFile(op.projectRoot, op.resolvedPath) ||
          isAuthorWritingRulesFile(op.projectRoot, op.resolvedPath) ||
          isApprovedBoundedAuthorSettingFile(
            projectDir,
            op.projectRoot,
            op.resolvedPath,
            cachedLinks,
          ))
      ) {
        return checkNonChapterAdult(op, fullPath);
      }
      return { eligible: false, reason: 'operand-domain-unverified' };
    }
    if (op.chapterId === undefined)
      return { eligible: false, reason: 'read-context-bounded-projection-unavailable' };
    return checkChapterEligibility(op.chapterId);
  };
}

function sanitizeRawContentForRatingTrack(
  projectDir: string,
  fullPath: string,
  rawContent: string,
  readContext: NativeReadContext | undefined,
): string {
  let allowAdult = resolveProjectEffectiveRatingTrack(projectDir, { readContext }).allowAdult;
  if (allowAdult) {
    const chapterId = resolveOperand(projectDir, fullPath).chapterId;
    if (chapterId)
      allowAdult = resolveProjectEffectiveRatingTrack(projectDir, {
        targetChapterId: chapterId,
      }).allowAdult;
  }
  const stripAdultOnly = !allowAdult;
  const stripAuthorOnly =
    readContext?.pov?.kind === 'character' || readContext?.pov?.kind === 'reader';
  return stripAdultOnly || stripAuthorOnly
    ? stripRestrictedTextBlocks(rawContent, { stripAuthorOnly, stripAdultOnly })
    : rawContent;
}

export const readFileHandler: ToolHandler = async (context) => {
  const { params, projectDir, readContext } = context;
  const {
    filePath,
    offset = 0,
    limit,
  } = params as { filePath: string; offset?: number; limit?: number };
  const fullPath = path.resolve(projectDir, filePath);
  assertWithinProject(projectDir, fullPath);

  const decision = createRawOperandClassifier(projectDir, readContext)(fullPath);
  if (!decision.eligible) {
    const boundedAggregate = decision.reason === 'read-context-bounded-projection-unavailable';
    return {
      title: filePath,
      output: boundedAggregate ? RAW_READ_BOUNDED_AGGREGATE_GUIDANCE : RAW_READ_GUIDANCE,
      metadata: { ok: false, reason: decision.reason, readContextStatus: 'unavailable' },
    };
  }
  if (!existsSync(fullPath)) throw new Error(`未找到文件：${filePath}`);

  const rawDecoded = decodeFileToUtf8(
    consumeNativeEnhancedDynamicMaterialFile(context, fullPath) ?? readFileSync(fullPath),
  );
  const trackAllowAdult = resolveProjectEffectiveRatingTrack(projectDir, {
    readContext,
  }).allowAdult;
  const stripAuthorOnly =
    readContext?.pov?.kind === 'character' || readContext?.pov?.kind === 'reader';
  if (
    hasRestrictedFrontmatterDocument(rawDecoded, {
      stripAuthorOnly,
      stripAdultOnly: !trackAllowAdult,
    })
  ) {
    return {
      title: filePath,
      output: RAW_READ_GUIDANCE,
      metadata: { ok: false, reason: 'rating-track-restricted', readContextStatus: 'unavailable' },
    };
  }
  const content = sanitizeRawContentForRatingTrack(projectDir, fullPath, rawDecoded, readContext);
  const lines = content.split('\n');
  const totalLines = lines.length;

  if (offset >= totalLines) {
    return {
      title: filePath,
      output:
        `offset=${offset} 已超出范围——该文件共 ${totalLines} 行。` +
        `请回退 offset（≤ ${totalLines - 1}）重查；不传 offset 即从头整读。`,
      metadata: { totalLines, returned: 0, hasMore: false },
    };
  }

  const sliced = limit ? lines.slice(offset, offset + limit) : lines.slice(offset);
  const numbered = sliced.map((l, i) => `${offset + i + 1}\t${l}`).join('\n');
  const hasMore = offset + sliced.length < totalLines;
  const nextOffset = offset + sliced.length;
  const continuationFooter = hasMore
    ? `_共 ${totalLines} 行，本次显示第 ${offset + 1}-${nextOffset} 行——还有更多，翻下一页传 offset=${nextOffset}。_`
    : '';
  return {
    title: filePath,
    output: hasMore ? `${numbered}\n${continuationFooter}` : numbered,
    metadata: { totalLines, returned: sliced.length, hasMore, ...(hasMore ? { nextOffset } : {}) },
  };
};

export const writeFileHandler: ToolHandler = async ({ params, projectDir, readContext }) =>
  withProjectLock(projectDir, async () => {
    const { filePath, content } = params as { filePath: string; content: string };
    const fullPath = path.resolve(projectDir, filePath);
    assertWithinProject(projectDir, fullPath);
    assertNotInternalProjectMetadataPath(fullPath, projectDir);
    assertNotManagedProjectDocument(fullPath);
    assertNotDangerousExecutableFile(fullPath);

    const projectRoot = existsSync(projectDir)
      ? realpathSync.native(path.resolve(projectDir))
      : path.resolve(projectDir);
    const resolvedPath = resolveRealPathWithAncestors(fullPath);
    const relPosix = path.relative(projectRoot, resolvedPath).replace(/\\/g, '/');
    const targetChapterId =
      chapterIdOfChapterFilePath(resolvedPath, projectRoot) ??
      chapterIdOfChapterFilePath(fullPath, path.resolve(projectDir)) ??
      /^chapters\/([^/]+)\.md$/i.exec(relPosix)?.[1];
    const scopeTrack = resolveProjectEffectiveRatingTrack(projectDir, { readContext });
    const ratingTrack =
      scopeTrack.allowAdult && targetChapterId
        ? resolveProjectEffectiveRatingTrack(projectDir, { readContext, targetChapterId })
        : scopeTrack;
    if (!ratingTrack.allowAdult) {
      const dbDeps = {
        getDb,
        getProject,
        listProjects,
        warn: (m: Record<string, unknown>, msg: string) => getLogger().warn(m, msg),
      };
      if (
        (targetChapterId &&
          shouldExcludeChapterFromTrack(
            readProjectChapterTrackMetadata(projectDir, targetChapterId),
            ratingTrack.track,
          )) ||
        isWriteTargetAdultRestricted({
          projectDir,
          projectRoot,
          filePath,
          fullPath,
          resolvedPath,
          relPosix,
          content: String(content ?? ''),
          dbDeps,
        })
      ) {
        throw new Error(`dual-track-adult-write-denied:${relPosix || filePath}`);
      }
    }

    const existedBefore = existsSync(fullPath);
    const previousContent = existedBefore ? readFileSync(fullPath, 'utf-8') : null;
    if (
      !ratingTrack.allowAdult &&
      typeof previousContent === 'string' &&
      hasRestrictedFrontmatterDocument(previousContent, {
        stripAuthorOnly: false,
        stripAdultOnly: true,
      })
    ) {
      throw new Error(`dual-track-adult-write-denied:${relPosix || filePath}`);
    }
    const stripAuthorOnly =
      readContext?.pov?.kind === 'character' || readContext?.pov?.kind === 'reader';
    const safePreviousContent =
      typeof previousContent === 'string' && (!ratingTrack.allowAdult || stripAuthorOnly)
        ? stripRestrictedTextBlocks(previousContent, {
            stripAuthorOnly,
            stripAdultOnly: !ratingTrack.allowAdult,
          })
        : previousContent;

    const dir = path.dirname(fullPath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    snapshotToLocalHistory(projectDir, fullPath, content);
    try {
      (await import('../../fs/projectWatcher')).registerSelfWrite(fullPath);
    } catch {
      /* best-effort */
    }
    atomicWriteFileSync(fullPath, content, 'utf-8');
    notifyUI({ type: 'file:changed', projectPath: projectDir, path: filePath });
    const chapterId = chapterIdOfChapterFilePath(fullPath, path.resolve(projectDir));
    if (chapterId !== undefined) await degradeMentionLedgerForChapterFile(projectDir, chapterId);
    try {
      const { publishDerivedSourceFileBestEffort } = await import('../projectFileIpc');
      await publishDerivedSourceFileBestEffort(projectDir, fullPath, content);
    } catch {
      /* Best-effort derived bus publication */
    }
    return {
      title: filePath,
      output: `已写入 ${filePath}（${content.length} 字符）`,
      metadata: { previousContent: safePreviousContent, existedBefore },
      ...effectApplied('write_file'),
    };
  });

export const listFilesHandler: ToolHandler = async ({ params, projectDir, readContext }) => {
  const { dirPath = '.', recursive = false } = params as { dirPath?: string; recursive?: boolean };
  const fullPath = path.resolve(projectDir, dirPath);
  assertWithinProject(projectDir, fullPath);
  if (!existsSync(fullPath)) throw new Error(`未找到目录：${dirPath}`);
  // 顶层**响亮**失败保留：walk 的 readdir 现对齐 search 侧（失败 = 跳过 + 计数），若顶层
  // 也走该路径，`list_files` 收到文件路径（ENOTDIR）就会退化成「空列表」——模型侧
  // metadata 不可见（桥回帧只带 output），无从分辨「空目录 / 读不动 / 根本不是目录」。
  if (!statSync(fullPath).isDirectory()) throw new Error(`不是目录：${dirPath}`);

  // r4 P7（root 授予的 listing hunk）：列名本身泄未来章（见 LIST-FILES-LEAK-TRACE.md）。
  // 规则：**静默只列合格项**——文件项在任何 push 之前过 createRawOperandClassifier 的
  // eligibility（资格先于选择/计数，by construction：本 handler 无分页参数，push 前过滤
  // 即全集过滤）；目录项仅在可证明子树内存在 ≥1 合格文件时列出——可见父目录只从合格
  // 后代派生，目录名不得泄漏「仅有不合格后代」的存在。r6：无目录名豁免——settings 等
  // 目录在无合格后代时同样不列（空 settings 目录本身不安全，root r6 ruling 3）。
  // 不合格排除是静默的：skipped 只记机械失败（readdir/lstat），资格不计入——计数差
  // 本身就是泄漏 oracle；不发明 skipped/total/hasMore 语义。遍历界/containment/链接
  // 一律不列不钻规则与原实现逐字节同规。
  const classify = createRawOperandClassifier(projectDir, readContext);
  const results: string[] = [];
  const filteredReasons = new Set<string>();
  const filteredBuckets = new Set<string>();
  let skipped = 0;
  // 界内判定（性能取舍）：只有「目录下钻」需要 realpath——目录项在下去之前判一次
  //（符号链接/junction 经 realpath 现形）；文件项先用 lstat（不跟随），非链接项在已判界
  // 目录之下必然界内 ⇒ 逐文件免付一次 realpath syscall。
  // 链接项（含 Windows junction：lstat 下 isSymbolicLink() 为真）**一律不列不钻**，
  // 见下分支注释——这条统一规则同时覆盖「界外不暴露」与「界内不重复不循环」。
  function walk(dir: string, prefix: string, isRoot = false): number {
    // readdir 失败的**递归子目录**（权限/竞态）跳过整棵子树——与 searchDir 侧同款：
    // 同一「目录读不动」在递归体两处一致处置（批量遍历单项失败不打断整体），跳过计数防静默。
    // 顶层区别对待（刻意）：顶层是模型给的**路由**，且 metadata 到不了模型（桥回帧只带
    // output）——读不动若也静默，模型只会看到空列表而无从自纠；故顶层失败维持响亮语义
    //（与 `未找到目录` / `不是目录` 同族）。
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch (err) {
      if (isRoot) {
        throw new Error(
          `目录读不动：${dirPath}（${err instanceof Error ? err.message : String(err)}）`,
        );
      }
      skipped += 1;
      return 0;
    }
    let eligibleFiles = 0;
    for (const name of entries) {
      if (name.startsWith('.') || isMacosSystemJunkName(name)) continue;
      const fp = path.join(dir, name);
      let lstat: ReturnType<typeof lstatSync>;
      try {
        lstat = lstatSync(fp);
      } catch {
        skipped += 1; // dangling link / 读取竞态：不静默消项
        continue;
      }
      const rel = prefix ? `${prefix}/${name}` : name;
      if (lstat.isSymbolicLink()) {
        // 链接一律不列不钻（统一规则）：不列 = 与「路径即真实位置」的列表语义一致；
        // 不钻 = 同时消掉两个问题——(1) 与已走过的真实路径重复出结果，
        // (2) 自指/互指链接（A/L → A）把 walk 拖进无限递归（前缀无限增长）。
        skipped += 1;
        continue;
      }
      if (lstat.isDirectory()) {
        if (!entryWithinProject(projectDir, dir, name)) {
          skipped += 1;
          continue;
        }
        if (recursive) {
          // 先递归后插回：保持原「目录行在子项之前」的顺序；目录行只在子树确实
          // 产出 ≥1 合格文件时出现（可见父目录从合格后代派生；r6 无安全域豁免）。
          const insertAt = results.length;
          const subEligible = walk(fp, rel) > 0;
          if (subEligible) results.splice(insertAt, 0, `${rel}/`);
        } else if (hasEligibleDescendant(fp)) {
          results.push(`${rel}/`);
        }
      } else {
        // 资格判定在任何 push 之前（选择先于暴露）：记录作用域过滤原因，防静默返空。
        const decision = classify(fp);
        if (!decision.eligible) {
          recordScopeFilter(projectDir, fp, decision.reason, filteredReasons, filteredBuckets);
          continue;
        }
        results.push(rel);
        eligibleFiles += 1;
      }
    }
    return eligibleFiles;
  }
  // 有界探针（非递归形态）：证明「子树内存在至少一个合格文件」才列目录。预算上限防
  // 大子树全扫；预算耗尽 = 未能证明 ⇒ 不列（fail-closed，与「目录不得泄漏仅不合格后代」
  // 一致）。同 walk 纪律：dot 跳过、链接不钻、目录先判界；探针失败不进 skipped（探针
  // 不是遍历本体，无机械失败可计——静默 false 即「未证明」）。
  function hasEligibleDescendant(dir: string): boolean {
    let budget = 512;
    const probe = (d: string): boolean => {
      let entries: string[];
      try {
        entries = readdirSync(d);
      } catch {
        return false;
      }
      for (const name of entries) {
        if (name.startsWith('.') || isMacosSystemJunkName(name)) continue;
        if (budget-- <= 0) return false;
        const fp = path.join(d, name);
        let lstat: ReturnType<typeof lstatSync>;
        try {
          lstat = lstatSync(fp);
        } catch {
          continue;
        }
        if (lstat.isSymbolicLink()) continue;
        if (lstat.isDirectory()) {
          if (!entryWithinProject(projectDir, d, name)) continue;
          if (probe(fp)) return true;
        } else {
          const decision = classify(fp);
          if (decision.eligible) {
            return true;
          }
          recordScopeFilter(projectDir, fp, decision.reason, filteredReasons, filteredBuckets);
        }
      }
      return false;
    };
    return probe(dir);
  }
  walk(fullPath, dirPath === '.' ? '' : dirPath, true);

  const filterInfo = buildScopeFilterNotice(readContext, filteredReasons, filteredBuckets, {
    tool: 'list_files',
    hasVisibleResults: results.length > 0,
  });
  const baseOutput = results.join('\n');
  const output = filterInfo.outputNotice
    ? baseOutput
      ? `${baseOutput}\n${filterInfo.outputNotice}`
      : filterInfo.outputNotice
    : baseOutput;

  return {
    title: `list: ${dirPath}`,
    output,
    metadata: {
      count: results.length,
      skipped,
      ...(filterInfo.notice
        ? { filteredNotice: filterInfo.notice, filteredReasons: filterInfo.reasons }
        : {}),
    },
  };
};

export const searchHandler: ToolHandler = async ({ params, projectDir, readContext }) => {
  const {
    query,
    glob: globPattern,
    maxResults = 50,
  } = params as { query: string; glob?: string; maxResults?: number };

  if (typeof query !== 'string' || query.length === 0) {
    throw new Error('search: query must be a non-empty string');
  }
  if (query.length > 1000) {
    throw new Error('search: query too long (max 1000 chars)');
  }

  // 行为 2：不合格源不进检索——命中、路径名、计数、footer、错误信息都不得透出未来源。
  // WS-1：当候选文件因无 readContext 或 chapter-bounded 被过滤导致空匹配时，显式附带
  // filteredNotice / filteredReasons，避免静默返空误导模型（仍严守不泄具体文件名/未来章名）。
  const classify = createRawOperandClassifier(projectDir, readContext);
  const filteredReasons = new Set<string>();
  const filteredBuckets = new Set<string>();
  const globalAllowAdult = resolveProjectEffectiveRatingTrack(projectDir, {
    readContext,
  }).allowAdult;
  const stripAuthorOnly =
    readContext?.pov?.kind === 'character' || readContext?.pov?.kind === 'reader';
  const scannedEntries = await scanAndHashDirectoryAsync({
    rootDir: projectDir,
    excludeTopDirs: ['node_modules'],
    computeSha256: false,
  });
  const deniedRelPaths: string[] = [];
  let stripAdultOnly = !globalAllowAdult;
  for (const entry of scannedEntries) {
    if (entry.relPath.split('/').some((seg) => seg.startsWith('.'))) continue;
    const fullPath = path.join(projectDir, entry.relPath);
    const decision = classify(fullPath);
    if (!decision.eligible) {
      deniedRelPaths.push(entry.relPath);
      recordScopeFilter(projectDir, fullPath, decision.reason, filteredReasons, filteredBuckets);
      continue;
    }
    if (!stripAdultOnly) {
      const chId = resolveOperand(projectDir, fullPath).chapterId;
      if (
        chId &&
        !resolveProjectEffectiveRatingTrack(projectDir, { targetChapterId: chId }).allowAdult
      ) {
        stripAdultOnly = true;
      }
    }
  }
  const { results, skipped } = await searchProjectFilesWithStatsAsync(
    projectDir,
    query,
    maxResults,
    globPattern,
    {
      deniedRelPaths,
      stripAdultOnly,
      stripAuthorOnly,
    },
  );
  const lines = results.map((h) => `${h.path}:${h.line}: ${h.text}`);
  const filterInfo = buildScopeFilterNotice(readContext, filteredReasons, filteredBuckets, {
    tool: 'search',
    hasVisibleResults: lines.length > 0,
  });
  const baseOutput = lines.length > 0 ? lines.join('\n') : '未找到匹配的内容。';
  const output = filterInfo.outputNotice
    ? `${baseOutput}\n\n${filterInfo.outputNotice}`
    : baseOutput;

  return {
    title: `search: ${query}`,
    output,
    metadata: {
      count: lines.length,
      skipped,
      ...(filterInfo.notice
        ? { filteredNotice: filterInfo.notice, filteredReasons: filterInfo.reasons }
        : {}),
    },
  };
};

function chapterArchiveDirName(episodeId: string): string {
  const sanitized = episodeId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  const hash = createHash('sha256').update(episodeId).digest('hex').slice(0, 8);
  return `${sanitized}-${hash}`;
}

function legacyChapterArchiveDirName(episodeId: string): string {
  return episodeId.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function isEpisodeEligibleForAuthorArchive(
  readContext: NativeReadContext,
  episodeId: string,
): boolean {
  if (readContext.pov.kind !== 'author') return false;
  if (readContext.h.kind === 'whole-book-author-plan') return true;
  if (readContext.h.kind !== 'chapter-bounded') return false;
  const idx = readContext.presentationOrder.orderedEpisodeIds.indexOf(episodeId);
  if (idx === -1) return false;
  return chapterReadEligibility(readContext.h, idx).eligible;
}

function readSafeArchiveJsonFile(
  projectDir: string,
  filePath: string,
  expectedEpisodeId?: string,
): Record<string, unknown> | null {
  try {
    assertWithinProject(projectDir, filePath);
    if (!existsSync(filePath)) return null;
    const stat = lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (expectedEpisodeId !== undefined && record.episodeId !== expectedEpisodeId) return null;
    return record;
  } catch {
    return null;
  }
}

/**
 * Internal Shell read-only handler for `recall_story(mode: 'chapter_archive')`.
 * Not exposed as a top-level LLM tool; strictly requires qualified author `readContext`
 * and `pathGuard` verification before reading `.closure/chapter-archive/<dir>/research-brief.json`.
 */
export const chapterArchiveReadHandler: ToolHandler = async ({
  params,
  projectDir,
  readContext,
}) => {
  if (!readContext) {
    return {
      title: 'chapter_archive_read',
      output: RAW_READ_GUIDANCE,
      metadata: { ok: false, reason: 'read-context-missing', readContextStatus: 'unavailable' },
    };
  }
  if (readContext.pov.kind !== 'author') {
    return {
      title: 'chapter_archive_read',
      output:
        '章研究档案仅支持作者视角（author POV）读取。请通过 ask_author 切换至作者视角后再试。',
      metadata: {
        ok: false,
        reason: 'author-plan-scope-required',
        readContextStatus: 'unavailable',
      },
    };
  }

  const episodeId =
    typeof params.episodeId === 'string' && params.episodeId.trim()
      ? params.episodeId.trim()
      : undefined;
  const ratingTrack = resolveProjectEffectiveRatingTrack(projectDir, { readContext });
  const stripAdultOnly = !ratingTrack.allowAdult;
  let cachedTrackMap: Map<string, ChapterTrackMetadata> | undefined;
  let cachedFacts: ReturnType<typeof enrichFactsWithEpisodeRefs> | undefined;
  const isEpisodeRestrictedByTrack = (epId: string): boolean => {
    if (!stripAdultOnly) return false;
    cachedTrackMap ??= buildProjectChapterTrackMap(projectDir);
    if (
      shouldExcludeChapterFromTrack(cachedTrackMap.get(epId), ratingTrack.track) ||
      resolveProjectEffectiveRatingTrack(projectDir, { targetEpisodeId: epId }).allowAdult
    )
      return true;
    cachedFacts ??= enrichFactsWithEpisodeRefs(projectDir, readReadContextProjectFacts(projectDir));
    const novelChapters = cachedFacts?.novelChapters ?? [];
    if (
      novelChapters.some(
        (ch) =>
          Array.isArray(ch.episodeRefs) &&
          ch.episodeRefs.includes(epId) &&
          shouldExcludeChapterFromTrack(cachedTrackMap!.get(ch.id), ratingTrack.track),
      )
    )
      return true;
    const mapped = resolveChapterIdForEpisode(cachedFacts?.episodeOutlines, novelChapters, epId);
    return Boolean(
      mapped && shouldExcludeChapterFromTrack(cachedTrackMap.get(mapped), ratingTrack.track),
    );
  };
  const archiveRoots = [
    path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'chapter-archive'),
    path.join(projectDir, LEGACY_WORKSPACE_DIRECTORY_NAME, 'chapter-archive'),
  ];

  if (episodeId) {
    if (!isEpisodeEligibleForAuthorArchive(readContext, episodeId)) {
      return {
        title: `章研究档案: ${episodeId}`,
        output: `当前阅读范围不包含 ${episodeId} 的章研究档案（超出有界章节范围）。`,
        metadata: {
          ok: false,
          episodeId,
          reason: 'chapter-not-eligible',
          readContextStatus: 'unavailable',
        },
      };
    }
    if (isEpisodeRestrictedByTrack(episodeId)) {
      return {
        title: `章研究档案: ${episodeId}`,
        output: `章节 ${episodeId} 的研究档案属于限制级轨道内容，当前全龄/公开轨道禁止读取。`,
        metadata: {
          ok: false,
          found: false,
          episodeId,
          reason: 'rating-track-restricted',
          allowAdult: false,
        },
      };
    }

    const candidates: string[] = [];
    for (const root of archiveRoots) {
      candidates.push(path.join(root, chapterArchiveDirName(episodeId), 'research-brief.json'));
      candidates.push(
        path.join(root, legacyChapterArchiveDirName(episodeId), 'research-brief.json'),
      );
    }
    let found: Record<string, unknown> | null = null;
    let foundPath: string | undefined;
    for (const file of candidates) {
      const record = readSafeArchiveJsonFile(projectDir, file, episodeId);
      if (record) {
        found = record;
        foundPath = path.relative(projectDir, file).replace(/\\/g, '/');
        break;
      }
    }
    if (!found) {
      return {
        title: `章研究档案: ${episodeId}`,
        output: `未找到 ${episodeId} 的章研究档案（research-brief.json）。`,
        metadata: { ok: true, found: false, episodeId },
      };
    }
    if (
      stripAdultOnly &&
      isRestrictedJsonRecord(found, { stripAuthorOnly: false, stripAdultOnly: true })
    ) {
      return {
        title: `章研究档案: ${episodeId}`,
        output: `章节 ${episodeId} 的研究档案属于限制级轨道内容，当前全龄/公开轨道禁止读取。`,
        metadata: {
          ok: false,
          found: false,
          episodeId,
          reason: 'rating-track-restricted',
          allowAdult: false,
        },
      };
    }
    const sanitizedFound = stripAdultOnly
      ? pruneRestrictedJsonValue(found, { stripAuthorOnly: false, stripAdultOnly: true })
      : found;
    const serialized = JSON.stringify(sanitizedFound, null, 2);
    // Wave 6B: 取消 24,000 硬截断，改为 64,000 默认大窗 + 支持 offsetChar/offset 与 limitChar/limit 无限分页读完。
    const DEFAULT_CHAPTER_ARCHIVE_WINDOW_CHARS = 64_000;
    const MAX_CHAPTER_ARCHIVE_WINDOW_CHARS = 500_000;
    const rawOffset =
      typeof params.offsetChar === 'number' && Number.isFinite(params.offsetChar)
        ? Math.max(0, Math.floor(params.offsetChar))
        : typeof params.offset === 'number' && Number.isFinite(params.offset)
          ? Math.max(0, Math.floor(params.offset))
          : 0;
    const rawLimit =
      typeof params.limitChar === 'number' &&
      Number.isFinite(params.limitChar) &&
      params.limitChar > 0
        ? Math.min(MAX_CHAPTER_ARCHIVE_WINDOW_CHARS, Math.floor(params.limitChar))
        : typeof params.limit === 'number' && Number.isFinite(params.limit) && params.limit > 0
          ? Math.min(MAX_CHAPTER_ARCHIVE_WINDOW_CHARS, Math.floor(params.limit))
          : DEFAULT_CHAPTER_ARCHIVE_WINDOW_CHARS;
    const sliceStart = Math.min(serialized.length, rawOffset);
    const sliceEnd = Math.min(serialized.length, sliceStart + rawLimit);
    const isSliced = sliceStart > 0 || sliceEnd < serialized.length;
    const hasMore = sliceEnd < serialized.length;
    const bodySlice = serialized.slice(sliceStart, sliceEnd);
    const paginationNote = hasMore
      ? `\n\n_分段显示 ${sliceStart}..${sliceEnd} / 共 ${serialized.length} 字符；传 offsetChar=${sliceEnd}（可配合 limitChar）可续读剩余全部内容。_`
      : isSliced
        ? `\n\n_分段显示 ${sliceStart}..${sliceEnd} / 共 ${serialized.length} 字符（已读至末尾）。_`
        : '';
    const rawOutput = `# 章研究档案 (${episodeId})\n来源: ${foundPath}\n\n\`\`\`json\n${bodySlice}\n\`\`\`${paginationNote}`;
    const safeOutput = stripAdultOnly
      ? stripRestrictedTextBlocks(rawOutput, { stripAuthorOnly: false, stripAdultOnly: true })
      : rawOutput;
    return {
      title: `章研究档案: ${episodeId}`,
      output: safeOutput,
      metadata: {
        ok: true,
        found: true,
        episodeId,
        archivePath: foundPath,
        allowAdult: ratingTrack.allowAdult,
        totalChars: serialized.length,
        offsetChar: sliceStart,
        limitChar: rawLimit,
        sliced: isSliced,
        hasMore,
        ...(hasMore ? { nextOffset: sliceEnd } : {}),
        archive: sanitizedFound,
      },
    };
  }

  // No episodeId: list eligible archived episodes without leaking future chapters or adult_only entries.
  const listed: Array<{ episodeId: string; savedAt?: string; archivePath: string }> = [];
  const seenEpisodeIds = new Set<string>();
  for (const root of archiveRoots) {
    if (!existsSync(root)) continue;
    try {
      assertWithinProject(projectDir, root);
      const rootStat = lstatSync(root);
      if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) continue;
      for (const dirName of readdirSync(root)) {
        if (isMacosSystemJunkName(dirName)) continue;
        const entryDir = path.join(root, dirName);
        let dirStat: ReturnType<typeof lstatSync>;
        try {
          dirStat = lstatSync(entryDir);
        } catch {
          continue;
        }
        if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) continue;
        const briefPath = path.join(entryDir, 'research-brief.json');
        const record = readSafeArchiveJsonFile(projectDir, briefPath);
        const recEpId = typeof record?.episodeId === 'string' ? record.episodeId.trim() : '';
        if (!recEpId || seenEpisodeIds.has(recEpId)) continue;
        if (!isEpisodeEligibleForAuthorArchive(readContext, recEpId)) continue;
        if (isEpisodeRestrictedByTrack(recEpId)) continue;
        if (
          stripAdultOnly &&
          record &&
          isRestrictedJsonRecord(record, { stripAuthorOnly: false, stripAdultOnly: true })
        ) {
          continue;
        }
        seenEpisodeIds.add(recEpId);
        listed.push({
          episodeId: recEpId,
          ...(typeof record?.savedAt === 'string' ? { savedAt: record.savedAt } : {}),
          archivePath: path.relative(projectDir, briefPath).replace(/\\/g, '/'),
        });
      }
    } catch {
      continue;
    }
  }

  if (listed.length === 0) {
    return {
      title: '章研究档案列表',
      output: '当前阅读范围内暂无已落盘的章研究档案。',
      metadata: { ok: true, count: 0, archives: [] },
    };
  }
  const lines = listed.map(
    (item) =>
      `- ${item.episodeId}${item.savedAt ? `（存档时间: ${item.savedAt}）` : ''} — ${item.archivePath}`,
  );
  return {
    title: '章研究档案列表',
    output: `当前阅读范围内可用的章研究档案（共 ${listed.length} 份）：\n${lines.join('\n')}\n\n传入 episodeId 可读取对应章节的完整 research-brief.json。`,
    metadata: { ok: true, count: listed.length, archives: listed },
  };
};

const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
const SEARCH_BINARY_EXTENSIONS = new Set(
  '.png .jpg .jpeg .webp .gif .avif .bmp .ico .tif .tiff .psd .pdf .doc .docx .xls .xlsx .ppt .pptx .epub .odt .zip .gz .tar .tgz .bz2 .xz .7z .rar .mp3 .wav .ogg .flac .aac .m4a .mp4 .mkv .avi .mov .webm .woff .woff2 .ttf .otf .eot .sqlite .sqlite3 .db .db-wal .db-shm .bin .dat .wasm .exe .dll .so .dylib .node .msi .dmg .app .class .pyc .o .obj .a .lib .onnx .gguf .safetensors'.split(
    ' ',
  ),
);

/** Structured regex search across a project directory (shared by `search` tool & `project:search` IPC). */
export function searchProjectFiles(
  projectDir: string,
  query: string,
  maxResults = 50,
  globPattern?: string,
): ProjectSearchResult[] {
  return searchProjectFilesWithStats(projectDir, query, maxResults, globPattern).results;
}

/** `searchProjectFiles` 的带统计形态：越界跳过项数经返回值透出（单源 Rust R4 `searchProjectContentSync`）。 */
export function searchProjectFilesWithStats(
  projectDir: string,
  query: string,
  maxResults = 50,
  globPattern?: string,
  options?: {
    deniedRelPaths?: string[];
    stripAdultOnly?: boolean;
    stripAuthorOnly?: boolean;
  },
): { results: ProjectSearchResult[]; skipped: number } {
  if (typeof query !== 'string' || query.length === 0)
    throw new Error('search: query must be a non-empty string');
  if (query.length > 1000) throw new Error('search: query too long (max 1000 chars)');
  const out = searchProjectContentSync({
    rootDir: projectDir,
    query,
    isRegex: true,
    caseSensitive: false,
    maxResults,
    maxFileBytes: MAX_SEARCH_FILE_BYTES,
    ...(globPattern ? { globPattern } : {}),
    skipBinaryExtensions: [...SEARCH_BINARY_EXTENSIONS],
    ...(options?.deniedRelPaths?.length ? { deniedRelPaths: options.deniedRelPaths } : {}),
    ...(options?.stripAdultOnly !== undefined ? { stripAdultOnly: options.stripAdultOnly } : {}),
    ...(options?.stripAuthorOnly !== undefined ? { stripAuthorOnly: options.stripAuthorOnly } : {}),
  });
  if (out instanceof Error) throw out;
  return {
    results: out.results.map((hit) => ({
      path: path.normalize(hit.path),
      line: hit.line,
      text: hit.text,
    })),
    skipped: out.skipped,
  };
}

/** 异步并行内容搜索（单源 Rust R4 `searchProjectContentAsync`，零主线程阻塞）。 */
export async function searchProjectFilesWithStatsAsync(
  projectDir: string,
  query: string,
  maxResults = 50,
  globPattern?: string,
  options?: {
    deniedRelPaths?: string[];
    stripAdultOnly?: boolean;
    stripAuthorOnly?: boolean;
    signal?: AbortSignal;
  },
): Promise<{ results: ProjectSearchResult[]; skipped: number }> {
  if (typeof query !== 'string' || query.length === 0)
    throw new Error('search: query must be a non-empty string');
  if (query.length > 1000) throw new Error('search: query too long (max 1000 chars)');
  const out = await searchProjectContentAsync(
    {
      rootDir: projectDir,
      query,
      isRegex: true,
      caseSensitive: false,
      maxResults,
      maxFileBytes: MAX_SEARCH_FILE_BYTES,
      ...(globPattern ? { globPattern } : {}),
      skipBinaryExtensions: [...SEARCH_BINARY_EXTENSIONS],
      ...(options?.deniedRelPaths?.length ? { deniedRelPaths: options.deniedRelPaths } : {}),
      ...(options?.stripAdultOnly !== undefined ? { stripAdultOnly: options.stripAdultOnly } : {}),
      ...(options?.stripAuthorOnly !== undefined
        ? { stripAuthorOnly: options.stripAuthorOnly }
        : {}),
    },
    options?.signal,
  );
  if (out instanceof Error) throw out;
  return {
    results: out.results.map((hit) => ({
      path: path.normalize(hit.path),
      line: hit.line,
      text: hit.text,
    })),
    skipped: out.skipped,
  };
}

// ── Wave 6B: Unified Material Library + Global Materials + Scheme C Research Cache Pool ──

const MATERIAL_WINDOW_DEFAULT_CHARS = 64_000;
const MATERIAL_WINDOW_MAX_CHARS = 500_000;
const BINARY_DOCUMENT_EXTENSIONS = new Set(
  '.pdf .docx .doc .epub .pptx .xlsx .rtf .odt'.split(' '),
);

function extractFocusedMaterialParagraphs(
  text: string,
  focus: string,
): { text: string; matchedCount: number } {
  const terms = focus
    .split(/[\s,，、；;]+/)
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length > 0)
    .slice(0, 8);
  if (terms.length === 0) return { text, matchedCount: 0 };
  const paragraphs = text.split(/\n{2,}/);
  const pickedIndices = new Set<number>();
  for (let i = 0; i < paragraphs.length; i += 1) {
    const lower = paragraphs[i]!.toLowerCase();
    if (terms.some((t) => lower.includes(t))) {
      if (i > 0) pickedIndices.add(i - 1);
      pickedIndices.add(i);
      if (i + 1 < paragraphs.length) pickedIndices.add(i + 1);
    }
  }
  if (pickedIndices.size === 0) {
    return {
      text: `未在正文中找到与 focus="${focus}" 直接匹配的段落（共 ${text.length} 字符；省略 focus 可按 offsetChar 分页通读原文）。`,
      matchedCount: 0,
    };
  }
  const ordered = [...pickedIndices].sort((a, b) => a - b);
  return {
    text: ordered.map((idx) => paragraphs[idx]!).join('\n\n'),
    matchedCount: ordered.length,
  };
}

function windowMaterialText(
  rawText: string,
  params: Record<string, unknown>,
): {
  text: string;
  totalChars: number;
  start: number;
  end: number;
  sliced: boolean;
  hasMore: boolean;
  nextOffset?: number;
  focusMatchedCount?: number;
} {
  const focus =
    typeof params.focus === 'string' && params.focus.trim() ? params.focus.trim() : undefined;
  let working = rawText;
  let focusMatchedCount: number | undefined;
  if (focus) {
    const focused = extractFocusedMaterialParagraphs(rawText, focus);
    working = focused.text;
    focusMatchedCount = focused.matchedCount;
  }
  const rawOffset =
    typeof params.offsetChar === 'number' && Number.isFinite(params.offsetChar)
      ? Math.max(0, Math.floor(params.offsetChar))
      : typeof params.offset === 'number' && Number.isFinite(params.offset)
        ? Math.max(0, Math.floor(params.offset))
        : 0;
  const rawLimit =
    typeof params.limitChar === 'number' &&
    Number.isFinite(params.limitChar) &&
    params.limitChar > 0
      ? Math.min(MATERIAL_WINDOW_MAX_CHARS, Math.floor(params.limitChar))
      : typeof params.limit === 'number' && Number.isFinite(params.limit) && params.limit > 0
        ? Math.min(MATERIAL_WINDOW_MAX_CHARS, Math.floor(params.limit))
        : MATERIAL_WINDOW_DEFAULT_CHARS;
  const start = Math.min(working.length, rawOffset);
  const end = Math.min(working.length, start + rawLimit);
  const sliced = start > 0 || end < working.length;
  const hasMore = end < working.length;
  const body = working.slice(start, end);
  const footer = hasMore
    ? `\n\n_分段显示 ${start}..${end} / 共 ${working.length} 字符；传 offsetChar=${end}（可配合 limitChar 或 focus）可续读剩余内容。_`
    : sliced
      ? `\n\n_分段显示 ${start}..${end} / 共 ${working.length} 字符（已读至末尾）。_`
      : '';
  return {
    text: `${body}${footer}`,
    totalChars: working.length,
    start,
    end,
    sliced,
    hasMore,
    ...(hasMore ? { nextOffset: end } : {}),
    ...(focusMatchedCount !== undefined ? { focusMatchedCount } : {}),
  };
}

function formatCacheDate(ms: number): string {
  try {
    return new Date(ms).toISOString().slice(0, 10);
  } catch {
    return 'unknown';
  }
}
const INQUIRY_INTERNAL_DRAFT_FILES = new Set(['00-brief.md', '01-plan.md', 'apply_plan.json']);
const INQUIRY_INTERNAL_DRAFT_DIRS = new Set(['cards', 'red-team', 'decisions']);
const isEnoentLike = (err: unknown): boolean => {
  const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};
async function pathExistsAsync(filePath: string): Promise<boolean> {
  try {
    await fsPromises.access(filePath);
    return true;
  } catch (err) {
    if (isEnoentLike(err)) return false;
    throw err;
  }
}
const isDeepInquiryArtifactSubdirAsync = async (absDir: string): Promise<boolean> =>
  (await pathExistsAsync(path.join(absDir, '00-brief.md'))) ||
  (await pathExistsAsync(path.join(absDir, '01-plan.md')));
const normalizeArtifactRelKey = (relPath: string): string =>
  relPath
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .toLowerCase();
const warnLocalScanError = (err: unknown, targetPath: string, op: string): boolean => {
  if (isEnoentLike(err)) return false;
  getLogger().warn(
    { err: err instanceof Error ? err.message : String(err), path: targetPath, op },
    'material library local scan skipped entry on fs error',
  );
  return true;
};
function loadActiveInquiryArtifactDirs(projectDir: string): Set<string> {
  const active = new Set<string>();
  for (const wsDir of [WORKSPACE_DIRECTORY_NAME, LEGACY_WORKSPACE_DIRECTORY_NAME]) {
    const dbPath = path.join(projectDir, wsDir, 'workspace.sqlite');
    if (!existsSync(dbPath)) continue;
    let db: ReturnType<typeof openManagedSqliteDatabase> | null = null;
    try {
      db = openManagedSqliteDatabase(dbPath, { readonly: true });
      const hasTable = Boolean(
        db
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'inquiry_runs'")
          .get(),
      );
      if (!hasTable) continue;
      const cols = db.prepare('PRAGMA table_info(inquiry_runs)').all() as Array<{ name?: string }>;
      if (!cols.some((c) => c.name === 'artifact_dir_rel_path')) continue;
      for (const row of db
        .prepare('SELECT artifact_dir_rel_path FROM inquiry_runs')
        .all() as Array<{
        artifact_dir_rel_path?: string;
      }>) {
        if (typeof row.artifact_dir_rel_path === 'string' && row.artifact_dir_rel_path.trim())
          active.add(normalizeArtifactRelKey(row.artifact_dir_rel_path));
      }
    } catch {
      // ignore unreadable/missing inquiry db
    } finally {
      try {
        db?.close();
      } catch {
        /* ignore */
      }
    }
  }
  return active;
}

export const LOCAL_REFERENCE_SEARCH_DEFAULTS = {
  maxFiles: 128,
  maxTotalBytes: 8 * 1024 * 1024,
  maxElapsedMs: 1500,
  yieldEveryFiles: 8,
} as const;
export type LocalReferenceSearchTruncationReason =
  'max-files' | 'max-total-bytes' | 'max-elapsed-ms' | 'aborted';
export type LocalReferenceSearchHit = { relPath: string; snippet: string; score: number };
export type LocalReferenceSearchResult = {
  hits: LocalReferenceSearchHit[];
  scannedFiles: number;
  scannedBytes: number;
  truncated: boolean;
  truncatedReason?: LocalReferenceSearchTruncationReason;
  skipped?: number;
};
export type LocalReferenceSearchOptions = {
  maxFiles?: number;
  maxTotalBytes?: number;
  maxElapsedMs?: number;
  signal?: AbortSignal;
};

async function collectReferenceFilesForMaterialLibrary(
  projectDir: string,
  classify: (fullPath: string) => RawOperandDecision,
  roots: readonly string[],
  budget?: { maxFiles?: number; maxElapsedMs?: number; startedAt?: number; signal?: AbortSignal },
): Promise<{
  files: string[];
  truncated: boolean;
  truncatedReason?: 'max-files' | 'max-elapsed-ms' | 'aborted';
  skipped: number;
}> {
  const out: string[] = [];
  let truncatedReason: 'max-files' | 'max-elapsed-ms' | 'aborted' | undefined;
  let visited = 0;
  let skipped = 0;
  let cachedActiveInquiryDirs: Set<string> | null = null;
  const getActiveInquiryDirs = () =>
    (cachedActiveInquiryDirs ??= loadActiveInquiryArtifactDirs(projectDir));
  const warnFsErr = (err: unknown, targetPath: string, op: string) => {
    if (warnLocalScanError(err, targetPath, op)) skipped += 1;
  };
  const shouldStop = (): boolean => {
    if (budget?.signal?.aborted) return ((truncatedReason = 'aborted'), true);
    if (
      budget?.maxElapsedMs !== undefined &&
      budget.startedAt !== undefined &&
      Date.now() - budget.startedAt >= budget.maxElapsedMs
    )
      return ((truncatedReason = 'max-elapsed-ms'), true);
    if (budget?.maxFiles !== undefined && out.length >= budget.maxFiles)
      return ((truncatedReason = 'max-files'), true);
    return false;
  };
  const walk = async (
    dir: string,
    relPrefix: string,
    insideActiveInquiryDir: boolean,
  ): Promise<void> => {
    if (shouldStop()) return;
    let names: string[];
    try {
      names = await fsPromises.readdir(dir);
    } catch (err) {
      return void warnFsErr(err, dir, 'readdir');
    }
    for (const name of names) {
      if (shouldStop()) return;
      if (name.startsWith('.') || isMacosSystemJunkName(name)) continue;
      if (++visited % 32 === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (shouldStop()) return;
      }
      const fp = path.join(dir, name);
      let st: Awaited<ReturnType<typeof fsPromises.lstat>>;
      try {
        st = await fsPromises.lstat(fp);
      } catch (err) {
        warnFsErr(err, fp, 'lstat');
        continue;
      }
      if (st.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      if (st.isDirectory()) {
        if (!entryWithinProject(projectDir, dir, name)) continue;
        if (insideActiveInquiryDir) {
          if (!INQUIRY_INTERNAL_DRAFT_DIRS.has(name.toLowerCase())) await walk(fp, rel, true);
        } else if (relPrefix === 'research') {
          let isArtifactDir: boolean;
          try {
            isArtifactDir = await isDeepInquiryArtifactSubdirAsync(fp);
          } catch (err) {
            warnFsErr(err, fp, 'access');
            continue;
          }
          if (!isArtifactDir) await walk(fp, rel, false);
          else if (getActiveInquiryDirs().has(normalizeArtifactRelKey(rel)))
            await walk(fp, rel, true);
        } else {
          await walk(fp, rel, false);
        }
      } else if (
        st.isFile() &&
        !(insideActiveInquiryDir && INQUIRY_INTERNAL_DRAFT_FILES.has(name.toLowerCase())) &&
        classify(fp).eligible
      ) {
        out.push(rel);
        if (budget?.maxFiles !== undefined && out.length >= budget.maxFiles)
          return void (truncatedReason = 'max-files');
      }
    }
  };
  for (const root of roots) {
    if (shouldStop()) break;
    const abs = path.join(projectDir, root);
    if (!isSafePath(projectDir, abs)) continue;
    let st: Awaited<ReturnType<typeof fsPromises.lstat>>;
    try {
      st = await fsPromises.lstat(abs);
    } catch (err) {
      warnFsErr(err, abs, 'root-lstat');
      continue;
    }
    if (!st.isSymbolicLink() && st.isDirectory()) await walk(abs, root, false);
  }
  return {
    files: out,
    truncated: truncatedReason !== undefined,
    ...(truncatedReason ? { truncatedReason } : {}),
    skipped,
  };
}

export async function searchReferenceFilesLocally(
  projectDir: string,
  query: string,
  classify: (fullPath: string) => RawOperandDecision,
  sanitize: (fullPath: string, raw: string) => string,
  roots: readonly string[],
  limit: number,
  options?: LocalReferenceSearchOptions,
): Promise<LocalReferenceSearchResult> {
  const clampBudget = (v: number | undefined, d: number) => Math.max(1, Math.floor(v ?? d));
  const maxFiles = clampBudget(options?.maxFiles, LOCAL_REFERENCE_SEARCH_DEFAULTS.maxFiles);
  const maxTotalBytes = clampBudget(
    options?.maxTotalBytes,
    LOCAL_REFERENCE_SEARCH_DEFAULTS.maxTotalBytes,
  );
  const maxElapsedMs = clampBudget(
    options?.maxElapsedMs,
    LOCAL_REFERENCE_SEARCH_DEFAULTS.maxElapsedMs,
  );
  const signal = options?.signal;
  const startedAt = Date.now();
  const terms = query
    .split(/[\s,，、；;]+/)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean)
    .slice(0, 8);
  if (terms.length === 0) return { hits: [], scannedFiles: 0, scannedBytes: 0, truncated: false };
  if (signal?.aborted)
    return {
      hits: [],
      scannedFiles: 0,
      scannedBytes: 0,
      truncated: true,
      truncatedReason: 'aborted',
    };
  const collected = await collectReferenceFilesForMaterialLibrary(projectDir, classify, roots, {
    maxFiles: Math.max(maxFiles * 4, maxFiles + 32),
    maxElapsedMs,
    startedAt,
    signal,
  });
  const hits: LocalReferenceSearchHit[] = [];
  let scannedFiles = 0;
  let scannedBytes = 0;
  let skipped = collected.skipped;
  let truncatedReason: LocalReferenceSearchTruncationReason | undefined;
  for (const relPath of collected.files) {
    if (signal?.aborted) {
      truncatedReason = 'aborted';
      break;
    }
    if (Date.now() - startedAt >= maxElapsedMs) {
      truncatedReason = 'max-elapsed-ms';
      break;
    }
    const abs = path.resolve(projectDir, relPath);
    const ext = path.extname(relPath).toLowerCase();
    let readablePath = abs;
    if (BINARY_DOCUMENT_EXTENSIONS.has(ext) && relPath.toLowerCase().startsWith('materials/')) {
      const relInMat = relPath.slice('materials/'.length);
      const rawStem = path.posix.basename(relInMat, path.posix.extname(relInMat));
      const dir = path.posix.dirname(relInMat);
      const cand1 = path.resolve(
        projectDir,
        'materials',
        dir === '.' ? `.derived/${rawStem}.md` : `.derived/${dir}/${rawStem}.md`,
      );
      if (!isSafePath(projectDir, cand1)) continue;
      try {
        if (!(await pathExistsAsync(cand1))) continue;
      } catch (err) {
        if (warnLocalScanError(err, cand1, 'derived-access')) skipped += 1;
        continue;
      }
      readablePath = cand1;
    } else if (SEARCH_BINARY_EXTENSIONS.has(ext)) continue;
    if (!isSafePath(projectDir, readablePath)) continue;
    if (scannedFiles >= maxFiles) {
      truncatedReason = 'max-files';
      break;
    }
    if (scannedBytes >= maxTotalBytes) {
      truncatedReason = 'max-total-bytes';
      break;
    }
    try {
      const st = await fsPromises.lstat(readablePath);
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_SEARCH_FILE_BYTES) continue;
      if (scannedBytes + st.size > maxTotalBytes) {
        truncatedReason = 'max-total-bytes';
        break;
      }
      const buf = await fsPromises.readFile(readablePath);
      scannedFiles += 1;
      scannedBytes += buf.byteLength;
      if (scannedFiles % LOCAL_REFERENCE_SEARCH_DEFAULTS.yieldEveryFiles === 0)
        await new Promise<void>((resolve) => setImmediate(resolve));
      if (buf.includes(0)) continue;
      const text = sanitize(abs, decodeFileToUtf8(buf));
      const lower = text.toLowerCase();
      let matched = 0;
      let firstIdx = -1;
      for (const term of terms) {
        const idx = lower.indexOf(term);
        if (idx >= 0) {
          matched += 1;
          if (firstIdx === -1 || idx < firstIdx) firstIdx = idx;
        }
      }
      if (matched === 0) continue;
      const snippet = text
        .slice(Math.max(0, firstIdx - 120), Math.min(text.length, firstIdx + 360))
        .replace(/\s+/g, ' ')
        .trim();
      hits.push({ relPath, snippet, score: matched / terms.length });
    } catch (err) {
      if (warnLocalScanError(err, readablePath, 'read')) skipped += 1;
    }
  }
  if (!truncatedReason && collected.truncated) truncatedReason = collected.truncatedReason;
  return {
    hits: hits
      .sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath))
      .slice(0, limit),
    scannedFiles,
    scannedBytes,
    truncated: truncatedReason !== undefined,
    ...(truncatedReason ? { truncatedReason } : {}),
    ...(skipped > 0 ? { skipped } : {}),
  };
}

// ── Wave 14: Human-readable material titles & closure-ref:// citation metadata ──

export type MaterialReportKind = 'report' | 'audit' | 'landing' | 'card';

export interface MaterialDisplayMetadata {
  readonly displayTitle?: string;
  readonly reportKind?: MaterialReportKind;
  readonly inquiryRunId?: string;
  readonly inquiryCardId?: string;
  readonly closureRef?: string;
}

const CLOSURE_REF_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{1,127}$/;
const CLOSURE_REF_VALID_TABS = new Set(['report', 'cards', 'triage', 'route', 'dag'] as const);
const INTERNAL_REF_FORBIDDEN_SEGMENTS = new Set(['.closure', '.orison', '.git']);
const TRAILING_CARD_ID_SUFFIX_RE = /\s*[（(]\s*card-[A-Za-z0-9_-]+\s*[）)]\s*$/i;
const CARD_FILE_REL_RE = /(?:^|\/)cards\/(card-[A-Za-z0-9_-]+)\.md$/i;

export function stripTrailingCardIdSuffix(title: string): string {
  return title.replace(TRAILING_CARD_ID_SUFFIX_RE, '').trim();
}

export function extractMarkdownH1Title(markdown: string): string | undefined {
  if (!markdown) return undefined;
  let body = markdown.replace(/^\uFEFF/, '');
  const fmMatch = /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(body);
  if (fmMatch) body = body.slice(fmMatch[0].length);
  let scanned = 0;
  for (const rawLine of body.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const h1 = /^#\s+(.+)$/.exec(trimmed);
    const cleaned = h1?.[1] ? stripTrailingCardIdSuffix(h1[1].replace(/\s+#+\s*$/, '').trim()) : '';
    if (cleaned) return cleaned;
    if (++scanned >= 16) break;
  }
  return undefined;
}
export function buildClosureInquiryRef(
  runId: string | undefined,
  options?: {
    readonly tab?: 'report' | 'cards' | 'triage' | 'route' | 'dag';
    readonly cardId?: string;
  },
): string | undefined {
  if (!runId || !CLOSURE_REF_ID_RE.test(runId)) return undefined;
  const queryParts = [
    ...(options?.tab && CLOSURE_REF_VALID_TABS.has(options.tab) ? [`tab=${options.tab}`] : []),
    ...(options?.cardId && CLOSURE_REF_ID_RE.test(options.cardId)
      ? [`card=${options.cardId}`]
      : []),
  ];
  return queryParts.length > 0
    ? `closure-ref://inquiry/${runId}?${queryParts.join('&')}`
    : `closure-ref://inquiry/${runId}`;
}
export function buildClosureDocRef(relPath: string | undefined): string | undefined {
  const trimmed = typeof relPath === 'string' ? relPath.trim() : '';
  if (
    !trimmed ||
    /[\0\r\n\\]/.test(trimmed) ||
    /^[A-Za-z]:/.test(trimmed) ||
    trimmed.startsWith('/')
  )
    return undefined;
  const cleaned = trimmed.replace(/^(?:\.\/)+/, '');
  if (!cleaned) return undefined;
  const encodedSegments: string[] = [];
  for (const seg of cleaned.split('/')) {
    if (!seg || seg === '.' || seg === '..' || seg.includes(':')) return undefined;
    const folded = seg.replace(/[. ]+$/, '').toLowerCase();
    if (!folded || INTERNAL_REF_FORBIDDEN_SEGMENTS.has(folded)) return undefined;
    encodedSegments.push(encodeURIComponent(seg));
  }
  return `closure-ref://doc/${encodedSegments.join('/')}`;
}
interface InquiryMaterialIndex {
  readonly runsByArtifactDir: Map<
    string,
    { readonly runId: string; readonly title: string; readonly artifactDirLower: string }
  >;
  readonly cardsByRelPath: Map<
    string,
    {
      readonly cardId: string;
      readonly runId: string;
      readonly sisterPersona: string;
      readonly runTitle: string;
    }
  >;
}
const EMPTY_INQUIRY_MATERIAL_INDEX: InquiryMaterialIndex = {
  runsByArtifactDir: new Map(),
  cardsByRelPath: new Map(),
};
const normalizeInquiryRelKey = (relPath: string): string =>
  relPath
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+|\/+$/g, '')
    .toLowerCase();
const formatRunReportDisplayTitle = (runTitle: string | undefined, suffixLabel: string): string => {
  const clean = (runTitle ?? '').trim();
  if (!clean) return suffixLabel;
  return clean.startsWith('《') ? `${clean} · ${suffixLabel}` : `《${clean}》· ${suffixLabel}`;
};
function classifyResearchReportFile(relPath: string): {
  readonly reportKind?: MaterialReportKind;
  readonly filenameCardId?: string;
} {
  if (!relPath.toLowerCase().startsWith('research/')) return {};
  const baseUpper = path.posix.basename(relPath).toUpperCase();
  if (baseUpper === 'REPORT.MD') return { reportKind: 'report' };
  if (baseUpper === 'AUDIT_REPORT.MD') return { reportKind: 'audit' };
  if (baseUpper === 'LANDING_REPORT.MD') return { reportKind: 'landing' };
  const candidate = CARD_FILE_REL_RE.exec(relPath)?.[1];
  return candidate
    ? {
        reportKind: 'card',
        ...(CLOSURE_REF_ID_RE.test(candidate) ? { filenameCardId: candidate } : {}),
      }
    : {};
}
const REPORT_KIND_LABELS: Record<MaterialReportKind, string> = {
  report: '深度推演报告',
  audit: '红队复核报告',
  landing: '已审定落盘 · 执行报告',
  card: '编辑视角卡片',
};
const fixedReportKindLabel = (reportKind: MaterialReportKind): string =>
  REPORT_KIND_LABELS[reportKind];

async function loadInquiryMaterialIndexReadonly(
  projectDir: string,
  allowAdult: boolean,
): Promise<InquiryMaterialIndex> {
  try {
    const { withExistingDeepInquiryStoreReadonly } = await import(
      '@closure/creative-domains/runtime/deepInquiry/sqliteStore'
    );
    const {
      collectDeepInquiryAdultScope,
      isDeepInquiryRunAdultRestricted,
      payloadHasAdultOnlyContent,
    } = await import('../../runtime/deepInquiry/inquiryGraphV20');
    return withExistingDeepInquiryStoreReadonly<InquiryMaterialIndex>(
      projectDir,
      (store) => {
        const allRuns = store.listRuns();
        if (allRuns.length === 0) return EMPTY_INQUIRY_MATERIAL_INDEX;
        const adultScope = allowAdult ? undefined : collectDeepInquiryAdultScope(projectDir);
        const runsByArtifactDir = new Map<
          string,
          { readonly runId: string; readonly title: string; readonly artifactDirLower: string }
        >();
        const cardsByRelPath = new Map<
          string,
          {
            readonly cardId: string;
            readonly runId: string;
            readonly sisterPersona: string;
            readonly runTitle: string;
          }
        >();

        for (const run of allRuns) {
          if (
            !allowAdult &&
            adultScope &&
            isDeepInquiryRunAdultRestricted(store, run, adultScope)
          ) {
            continue;
          }
          const dirKey = normalizeInquiryRelKey(run.artifactDirRelPath);
          if (dirKey) {
            runsByArtifactDir.set(dirKey, {
              runId: run.runId,
              title: run.title,
              artifactDirLower: dirKey,
            });
          }
          const cards = store.listCards(run.runId);
          for (const card of cards) {
            if (!allowAdult && payloadHasAdultOnlyContent(card)) continue;
            const entry = {
              cardId: card.cardId,
              runId: run.runId,
              sisterPersona: card.sisterPersona,
              runTitle: run.title,
            };
            if (card.deliveryRelPath) {
              const cardRelKey = normalizeInquiryRelKey(card.deliveryRelPath);
              if (cardRelKey) cardsByRelPath.set(cardRelKey, entry);
            }
            if (dirKey && card.cardId) {
              const canonicalCardRel = `${dirKey}/cards/${card.cardId.toLowerCase()}.md`;
              if (!cardsByRelPath.has(canonicalCardRel)) {
                cardsByRelPath.set(canonicalCardRel, entry);
              }
            }
          }
        }
        return { runsByArtifactDir, cardsByRelPath };
      },
      EMPTY_INQUIRY_MATERIAL_INDEX,
    );
  } catch {
    return EMPTY_INQUIRY_MATERIAL_INDEX;
  }
}

function findMatchingRunForRelPath(relKeyLower: string, index: InquiryMaterialIndex) {
  let best:
    | { readonly runId: string; readonly title: string; readonly artifactDirLower: string }
    | undefined;
  for (const [dirKey, run] of index.runsByArtifactDir) {
    if (
      (relKeyLower === dirKey || relKeyLower.startsWith(`${dirKey}/`)) &&
      (!best || dirKey.length > best.artifactDirLower.length)
    )
      best = run;
  }
  return best;
}

function resolveMaterialDisplayMeta(
  relPath: string,
  index: InquiryMaterialIndex,
  markdownContent?: string,
): MaterialDisplayMetadata {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  const relKeyLower = normalized.toLowerCase();
  const docRef = buildClosureDocRef(normalized);
  const { reportKind, filenameCardId } = classifyResearchReportFile(normalized);
  const h1Title = markdownContent ? extractMarkdownH1Title(markdownContent) : undefined;
  const baseName = path.posix.basename(normalized);
  const fallbackBase = baseName.replace(/\.md$/i, '');

  if (relKeyLower.startsWith('research/')) {
    const matchedCard = index.cardsByRelPath.get(relKeyLower);
    if (matchedCard) {
      const closureRef =
        buildClosureInquiryRef(matchedCard.runId, { tab: 'cards', cardId: matchedCard.cardId }) ??
        docRef;
      return {
        displayTitle:
          stripTrailingCardIdSuffix(matchedCard.sisterPersona) ||
          h1Title ||
          fixedReportKindLabel('card'),
        reportKind: 'card',
        inquiryRunId: matchedCard.runId,
        inquiryCardId: matchedCard.cardId,
        ...(closureRef ? { closureRef } : {}),
      };
    }
    const matchedRun = findMatchingRunForRelPath(relKeyLower, index);
    if (matchedRun) {
      if (reportKind === 'report' || reportKind === 'audit' || reportKind === 'landing') {
        const closureRef = buildClosureInquiryRef(matchedRun.runId, { tab: 'report' }) ?? docRef;
        return {
          displayTitle: formatRunReportDisplayTitle(
            matchedRun.title,
            fixedReportKindLabel(reportKind),
          ),
          reportKind,
          inquiryRunId: matchedRun.runId,
          ...(closureRef ? { closureRef } : {}),
        };
      }
      if (reportKind === 'card') {
        const closureRef =
          buildClosureInquiryRef(matchedRun.runId, { tab: 'cards', cardId: filenameCardId }) ??
          docRef;
        return {
          displayTitle:
            h1Title || formatRunReportDisplayTitle(matchedRun.title, fixedReportKindLabel('card')),
          reportKind: 'card',
          inquiryRunId: matchedRun.runId,
          ...(filenameCardId ? { inquiryCardId: filenameCardId } : {}),
          ...(closureRef ? { closureRef } : {}),
        };
      }
      return {
        displayTitle:
          h1Title ||
          (fallbackBase.toUpperCase() === 'SOURCES'
            ? formatRunReportDisplayTitle(matchedRun.title, '参考信源清单')
            : fallbackBase),
        inquiryRunId: matchedRun.runId,
        ...(docRef ? { closureRef: docRef } : {}),
      };
    }
    if (reportKind)
      return {
        displayTitle: h1Title || fixedReportKindLabel(reportKind),
        reportKind,
        ...(filenameCardId ? { inquiryCardId: filenameCardId } : {}),
        ...(docRef ? { closureRef: docRef } : {}),
      };
    return {
      displayTitle: h1Title || fallbackBase || baseName,
      ...(docRef ? { closureRef: docRef } : {}),
    };
  }
  return {
    displayTitle:
      h1Title ||
      (baseName.toLowerCase().endsWith('.md') ? baseName.slice(0, -3) : baseName) ||
      normalized,
    ...(docRef ? { closureRef: docRef } : {}),
  };
}

function buildMaterialMetaSpread(meta: MaterialDisplayMetadata): MaterialDisplayMetadata {
  return {
    ...(meta.displayTitle ? { displayTitle: meta.displayTitle } : {}),
    ...(meta.reportKind ? { reportKind: meta.reportKind } : {}),
    ...(meta.inquiryRunId ? { inquiryRunId: meta.inquiryRunId } : {}),
    ...(meta.inquiryCardId ? { inquiryCardId: meta.inquiryCardId } : {}),
    ...(meta.closureRef ? { closureRef: meta.closureRef } : {}),
  };
}

/**
 * Internal Shell read-only handler for `recall_story(mode="materials" | "search")` and `brief-compiler-node`.
 * Never exposed as a standalone top-level LLM tool; unifies:
 *   1. Project materials/ (preferring `materials/.derived/<stem>.md` for PDF/DOCX/EPUB with auto fallback to `parse_document` / `readResearchEvidence`),
 *   2. Project `research/` & `references/` files,
 *   3. Global materials (`scope='global'`), and
 *   4. Scheme C project SQLite FTS5 research cache pool (`researchCachePool.ts`).
 */
export const materialLibraryReadHandler: ToolHandler = async (context) => {
  const { params, projectDir, readContext } = context;
  const action =
    typeof params.action === 'string' ? params.action : params.materialPath ? 'read' : 'list';
  const effectiveReadContext =
    readContext && readContext.h.kind !== 'unavailable' ? readContext : undefined;
  if (effectiveReadContext && effectiveReadContext.pov.kind !== 'author') {
    return {
      title: 'material_library_read',
      output: '参考资料与考据缓存池仅支持作者视角（author POV）读取。',
      metadata: {
        ok: false,
        reason: 'author-plan-scope-required',
        readContextStatus: 'unavailable',
      },
    };
  }
  const allowAdult =
    !isShowcaseSandboxTarget({ projectDir }) &&
    resolveProjectEffectiveRatingTrack(projectDir, { readContext: effectiveReadContext })
      .allowAdult;

  // ── 1. Read a single material / derived Markdown / cache pool entry / global material ──
  if (action === 'read' && typeof params.materialPath === 'string' && params.materialPath.trim()) {
    const rawMaterialPath = params.materialPath.trim();

    // 1a. Research cache pool direct read (`wiki:...` or `url:...` or `cache:...`)
    if (/^(?:wiki:|url:|cache:)/i.test(rawMaterialPath)) {
      const cacheKey = rawMaterialPath.replace(/^cache:/i, '');
      const { getResearchCacheEntry } = await import('../../research/researchCachePool');
      const entry = getResearchCacheEntry({
        projectPath: projectDir,
        cacheKey,
        maxAgeMs: Number.POSITIVE_INFINITY,
        allowAdult,
        readContext: effectiveReadContext,
      });
      if (!entry) {
        return {
          title: `考据缓存: ${cacheKey}`,
          output: `未在当前项目考据缓存池中找到条目：${cacheKey}。可先调用 recall_story(mode="materials") 查看已缓存条目清单。`,
          metadata: { ok: false, reason: 'cache-entry-not-found', cacheKey },
        };
      }
      const rawContent = allowAdult
        ? entry.contentMarkdown
        : stripRestrictedTextBlocks(entry.contentMarkdown, {
            stripAuthorOnly: false,
            stripAdultOnly: true,
          });
      const win = windowMaterialText(rawContent, params);
      const header = [
        `# [考据缓存池] ${entry.title}`,
        `- 来源：${entry.finalUrl || entry.url}（抓取于 ${formatCacheDate(entry.fetchedAtMs)}，类型=${entry.sourceKind}）`,
        `- 缓存键：\`${entry.cacheKey}\`（如需永久入项目材料库，可调用 \`promote_research_cache({ cacheKey: "${entry.cacheKey}" })\` 转正）`,
        '',
      ].join('\n');
      return {
        title: `[考据缓存池] ${entry.title}`,
        output: `${header}${win.text}`,
        metadata: {
          ok: true,
          sourceOrigin: 'research-cache-pool',
          displayTitle: entry.title,
          cacheKey: entry.cacheKey,
          url: entry.finalUrl || entry.url,
          totalChars: win.totalChars,
          offsetChar: win.start,
          sliced: win.sliced,
          hasMore: win.hasMore,
          ...(win.nextOffset !== undefined ? { nextOffset: win.nextOffset } : {}),
        },
      };
    }

    // 1b. Global material read (`global:<materialId>` or `global/<sourcePath>`)
    if (/^global[:/]/i.test(rawMaterialPath)) {
      const selector = rawMaterialPath.replace(/^global[:/]/i, '').trim();
      const { getGlobalMaterialsRoot } = await import('../../db/materialIndexer');
      const { derivedRelPathFor } = await import('./materialIngest');
      const db = getDb();
      const ratingClause = allowAdult ? '' : " AND COALESCE(rating_scope, 'general') = 'general'";
      const row = db
        .prepare(
          `SELECT material_id, name, source_path, format
           FROM closure_material
           WHERE scope = 'global' AND status IN ('ready', 'low-confidence')${ratingClause}
             AND (material_id = ? OR source_path = ? OR name = ?)
           LIMIT 1`,
        )
        .get(selector, selector, selector) as
        | { material_id: string; name: string; source_path: string; format: string }
        | undefined;
      if (!row) {
        return {
          title: `全局材料: ${selector}`,
          output: `未找到可用的全局材料：${selector}（或当前全龄轨道已过滤受限材料）。`,
          metadata: { ok: false, reason: 'global-material-not-found' },
        };
      }
      const globalRoot = getGlobalMaterialsRoot();
      const derivedPath = path.resolve(globalRoot, derivedRelPathFor(row.source_path));
      const rawSourcePath = path.resolve(globalRoot, row.source_path);
      const targetFile = existsSync(derivedPath) ? derivedPath : rawSourcePath;
      assertWithinProject(globalRoot, targetFile);
      if (!existsSync(targetFile)) {
        return {
          title: `全局材料: ${row.name}`,
          output: `全局材料文件在磁盘上不存在：${row.source_path}`,
          metadata: { ok: false, reason: 'global-material-file-missing' },
        };
      }
      const rawText = decodeFileToUtf8(readFileSync(targetFile));
      const safeText = allowAdult
        ? rawText
        : stripRestrictedTextBlocks(rawText, { stripAuthorOnly: false, stripAdultOnly: true });
      const win = windowMaterialText(safeText, params);
      return {
        title: `[全局材料] ${row.name}`,
        output: `# [全局材料] ${row.name} (${row.source_path})\n\n${win.text}`,
        metadata: {
          ok: true,
          sourceOrigin: 'global-material',
          displayTitle: row.name,
          materialId: row.material_id,
          sourcePath: row.source_path,
          totalChars: win.totalChars,
          offsetChar: win.start,
          sliced: win.sliced,
          hasMore: win.hasMore,
          ...(win.nextOffset !== undefined ? { nextOffset: win.nextOffset } : {}),
        },
      };
    }

    // 1c. Project material / research / references read
    const normalized = rawMaterialPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
    const fullPath = path.resolve(projectDir, normalized);
    assertWithinProject(projectDir, fullPath);
    const decision = createRawOperandClassifier(projectDir, effectiveReadContext)(fullPath);
    if (!decision.eligible) {
      return {
        title: normalized,
        output:
          decision.reason === 'rating-track-restricted'
            ? '当前全龄/公开轨道禁止读取受限成人资料。'
            : RAW_READ_GUIDANCE,
        metadata: { ok: false, reason: decision.reason, readContextStatus: 'unavailable' },
      };
    }

    const inquiryIndex = normalized.toLowerCase().startsWith('research/')
      ? await loadInquiryMaterialIndexReadonly(projectDir, allowAdult)
      : EMPTY_INQUIRY_MATERIAL_INDEX;

    // Optional registered evidence range (browser snapshots / transcripts / media frames)
    if (params.evidenceRange && typeof params.evidenceRange === 'object') {
      try {
        const { readResearchEvidence } = await import('../../research/researchEvidenceReader');
        const ev = await readResearchEvidence(
          projectDir,
          normalized,
          params.evidenceRange as Parameters<typeof readResearchEvidence>[2],
        );
        const safeText = allowAdult
          ? ev.content
          : stripRestrictedTextBlocks(ev.content, { stripAuthorOnly: false, stripAdultOnly: true });
        const win = windowMaterialText(safeText, params);
        const displayMeta = resolveMaterialDisplayMeta(normalized, inquiryIndex, safeText);
        return {
          title: `[项目研究证据] ${displayMeta.displayTitle || normalized}`,
          output: win.text,
          metadata: {
            ok: true,
            sourceOrigin: 'research-evidence',
            materialPath: normalized,
            ...buildMaterialMetaSpread(displayMeta),
            evidence: ev.evidence,
            totalChars: win.totalChars,
            offsetChar: win.start,
            sliced: win.sliced,
            hasMore: win.hasMore,
            ...(win.nextOffset !== undefined ? { nextOffset: win.nextOffset } : {}),
          },
        };
      } catch (err) {
        return {
          title: normalized,
          output: `读取研究证据失败：${err instanceof Error ? err.message : String(err)}`,
          metadata: { ok: false, reason: 'research-evidence-read-failed' },
        };
      }
    }

    const ext = path.extname(normalized).toLowerCase();
    const isBinaryExt = BINARY_DOCUMENT_EXTENSIONS.has(ext);
    let derivedAbsPath: string | undefined;
    if (normalized.toLowerCase().startsWith('materials/')) {
      const relInMat = normalized.slice('materials/'.length);
      try {
        const { derivedRelPathFor } = await import('./materialIngest');
        const canonicalDerived = path.resolve(projectDir, 'materials', derivedRelPathFor(relInMat));
        if (
          isSafePath(projectDir, canonicalDerived) &&
          existsSync(canonicalDerived) &&
          lstatSync(canonicalDerived).isFile()
        ) {
          derivedAbsPath = canonicalDerived;
        }
      } catch {
        // Fallback below
      }
      if (!derivedAbsPath) {
        const rawStem = path.posix.basename(relInMat, path.posix.extname(relInMat));
        const simpleDerived = path.resolve(projectDir, 'materials', '.derived', `${rawStem}.md`);
        if (
          isSafePath(projectDir, simpleDerived) &&
          existsSync(simpleDerived) &&
          lstatSync(simpleDerived).isFile()
        ) {
          derivedAbsPath = simpleDerived;
        }
      }
    }

    // Prefer derived Markdown for binary docs (PDF/DOCX/EPUB) or whenever a derived .md exists and raw is binary
    if (derivedAbsPath && isBinaryExt) {
      const rawDerived = decodeFileToUtf8(readFileSync(derivedAbsPath));
      if (
        hasRestrictedFrontmatterDocument(rawDerived, {
          stripAuthorOnly: false,
          stripAdultOnly: !allowAdult,
        })
      ) {
        return {
          title: normalized,
          output: '当前全龄/公开轨道禁止读取受限成人资料。',
          metadata: { ok: false, reason: 'rating-track-restricted' },
        };
      }
      const safeDerived = allowAdult
        ? rawDerived
        : stripRestrictedTextBlocks(rawDerived, { stripAuthorOnly: false, stripAdultOnly: true });
      const win = windowMaterialText(safeDerived, params);
      const derivedRel = path.relative(projectDir, derivedAbsPath).replace(/\\/g, '/');
      const displayMeta = resolveMaterialDisplayMeta(normalized, inquiryIndex, safeDerived);
      const headingTitle = displayMeta.displayTitle || normalized;
      const refLine = displayMeta.closureRef
        ? `> 站内引用：[${headingTitle}](${displayMeta.closureRef})（向作者汇报请用可读标题与该链接）\n`
        : '';
      return {
        title: `[项目材料·派生稿] ${headingTitle}`,
        output: `# [项目材料] ${headingTitle}\n${refLine}_已自动映射至派生 Markdown（${derivedRel}）避免二进制乱码_\n\n${win.text}`,
        metadata: {
          ok: true,
          sourceOrigin: 'project-material-derived',
          materialPath: normalized,
          ...buildMaterialMetaSpread(displayMeta),
          derivedPath: derivedRel,
          totalChars: win.totalChars,
          offsetChar: win.start,
          sliced: win.sliced,
          hasMore: win.hasMore,
          ...(win.nextOffset !== undefined ? { nextOffset: win.nextOffset } : {}),
        },
      };
    }

    if (!existsSync(fullPath)) {
      if (derivedAbsPath) {
        const rawDerived = decodeFileToUtf8(readFileSync(derivedAbsPath));
        const safeDerived = allowAdult
          ? rawDerived
          : stripRestrictedTextBlocks(rawDerived, { stripAuthorOnly: false, stripAdultOnly: true });
        const win = windowMaterialText(safeDerived, params);
        const displayMeta = resolveMaterialDisplayMeta(normalized, inquiryIndex, safeDerived);
        const headingTitle = displayMeta.displayTitle || normalized;
        return {
          title: `[项目材料·派生稿] ${headingTitle}`,
          output: win.text,
          metadata: {
            ok: true,
            sourceOrigin: 'project-material-derived',
            materialPath: normalized,
            ...buildMaterialMetaSpread(displayMeta),
            totalChars: win.totalChars,
            offsetChar: win.start,
            sliced: win.sliced,
            hasMore: win.hasMore,
          },
        };
      }
      return {
        title: normalized,
        output: `未找到参考资料文件：${normalized}`,
        metadata: { ok: false, reason: 'file-not-found' },
      };
    }

    if (isBinaryExt) {
      try {
        const { parseBinaryMaterialViaAutoRoute } = await import('../../research/mineruAutoRoute');
        const parsedRes = await parseBinaryMaterialViaAutoRoute(
          context,
          normalized,
          params,
          effectiveReadContext,
        );
        const displayMeta = resolveMaterialDisplayMeta(normalized, inquiryIndex);
        return {
          ...parsedRes,
          metadata: {
            ...(parsedRes.metadata ?? {}),
            sourceOrigin: 'project-material-parsed',
            materialPath: normalized,
            ...buildMaterialMetaSpread(displayMeta),
          },
        };
      } catch (err) {
        return {
          title: normalized,
          output: `该文件（${ext}）为二进制文档且尚未生成派生 Markdown，自动调用 parse_document 失败：${err instanceof Error ? err.message : String(err)}。请直接调用 parse_document({ filePath: "${normalized}" }) 重试。`,
          metadata: { ok: false, reason: 'binary-parse-fallback-failed' },
        };
      }
    }

    // Text / Markdown file under materials/, research/, or references/
    const rawBuf =
      consumeNativeEnhancedDynamicMaterialFile(context, fullPath) ?? readFileSync(fullPath);
    if (rawBuf.includes(0)) {
      return {
        title: normalized,
        output: `文件 ${normalized} 为二进制内容，非纯文本；如为文档请调用 parse_document，如为图片请调用 analyze_image。`,
        metadata: { ok: false, reason: 'binary-file-unsupported' },
      };
    }
    const rawDecoded = decodeFileToUtf8(rawBuf);
    if (
      hasRestrictedFrontmatterDocument(rawDecoded, {
        stripAuthorOnly: false,
        stripAdultOnly: !allowAdult,
      })
    ) {
      return {
        title: normalized,
        output: '当前全龄/公开轨道禁止读取受限成人资料。',
        metadata: { ok: false, reason: 'rating-track-restricted' },
      };
    }
    const safeContent = sanitizeRawContentForRatingTrack(
      projectDir,
      fullPath,
      rawDecoded,
      effectiveReadContext,
    );
    const win = windowMaterialText(safeContent, params);
    const displayMeta = resolveMaterialDisplayMeta(normalized, inquiryIndex, safeContent);
    const headingTitle = displayMeta.displayTitle || normalized;
    const refHeader = displayMeta.closureRef
      ? `> 资料标题：${headingTitle}\n> 站内引用：[${headingTitle}](${displayMeta.closureRef})（向作者汇报时请使用可读标题与该链接，勿粘贴内部路径或 ID）\n\n`
      : '';
    return {
      title: `[项目材料] ${headingTitle}`,
      output: `${refHeader}${win.text}`,
      metadata: {
        ok: true,
        sourceOrigin: 'project-material',
        materialPath: normalized,
        ...buildMaterialMetaSpread(displayMeta),
        totalChars: win.totalChars,
        offsetChar: win.start,
        sliced: win.sliced,
        hasMore: win.hasMore,
        ...(win.nextOffset !== undefined ? { nextOffset: win.nextOffset } : {}),
      },
    };
  }

  // ── 2. List or transparently search project materials + research/references + global materials + Scheme C cache pool ──
  const query =
    typeof params.query === 'string' && params.query.trim() ? params.query.trim() : undefined;
  const limit =
    typeof params.limit === 'number' && Number.isFinite(params.limit) && params.limit > 0
      ? Math.min(50, Math.floor(params.limit))
      : 15;
  const classify = createRawOperandClassifier(projectDir, effectiveReadContext);
  const sanitize = (fp: string, raw: string) =>
    sanitizeRawContentForRatingTrack(projectDir, fp, raw, effectiveReadContext);

  const { searchGlobalMaterialsForRecall } = await import('../../db/closureRetrieval');
  const { listResearchCacheEntries, searchResearchCachePool } = await import(
    '../../research/researchCachePool'
  );

  const formatProjectItem = (relPath: string, index: InquiryMaterialIndex, suffix = ''): string => {
    const meta = resolveMaterialDisplayMeta(relPath, index);
    const title = meta.displayTitle || relPath;
    const refStr = meta.closureRef ? `站内引用：[${title}](${meta.closureRef})；` : '';
    return `- **[项目材料]** ${title}（${refStr}读取参数 \`materialPath: "${relPath}"\`）${suffix}`;
  };
  const globalHits = searchGlobalMaterialsForRecall({ query, limit, allowAdult });
  const cacheSearchHits = query
    ? searchResearchCachePool({
        projectPath: projectDir,
        query,
        limit,
        allowAdult,
        readContext: effectiveReadContext,
      })
    : [];
  const cacheListEntries = !query
    ? listResearchCacheEntries({
        projectPath: projectDir,
        limit,
        allowAdult,
        readContext: effectiveReadContext,
      })
    : [];

  if (action === 'search_supplement') {
    const refSearch: LocalReferenceSearchResult = query
      ? await searchReferenceFilesLocally(
          projectDir,
          query,
          classify,
          sanitize,
          ['research', 'references'],
          limit,
          { signal: context.abort },
        )
      : { hits: [], scannedFiles: 0, scannedBytes: 0, truncated: false };
    const inquiryIndex = refSearch.hits.some((r) => r.relPath.toLowerCase().startsWith('research/'))
      ? await loadInquiryMaterialIndexReadonly(projectDir, allowAdult)
      : EMPTY_INQUIRY_MATERIAL_INDEX;
    const enrichedRefHits = refSearch.hits.map((r) => ({
      ...r,
      ...buildMaterialMetaSpread(resolveMaterialDisplayMeta(r.relPath, inquiryIndex)),
    }));
    const sections: string[] = [];
    if (cacheSearchHits.length > 0)
      sections.push(
        `## 考据缓存池命中（可调 promote_research_cache 转正）\n${cacheSearchHits
          .map(
            (h) =>
              `- **[考据缓存池 · 可调 promote_research_cache 转正]** ${h.title}（\`${h.cacheKey}\`，${h.charCount} 字，抓取于 ${formatCacheDate(h.fetchedAtMs)}）\n  来源：${h.url}\n  摘要：${h.snippet || '（传 materialPath=cacheKey 可读全文）'}`,
          )
          .join('\n')}`,
      );
    if (globalHits.length > 0)
      sections.push(
        `## 全局材料库命中\n${globalHits
          .map(
            (g) =>
              `- **[全局材料]** ${g.name}（\`global:${g.materialId}\` / ${g.sourcePath}，${g.charCount} 字）${g.snippet ? `\n  片段：${g.snippet}` : ''}`,
          )
          .join('\n')}`,
      );
    if (enrichedRefHits.length > 0)
      sections.push(
        `## 项目考据与参考文档命中（research/ & references/${refSearch.truncated ? ' · 已触达本地检索预算上限' : ''}）\n${enrichedRefHits
          .map((r) => `${formatProjectItem(r.relPath, inquiryIndex)}\n  片段：${r.snippet}`)
          .join('\n')}`,
      );
    const rawOut = sections.join('\n\n');
    return {
      title: 'material_library_read(search_supplement)',
      output: allowAdult
        ? rawOut
        : stripRestrictedTextBlocks(rawOut, { stripAuthorOnly: false, stripAdultOnly: true }),
      metadata: {
        ok: true,
        hitCount: cacheSearchHits.length + globalHits.length + enrichedRefHits.length,
        cacheHits: cacheSearchHits,
        globalHits,
        refHits: enrichedRefHits,
        truncated: refSearch.truncated,
        ...(refSearch.truncatedReason ? { truncatedReason: refSearch.truncatedReason } : {}),
      },
    };
  }

  const sections: string[] = [];
  let localSearchMeta: {
    truncated: boolean;
    truncatedReason?: LocalReferenceSearchTruncationReason;
  } = { truncated: false };
  if (query) {
    const localSearch = await searchReferenceFilesLocally(
      projectDir,
      query,
      classify,
      sanitize,
      ['materials', 'research', 'references'],
      limit,
      { signal: context.abort },
    );
    localSearchMeta = {
      truncated: localSearch.truncated,
      ...(localSearch.truncatedReason ? { truncatedReason: localSearch.truncatedReason } : {}),
    };
    const localHits = localSearch.hits;
    const inquiryIndex = localHits.some((h) => h.relPath.toLowerCase().startsWith('research/'))
      ? await loadInquiryMaterialIndexReadonly(projectDir, allowAdult)
      : EMPTY_INQUIRY_MATERIAL_INDEX;
    sections.push(
      `### [项目材料] 本地 materials/ · research/ · references/ 命中（${localHits.length}${localSearch.truncated ? ' · 已触达本地检索预算上限' : ''}）\n` +
        (localHits.length > 0
          ? localHits
              .map((h) => formatProjectItem(h.relPath, inquiryIndex, `：${h.snippet}`))
              .join('\n')
          : '（未命中）'),
      `### [全局材料] 全局材料库命中（${globalHits.length}）\n` +
        (globalHits.length > 0
          ? globalHits
              .map(
                (g) =>
                  `- **[全局材料]** ${g.name}（传 \`materialPath: "global:${g.materialId}"\` 可读全文）${g.snippet ? `：${g.snippet}` : ''}`,
              )
              .join('\n')
          : '（未命中）'),
      `### [考据缓存池] 本项目已缓存 Wiki/网页考据命中（${cacheSearchHits.length}，可调 \`promote_research_cache\` 转正）\n` +
        (cacheSearchHits.length > 0
          ? cacheSearchHits
              .map(
                (c) =>
                  `- **[考据缓存池 · 可调 promote_research_cache 转正]** ${c.title}（\`cacheKey: "${c.cacheKey}"\`，${c.charCount} 字，抓取于 ${formatCacheDate(c.fetchedAtMs)}，来源：${c.url}）\n  片段：${c.snippet}`,
              )
              .join('\n')
          : '（未命中）'),
    );
  } else {
    context.abort?.throwIfAborted();
    const listMaxFiles =
      typeof params.maxFiles === 'number' && Number.isFinite(params.maxFiles) && params.maxFiles > 0
        ? Math.floor(params.maxFiles)
        : LOCAL_REFERENCE_SEARCH_DEFAULTS.maxFiles * 4;
    const listStartedAt = Date.now();
    const roots = ['materials', 'research', 'references'] as const;
    const collected = await Promise.all(
      roots.map((r) =>
        collectReferenceFilesForMaterialLibrary(projectDir, classify, [r], {
          maxFiles: listMaxFiles,
          maxElapsedMs: LOCAL_REFERENCE_SEARCH_DEFAULTS.maxElapsedMs,
          startedAt: listStartedAt,
          signal: context.abort,
        }),
      ),
    );
    context.abort?.throwIfAborted();
    const firstTruncated = collected.find((c) => c.truncated);
    if (firstTruncated)
      localSearchMeta = {
        truncated: true,
        ...(firstTruncated.truncatedReason
          ? { truncatedReason: firstTruncated.truncatedReason }
          : {}),
      };
    const inquiryIndex =
      collected[1].files.length > 0
        ? await loadInquiryMaterialIndexReadonly(projectDir, allowAdult)
        : EMPTY_INQUIRY_MATERIAL_INDEX;
    for (let i = 0; i < roots.length; i++) {
      const files = collected[i]!.files;
      const suffix = collected[i]!.truncated ? ' · 已触达本地遍历预算上限' : '';
      sections.push(
        `### [项目材料] ${roots[i]}/（${files.length}${suffix}）\n${
          files.length > 0
            ? files.map((f) => formatProjectItem(f, inquiryIndex)).join('\n')
            : '（暂无文件）'
        }`,
      );
    }
    sections.push(
      `### [全局材料] 全局材料库（${globalHits.length}）\n` +
        (globalHits.length > 0
          ? globalHits
              .map(
                (g) =>
                  `- **[全局材料]** ${g.name}（\`global:${g.materialId}\`，${g.sourcePath}，${g.charCount} 字）`,
              )
              .join('\n')
          : '（暂无全局材料）'),
      `### [考据缓存池] 本项目考据缓存池（${cacheListEntries.length}，可调 \`promote_research_cache\` 转正）\n` +
        (cacheListEntries.length > 0
          ? cacheListEntries
              .map(
                (c) =>
                  `- **[考据缓存池 · 可调 promote_research_cache 转正]** ${c.title}（\`${c.cacheKey}\`，${c.charCount} 字，抓取于 ${formatCacheDate(c.fetchedAtMs)}，来源：${c.finalUrl || c.url}）`,
              )
              .join('\n')
          : '（暂无缓存条目）'),
    );
  }

  const rawOutput =
    `## 作者考据、项目/全局材料与考据缓存池\n\n${sections.join('\n\n')}\n\n` +
    '_传 materialPath（如 `materials/xxx.pdf`、`research/note.md`、`global:mat-xxx` 或考据缓存 `wiki:...`/`url:...`）即可分页读取完整正文（支持 `offsetChar`/`limitChar`/`focus`）。向作者汇报请一律使用可读标题与 `[可读标题](closure-ref://...)` 链接，勿暴露内部路径或 ID。_';
  return {
    title: query ? `recall_story(materials): ${query}` : 'recall_story(materials)',
    output: allowAdult
      ? rawOutput
      : stripRestrictedTextBlocks(rawOutput, { stripAuthorOnly: false, stripAdultOnly: true }),
    metadata: {
      ok: true,
      allowAdult,
      globalCount: globalHits.length,
      cacheCount: query ? cacheSearchHits.length : cacheListEntries.length,
      ...(localSearchMeta.truncated ? localSearchMeta : {}),
    },
  };
};
