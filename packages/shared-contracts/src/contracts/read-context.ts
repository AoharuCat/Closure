/**
 * Typed request-local read context contract（2026-10-22 backend macro，Task4 Q1/Q12/CR6）。
 *
 * 一个请求局部的阅读上下文：绑定 work/project/session + 不可变 original request + 作者在
 * workbench answer 时做出的结构化选择（H 边界 / POV / 角色主体），在消费点（write_chapter
 * prefetch 前）由 native host 解析冻结——目标章、canonical presentation-order witness、
 * 已知/未知的 H/T/POV 三维。查询参数/模型解读/编辑器状态/权限标签/字节 hash 都不能铸造它。
 *
 * 纯模块纪律（mirror creativeFieldKey 四处同步的「单源」哲学）：
 * - 本文件零 fs/零 db/零 hash import——hash 注入（reference impl = shell `nativeSourceHash`，
 *   agent 永不自行构造上下文，host 是唯一构造点，实践上只存在一份实现）。
 * - canonical 顺序单源复用 chapter-integration 的 `orderedChapterEpisodes`（gaps/reorder 保留，
 *   raw episode.index ≠ dense ordinal——外键 index 不保证连续）；不镜像第二份排序实现。
 *
 * 语义边界（dispatch 裁定）：
 * - POV kind 不把 belief 升级为 fact；plan/fact/reference/belief 归消费方分别声明。
 * - 未知/混合/计划 T ≠ latest/happened——`t.kind:'unknown'` 时消费方必须跳过 T-bound 取数，
 *   不得用「最新」兜底（storyTimeCeiling 返回 undefined 是契约的一部分，不是缺数据）。
 * - 同章 reader/character 知情需要真实 scene/span 边界；context 级不授予——target 章
 *   includeTargetPreEdit 仅 author POV（作者改稿基底是参考材料，不是已发布事实）。
 *
 * 范式判据（ADR-3）：schema 校验 + 序位比较 + max/intersect，零语义判断、零模型调用。
 */
import { z } from 'zod';
import { orderedChapterEpisodes, resolveChapterIdForEpisode } from './chapter-integration';
import type { ResolvableChapter, ResolvableEpisode } from './chapter-integration';
import { sourceRefSchema, sameSourceIdentity, sameSourceRevision } from './source-lifecycle';
import { integerSchema } from './narrative-time/value';
import { narrativeWorkDomainSchema } from './narrative-time/scene-plan';

/** An explicit ordinal registration locator. Parsing/echoing it grants nothing;
 * the native question owner must reopen the actual current registration. */
export const readOrdinalDomainRefSchema = narrativeWorkDomainSchema
  .extend({
    registrationSource: sourceRefSchema,
  })
  .strict()
  .refine(
    (value) =>
      value.registrationSource.work.namespace === 'project' &&
      value.registrationSource.work.workId === value.workId &&
      value.registrationSource.domain === 'project-document' &&
      value.registrationSource.sourceId === 'project.yaml' &&
      value.registrationSource.clock === 'project-document-version' &&
      value.registrationSource.revision !== undefined &&
      value.registrationSource.contentHash !== undefined,
    'Ordinal registration requires its exact work/project-document revision and bytes',
  );
export type ReadOrdinalDomainRef = z.infer<typeof readOrdinalDomainRefSchema>;
export const readOrdinalDomainOptionSchema = z
  .object({
    ref: readOrdinalDomainRefSchema,
    label: z.string().min(1).max(200),
    unit: z.string().min(1).max(200),
  })
  .strict();
export type ReadOrdinalDomainOption = z.infer<typeof readOrdinalDomainOptionSchema>;
/** Native question metadata for an explicit choice, never an automatic default. */
export const readOrdinalDomainOptionsSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('available'),
      options: z.array(readOrdinalDomainOptionSchema).min(1),
    })
    .strict(),
  z
    .object({
      status: z.literal('unbound'),
      reason: z.enum(['no-registered-ordinal-domain', 'registration-unavailable']),
    })
    .strict(),
]);
export type ReadOrdinalDomainOptions = z.infer<typeof readOrdinalDomainOptionsSchema>;
export function sameReadOrdinalDomain(a: ReadOrdinalDomainRef, b: ReadOrdinalDomainRef): boolean {
  return (
    a.workId === b.workId &&
    a.domainId === b.domainId &&
    a.revision === b.revision &&
    sameSourceIdentity(a.registrationSource, b.registrationSource) &&
    sameSourceRevision(a.registrationSource, b.registrationSource)
  );
}
/** Only an exactly represented number can be converted to a serialized point. */
export function readOrdinalPointFromNumber(value: number): string | undefined {
  return Number.isSafeInteger(value) ? String(value) : undefined;
}

// ── POV（叙事视角种类；不承载 fact/belief 判定）──

export const NARRATIVE_POVS = ['author', 'reader', 'character'] as const;
export const narrativePovSchema = z.enum(NARRATIVE_POVS);
export type NarrativePov = z.infer<typeof narrativePovSchema>;

// ── 作者 answer 时的结构化选择（进 grant 冻结；renderer 呈现，不在这里推断）──

export const readContextSelectionSchema = z
  .object({
    version: z.literal(1),
    /** H 边界：target-chapter = 严格前章 + （author）target 预编辑基底；whole-book-author-plan = 作者全览计划模式（plan ≠ fact）。 */
    hBoundary: z.enum(['target-chapter', 'whole-book-author-plan']),
    pov: narrativePovSchema,
    /** Explicit Graph/Atlas published-target coverage, never author pre-edit privilege. */
    includeTargetPublished: z.boolean().optional(),
    /** 稳定角色主体 id（asset card id 精确匹配；别名/名字消歧是作者的结构化选择，不是本层推断）。 */
    characterSubjectId: z.string().trim().min(1).max(256).optional(),
    /** Explicit author-selected story-time bound; absence stays unknown. */
    storyTime: z.number().int().optional(),
    /** Independent actual ordinal choice. Never a legacy world-patch record order. */
    ordinalDomainRef: readOrdinalDomainRefSchema.optional(),
    ordinalPoint: integerSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      (value.ordinalDomainRef === undefined) !== (value.ordinalPoint === undefined) ||
      (value.ordinalDomainRef !== undefined && value.storyTime !== undefined)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['ordinalDomainRef'],
        message: 'Actual ordinal domain/point must be paired and cannot reuse legacy storyTime',
      });
    }
    if (
      value.includeTargetPublished === true &&
      (value.hBoundary !== 'target-chapter' || value.pov === 'author')
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['includeTargetPublished'],
        message: 'Published target selection requires bounded reader/character perspective',
      });
    }
    if (value.hBoundary === 'whole-book-author-plan' && value.pov !== 'author') {
      ctx.addIssue({
        code: 'custom',
        path: ['pov'],
        message: 'Whole-book planning requires author perspective',
      });
    }
    if (value.pov === 'character' && value.characterSubjectId === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['characterSubjectId'],
        message: 'character POV requires a stable character subject id',
      });
    }
    if (value.pov !== 'character' && value.characterSubjectId !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['characterSubjectId'],
        message: 'characterSubjectId is only valid for character POV',
      });
    }
  });
export type ReadContextSelection = z.infer<typeof readContextSelectionSchema>;

// ── 冻结解析的三维（closed vocabulary；unavailable 携带机械 reason）──

export const readContextHSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('chapter-bounded'),
      targetOrdinal: z.number().int().nonnegative(),
      includeTargetPreEdit: z.boolean(),
      includeTargetPublished: z.literal(true).optional(),
    })
    .strict(),
  z.object({ kind: z.literal('whole-book-author-plan') }).strict(),
  z.object({ kind: z.literal('unavailable'), reason: z.string().min(1).max(256) }).strict(),
]);
export type ReadContextH = z.infer<typeof readContextHSchema>;

export const readContextTSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ordinal-bound'), ceiling: z.number().int() }).strict(),
  z
    .object({
      kind: z.literal('actual-ordinal-bound'),
      ordinalDomainRef: readOrdinalDomainRefSchema,
      point: integerSchema,
    })
    .strict(),
  z.object({ kind: z.literal('unknown'), reason: z.string().min(1).max(256) }).strict(),
]);
export type ReadContextT = z.infer<typeof readContextTSchema>;

export const readContextPovSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('author') }).strict(),
  z.object({ kind: z.literal('reader') }).strict(),
  z
    .object({
      kind: z.literal('character'),
      subjectId: z.string().min(1).max(256),
      cardId: z.string().min(1).max(256).optional(),
    })
    .strict(),
  z.object({ kind: z.literal('unavailable'), reason: z.string().min(1).max(256) }).strict(),
]);
export type ReadContextPov = z.infer<typeof readContextPovSchema>;

// ── provenance（真源定位器；不复制正文，不新建证据账）──

export const readContextProvenanceSchema = z.discriminatedUnion('source', [
  z
    .object({
      source: z.literal('workbench-answer'),
      questionEntryId: z.string().min(1).max(64),
      answerEntryId: z.string().min(1).max(64),
      grantedAtMs: z.number().finite(),
    })
    .strict(),
  z
    .object({
      source: z.literal('native-question'),
      questionEntryId: z.string().min(1),
      answerEntryId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      source: z.literal('manual-chapter'),
      manualActionId: z.string().min(1).max(256),
    })
    .strict(),
  z
    .object({
      source: z.literal('character-graph'),
      conversationId: z.string().min(1),
      actionEntryId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      source: z.literal('atlas'),
      conversationId: z.string().min(1),
      actionEntryId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      source: z.literal('sdk-nwm-index'),
      conversationId: z.string().min(1),
      actionEntryId: z.string().min(1),
    })
    .strict(),
]);
export type ReadContextProvenance = z.infer<typeof readContextProvenanceSchema>;

// ── 冻结的完整上下文（host 构造点产出；transport 边界 safeParse 复核）──

export const nativeReadContextSchema = z
  .object({
    version: z.literal(1),
    projectPath: z.string().min(1).max(32768),
    sessionId: z.string().min(1).max(256),
    workId: z.string().min(1).max(256),
    /** 发起本次 write 的原始请求（ordinary = workbench question 的 operation originalRequestId；manual = 作者 actionId）。 */
    originalRequestId: z.string().min(1).max(256),
    target: z
      .object({
        // Only a committed Graph/Atlas whole-work author plan may omit a chapter target.
        episodeId: z.string().min(1).max(256).optional(),
        chapterId: z.string().min(1).max(256).optional(),
        /** canonical order 序位（gap/reorder 保留；≠ dense episode index）。whole-book 时缺省。 */
        targetOrdinal: z.number().int().nonnegative().optional(),
      })
      .strict(),
    /** 版本化 presentation-order witness：源/顺序漂移使 context 失效（重解析即 mismatch）。 */
    presentationOrder: z
      .object({
        orderedEpisodeIds: z.array(z.string().min(1).max(256)),
        witnessSha256: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .strict(),
    h: readContextHSchema,
    t: readContextTSchema,
    pov: readContextPovSchema,
    provenance: readContextProvenanceSchema,
    binding: z
      .object({
        originalBindingHash: z.string().regex(/^[a-f0-9]{64}$/),
        inputEntryId: z.string().min(1),
        inputSha256: z.string().regex(/^[a-f0-9]{64}$/),
        sourceWitnessSha256: z.string().regex(/^[a-f0-9]{64}$/),
        question: z
          .object({
            projectPath: z.string(),
            sessionId: z.string(),
            conversationId: z.string(),
            entryId: z.string(),
            questionId: z.string(),
            sha256: z.string(),
          })
          .strict(),
        answerEntryId: z.string().min(1),
      })
      .strict()
      .optional(),
    /** 注入 hash 对上述全部内容（不含本字段自身）的 canonical 序列化指纹。 */
    contextSha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.t.kind === 'actual-ordinal-bound' &&
      value.t.ordinalDomainRef.workId !== value.workId
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['t'],
        message: 'Actual ordinal bound belongs to another work',
      });
    }
    // H is a readable viewport, not necessarily the actual target: the recall
    // consumer may lower beforeOrdinal while keeping the original target fixed.
    if (
      value.target.episodeId === undefined &&
      (!['character-graph', 'atlas', 'sdk-nwm-index'].includes(value.provenance.source) ||
        value.h.kind !== 'whole-book-author-plan' ||
        value.pov.kind !== 'author' ||
        value.target.chapterId !== undefined ||
        value.target.targetOrdinal !== undefined)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['target', 'episodeId'],
        message:
          'Only a committed Graph/Atlas/SDK index whole-work author plan may omit its episode target',
      });
    }
    const actual = value.target.targetOrdinal;
    const order = value.presentationOrder.orderedEpisodeIds;
    if (new Set(order).size !== order.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['presentationOrder', 'orderedEpisodeIds'],
        message: 'Presentation order must have unique episode identities',
      });
    }
    if (actual !== undefined && order[actual] !== value.target.episodeId) {
      ctx.addIssue({
        code: 'custom',
        path: ['target', 'targetOrdinal'],
        message: 'Actual target ordinal must locate the target episode',
      });
    }
    if (value.h.kind === 'whole-book-author-plan' && value.pov.kind !== 'author') {
      ctx.addIssue({
        code: 'custom',
        path: ['pov'],
        message: 'Whole-book planning requires author perspective',
      });
    }
    if (value.h.kind === 'chapter-bounded') {
      if (
        value.h.includeTargetPublished &&
        (!['character-graph', 'atlas', 'sdk-nwm-index'].includes(value.provenance.source) ||
          !['reader', 'character'].includes(value.pov.kind) ||
          value.h.includeTargetPreEdit ||
          actual !== value.h.targetOrdinal ||
          value.target.chapterId === undefined)
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['h', 'includeTargetPublished'],
          message:
            'Published target requires the exact committed Graph/Atlas/SDK index reader/character target',
        });
      }
      if (
        value.h.targetOrdinal >= order.length ||
        (actual !== undefined && value.h.targetOrdinal > actual)
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['h', 'targetOrdinal'],
          message: 'Readable cutoff must be within the order and must not exceed the actual target',
        });
      }
      if (
        value.h.includeTargetPreEdit &&
        (value.pov.kind !== 'author' || actual === undefined || value.h.targetOrdinal !== actual)
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['h', 'includeTargetPreEdit'],
          message:
            'Target pre-edit reference requires author perspective and the actual target boundary',
        });
      }
    }
  });
export type NativeReadContext = z.infer<typeof nativeReadContextSchema>;

// ── host 侧不可得原因（closed vocabulary；legacy 缺证据保持不可得，不复活）──

export const READ_CONTEXT_UNAVAILABLE_REASONS = [
  'legacy-missing-evidence',
  'answer-evidence-mismatch',
  'discussion',
  'revoked',
  'session-not-found',
  'wrong-project',
  'manual-not-current',
  'unknown-episode',
  'chapter-unresolved',
  'character-subject-unstable',
  'invalid-selection',
  'source-changed',
  'original-input-changed',
  'ancestor-unavailable',
  'scope-widened',
  'producer-unavailable',
] as const;
export type ReadContextUnavailableReason = (typeof READ_CONTEXT_UNAVAILABLE_REASONS)[number];

/** 纯构建失败（closed vocabulary；unknown-episode 含集纲畸形无法建立 canonical 顺序）。 */
export type BuildReadContextFailure =
  'unknown-episode' | 'chapter-unresolved' | 'character-subject-unstable' | 'invalid-selection';

/** host 解析结果（qualified 冻结上下文 / closed-vocab 不可得）；agent 缝（SkillExecutorRef/transport）共享同一形状。 */
export type NativeReadContextResolution =
  | { readonly status: 'qualified'; readonly context: NativeReadContext }
  | {
      readonly status: 'unavailable';
      readonly reason: ReadContextUnavailableReason;
      readonly detail?: string;
    };

/** 注入 hash 契约（reference impl = shell nativeSourceHash / canonicalJsonHash——canonical 键序序列化）。 */
export type ReadContextHashFn = (value: unknown) => string;

// ── presentation-order witness（单源复用 orderedChapterEpisodes）──

/**
 * canonical 顺序 witness：orderedChapterEpisodes 的 id 序列 + hash。
 * 集纲畸形（重复 id/index、坏条）→ undefined（调用方以 unknown-episode 拒绝，不猜测顺序）。
 * whole-book 计划模式不依赖顺序，但 witness 仍记录（顺序漂移照样使 context 失效重解析）。
 */
export function orderedEpisodeWitness(
  episodeOutlines: unknown,
  hash: ReadContextHashFn,
): { orderedEpisodeIds: string[]; witnessSha256: string } | undefined {
  const ordered = orderedChapterEpisodes(episodeOutlines);
  if (ordered === undefined) return undefined;
  const orderedEpisodeIds = ordered.map((ep) => ep.id);
  return { orderedEpisodeIds, witnessSha256: hash(orderedEpisodeIds) };
}

// ── 纯构建器（host 唯一构造点调用；selection 来自 grant 冻结，target 在消费点绑定）──

export interface BuildNativeReadContextInput {
  readonly selection: ReadContextSelection;
  readonly projectPath: string;
  readonly sessionId: string;
  readonly workId: string;
  readonly originalRequestId: string;
  /** 消费点绑定的目标 episode（write_chapter 的 episodeId）。 */
  readonly targetEpisodeId?: string;
  /** manual 作者包直传 chapterId（优先，mirror resolveChapterIdForEpisode directChapterId 语义）。 */
  readonly directChapterId?: string;
  readonly episodeOutlines: ReadonlyArray<ResolvableEpisode> | undefined;
  readonly novelChapters: ReadonlyArray<ResolvableChapter> | undefined;
  /** 稳定角色身份全集（asset card ids 精确匹配；别名/名字不在本层消歧）。 */
  readonly characterCardIds: readonly string[];
  readonly characterSubjects?: readonly { readonly cardId: string; readonly subjectId: string }[];
  /** Actual native-reopened registrations; a client/model choice is not this input. */
  readonly ordinalDomainRegistrations?: readonly ReadOrdinalDomainRef[];
  /** 既有 per-episode story-time 窗（closure_chapter_summary producer；无窗 → T unknown，不猜）。 */
  readonly storyTimeEndByEpisode: ReadonlyArray<{
    readonly episodeId: string;
    readonly storyTimeEnd: number;
  }>;
  readonly provenance: ReadContextProvenance;
  readonly hash: ReadContextHashFn;
}

/**
 * 构建冻结的 NativeReadContext。closed-vocab 失败：
 * - unknown-episode：集纲畸形无法建立 canonical 顺序，或目标 episode 不在其中。
 * - chapter-unresolved：episode → chapter 映射 0 命中/歧义（mirror resolveChapterIdForEpisode 语义）。
 * - character-subject-unstable：character POV 的主体 id 不在稳定卡 id 全集内（精确匹配）。
 * - invalid-selection：选择自身不合法（schema parse 失败——防御；正常路径 grant 已冻结合法选择）。
 */
export function buildNativeReadContext(
  input: BuildNativeReadContextInput,
): { ok: true; context: NativeReadContext } | { ok: false; reason: BuildReadContextFailure } {
  const selection = readContextSelectionSchema.safeParse(input.selection);
  if (!selection.success) return { ok: false, reason: 'invalid-selection' };
  // Main must qualify the genuine Graph/Atlas original and accepted publication.
  if (
    selection.data.includeTargetPublished === true &&
    !['character-graph', 'atlas', 'sdk-nwm-index'].includes(input.provenance.source)
  )
    return { ok: false, reason: 'invalid-selection' };
  const ordinalDomain = selection.data.ordinalDomainRef;
  if (
    ordinalDomain &&
    (ordinalDomain.workId !== input.workId ||
      !input.ordinalDomainRegistrations?.some((ref) => sameReadOrdinalDomain(ordinalDomain, ref)))
  ) {
    return { ok: false, reason: 'invalid-selection' };
  }
  if (
    selection.data.pov === 'character' &&
    (!input.characterCardIds.includes(selection.data.characterSubjectId as string) ||
      input.characterSubjects?.filter(
        (identity) => identity.cardId === selection.data.characterSubjectId,
      ).length !== 1)
  ) {
    return { ok: false, reason: 'character-subject-unstable' };
  }

  const witness = orderedEpisodeWitness(input.episodeOutlines, input.hash);
  if (input.selection.hBoundary === 'target-chapter') {
    if (witness === undefined || input.targetEpisodeId === undefined)
      return { ok: false, reason: 'unknown-episode' };
    const targetOrdinal = witness.orderedEpisodeIds.indexOf(input.targetEpisodeId);
    if (targetOrdinal < 0) return { ok: false, reason: 'unknown-episode' };
    const chapterId = resolveChapterIdForEpisode(
      input.episodeOutlines,
      input.novelChapters,
      input.targetEpisodeId,
      input.directChapterId,
    );
    if (chapterId === undefined) return { ok: false, reason: 'chapter-unresolved' };
    return {
      ok: true,
      context: finalize(selection.data, input, witness, {
        episodeId: input.targetEpisodeId,
        chapterId,
        targetOrdinal,
      }),
    };
  }
  // whole-book-author-plan：目标章序位/映射不作资格前置（计划不依赖映射）；witness 仍记录。
  if (witness === undefined) return { ok: false, reason: 'unknown-episode' };
  if (
    input.targetEpisodeId === undefined &&
    !['character-graph', 'atlas', 'sdk-nwm-index'].includes(input.provenance.source)
  )
    return { ok: false, reason: 'unknown-episode' };
  return {
    ok: true,
    context: finalize(
      selection.data,
      input,
      witness,
      input.targetEpisodeId === undefined ? {} : { episodeId: input.targetEpisodeId },
    ),
  };
}

/** H/T/POV 解析 + 冻结 + hash（内部单点；不导出）。 */
function finalize(
  selection: ReadContextSelection,
  input: BuildNativeReadContextInput,
  witness: { orderedEpisodeIds: string[]; witnessSha256: string },
  target: { episodeId?: string; chapterId?: string; targetOrdinal?: number },
): NativeReadContext {
  // An extracted maximum says nothing about the target scene's time, especially
  // in a flashback. Only the author's explicit bound supplies this dimension.
  const ceiling = selection.storyTime;
  const h: ReadContextH =
    input.selection.hBoundary === 'target-chapter' && target.targetOrdinal !== undefined
      ? {
          kind: 'chapter-bounded',
          targetOrdinal: target.targetOrdinal,
          includeTargetPreEdit: selection.pov === 'author',
          ...(selection.includeTargetPublished === true
            ? { includeTargetPublished: true as const }
            : {}),
        }
      : input.selection.hBoundary === 'whole-book-author-plan'
        ? { kind: 'whole-book-author-plan' }
        : { kind: 'unavailable', reason: 'invalid-selection' };
  const t: ReadContextT =
    selection.ordinalDomainRef !== undefined && selection.ordinalPoint !== undefined
      ? {
          kind: 'actual-ordinal-bound',
          ordinalDomainRef: selection.ordinalDomainRef,
          point: selection.ordinalPoint,
        }
      : ceiling !== undefined
        ? { kind: 'ordinal-bound', ceiling }
        : { kind: 'unknown', reason: 'author-story-time-unspecified' };
  const pov: ReadContextPov =
    selection.pov === 'character'
      ? {
          kind: 'character',
          cardId: selection.characterSubjectId!,
          subjectId: input.characterSubjects!.find(
            (identity) => identity.cardId === selection.characterSubjectId,
          )!.subjectId,
        }
      : { kind: selection.pov };
  const context: NativeReadContext = nativeReadContextSchema.parse({
    version: 1,
    projectPath: input.projectPath,
    sessionId: input.sessionId,
    workId: input.workId,
    originalRequestId: input.originalRequestId,
    target,
    presentationOrder: witness,
    h,
    t,
    pov,
    provenance: input.provenance,
    contextSha256: '0'.repeat(64), // 占位：parse 后以内容 hash 覆写
  });
  const { contextSha256: _placeholder, ...content } = context;
  context.contextSha256 = input.hash(content);
  return deepFreeze(context);
}

/** 深冻结（构建点唯一可变窗口；transport/parse 边界产生新对象，语义由 schema 保证）。 */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

// ── 消费面纯判据（eligibility / ceiling / 祖先交集收窄）──

export interface ChapterReadEligibility {
  readonly eligible: boolean;
  /** whole-book 计划模式：可读但恒为 plan 材料，永不当 fact。 */
  readonly planMode?: true;
  /** target 章预编辑基底：仅 author POV 的参考材料（改稿基底），非已发布事实。 */
  readonly targetPreEdit?: true;
  readonly reason?: string;
}

/**
 * H 闸（纯序位比较）：严格前章合格；target 序位仅 author includeTargetPreEdit；
 * whole-book = 合格 + planMode 旗；h unavailable → 全不合格（reason 透出）。
 * candidateOrdinal = 候选 episode 在 canonical order 的序位（调用方经同一 witness 换算）。
 */
export function chapterReadEligibility(
  h: ReadContextH,
  candidateOrdinal: number,
): ChapterReadEligibility {
  if (!Number.isSafeInteger(candidateOrdinal) || candidateOrdinal < 0)
    return { eligible: false, reason: 'source-position-unavailable' };
  if (h.kind === 'unavailable') return { eligible: false, reason: h.reason };
  if (h.kind === 'whole-book-author-plan') return { eligible: true, planMode: true };
  if (candidateOrdinal < h.targetOrdinal) return { eligible: true };
  if (candidateOrdinal === h.targetOrdinal) {
    if (h.includeTargetPublished) return { eligible: true };
    return h.includeTargetPreEdit
      ? { eligible: true, targetPreEdit: true }
      : { eligible: false, reason: 'target-chapter-requires-scene-boundary' };
  }
  return { eligible: false, reason: 'after-target' };
}

/**
 * T 截断点：ordinal-bound → ceiling；unknown → undefined。
 * undefined 是契约语义（消费方跳过 T-bound 取数），不是「缺省取最新」的许可。
 */
export function storyTimeCeiling(t: ReadContextT): number | undefined {
  return t.kind === 'ordinal-bound' ? t.ceiling : undefined;
}

export type NarrowReadContextFailure =
  'parent-unavailable' | 'h-widened' | 'pov-widened' | 't-widened';

/**
 * 子上下文只能收窄祖先（children intersect ancestors；持续 write grant 不携带无关 read scope）：
 * - H：parent chapter-bounded → child targetOrdinal ≤ parent targetOrdinal；parent whole-book → 不限。
 *   child unavailable denotes the empty readable subset; ok proves containment, not liveness.
 * - POV：author ⊇ reader ⊇ character；parent character → child 仅同一 character。
 * - T：child ceiling ≤ parent ceiling（双方 unknown 视为不可比 → 拒绝，不猜）。
 */
export function narrowReadContext(
  parent: NativeReadContext,
  child: NativeReadContext,
): { ok: true } | { ok: false; reason: NarrowReadContextFailure } {
  if (
    parent.workId !== child.workId ||
    parent.projectPath !== child.projectPath ||
    parent.presentationOrder.witnessSha256 !== child.presentationOrder.witnessSha256
  )
    return { ok: false, reason: 'parent-unavailable' };
  if (parent.h.kind === 'unavailable' || parent.pov.kind === 'unavailable')
    return { ok: false, reason: 'parent-unavailable' };
  if (
    child.h.kind === 'chapter-bounded' &&
    parent.h.kind === 'chapter-bounded' &&
    child.h.targetOrdinal > parent.h.targetOrdinal
  )
    return { ok: false, reason: 'h-widened' };
  // parent 视界有限（chapter-bounded）而 child 全书计划模式 = 放宽（design §1「Never widens」；
  // 2026-10-22 narrow 测试面钉死——child 只能收窄或保持同界，不能升成全览）。
  // （parent unavailable 已由函数首行 parent-unavailable 统一拒绝——TS2367 修复时删除原
  // 「child chapter-bounded + parent unavailable → h-widened」死分支，行为不变。）
  if (child.h.kind === 'whole-book-author-plan' && parent.h.kind === 'chapter-bounded') {
    return { ok: false, reason: 'h-widened' };
  }
  if (
    child.h.kind === 'chapter-bounded' &&
    parent.h.kind === 'chapter-bounded' &&
    child.h.targetOrdinal === parent.h.targetOrdinal &&
    child.h.includeTargetPreEdit &&
    !parent.h.includeTargetPreEdit
  )
    return { ok: false, reason: 'h-widened' };
  if (
    child.h.kind === 'chapter-bounded' &&
    parent.h.kind === 'chapter-bounded' &&
    child.h.targetOrdinal === parent.h.targetOrdinal &&
    child.h.includeTargetPublished &&
    !parent.h.includeTargetPublished
  )
    return { ok: false, reason: 'h-widened' };
  if (child.pov.kind === 'unavailable') return { ok: false, reason: 'pov-widened' };
  if (
    parent.pov.kind === 'character' &&
    !(child.pov.kind === 'character' && child.pov.subjectId === parent.pov.subjectId)
  ) {
    return { ok: false, reason: 'pov-widened' };
  }
  if (parent.pov.kind === 'reader' && child.pov.kind === 'author')
    return { ok: false, reason: 'pov-widened' };
  if (child.t.kind === 'ordinal-bound') {
    if (parent.t.kind !== 'ordinal-bound') return { ok: false, reason: 't-widened' };
    if (child.t.ceiling > parent.t.ceiling) return { ok: false, reason: 't-widened' };
  }
  if (
    child.t.kind === 'actual-ordinal-bound' &&
    (parent.t.kind !== 'actual-ordinal-bound' ||
      !sameReadOrdinalDomain(parent.t.ordinalDomainRef, child.t.ordinalDomainRef) ||
      BigInt(child.t.point) > BigInt(parent.t.point))
  )
    return { ok: false, reason: 't-widened' };
  return { ok: true };
}
