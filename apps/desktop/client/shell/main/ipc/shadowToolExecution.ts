/**
 * Wave 20B Lane 1: Shadow-Scoped Tool Execution Adapter for DeepInquiry Branch Writers.
 * Enforces Fail-Closed tool allowlist, `00000` sandbox, parent identity & `EffectiveRatingTrack`
 * inheritance, `write_file` path guards, Hindsight interception, and SQLite journal mirroring.
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  BRANCH_JOURNAL_FILENAME,
  applyDecisionActions,
  creativeFieldKeySchema,
  customTableOpSchema,
  customTableRowSchema,
  customWorldTableDefSchema,
  detectConservativeRatingScope,
  doesEffectiveRatingTrackAllowAdult,
  feedbackLedgerWriteRequestSchema,
  foldPathForDenyOrKey,
  getStyleSuiteById,
  hindsightDomainSchema,
  hindsightRatingScopeSchema,
  hindsightScopeSchema,
  isToolAllowedInShadowBranch,
  nativeReadContextSchema,
  projectDocumentSchema,
  requireProjectDocumentLenient,
  screenwritingBlueprintCommitInputSchema,
  storyDecisionsUpdateRequestSchema,
  writeWorldStateRequestSchema,
  type BranchJournalOpKind,
  type CreativeFieldKey,
  type CustomTableRow,
  type CustomWorldTableDef,
  type HindsightRatingScope,
  type NativeReadContext,
  type StoryDecision,
} from '@closure/shared-contracts';
import {
  applyAtlasCommand,
  readAtlasDocument,
  serializeAtlasDocument,
} from '@closure/shared-contracts/atlas';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  atlasAgentParamsSchema,
  atlasBootstrapWorkspaceParamsSchema,
  bootstrapAtlasWorkspace,
  buildAtlasCommandFromAgentParams,
} from '../atlas/agentActions';
import {
  registerShadowWorkspaceLockResolver,
  withProjectLock,
} from '@closure/storage-engine/fs/projectWriteLock';
import { registerSelfWrite } from '../fs/projectWatcher';
import {
  appendBranchJournalOp,
  resolveShadowWorkspaceContext,
  type ShadowWorkspaceRegistration,
} from '@closure/creative-domains/runtime/deepInquiry/branchShadowWorkspace';
import {
  acquireProjectHindsightDbForRead,
  promoteScopeAndReflect,
  reflectHindsightMentalModels,
  retainHindsightMemory,
  retractHindsightMemory,
} from '@closure/storage-engine/runtime/hindsight';
import { OVERVIEW_META_KEYS } from '@closure/pi-runtime-host/runtime/researchAuthor/authorApplicationState';
import { applyFieldPatchesWithSkipped, loadProject, saveProject } from '../sync';
import { assertNotManagedProjectDocument } from '@closure/storage-engine/ipc/managedProjectDocument';
import {
  assertNotDangerousExecutableFile,
  assertNotInternalProjectMetadataPath,
  assertStrictlyInside,
  assertWithinProject,
  isSafePath,
} from '@closure/shell-core/core/pathGuard';
import {
  assertNotShowcaseSandboxWrite,
  isShowcaseSandboxReadonlyError,
  runWithShadowRatingTrackClamp,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  executeShadowUnifiedReadFacade,
  isShadowUnifiedReadFacade,
} from './shadowUnifiedReadBridge';
import { registerShadowWorkspaceNotifyChecker } from '@closure/shell-core/core/toolNotify';
import {
  checkCreativeFieldWriteAllowedForTrack,
  valueContainsAdultSignal,
} from './toolHandlers/creativeFieldDualTrackGuard';
import { effectApplied } from './toolHandlers/effectEvidence';
import {
  hasAdultRestrictedTextContent,
  hasRestrictedFrontmatterDocument,
  isRestrictedAdultRelativePath,
  resolveRealPathWithAncestors,
  stripRestrictedTextBlocks,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import { handleScreenwritingBlueprintCommit } from './toolHandlers/screenwritingBlueprintHandlers';
import { configureWritingStyleAndRulesHandler } from './toolHandlers/writingRulesAndBatchHandlers';
import type { ToolExecuteResponse } from './toolHandlers/types';

registerShadowWorkspaceNotifyChecker((dirPath) => resolveShadowWorkspaceContext(dirPath) !== null);
registerShadowWorkspaceLockResolver(resolveShadowWorkspaceContext);

// ── Pinned Public Contract (consumed by sibling `w20b-branch-runner`) ──

export interface ShadowToolExecutionInput {
  shadowWorkspacePath: string;
  toolName: string;
  args: Record<string, unknown>;
  signal?: AbortSignal;
}

export interface ShadowToolExecutionResult {
  ok: boolean;
  output: string;
  blockedReason?: string;
  journaledOpId?: string;
}

export function isShadowWorkspacePath(dirPath: string): boolean {
  return resolveShadowWorkspaceContext(dirPath) !== null;
}

// ── Schemas & Helpers ──

const FORBIDDEN_TOP_DIRS = new Set(['materials', 'chapters']);
const FORBIDDEN_SEGMENTS = new Set([
  '.git',
  '.closure',
  '.orison',
  BRANCH_JOURNAL_FILENAME.toLowerCase(),
]);
const FORBIDDEN_EXACT_FILES = new Set([
  'project.yaml',
  'project.yml',
  BRANCH_JOURNAL_FILENAME.toLowerCase(),
  'settings/writing-rules.json',
  'settings/chapter-rule-overrides.json',
  'settings/leader-persona.json',
  'maps/atlas.json',
]);
const MODE_SWITCH_INSTRUCTION_RE =
  /(?:切换(?:为|成|到)?|改[为成]|开启|设为)\s*(?:纯\s*)?R18|原生\s*R18|双轨|12\.5\s*番外|主线合规.*番外|(?:切换(?:为|成|到)?|改[为成]|回到|设为)\s*(?:全年龄|大众连载|公开连载)/i;

const shadowOpinionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('retain'),
    content: z.string().trim().min(1).max(2000),
    positiveReplacement: z.string().trim().min(1).max(500).nullable().optional(),
    domain: hindsightDomainSchema.default('prose_style'),
    scope: hindsightScopeSchema.default('project'),
    ratingScope: hindsightRatingScopeSchema.optional(),
    chapterId: z.string().trim().min(1).nullable().optional(),
    entityRefs: z.array(z.string().trim().min(1)).max(16).optional(),
    canonicalKey: z.string().trim().min(1).max(160).optional(),
    locked: z.boolean().optional(),
    asDirective: z.boolean().optional(),
  }),
  z.object({
    action: z.literal('retract'),
    unitId: z.string().trim().min(1).optional(),
    directiveId: z.string().trim().min(1).optional(),
    reason: z.string().trim().max(500).optional(),
    recordAntiRelearnTombstone: z.boolean().optional(),
    restoreSupersededId: z.string().trim().min(1).optional(),
  }),
  z.object({
    action: z.literal('promote_scope'),
    unitId: z.string().trim().min(1),
    targetScope: hindsightScopeSchema,
    chapterId: z.string().trim().min(1).nullable().optional(),
  }),
]);

const shadowTableDefineSchema = z.object({
  schema: customWorldTableDefSchema.optional(),
  tableDef: customWorldTableDefSchema.optional(),
  rows: z.array(customTableRowSchema).optional(),
  initialRows: z.array(customTableRowSchema).optional(),
});

const shadowTableMutateSchema = z
  .object({
    tableId: z.string().min(1),
    op: customTableOpSchema.optional(),
    ops: z.array(customTableOpSchema).min(1).optional(),
    storyTime: z.number().int().optional(),
    chapterId: z.string().min(1).optional(),
    episodeId: z.string().min(1).optional(),
    dryRun: z.boolean().optional(),
    allowDebt: z.boolean().optional(),
    allowHistoricalEdit: z.boolean().optional(),
  })
  .refine((v) => v.op !== undefined || (v.ops !== undefined && v.ops.length > 0), {
    message: '必须提供 op 或非空 ops 数组',
  });

const foldSeg = (seg: string): string =>
  seg
    .trim()
    .toLowerCase()
    .replace(/[. ]+$/u, '');
const canonicalKey = (dirPath: string): string => foldPathForDenyOrKey(path.resolve(dirPath));
const failResp = (
  title: string,
  output: string,
  reason: string,
  blocked = false,
): ToolExecuteResponse => ({
  title,
  output,
  metadata: { ok: false, applied: false, reason, ...(blocked ? { blockedReason: reason } : {}) },
});

function isPrefAdult(pref: {
  content: string;
  positiveReplacement?: string | null;
  ratingScope?: string;
}): boolean {
  const text = [pref.content, pref.positiveReplacement ?? ''].filter(Boolean).join('\n');
  return (
    pref.ratingScope === 'adult_only' ||
    detectConservativeRatingScope({ text }) === 'adult_only' ||
    valueContainsAdultSignal(text)
  );
}

async function recordJournalOp(
  shadowCtx: ShadowWorkspaceRegistration,
  kind: BranchJournalOpKind,
  summary: string,
  payload: Record<string, unknown>,
): Promise<string> {
  const opId = `shadow-op-${randomUUID()}`;
  await appendBranchJournalOp(shadowCtx.shadowWorkspacePath, {
    opId,
    kind,
    createdAt: new Date().toISOString(),
    ratingTrack: shadowCtx.effectiveRatingTrack,
    summary,
    payload,
  });
  return opId;
}

// ── Verification & Read Context Helpers (consumed by `toolExecution.ts`) ──

export function verifyShadowContextForProject(
  projectDir: string,
  supplied: ShadowWorkspaceRegistration,
): ShadowWorkspaceRegistration {
  const reg = resolveShadowWorkspaceContext(projectDir);
  if (
    !reg ||
    canonicalKey(reg.shadowWorkspacePath) !== canonicalKey(projectDir) ||
    canonicalKey(reg.shadowWorkspacePath) !== canonicalKey(supplied.shadowWorkspacePath) ||
    reg.runId !== supplied.runId ||
    reg.branchName !== supplied.branchName ||
    reg.parentProjectId !== supplied.parentProjectId ||
    canonicalKey(reg.mainProjectPath) !== canonicalKey(supplied.mainProjectPath) ||
    reg.effectiveRatingTrack !== supplied.effectiveRatingTrack
  ) {
    throw new Error('shadow-context-unverified');
  }
  assertNotShowcaseSandboxWrite({
    projectDir: reg.mainProjectPath,
    projectId: reg.parentProjectId,
    targetPath: reg.shadowWorkspacePath,
  });
  return reg;
}

export function buildShadowReadContext(shadowCtx: ShadowWorkspaceRegistration): NativeReadContext {
  const base = {
    version: 1 as const,
    projectPath: shadowCtx.shadowWorkspacePath,
    sessionId: `shadow:${shadowCtx.runId}`,
    workId: shadowCtx.parentProjectId,
    originalRequestId: `shadow:${shadowCtx.runId}`,
    target: {},
    presentationOrder: { orderedEpisodeIds: [] as string[], witnessSha256: '0'.repeat(64) },
    h: { kind: 'whole-book-author-plan' as const },
    t: { kind: 'ordinal-bound' as const, ceiling: 1_000_000_000 },
    pov: { kind: 'author' as const },
    provenance: {
      source: 'sdk-nwm-index' as const,
      conversationId: `shadow:${shadowCtx.runId}`,
      actionEntryId: `shadow:${shadowCtx.runId}`,
    },
  };
  const contextSha256 = createHash('sha256').update(JSON.stringify(base)).digest('hex');
  return nativeReadContextSchema.parse({ ...base, contextSha256 });
}

// ── Fail-Closed `write_file` & Dual-Track Guards ──

export function assertShadowWriteFileAllowed(
  shadowCtx: ShadowWorkspaceRegistration,
  params: Record<string, unknown>,
): { ok: true } | { ok: false; blockedReason: string; output: string } {
  const rawFilePath = typeof params.filePath === 'string' ? params.filePath.trim() : '';
  if (!rawFilePath || rawFilePath.includes('\0')) {
    return {
      ok: false,
      blockedReason: 'shadow-write-path-invalid',
      output: 'write_file 参数无效：必须提供合法的相对文件路径。',
    };
  }

  const shadowRoot = path.resolve(shadowCtx.shadowWorkspacePath);
  const fullPath = path.resolve(shadowRoot, rawFilePath);
  const lexicalRel = path.relative(shadowRoot, fullPath).replace(/\\/g, '/');

  const checkRel = (rel: string): { ok: false; blockedReason: string; output: string } | null => {
    if (!rel || rel === '.' || rel.startsWith('../') || path.isAbsolute(rel)) {
      return {
        ok: false,
        blockedReason: 'shadow-write-path-forbidden',
        output: `影子分支禁止写入工作区外路径（${rawFilePath}）。`,
      };
    }
    const foldedSegs = rel.split('/').filter(Boolean).map(foldSeg);
    const first = foldedSegs[0] ?? '';
    if (FORBIDDEN_TOP_DIRS.has(first)) {
      return {
        ok: false,
        blockedReason:
          first === 'materials'
            ? 'shadow-write-materials-readonly'
            : 'shadow-write-chapters-forbidden',
        output: `影子分支禁止 write_file 写入 ${rawFilePath}（${first === 'materials' ? 'materials/ 为只读挂载参考素材目录' : 'chapters/ 正文目录仅允许 Leader 主线写章'}）。`,
      };
    }
    if (FORBIDDEN_SEGMENTS.has(foldedSegs.find((seg) => FORBIDDEN_SEGMENTS.has(seg)) ?? ''))
      return {
        ok: false,
        blockedReason: 'shadow-write-internal-forbidden',
        output: `影子分支禁止写入受保护内部目录或分支日志：${rawFilePath}。`,
      };
    if (foldedSegs.some((seg) => seg === '.env' || seg.startsWith('.env.')))
      return {
        ok: false,
        blockedReason: 'shadow-write-env-forbidden',
        output: `影子分支禁止写入环境密钥文件（.env*）：${rawFilePath}。`,
      };
    if (FORBIDDEN_EXACT_FILES.has(foldedSegs.join('/')))
      return {
        ok: false,
        blockedReason: 'shadow-write-managed-doc-forbidden',
        output: `影子分支禁止通过 write_file 直接覆写 ${rawFilePath}，请使用结构化更新工具。`,
      };
    return null;
  };

  const lexicalBlocked = checkRel(lexicalRel);
  if (lexicalBlocked) return lexicalBlocked;

  try {
    assertWithinProject(shadowRoot, fullPath);
    assertStrictlyInside(shadowRoot, fullPath);
    assertNotInternalProjectMetadataPath(fullPath, shadowRoot);
    assertNotManagedProjectDocument(fullPath);
    assertNotDangerousExecutableFile(fullPath);
  } catch (err) {
    return {
      ok: false,
      blockedReason: 'shadow-write-path-forbidden',
      output: `影子分支禁止写入目标路径（${rawFilePath}）：${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const resolvedRoot = resolveRealPathWithAncestors(shadowRoot);
  const resolvedTarget = resolveRealPathWithAncestors(fullPath);
  try {
    assertStrictlyInside(resolvedRoot, resolvedTarget);
  } catch {
    return {
      ok: false,
      blockedReason: 'shadow-write-path-forbidden',
      output: `影子分支禁止写入越界或指向外部链接的路径（${rawFilePath}）。`,
    };
  }
  const realRel = path.relative(resolvedRoot, resolvedTarget).replace(/\\/g, '/');
  const realBlocked = checkRel(realRel);
  if (realBlocked) return realBlocked;

  const firstRawSeg = lexicalRel.split('/')[0];
  if (firstRawSeg) {
    try {
      if (lstatSync(path.join(shadowRoot, firstRawSeg)).isSymbolicLink()) {
        return {
          ok: false,
          blockedReason: 'shadow-write-symlink-forbidden',
          output: `影子分支禁止写入符号链接/联接目录（${firstRawSeg}/）。`,
        };
      }
    } catch {
      /* parent dir not yet created */
    }
  }

  if (!doesEffectiveRatingTrackAllowAdult(shadowCtx.effectiveRatingTrack)) {
    const contentText = typeof params.content === 'string' ? params.content : '';
    if (
      isRestrictedAdultRelativePath(lexicalRel) ||
      isRestrictedAdultRelativePath(realRel) ||
      hasRestrictedFrontmatterDocument(contentText, {
        stripAuthorOnly: false,
        stripAdultOnly: true,
      }) ||
      hasAdultRestrictedTextContent(contentText) ||
      detectConservativeRatingScope({ filePath: lexicalRel, text: contentText }) === 'adult_only'
    ) {
      return {
        ok: false,
        blockedReason: 'shadow-dual-track-denied',
        output: `影子分支处于非成人轨（${shadowCtx.effectiveRatingTrack}），禁止写入受限路径或成人向内容（${rawFilePath}）。`,
      };
    }
  }
  return { ok: true };
}

export function isShadowPayloadDualTrackBlocked(
  shadowCtx: ShadowWorkspaceRegistration,
  params: Record<string, unknown>,
): boolean {
  if (doesEffectiveRatingTrackAllowAdult(shadowCtx.effectiveRatingTrack)) return false;
  if (
    params.ratingScope === 'adult_only' ||
    params.rating_scope === 'adult_only' ||
    valueContainsAdultSignal(params)
  )
    return true;
  return ['filePath', 'path', 'settingId'].some(
    (k) => typeof params[k] === 'string' && isRestrictedAdultRelativePath(params[k] as string),
  );
}

// ── Shadow Tool Interceptors ──

async function handleShadowRecordOpinion(
  shadowCtx: ShadowWorkspaceRegistration,
  params: Record<string, unknown>,
  readContext: NativeReadContext,
): Promise<ToolExecuteResponse> {
  const parsedRes = shadowOpinionSchema.safeParse(
    !('action' in params) ? { action: 'retain', ...params } : params,
  );
  if (!parsedRes.success)
    return failResp(
      'record_author_opinion',
      `记录作者偏好参数无效：${parsedRes.error.issues[0]?.message ?? parsedRes.error.message}`,
      'invalid-input',
    );
  const parsed = parsedRes.data;
  const allowAdult = doesEffectiveRatingTrackAllowAdult(shadowCtx.effectiveRatingTrack);
  const shadowDir = shadowCtx.shadowWorkspacePath;

  if (parsed.action === 'retain') {
    const wantsAdult = isPrefAdult(parsed);
    if (!allowAdult && wantsAdult)
      return failResp(
        'record_author_opinion',
        `影子分支处于非成人轨（${shadowCtx.effectiveRatingTrack}），禁止记录成人向/R18 偏好。`,
        'shadow-dual-track-denied',
        true,
      );
    const effectiveRatingScope: HindsightRatingScope =
      allowAdult && wantsAdult ? 'adult_only' : 'general';
    if (effectiveRatingScope === 'adult_only' && parsed.scope === 'global')
      return failResp(
        'record_author_opinion',
        '含成人向/R18 标记或内容的偏好禁止写入跨书全局库（scope=global）。',
        'adult-only-global-forbidden',
        true,
      );
    if (parsed.scope === 'global') {
      const opId = await recordJournalOp(
        shadowCtx,
        'global_proposal_note',
        `[全局偏好提案] ${parsed.domain}: ${parsed.content.slice(0, 80)}`,
        {
          sourceTool: 'record_author_opinion',
          action: 'retain',
          scope: 'global',
          domain: parsed.domain,
          content: parsed.content,
          ...(parsed.positiveReplacement
            ? { positiveReplacement: parsed.positiveReplacement }
            : {}),
          ...(parsed.canonicalKey ? { canonicalKey: parsed.canonicalKey } : {}),
          ...(parsed.entityRefs ? { entityRefs: parsed.entityRefs } : {}),
          ...(parsed.locked !== undefined ? { locked: parsed.locked } : {}),
          ratingScope: 'general',
        },
      );
      return {
        title: 'record_author_opinion (global proposal queued)',
        output: `已将该条跨书全局偏好暂存为分支合并提案（未写入全局作者库 author-hindsight.sqlite，opId=${opId}），待作者审阅合并后确认生效。`,
        metadata: { ok: true, scope: 'global', queuedAsProposal: true, journaledOpId: opId },
        ...effectApplied('record_author_opinion:shadow-global-proposal'),
      };
    }

    const retained = retainHindsightMemory(shadowDir, {
      content: parsed.content,
      positiveReplacement: parsed.positiveReplacement ?? null,
      source: 'author_explicit',
      domain: parsed.domain,
      scope: parsed.scope,
      ratingScope: effectiveRatingScope,
      chapterId: parsed.scope === 'chapter' ? (parsed.chapterId ?? null) : null,
      entityRefs: parsed.entityRefs,
      canonicalKey: parsed.canonicalKey,
      locked: parsed.locked,
      asDirective: parsed.asDirective ?? true,
      evidenceIds: [`shadow:${shadowCtx.runId}`],
    });
    reflectHindsightMentalModels(shadowDir, {
      modelKeys: retained.markedDirtyModels.length > 0 ? retained.markedDirtyModels : undefined,
      ratingScopes: [effectiveRatingScope],
      includeGlobal: false,
    });
    const opId = await recordJournalOp(
      shadowCtx,
      'hindsight_retain_project',
      `[项目偏好] ${parsed.domain}: ${parsed.content.slice(0, 80)}`,
      {
        content: parsed.content,
        ...(parsed.positiveReplacement ? { positiveReplacement: parsed.positiveReplacement } : {}),
        source: 'author_explicit',
        domain: parsed.domain,
        scope: 'project',
        ratingScope: effectiveRatingScope,
        ...(parsed.chapterId ? { chapterId: parsed.chapterId } : {}),
        ...(parsed.entityRefs ? { entityRefs: parsed.entityRefs } : {}),
        ...(parsed.canonicalKey ? { canonicalKey: parsed.canonicalKey } : {}),
        ...(parsed.locked !== undefined ? { locked: parsed.locked } : {}),
        asDirective: parsed.asDirective ?? true,
      },
    );
    return {
      title: 'record_author_opinion',
      output: `${retained.receipt.summary}（已写入影子分支记忆库并镜像至合并日志 opId=${opId}）。`,
      metadata: {
        ok: true,
        action: 'retain',
        scope: parsed.scope,
        receiptPill: retained.receipt,
        journaledOpId: opId,
      },
      ...effectApplied('record_author_opinion:shadow-project'),
    };
  }

  if (parsed.action === 'retract') {
    if (!parsed.unitId && !parsed.directiveId)
      return failResp(
        'record_author_opinion',
        '撤回偏好必须指定 unitId 或 directiveId。',
        'invalid-input',
      );
    const reader = acquireProjectHindsightDbForRead(shadowDir);
    if (!reader)
      return failResp(
        'record_author_opinion',
        '影子分支项目偏好库尚无记录，禁止在影子分支中撤回全局作者库条目。',
        'shadow-hindsight-local-only',
        true,
      );
    let targetUnit: { unit_id: string; rating_scope: string } | undefined;
    let targetDir: { directive_id: string; rating_scope: string } | undefined;
    try {
      if (parsed.unitId)
        targetUnit = reader.db
          .prepare('SELECT unit_id, rating_scope FROM hs_memory_units WHERE unit_id = ?')
          .get(parsed.unitId) as { unit_id: string; rating_scope: string } | undefined;
      if (parsed.directiveId)
        targetDir = reader.db
          .prepare('SELECT directive_id, rating_scope FROM hs_directives WHERE directive_id = ?')
          .get(parsed.directiveId) as { directive_id: string; rating_scope: string } | undefined;
    } finally {
      reader.dispose();
    }
    if (!targetUnit && !targetDir)
      return failResp(
        'record_author_opinion',
        '未在影子分支局部偏好库中找到目标条目（严禁跨库撤回全局作者库记忆）。',
        'shadow-global-hindsight-forbidden',
        true,
      );
    if (
      !allowAdult &&
      (targetUnit?.rating_scope === 'adult_only' || targetDir?.rating_scope === 'adult_only')
    )
      return failResp(
        'record_author_opinion',
        `影子分支处于非成人轨（${shadowCtx.effectiveRatingTrack}），禁止操作成人向偏好条目。`,
        'shadow-dual-track-denied',
        true,
      );
    const retracted = retractHindsightMemory(
      shadowDir,
      {
        unitId: parsed.unitId,
        directiveId: parsed.directiveId,
        reason: parsed.reason,
        recordAntiRelearnTombstone: parsed.recordAntiRelearnTombstone,
        restoreSupersededId: parsed.restoreSupersededId,
      },
      { includeGlobal: false },
    );
    return {
      title: 'record_author_opinion (shadow retract)',
      output: `已仅在影子分支局部偏好库撤回（units=${retracted.retractedUnitIds.length}, directives=${retracted.retractedDirectiveIds.length}，全局作者库未受影响）。`,
      metadata: { ok: true, action: 'retract', ...retracted },
      ...effectApplied('record_author_opinion:shadow-retract'),
    };
  }

  if (parsed.action === 'promote_scope' && parsed.targetScope === 'global') {
    const opId = await recordJournalOp(
      shadowCtx,
      'global_proposal_note',
      `[全局升格提案] unit=${parsed.unitId}`,
      {
        sourceTool: 'record_author_opinion',
        action: 'promote_scope',
        unitId: parsed.unitId,
        targetScope: 'global',
        content: `请求将项目偏好 ${parsed.unitId} 升格至跨书全局作者库`,
      },
    );
    return {
      title: 'record_author_opinion (global promote proposal queued)',
      output: `已将偏好升格至全局库的请求暂存为分支合并提案（未写入全局作者库，opId=${opId}）。`,
      metadata: { ok: true, action: 'promote_scope', queuedAsProposal: true, journaledOpId: opId },
      ...effectApplied('record_author_opinion:shadow-global-promote-proposal'),
    };
  }

  // promote_scope between local scopes ('project' <-> 'chapter') strictly inside shadow DB (never opens global DB).
  const reader = acquireProjectHindsightDbForRead(shadowDir);
  if (!reader)
    return failResp(
      'record_author_opinion',
      '影子分支项目偏好库尚无对应条目，禁止跨库调整全局作者记忆作用域。',
      'shadow-global-hindsight-forbidden',
      true,
    );
  let existingRow: { unit_id: string; scope: string; rating_scope: string } | undefined;
  try {
    existingRow = reader.db
      .prepare('SELECT unit_id, scope, rating_scope FROM hs_memory_units WHERE unit_id = ?')
      .get(parsed.unitId) as { unit_id: string; scope: string; rating_scope: string } | undefined;
  } finally {
    reader.dispose();
  }
  if (!existingRow || existingRow.scope === 'global')
    return failResp(
      'record_author_opinion',
      '影子分支仅允许在项目/章节局部偏好之间调整作用域，禁止修改全局作者库条目。',
      'shadow-global-hindsight-forbidden',
      true,
    );
  if (!allowAdult && existingRow.rating_scope === 'adult_only')
    return failResp(
      'record_author_opinion',
      `影子分支处于非成人轨（${shadowCtx.effectiveRatingTrack}），禁止调整成人向偏好作用域。`,
      'shadow-dual-track-denied',
      true,
    );
  const promoted = promoteScopeAndReflect(shadowDir, {
    unitId: parsed.unitId,
    targetScope: parsed.targetScope,
    chapterId: parsed.chapterId ?? null,
  });
  return {
    title: 'record_author_opinion (shadow promote_scope)',
    output: `已在影子分支局部偏好库将 ${parsed.unitId} 作用域调整为 ${parsed.targetScope}（全局作者库未受影响）。`,
    metadata: { ok: true, action: 'promote_scope', ...promoted },
    ...effectApplied('record_author_opinion:shadow-promote-local'),
  };
}

async function handleShadowBlueprintCommit(
  shadowCtx: ShadowWorkspaceRegistration,
  params: Record<string, unknown>,
  readContext: NativeReadContext,
): Promise<ToolExecuteResponse> {
  const allowAdult = doesEffectiveRatingTrackAllowAdult(shadowCtx.effectiveRatingTrack);
  const sanitizedRaw: Record<string, unknown> = { ...params };
  if (Array.isArray(sanitizedRaw.characterBones)) {
    sanitizedRaw.characterBones = sanitizedRaw.characterBones.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      const { allowLockedOverwrite: _stripped, ...rest } = item as Record<string, unknown>;
      return rest;
    });
  }
  const parsed = screenwritingBlueprintCommitInputSchema.safeParse(sanitizedRaw);
  if (!parsed.success)
    return failResp(
      'screenwriting_blueprint_commit',
      `编剧蓝图提交参数无效：${parsed.error.issues[0]?.message ?? 'schema error'}。`,
      'invalid-input',
    );

  const projectPrefs: NonNullable<typeof parsed.data.craftPreferences> = [];
  const globalPrefs: NonNullable<typeof parsed.data.craftPreferences> = [];
  for (const pref of parsed.data.craftPreferences ?? []) {
    const isAdult = isPrefAdult(pref);
    if (!allowAdult && isAdult)
      return failResp(
        'screenwriting_blueprint_commit',
        `影子分支处于非成人轨（${shadowCtx.effectiveRatingTrack}），禁止提交成人向编剧偏好。`,
        'shadow-dual-track-denied',
        true,
      );
    if (isAdult && pref.scope === 'global')
      return failResp(
        'screenwriting_blueprint_commit',
        '含成人向/R18 标记或正文的偏好禁止写入跨书全局库（scope=global）。',
        'adult-only-global-forbidden',
        true,
      );
    if (pref.scope === 'global') globalPrefs.push(pref);
    else projectPrefs.push(pref);
  }

  const result = await handleScreenwritingBlueprintCommit(
    shadowCtx.shadowWorkspacePath,
    { ...parsed.data, craftPreferences: projectPrefs },
    { readContext, allowAdultOverride: allowAdult, actor: 'agent_tool' },
  );
  if (!result.ok)
    return {
      title: 'screenwriting_blueprint_commit',
      output: result.message,
      metadata: { ...result },
    };

  let lastOpId: string | undefined;
  for (const pref of projectPrefs) {
    lastOpId = await recordJournalOp(
      shadowCtx,
      'hindsight_retain_project',
      `[蓝图项目偏好] ${pref.domain}: ${pref.content.slice(0, 80)}`,
      {
        content: pref.content,
        ...(pref.positiveReplacement ? { positiveReplacement: pref.positiveReplacement } : {}),
        source: 'author_explicit',
        domain: pref.domain,
        scope: 'project',
        ratingScope: allowAdult && isPrefAdult(pref) ? 'adult_only' : 'general',
        ...(pref.chapterId ? { chapterId: pref.chapterId } : {}),
        ...(pref.entityRefs ? { entityRefs: pref.entityRefs } : {}),
        ...(pref.canonicalKey ? { canonicalKey: pref.canonicalKey } : {}),
        ...(pref.locked !== undefined ? { locked: pref.locked } : {}),
        asDirective: true,
      },
    );
  }
  for (const pref of globalPrefs) {
    lastOpId = await recordJournalOp(
      shadowCtx,
      'global_proposal_note',
      `[蓝图全局偏好提案] ${pref.domain}: ${pref.content.slice(0, 80)}`,
      {
        sourceTool: 'screenwriting_blueprint_commit',
        scope: 'global',
        domain: pref.domain,
        content: pref.content,
        ...(pref.positiveReplacement ? { positiveReplacement: pref.positiveReplacement } : {}),
        ...(pref.canonicalKey ? { canonicalKey: pref.canonicalKey } : {}),
        ratingScope: 'general',
      },
    );
  }

  const suffix =
    globalPrefs.length > 0
      ? `\n已将 ${globalPrefs.length} 条跨书全局偏好暂存为分支合并提案（未写入全局作者库）。`
      : '';
  return {
    title: 'screenwriting_blueprint_commit',
    output: `${result.message}${suffix}`,
    metadata: {
      ...result,
      queuedGlobalProposalCount: globalPrefs.length,
      ...(lastOpId ? { journaledOpId: lastOpId } : {}),
    },
    ...(result.projectSaved ||
    result.writingRulesUpdated ||
    projectPrefs.length > 0 ||
    globalPrefs.length > 0
      ? effectApplied('screenwriting_blueprint_commit:shadow')
      : {}),
  };
}

async function handleShadowSqliteJournalTool(
  shadowCtx: ShadowWorkspaceRegistration,
  toolId:
    | 'world_table_define'
    | 'world_table_mutate'
    | 'write_world_events'
    | 'amend_world_state'
    | 'feedback_ledger_write',
  params: Record<string, unknown>,
): Promise<ToolExecuteResponse> {
  if (
    !doesEffectiveRatingTrackAllowAdult(shadowCtx.effectiveRatingTrack) &&
    valueContainsAdultSignal(params)
  ) {
    return failResp(
      toolId,
      `影子分支处于非成人轨（${shadowCtx.effectiveRatingTrack}），禁止记录含成人向受限信号的 ${toolId} 变更。`,
      'shadow-dual-track-denied',
      true,
    );
  }

  let normalizedPayload: Record<string, unknown>;
  let summary: string;
  try {
    if (toolId === 'world_table_define') {
      const outer = shadowTableDefineSchema.parse(params);
      const { schema: _s, tableDef: _t, rows: _r, initialRows: _ir, ...flatRest } = params;
      const def: CustomWorldTableDef = customWorldTableDefSchema.parse(
        outer.schema ?? outer.tableDef ?? flatRest,
      );
      const rows: CustomTableRow[] | undefined = outer.rows ?? outer.initialRows;
      normalizedPayload = { schema: def, ...(rows ? { rows } : {}) };
      summary = `定义自定义世界表 ${def.name} (${def.tableId})`;
    } else if (toolId === 'world_table_mutate') {
      const parsed = shadowTableMutateSchema.parse(params);
      if (parsed.dryRun) {
        return {
          title: `world_table_mutate: ${parsed.tableId} (dryRun)`,
          output: `[Dry-Run 模拟校验通过 — 未写入分支合并日志] tableId=${parsed.tableId}`,
          metadata: { ok: true, committed: false, dryRun: true, tableId: parsed.tableId },
        };
      }
      const { dryRun: _d, ...rest } = parsed;
      normalizedPayload = rest as Record<string, unknown>;
      summary = `变更自定义世界表 ${parsed.tableId}`;
    } else if (toolId === 'write_world_events' || toolId === 'amend_world_state') {
      const parsed = writeWorldStateRequestSchema.parse(params);
      normalizedPayload = parsed as unknown as Record<string, unknown>;
      summary = `${toolId === 'amend_world_state' ? '修补' : '写入'}世界态切片 ${parsed.slice.id}（${parsed.patches.length} patches）`;
    } else {
      const parsed = feedbackLedgerWriteRequestSchema.parse(params);
      normalizedPayload = parsed as unknown as Record<string, unknown>;
      summary = `写入反馈账本 ${parsed.episodeId}/${parsed.artifactKey}`;
    }
  } catch (err) {
    return failResp(
      toolId,
      `${toolId} 参数无效：${err instanceof Error ? err.message : String(err)}`,
      'invalid_params',
    );
  }

  const opId = await recordJournalOp(shadowCtx, toolId, summary, normalizedPayload);
  return {
    title: `${toolId} (shadow journaled)`,
    output: `${summary}——已安全记录至影子分支合并日志（opId=${opId}，主项目数据库保持隔离直至合并）。`,
    metadata: { ok: true, journaledOpId: opId, kind: toolId },
    ...effectApplied(`${toolId}:shadow-journal`),
  };
}

async function handleShadowFormalProjectTool(
  shadowCtx: ShadowWorkspaceRegistration,
  toolId: 'overview_update' | 'story_decisions_update',
  params: Record<string, unknown>,
  readContext: NativeReadContext,
): Promise<ToolExecuteResponse> {
  const shadowDir = shadowCtx.shadowWorkspacePath;
  const allowAdult = doesEffectiveRatingTrackAllowAdult(shadowCtx.effectiveRatingTrack);
  if (toolId === 'overview_update') {
    const data = Object.fromEntries(
      OVERVIEW_META_KEYS.flatMap((k) =>
        typeof params[k] === 'string' && params[k].trim() ? [[k, params[k]]] : [],
      ),
    );
    if (!Object.keys(data).length)
      return {
        title: 'overview_update',
        output: '未提供任何总览字段，没有可更新的内容。',
        metadata: { ok: true, applied: false },
      };
    const guard = checkCreativeFieldWriteAllowedForTrack({
      projectDir: shadowDir,
      doc: null,
      payload: data,
      readContext,
      allowAdultOverride: allowAdult,
      checkPayloadReferencedIds: false,
      fieldLabel: 'overview_update',
    });
    if (!guard.allowed)
      return failResp('overview_update', guard.message!, 'shadow-dual-track-denied', true);
    return withProjectLock(shadowDir, async () => {
      const current = loadProject(shadowDir);
      if (!current)
        return failResp(
          'overview_update',
          '无法读取影子项目 project.yaml。',
          'project-doc-unavailable',
        );
      const next = requireProjectDocumentLenient(
        structuredClone(current),
        'handleShadowFormalProjectTool',
      );
      Object.assign(next.meta, data);
      next.meta.version = (next.meta.version ?? 0) + 1;
      next.meta.updated_at = new Date().toISOString();
      saveProject(shadowDir, next);
      return {
        title: 'overview_update',
        output: `总览已保存至影子分支（${Object.keys(data).join('、')}）。`,
        metadata: { ok: true, applied: true, changedKeys: Object.keys(data) },
        ...effectApplied('overview_update:shadow'),
      };
    });
  }

  const parsed = storyDecisionsUpdateRequestSchema.safeParse(params);
  if (!parsed.success)
    return failResp(
      'story_decisions_update',
      `创作决策更新被拒：${parsed.error.issues[0]?.message ?? '请求无效'}。`,
      'invalid-input',
    );
  const { actions } = parsed.data;
  if (parsed.data.force || actions.some((a) => a.op !== 'drop' && a.decision.source === 'user')) {
    return failResp(
      'story_decisions_update',
      '创作决策未改动：source:user 或 force 必须由真实作者编辑入口提交。',
      'genuine-author-entry-required',
    );
  }
  const guard = checkCreativeFieldWriteAllowedForTrack({
    projectDir: shadowDir,
    doc: (loadProject(shadowDir) as Record<string, unknown> | null) ?? null,
    payload: actions,
    readContext,
    allowAdultOverride: allowAdult,
    targetIds: actions.map((a) => (a.op === 'drop' ? a.id : a.decision.id)),
    fieldLabel: 'story_decisions_update',
  });
  if (!guard.allowed)
    return failResp('story_decisions_update', guard.message!, 'shadow-dual-track-denied', true);
  return withProjectLock(shadowDir, async () => {
    const current = loadProject(shadowDir);
    if (!current)
      return failResp(
        'story_decisions_update',
        '无法读取影子项目 project.yaml。',
        'project-doc-unavailable',
      );
    const existing =
      (current.novel as { story_decisions?: StoryDecision[] } | undefined)?.story_decisions ?? [];
    const dry = applyDecisionActions(existing, actions, {
      nowISO: new Date().toISOString(),
      force: false,
    });
    if (!dry.ok)
      return failResp(
        'story_decisions_update',
        `创作决策更新被拒绝：${dry.error}。`,
        'decision-guard-rejected',
      );
    applyFieldPatchesWithSkipped(shadowDir, {
      runId: `shadow-decisions:${shadowCtx.runId}`,
      createdAt: new Date().toISOString(),
      patches: [
        {
          field: 'story_decisions',
          action: 'set',
          data: { actions, force: false },
          fieldVersion: 0,
          generatedBy: 'story_decisions_update',
        },
      ],
    });
    return {
      title: 'story_decisions_update',
      output: `创作决策已登记至影子分支（${actions.length} 项操作）。`,
      metadata: { ok: true, applied: true, actionCount: actions.length },
      ...effectApplied('story_decisions_update:shadow'),
    };
  });
}

async function handleShadowConfigureWritingStyleAndRules(
  shadowCtx: ShadowWorkspaceRegistration,
  params: Record<string, unknown>,
  readContext: NativeReadContext,
  abort: AbortSignal,
): Promise<ToolExecuteResponse> {
  const allowAdult = doesEffectiveRatingTrackAllowAdult(shadowCtx.effectiveRatingTrack);
  if (params.action === 'list_presets') {
    return runWithShadowRatingTrackClamp(shadowCtx.effectiveRatingTrack, () =>
      configureWritingStyleAndRulesHandler({
        params: { action: 'list_presets' },
        projectDir: shadowCtx.shadowWorkspacePath,
        sessionId: `shadow:${shadowCtx.runId}`,
        abort,
        readContext,
      }),
    );
  }
  if (params.saveAsPreset !== undefined)
    return failResp(
      'configure_writing_style_and_rules',
      '影子分支禁止写入全局写作预设库（~/.closure/writing-presets/）。',
      'shadow-global-preset-forbidden',
      true,
    );
  if (params.bookDistributionProfile !== undefined || params.projectContentMode !== undefined)
    return failResp(
      'configure_writing_style_and_rules',
      '影子分支禁止修改全书分发分级模式（bookDistributionProfile / projectContentMode）。',
      'shadow-content-mode-forbidden',
      true,
    );
  if (typeof params.instruction === 'string' && MODE_SWITCH_INSTRUCTION_RE.test(params.instruction))
    return failResp(
      'configure_writing_style_and_rules',
      '影子分支禁止通过自然语言指令切换全书分发分级模式。',
      'shadow-content-mode-forbidden',
      true,
    );
  if (!allowAdult) {
    if (params.adultIntimacy !== undefined)
      return failResp(
        'configure_writing_style_and_rules',
        `影子分支处于非成人轨（${shadowCtx.effectiveRatingTrack}），禁止配置 adultIntimacy。`,
        'shadow-dual-track-denied',
        true,
      );
    if (typeof params.applyBuiltInSuiteId === 'string' && params.applyBuiltInSuiteId.trim()) {
      const suite = getStyleSuiteById(params.applyBuiltInSuiteId.trim(), { allowAdult: true });
      if (suite?.isAdultR18Only)
        return failResp(
          'configure_writing_style_and_rules',
          `影子分支处于非成人轨（${shadowCtx.effectiveRatingTrack}），禁止套用成人专属文风流派 ${suite.suiteId}。`,
          'shadow-dual-track-denied',
          true,
        );
    }
    if (valueContainsAdultSignal(params))
      return failResp(
        'configure_writing_style_and_rules',
        `影子分支处于非成人轨（${shadowCtx.effectiveRatingTrack}），禁止写入含成人向受限信号的写作规则。`,
        'shadow-dual-track-denied',
        true,
      );
  }
  const sanitized: Record<string, unknown> = { ...params };
  for (const k of [
    'saveAsPreset',
    'bookDistributionProfile',
    'projectContentMode',
    'confirmedByUser',
  ])
    delete sanitized[k];
  if (!allowAdult) delete sanitized.adultIntimacy;
  return runWithShadowRatingTrackClamp(shadowCtx.effectiveRatingTrack, () =>
    configureWritingStyleAndRulesHandler({
      params: sanitized,
      projectDir: shadowCtx.shadowWorkspacePath,
      sessionId: `shadow:${shadowCtx.runId}`,
      abort,
      readContext,
    }),
  );
}

async function handleShadowAtlasTool(
  shadowCtx: ShadowWorkspaceRegistration,
  toolId: 'atlas_edit' | 'atlas_operation',
  params: Record<string, unknown>,
  abort: AbortSignal,
): Promise<ToolExecuteResponse> {
  abort.throwIfAborted();
  const shadowDir = shadowCtx.shadowWorkspacePath;
  if (
    !doesEffectiveRatingTrackAllowAdult(shadowCtx.effectiveRatingTrack) &&
    valueContainsAdultSignal(params)
  ) {
    return failResp(
      toolId,
      `影子分支处于非成人轨（${shadowCtx.effectiveRatingTrack}），禁止写入含成人向受限信号的地图数据。`,
      'shadow-dual-track-denied',
      true,
    );
  }
  const bootstrapCheck = atlasBootstrapWorkspaceParamsSchema.safeParse(params);
  if (bootstrapCheck.success) {
    if (toolId === 'atlas_edit')
      return failResp(
        toolId,
        '初始化空白地图请使用 atlas_operation（bootstrap_workspace）。',
        'atlas-edit-use-atlas-operation-for-bootstrap',
      );
    const boot = bootstrapCheck.data;
    const res = await bootstrapAtlasWorkspace({
      projectPath: shadowDir,
      projectId: shadowCtx.parentProjectId,
      actorId: `shadow:${shadowCtx.runId}`,
      actorKind: 'ai',
      operationId: boot.operationId ?? `shadow-atlas-bootstrap:${shadowCtx.runId}`,
      title: boot.title,
      domainId: boot.domainId,
      frameId: boot.frameId,
      mapId: boot.mapId,
      layerId: boot.layerId,
    });
    return {
      title: 'atlas_operation (bootstrap_workspace)',
      output:
        res.status === 'bootstrapped'
          ? `已在影子分支初始化地图工作区（maps/atlas.json，revision=${res.workspace.revision}）。`
          : `影子分支地图工作区已存在（revision=${res.workspace.revision}）。`,
      metadata: {
        ok: true,
        applied: res.status === 'bootstrapped',
        status: res.status,
        revision: res.workspace.revision,
      },
      ...(res.status === 'bootstrapped' ? effectApplied('atlas_operation:shadow-bootstrap') : {}),
    };
  }
  const parsed = atlasAgentParamsSchema.safeParse(params);
  if (!parsed.success)
    return failResp(
      toolId,
      `地图编辑参数无效：${parsed.error.issues[0]?.message ?? parsed.error.message}`,
      'invalid-params',
    );
  const atlasPath = path.join(shadowDir, 'maps', 'atlas.json');
  assertWithinProject(shadowDir, atlasPath);
  return withProjectLock(shadowDir, async () => {
    abort.throwIfAborted();
    if (!existsSync(atlasPath))
      return failResp(
        toolId,
        '影子分支尚未初始化 maps/atlas.json，请先调用 atlas_operation(bootstrap_workspace)。',
        'atlas-workspace-not-bootstrapped',
      );
    const decoded = readAtlasDocument(readFileSync(atlasPath, 'utf-8'), shadowCtx.parentProjectId);
    if (decoded.status !== 'ok')
      return failResp(
        toolId,
        `影子分支 maps/atlas.json 无法解析（status=${decoded.status}）。`,
        `atlas-document-${decoded.status}`,
      );
    const command = buildAtlasCommandFromAgentParams(decoded.workspace, parsed.data, {
      operationId: `shadow-atlas:${randomUUID()}`,
      projectId: decoded.workspace.projectId,
      actorId: `shadow:${shadowCtx.runId}`,
      actorKind: 'ai',
    });
    const applied = applyAtlasCommand(decoded.workspace, command, {
      check(workspace, cmd) {
        return cmd.deltas.flatMap((d) => {
          const existing = (workspace[d.collection] as Record<string, { locks?: unknown[] }>)[d.id];
          return existing?.locks?.length
            ? [
                {
                  code: 'locked-entity',
                  message: `Entity ${d.collection}:${d.id} is author-locked.`,
                  ids: [d.id],
                },
              ]
            : [];
        });
      },
    });
    if (applied.receipt.status !== 'applied') {
      const diag = applied.receipt.diagnostics.map((d) => `${d.code}:${d.message}`).join('; ');
      return failResp(
        toolId,
        `影子分支地图修改未应用（${applied.receipt.status}）：${diag || '冲突或校验失败'}`,
        `atlas-${applied.receipt.status}`,
      );
    }
    try {
      registerSelfWrite(atlasPath);
    } catch {
      /* best-effort */
    }
    atomicWriteFileSync(atlasPath, serializeAtlasDocument(applied.workspace), 'utf-8');
    return {
      title: `${toolId} (shadow)`,
      output: `已将地图修改写入影子分支 maps/atlas.json（revision=${applied.workspace.revision}，changes=${applied.receipt.changes.length}）。`,
      metadata: {
        ok: true,
        applied: true,
        revision: applied.workspace.revision,
        receipt: applied.receipt,
      },
      ...effectApplied(`${toolId}:shadow`),
    };
  });
}

export async function executeShadowInterceptedTool(
  shadowCtx: ShadowWorkspaceRegistration,
  toolId: string,
  params: Record<string, unknown>,
  readContext: NativeReadContext,
  abort: AbortSignal,
): Promise<ToolExecuteResponse | null> {
  abort.throwIfAborted();
  if (toolId === 'record_author_opinion')
    return handleShadowRecordOpinion(shadowCtx, params, readContext);
  if (toolId === 'screenwriting_blueprint_commit')
    return handleShadowBlueprintCommit(shadowCtx, params, readContext);
  if (toolId === 'configure_writing_style_and_rules')
    return handleShadowConfigureWritingStyleAndRules(shadowCtx, params, readContext, abort);
  if (toolId === 'atlas_edit' || toolId === 'atlas_operation')
    return handleShadowAtlasTool(shadowCtx, toolId, params, abort);
  if (
    toolId === 'world_table_define' ||
    toolId === 'world_table_mutate' ||
    toolId === 'write_world_events' ||
    toolId === 'amend_world_state' ||
    toolId === 'feedback_ledger_write'
  )
    return handleShadowSqliteJournalTool(shadowCtx, toolId, params);
  if (toolId === 'overview_update' || toolId === 'story_decisions_update')
    return handleShadowFormalProjectTool(shadowCtx, toolId, params, readContext);
  return null;
}

export async function applyShadowPatchResponse(
  shadowCtx: ShadowWorkspaceRegistration,
  toolId: string,
  result: ToolExecuteResponse,
): Promise<ToolExecuteResponse> {
  const metadata = result.metadata;
  const patchType = String(metadata?.type ?? '');
  const shadowDir = shadowCtx.shadowWorkspacePath;

  if (patchType === 'field_patch' && metadata) {
    return withProjectLock(shadowDir, async () => {
      const before = loadProject(shadowDir) as Record<string, unknown> | null;
      if (!before)
        return failResp(
          toolId,
          '影子分支 project.yaml 不可读，未写入修改。',
          'project-doc-unavailable',
        );
      const fieldMeta = before.field_metadata as
        | Record<string, { locked?: boolean; version?: number }>
        | undefined;
      const isFieldLocked = (f: CreativeFieldKey): boolean =>
        Boolean(fieldMeta?.[f]?.locked || (f === 'outline' && fieldMeta?.outline_v2?.locked));
      const descriptions: Record<string, unknown>[] = [metadata];
      if (metadata.worldConstitutionPatch && typeof metadata.worldConstitutionPatch === 'object') {
        descriptions.push(metadata.worldConstitutionPatch as Record<string, unknown>);
      }
      const cascades = Array.isArray(metadata.cascadeFieldPatches)
        ? (metadata.cascadeFieldPatches as unknown[]).filter(
            (e): e is Record<string, unknown> =>
              Boolean(e) && typeof e === 'object' && !Array.isArray(e),
          )
        : [];
      const seen = new Set<CreativeFieldKey>();
      const patches: Array<{
        field: CreativeFieldKey;
        action: 'set';
        data: unknown;
        fieldVersion: number;
        generatedBy: string;
      }> = [];
      for (const desc of descriptions) {
        const field = creativeFieldKeySchema.parse(desc.field);
        if (isFieldLocked(field))
          return failResp(
            toolId,
            `影子分支修改被拒：字段 ${field} 已被锁定（locked）。`,
            `field-locked:${field}`,
            true,
          );
        if (desc.action !== 'set')
          return failResp(toolId, '补丁形态无效，未写入修改。', 'invalid-patch');
        seen.add(field);
        patches.push({
          field,
          action: 'set',
          data: desc.data,
          fieldVersion: (fieldMeta?.[field]?.version ?? 0) + 1,
          generatedBy: toolId,
        });
      }
      for (const desc of cascades) {
        const field = creativeFieldKeySchema.parse(desc.field);
        if (seen.has(field) || isFieldLocked(field) || desc.action !== 'set') continue;
        seen.add(field);
        const entry = {
          field,
          action: 'set' as const,
          data: desc.data,
          fieldVersion: (fieldMeta?.[field]?.version ?? 0) + 1,
          generatedBy: toolId,
        };
        if (field === 'relationship_graph' && seen.has('asset_cards')) patches.unshift(entry);
        else patches.push(entry);
      }
      const nextDoc: Record<string, unknown> = { ...before };
      for (const p of patches) nextDoc[p.field === 'outline' ? 'outline_v2' : p.field] = p.data;
      const docCheck = projectDocumentSchema.safeParse(nextDoc);
      if (!docCheck.success)
        return failResp(
          toolId,
          `影子分支修改被拒（project.yaml 整体契约校验未通过）：${docCheck.error.message}`,
          'document-schema-invalid',
        );
      const applied = applyFieldPatchesWithSkipped(shadowDir, {
        runId: `shadow:${shadowCtx.runId}`,
        createdAt: new Date().toISOString(),
        patches,
      });
      if (applied.skipped.length > 0)
        return failResp(
          toolId,
          `影子分支字段写入被跳过：${applied.skipped.map((s) => `${s.field}(${s.reason})`).join('、')}`,
          'field-skipped',
        );
      return {
        title: toolId,
        output: `已写入影子分支字段：${patches.map((p) => p.field).join('、')}。`,
        metadata: { ok: true, applied: true, fields: patches.map((p) => p.field) },
        ...effectApplied(`shadow:${toolId}`),
      };
    });
  }

  if (
    patchType === 'setting_md_patch' &&
    metadata &&
    typeof metadata.after === 'string' &&
    typeof metadata.settingId === 'string'
  ) {
    const settingId = metadata.settingId;
    const afterContent = metadata.after;
    const settingsDir = path.join(shadowDir, 'settings');
    const targetFile = path.join(settingsDir, `${settingId}.md`);
    if (!isSafePath(settingsDir, targetFile))
      return failResp(
        toolId,
        `影子分支设定文档路径越界：${settingId}`,
        'shadow-write-path-forbidden',
        true,
      );
    if (
      !doesEffectiveRatingTrackAllowAdult(shadowCtx.effectiveRatingTrack) &&
      (isRestrictedAdultRelativePath(`settings/${settingId}.md`) ||
        hasRestrictedFrontmatterDocument(afterContent, {
          stripAuthorOnly: false,
          stripAdultOnly: true,
        }) ||
        hasAdultRestrictedTextContent(afterContent))
    ) {
      return failResp(
        toolId,
        `影子分支处于非成人轨，禁止写入受限设定文档 ${settingId}。`,
        'shadow-dual-track-denied',
        true,
      );
    }
    return withProjectLock(shadowDir, async () => {
      if (!existsSync(settingsDir)) mkdirSync(settingsDir, { recursive: true });
      try {
        registerSelfWrite(targetFile);
      } catch {
        /* best-effort */
      }
      atomicWriteFileSync(targetFile, afterContent, 'utf-8');
      return {
        title: `setting_md_update: ${settingId}`,
        output: `已写入影子分支设定文档 settings/${settingId}.md。`,
        metadata: { ok: true, applied: true, settingId, filePath: targetFile },
        ...effectApplied('shadow:setting_md_update'),
      };
    });
  }
  return result;
}

// ── Main Pinned Entry Point ──

export async function executeShadowBranchToolCall(
  input: ShadowToolExecutionInput,
): Promise<ShadowToolExecutionResult> {
  const toolName = typeof input.toolName === 'string' ? input.toolName.trim() : '';
  if (!isToolAllowedInShadowBranch(toolName)) {
    return {
      ok: false,
      blockedReason: 'shadow-tool-forbidden',
      output: `工具 "${toolName || '(empty)'}" 禁止在 DeepInquiry 影子分支工作区中调用。`,
    };
  }
  if (input.signal?.aborted)
    return {
      ok: false,
      blockedReason: 'aborted',
      output: '影子分支工具调用已取消（AbortSignal aborted）。',
    };

  const rawDir =
    typeof input.shadowWorkspacePath === 'string' ? input.shadowWorkspacePath.trim() : '';
  const shadowCtx = rawDir ? resolveShadowWorkspaceContext(rawDir) : null;
  if (!shadowCtx)
    return {
      ok: false,
      blockedReason: 'shadow-workspace-unregistered',
      output: `目标目录未注册为活跃影子分支工作区（${rawDir || '(empty)'}），已拒绝执行。`,
    };
  if (canonicalKey(shadowCtx.shadowWorkspacePath) !== canonicalKey(rawDir)) {
    return {
      ok: false,
      blockedReason: 'shadow-workspace-path-mismatch',
      output: '目标目录必须为已注册的影子分支工作区根目录，已拒绝执行。',
    };
  }

  try {
    assertNotShowcaseSandboxWrite({
      projectDir: shadowCtx.mainProjectPath,
      projectId: shadowCtx.parentProjectId,
      targetPath: shadowCtx.shadowWorkspacePath,
    });
  } catch (err) {
    if (isShowcaseSandboxReadonlyError(err))
      return {
        ok: false,
        blockedReason: 'showcase-sandbox-readonly',
        output: '00000 示范书处于只读沙盒模式，禁止在影子分支工作区执行工具。',
      };
    throw err;
  }

  const args =
    input.args && typeof input.args === 'object' && !Array.isArray(input.args) ? input.args : {};
  const abortSignal = input.signal ?? new AbortController().signal;
  if (isShadowUnifiedReadFacade(toolName)) {
    return executeShadowUnifiedReadFacade(
      shadowCtx,
      toolName,
      args,
      abortSignal,
      buildShadowReadContext(shadowCtx),
    );
  }
  if (toolName === 'write_file') {
    const check = assertShadowWriteFileAllowed(shadowCtx, args);
    if (!check.ok) return { ok: false, blockedReason: check.blockedReason, output: check.output };
  }

  try {
    const { handleToolExecute } = await import('./toolExecution');
    const response = await runWithShadowRatingTrackClamp(shadowCtx.effectiveRatingTrack, () =>
      handleToolExecute({
        toolId: toolName,
        params: args,
        projectDir: shadowCtx.shadowWorkspacePath,
        sessionId: `shadow:${shadowCtx.runId}`,
        abort: abortSignal,
        shadowContext: shadowCtx,
      }),
    );
    const meta = response.metadata ?? {};
    const allowAdult = doesEffectiveRatingTrackAllowAdult(shadowCtx.effectiveRatingTrack);
    const safeOutput = allowAdult
      ? response.output
      : stripRestrictedTextBlocks(response.output, {
          stripAuthorOnly: false,
          stripAdultOnly: true,
        });
    const blockedReason = typeof meta.blockedReason === 'string' ? meta.blockedReason : undefined;
    const journaledOpId = typeof meta.journaledOpId === 'string' ? meta.journaledOpId : undefined;
    const explicitlyFailed =
      meta.ok === false ||
      (meta.applied === false && meta.type === 'workbench-effect-refused') ||
      Boolean(blockedReason);
    return {
      ok: !explicitlyFailed,
      output: safeOutput,
      ...(blockedReason
        ? { blockedReason }
        : explicitlyFailed && typeof meta.reason === 'string'
          ? { blockedReason: meta.reason }
          : {}),
      ...(journaledOpId ? { journaledOpId } : {}),
    };
  } catch (err) {
    if (isShowcaseSandboxReadonlyError(err))
      return {
        ok: false,
        blockedReason: 'showcase-sandbox-readonly',
        output: '00000 示范书处于只读沙盒模式，禁止写入或变更。',
      };
    const msg = err instanceof Error ? err.message : String(err);
    const blockedReason =
      msg.startsWith('shadow-') || msg.startsWith('dual-track-') ? msg.split(':')[0] : undefined;
    return {
      ok: false,
      output: `影子分支工具执行失败（${toolName}）：${msg}`,
      ...(blockedReason ? { blockedReason } : {}),
    };
  }
}
