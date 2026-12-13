import { z } from 'zod';
import { nativeGlobalMaterialBindingSchema } from './nativeGlobalMaterialOwner';
import { craftCardStatusSchema } from './closure-craft-card';

// ── 来源生命周期引用/观察/资格契约（10-17-source-lifecycle-integrity，task2 GLM sole-writer）──
//
// 单一跨任务 seam（F1–F3，见任务 research/parallel-readiness-20261020/contract-freeze.md 与
// research/source-interface-freeze-20261021.md）：task3 草稿/StoryDecision 引用来源、task2 shell
// 观察服务实现 port、root 导出清单/后续向量任务来源枚举，都用本文件的类型，不各建副本。
//
// 红线：
// - **引用不授写权**：本契约没有任何权限/scope/授权字段（strict 对象拒绝注入 grant 类键；
//   权限永远走 native authority/decision 既有权威，见 piDurablePorts/toolGateway）。
// - **revision 不透明**：只允许同时钟族内等值比较（sameSourceRevision），禁止跨时钟族词法/
//   数值比较或排序。原始 NATIVE_CHAPTER_SOURCE_BASIS map、chapter SHA/版本/manifest、research
//   r<counter>-<sha8>、snapshot/receipt 各自原样保留在自己记录里——本契约只引用，不复制、不派生。
// - **身份不互换**：workId（project.yaml meta.id，工作身份）与 registryId（projects.project_id，
//   5 位起数字注册号）是分字段 + 格式钉死的配对（loadVerifiedProjectDocument 验证）；路径只是
//   locator，不是所有权。chapter/episode/scene/card/subject/material/entry ID 各守各域，靠
//   域↔时钟族配对表防张冠李戴，不做字符串前缀互推。
// - **global 命名空间显式**：namespace='global' 仅允许 material/craft 域（全局材料/craft 车道），
//   其余域必须绑定已验证的项目身份。
// - **资格 ≠ 内容相等**：章序、归属、有效时间、视角、采用/撤回、配方或传递依赖闭包变化时字节
//   可以不变——非内容原因（配方/依赖闭包/重排/改名/恢复/取消等）的 stale 允许 expected/observed
//   修订同值，如实表达「同字节但资格已过时」。资格状态 current/stale/unverified/unavailable 带
//   原因独立表达，失败/未知生产不得被折叠成成功或空；current 强制 expected/observed 同来源身份
//   （sameSourceIdentity——异作品/异源同哈希不得 parse 成 current），derived 的 current 闭包内
//   不得含非 current 依赖。H/T/POV 语义归后续召回/时间域，本契约只供来源/依赖事实。
//
// expected_downstream_consumers:
// - task3 Codex 后端：草稿元数据 source refs、StoryDecision 引用扩展（只 import 类型，不复制）。
// - task2 shell 来源观察/资格服务：实现 SourceLifecycleReadPort / SourceObserverPort。
// - root：shared-contracts/src/index.ts barrel 导出（一次性加一行）、导出固定来源清单、
//   后续向量任务全来源枚举。

// ── 1. 命名空间与作品身份（F1）──

export const SOURCE_NAMESPACES = ['project', 'global'] as const;
export type SourceNamespace = (typeof SOURCE_NAMESPACES)[number];
export const sourceNamespaceSchema = z.enum(SOURCE_NAMESPACES);

/**
 * 项目命名空间身份。`workId` = project.yaml `meta.id`（createEmptyProjectDocument 生成的 UUID
 * 工作身份）；`registryId` = 机器注册号（projects.project_id，`nextProjectId()` 5 位起纯数字）。
 * 两者必须是由可信注册（loadVerifiedProjectDocument）验证过的配对——UUID 放进 registryId 直接
 * parse 失败，注册号放进 workId 语义上不被本契约承认。
 */
export const sourceProjectIdentitySchema = z.strictObject({
  namespace: z.literal('project'),
  workId: z.string().min(1),
  registryId: z.string().regex(/^\d{5,}$/),
});

/** 全局命名空间（全局材料/craft 车道）——显式声明，不携带任何项目身份字段。 */
export const sourceGlobalIdentitySchema = z.strictObject({ namespace: z.literal('global') });

export const sourceWorkIdentitySchema = z.discriminatedUnion('namespace', [
  sourceProjectIdentitySchema,
  sourceGlobalIdentitySchema,
]);
export type SourceWorkIdentity = z.infer<typeof sourceWorkIdentitySchema>;

// ── 2. 来源域（F1：稳定局部实体身份，域内 sourceId 各有含义）──

/**
 * 来源域。`sourceId` 语义按域固定（见 SOURCE_DOMAIN_SOURCE_ID_MEANINGS），同 ID 字符串跨域
 * 不代表同一实体——比较必须先比域再比 ID（sameSourceIdentity）。
 */
export const SOURCE_DOMAINS = [
  'project-document',
  'creative-field',
  'chapter-file',
  'world-projection',
  'material',
  'craft',
  'research-source',
  'world-generation',
  'chapter-summary',
] as const;
export type SourceDomain = (typeof SOURCE_DOMAINS)[number];
export const sourceDomainSchema = z.enum(SOURCE_DOMAINS);

/** 域性质：原源（source）还是派生产物（derived）。派生产物的 revision 是其成功代 id。 */
export const SOURCE_DOMAIN_KINDS: Record<SourceDomain, 'source' | 'derived'> = {
  'project-document': 'source',
  'creative-field': 'source',
  'chapter-file': 'source',
  'world-projection': 'source',
  material: 'source',
  craft: 'source',
  'research-source': 'source',
  'world-generation': 'derived',
  'chapter-summary': 'derived',
};

/** global 命名空间允许的域：只有跨项目共享的材料与 craft 车道。 */
export const GLOBAL_SOURCE_DOMAINS: readonly SourceDomain[] = ['material', 'craft'];

/** 各域 sourceId 的确切含义（checked map，不是可互换字符串）。 */
export const SOURCE_DOMAIN_SOURCE_ID_MEANINGS: Record<SourceDomain, string> = {
  'project-document': "固定字符串 'project.yaml'（受管项目文档整体）",
  'creative-field': 'creative field 名（creativeFieldKeys 词表单源）',
  'chapter-file': 'chapterId（chapters/*.md 的章节注册 ID）',
  'world-projection': 'registryId（世界投影证据按注册号分区的机器 DB）',
  material:
    'materialId（材料逻辑身份；迁移前为路径身份，迁移后为作品命名空间身份——逻辑身份跨改名保留）',
  craft: 'craft 卡 ID（全局 craft 车道）',
  'research-source':
    '`${activityId}/${sourceKey}`（task2 S5 2026-10-21：r<counter>-<sha8> 修订按 activity 分区、per-run 计数器跨 activity 不可比，故 sourceId 携带 activity 域 + 该 activity pin 的 research sourceKey——如 "act-1/material:main-notes"；首个 `/` 切分，sourceKey 自身可含冒号不再切分）',
  'world-generation': 'episodeId（该章世界提取成功代所属章）',
  'chapter-summary': 'episodeId（该章章摘要物化产物所属章）',
};

// ── 3. 时钟族（F2：包装既有时钟，绝不替换）──

/**
 * SourceRef 可携带的**源内容时钟族**。每族对应一个既有真实时钟（含义见
 * SOURCE_CLOCK_FAMILY_MEANINGS）；revision 是该族的不透明值，仅同族等值比较。
 */
export const SOURCE_CLOCK_FAMILIES = [
  'chapter-file-sha',
  'project-document-version',
  'creative-field-version',
  'world-projection-sha',
  'material-content-hash',
  'craft-content-hash',
  'research-source-rsha',
  'source-generation',
] as const;
export type SourceClockFamily = (typeof SOURCE_CLOCK_FAMILIES)[number];
export const sourceClockFamilySchema = z.enum(SOURCE_CLOCK_FAMILIES);

/** 各时钟族包装的既有时钟与冻结含义。 */
export const SOURCE_CLOCK_FAMILY_MEANINGS: Record<SourceClockFamily, string> = {
  'chapter-file-sha':
    '章文件字节 SHA-256（native 读回执 fileSha256 / receipt read.sha256）；另有 chapterVersion 时由持有方并列保存，不折进本值',
  'project-document-version':
    'project.yaml meta.version（文档时钟）——观察到内容/字段基线的域内版本，不声明全局派生新鲜',
  'creative-field-version':
    '创作字段 fieldVersion + valueSha256（mutation receipt creative-field target 的 before/after 形态）',
  'world-projection-sha':
    'readWorldSourceProjection 的 canonicalJsonHash（世界源投影 valueSha256）',
  'material-content-hash':
    '材料内容哈希（closure_material.contentHash；出处四件套之一，非路径身份）',
  'craft-content-hash': 'craft 卡内容哈希（全局 craft 车道）',
  'research-source-rsha':
    'research 宿主签名修订 r<counter>-<sha8>（researchLane 发布的 authority revision；不可变 snapshotId 另由 locator 引用）',
  'source-generation':
    'task2 来源代发布 id（世界提取/章摘要成功代的不透明代标识；配方/模型配置绑定在代记录本身，不在本契约）',
};

/**
 * 域↔时钟族配对表：某域的 ref 只能携带该域允许的时钟族（sourceRefSchema 强制）。
 * 这是防「章文件配材料哈希」式张冠李戴的机械闸。
 */
export const SOURCE_DOMAIN_CLOCK_FAMILIES: Record<SourceDomain, readonly SourceClockFamily[]> = {
  'project-document': ['project-document-version'],
  'creative-field': ['creative-field-version'],
  'chapter-file': ['chapter-file-sha'],
  'world-projection': ['world-projection-sha'],
  material: ['material-content-hash'],
  craft: ['craft-content-hash'],
  'research-source': ['research-source-rsha'],
  'world-generation': ['source-generation'],
  'chapter-summary': ['source-generation'],
};

/**
 * 既有但**不进 SourceRef** 的非源内容时钟——保留在各自记录里，经 locator 可达。列出以防
 * 误把执行/清单时钟当源修订比较（F2 冻结含义）。
 */
export const PRESERVED_NON_SOURCE_CLOCKS: Readonly<Record<string, string>> = {
  'receipt-manifest-revision':
    '工具清单版本，绑定实际 occurrence/effect（nativeChapterSourceReceipt manifestRevision）——不是章节版本',
  'research-manifest-generation':
    'ResearchSourceManifestView.generationVersion / inputSnapshotHash——不可变研究清单发布版本，不是世界提取完成',
  'native-input-revision':
    'native 输入修订 / 取消代 / authority basis epoch / owner epoch-attempt——执行与授权时钟，不是源内容、章序 H 或故事时 T',
  'native-source-basis':
    'NATIVE_CHAPTER_SOURCE_BASIS 原始消费基线及其 SHA-256——验证器回放用原始 map，按域分解后由各 ref 分别引用，不整体充当单域 revision',
};

// ── 4. 证据定位（exact existing evidence locator）──

/**
 * 证据在哪个既有系统里。`key` 是该系统自己的键格式（不透明字符串，**可能含冒号——禁止切分**；
 * 消费方按 kind 走对应查询面）。
 */
export const SOURCE_EVIDENCE_KINDS = [
  'chapter-file',
  'project-document',
  'creative-field',
  'world-projection',
  'world-generation',
  'material',
  'craft',
  'research-snapshot',
  'research-manifest',
  'native-occurrence',
  'source-observation',
] as const;
export type SourceEvidenceKind = (typeof SOURCE_EVIDENCE_KINDS)[number];

export const sourceEvidenceLocatorSchema = z.strictObject({
  kind: z.enum(SOURCE_EVIDENCE_KINDS),
  key: z.string().min(1),
});
export type SourceEvidenceLocator = z.infer<typeof sourceEvidenceLocatorSchema>;

/** 各证据 kind 的 key 语义。 */
export const SOURCE_EVIDENCE_KIND_KEYS: Record<SourceEvidenceKind, string> = {
  'chapter-file': '项目内相对路径（posix 分隔，如 chapters/001.md）',
  'project-document': '固定字符串 "project.yaml"',
  'creative-field': 'creative field 名',
  'world-projection': 'registryId（机器 DB 该项目分区）',
  'world-generation':
    'closure_world_generation 行定位（`episodeId#generation`，generation 为该章发布代序号）',
  material: 'materialId',
  craft: 'craft 卡 ID',
  'research-snapshot': '不可变 research snapshotId',
  'research-manifest': 'research manifestId',
  'native-occurrence': 'native 运行账 occurrenceKey',
  'source-observation': 'task2 来源观察服务的 observation id',
};

// ── 5. SourceRef（引用 = 身份三元组 + 可选版本绑定；引用不授写权）──

/** 身份三元组（无版本绑定的指针；资格层会把它判为 unverified，除非另有观察背书）。 */
export const sourceRefIdentitySchema = z.strictObject({
  work: sourceWorkIdentitySchema,
  domain: sourceDomainSchema,
  sourceId: z.string().min(1),
});
export type SourceRefIdentity = z.infer<typeof sourceRefIdentitySchema>;

/**
 * 来源引用。`revision`/`clock` 成对出现（带版本就得声明是哪族时钟）；`contentHash` 是引用方
 * 持有的**域内容指纹**（proof）——对版本计数器域（project-document），同 version 不同内容必须
 * 可判非 current（root finding 2026-10-21：外改保 meta.version 不得伪装未变）；`locator` 指向
 * 既有证据。历史 version-only 引用仍可 parse/比较（readable），但按 sameSourceRevision 不再能
 * 对 content-proven 观察判 current——版本相等 ≠ 内容未变的证明。
 */
export const sourceRefSchema = z
  .strictObject({
    work: sourceWorkIdentitySchema,
    domain: sourceDomainSchema,
    sourceId: z.string().min(1),
    clock: sourceClockFamilySchema.optional(),
    revision: z.string().min(1).optional(),
    contentHash: z.string().min(1).optional(),
    /** Physical library continuity evidence, separate from every source clock; no write grant. */
    globalMaterialOwner: nativeGlobalMaterialBindingSchema.optional(),
    locator: sourceEvidenceLocatorSchema.optional(),
  })
  .superRefine((ref, ctx) => {
    if (
      ref.globalMaterialOwner !== undefined &&
      (ref.work.namespace !== 'global' || ref.domain !== 'material')
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['globalMaterialOwner'],
        message: 'source-ref/global-material-owner-domain',
      });
    }
    if ((ref.revision === undefined) !== (ref.clock === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['clock'],
        message: 'source-ref/clock-revision-pair: revision 与 clock 必须成对出现',
      });
      return;
    }
    if (ref.clock !== undefined && !SOURCE_DOMAIN_CLOCK_FAMILIES[ref.domain].includes(ref.clock)) {
      ctx.addIssue({
        code: 'custom',
        path: ['clock'],
        message: `source-ref/clock-not-valid-for-domain: 域 ${ref.domain} 不允许时钟族 ${ref.clock}`,
      });
      return;
    }
    if (ref.work.namespace === 'global' && !GLOBAL_SOURCE_DOMAINS.includes(ref.domain)) {
      ctx.addIssue({
        code: 'custom',
        path: ['domain'],
        message: `source-ref/global-namespace-domain: global 命名空间只允许 ${GLOBAL_SOURCE_DOMAINS.join('/')}`,
      });
    }
  });
export type SourceRef = z.infer<typeof sourceRefSchema>;

// ── 6. 观察（一次真实读到的来源事实；删除也是观察）──

/** 观察进入服务的渠道（F2：managed/external/tool/rename/reorder/delete/import/reopen/restore 收敛到同一服务）。 */
export const SOURCE_OBSERVATION_CHANNELS = [
  'managed-save',
  'tool-write',
  'external-change',
  'reopen-reconcile',
  'import',
  'git-restore',
  'delete',
  'rename',
  'reorder',
] as const;
export type SourceObservationChannel = (typeof SOURCE_OBSERVATION_CHANNELS)[number];

/**
 * 来源观察。delete 必须缺席；git-restore 可记录活读在场或锚定旧修订后的确切缺席；
 * reopen-reconcile（普通重开对账）同样可记录锚定缺席（task2 2026-10-22 channel fix
 * auditor4：离线删除/重命名在 watcher 观察面之外，普通重开是合同承诺的兜底对账面——
 * 缺席仍须锚定既有观察修订，由对账调用侧强制，schema 只管渠道-在场形状）。
 * 其余渠道均为在场观察。读失败不产生本记录——由 observeSource 的类型化错误返回表达。
 */
export const sourceObservationSchema = z
  .strictObject({
    ref: sourceRefSchema,
    channel: z.enum(SOURCE_OBSERVATION_CHANNELS),
    present: z.boolean(),
    observedAtMs: z.number().int().nonnegative(),
    note: z.string().min(1).optional(),
  })
  .superRefine((observation, ctx) => {
    if (observation.ref.revision === undefined || observation.ref.clock === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['ref', 'revision'],
        message: 'source-observation/revision-required: 观察必须携带版本绑定的 ref',
      });
      return;
    }
    if (
      observation.channel === 'delete'
        ? observation.present
        : observation.channel !== 'git-restore' &&
          observation.channel !== 'reopen-reconcile' &&
          !observation.present
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['present'],
        message:
          'source-observation/present-channel: delete 必须 present:false；git-restore / reopen-reconcile 可记录锚定缺席，其余渠道必须 present:true',
      });
    }
  });
export type SourceObservation = z.infer<typeof sourceObservationSchema>;

// ── 7. 资格（current / stale / unverified / unavailable + 原因）──

export const SOURCE_QUALIFICATION_STATUSES = [
  'current',
  'stale',
  'unverified',
  'unavailable',
] as const;
export type SourceQualificationStatus = (typeof SOURCE_QUALIFICATION_STATUSES)[number];

/** 资格原因词表（封闭枚举：纯代码 dispatch 的机械分类）。`detail` 补充自由文本。 */
export const SOURCE_QUALIFICATION_REASONS = [
  'source-changed',
  'source-deleted',
  'source-restored-older',
  'source-renamed',
  'source-reordered',
  'recipe-changed',
  'dependency-not-current',
  'dependency-unverified',
  'generation-superseded',
  'generation-cancelled',
  'observation-failed',
  'no-qualified-observation',
] as const;
export type SourceQualificationReason = (typeof SOURCE_QUALIFICATION_REASONS)[number];

/**
 * 「修订分叉原因」子集：这些原因断言**同一来源身份的当前修订已偏离期望**（内容换了 / 成功代被
 * 更新一代取代），因此 stale 必须携带同身份且修订分叉的 expected/observed。其余原因（配方变、
 * 依赖闭包过时、重排、改名、恢复旧版、取消、删除、观察失败、无合格观察）允许**同字节 stale**
 * ——资格过时不必伪造内容变化（F2：资格 ≠ 内容相等）。
 */
export const SOURCE_QUALIFICATION_REVISION_DIVERGENCE_REASONS: readonly SourceQualificationReason[] =
  ['source-changed', 'generation-superseded'];

/** current/stale 形状规则（sourceQualification 与 derivedQualification 共用，单源）。 */
function qualificationShapeIssues(value: {
  status: SourceQualificationStatus;
  reason?: SourceQualificationReason;
  expected?: SourceRef;
  observed?: SourceRef;
}): Array<{ path: string[]; message: string }> {
  const issues: Array<{ path: string[]; message: string }> = [];
  if (value.status !== 'current' && value.reason === undefined) {
    issues.push({
      path: ['reason'],
      message: 'source-qualification/reason-required: 非 current 必须带原因',
    });
  }
  if (value.status === 'current') {
    if (value.expected === undefined || value.observed === undefined) {
      issues.push({
        path: ['expected'],
        message:
          'source-qualification/current-requires-both-refs: current 需要 expected 与 observed',
      });
    } else if (!sameSourceIdentity(value.expected, value.observed)) {
      // 身份闸（root 集成发现 1）：同哈希/同修订**不证明同一来源**——异作品或异源携带相同
      // revision 字符串绝不能 parse 成 current。先比身份再比修订。
      issues.push({
        path: ['expected'],
        message:
          'source-qualification/current-requires-same-source: current 的 expected/observed 必须是同一来源身份（work+domain+sourceId）',
      });
    } else if (!sameSourceRevision(value.expected, value.observed)) {
      issues.push({
        path: ['status'],
        message:
          'source-qualification/current-requires-equal-revision: current 的两 ref 修订必须同族相等',
      });
    }
  }
  if (value.status === 'stale') {
    if (value.reason === undefined) {
      // reason-required 已报；此处无法做分叉/同字节判定。
    } else if (value.expected === undefined || value.observed === undefined) {
      issues.push({
        path: ['expected'],
        message: 'source-qualification/stale-requires-both-refs: stale 需要 expected 与 observed',
      });
    } else if (SOURCE_QUALIFICATION_REVISION_DIVERGENCE_REASONS.includes(value.reason)) {
      if (!sameSourceIdentity(value.expected, value.observed)) {
        issues.push({
          path: ['expected'],
          message:
            'source-qualification/stale-requires-same-source: 修订分叉原因的 stale 两 ref 必须同来源身份',
        });
      } else if (sameSourceRevision(value.expected, value.observed)) {
        issues.push({
          path: ['status'],
          message:
            'source-qualification/stale-requires-diverged-revision: 修订分叉原因的 stale 两 ref 修订必须已分叉',
        });
      }
    }
    // 其余原因 = 同字节 stale 合法（root 集成发现 2）：配方/依赖闭包/重排/改名/恢复/取消/删除/
    // 观察失败/无合格观察——expected/observed 修订可同值，身份可不同（改名场景），不伪造内容变化。
  }
  return issues;
}

/**
 * 单一来源/产物的资格投影。`expected` = 消费方持有/构建时的 ref；`observed` = 最新合格观察的
 * ref（带版本）。unverified = 缺合格观察背书（含缺历史谱系）；unavailable = 源缺席/读取失败
 * （配合 reason: source-deleted / observation-failed）。失败/未知生产不得折叠成 current。
 */
export const sourceQualificationSchema = z
  .strictObject({
    status: z.enum(SOURCE_QUALIFICATION_STATUSES),
    reason: z.enum(SOURCE_QUALIFICATION_REASONS).optional(),
    detail: z.string().min(1).optional(),
    expected: sourceRefSchema.optional(),
    observed: sourceRefSchema.optional(),
    checkedAtMs: z.number().int().nonnegative(),
  })
  .superRefine((value, ctx) => {
    for (const issue of qualificationShapeIssues(value)) {
      ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message });
    }
  });
export type SourceQualification = z.infer<typeof sourceQualificationSchema>;

/**
 * 派生产物资格（世界提取成功代 / 章摘要）：产物 ref（derived 域，revision=成功代 id）+ 显式
 * 依赖闭包（每项依赖带各自资格）。`expected`/`observed` 是**产物自身**的期望/当前代 ref
 * （与 product 同身份；由 ref-identity-matches-product 强制）。同字节 stale 合法：配方或依赖闭包
 * 过时（recipe-changed / dependency-not-current 等）时产物代本身可以未变。依赖数组有界；闭包里
 * 的传递依赖逐项列出，不用「早章所属」代替实际依赖视野。
 */
export const derivedQualificationSchema = z
  .strictObject({
    product: sourceRefSchema,
    status: z.enum(SOURCE_QUALIFICATION_STATUSES),
    reason: z.enum(SOURCE_QUALIFICATION_REASONS).optional(),
    detail: z.string().min(1).optional(),
    expected: sourceRefSchema.optional(),
    observed: sourceRefSchema.optional(),
    checkedAtMs: z.number().int().nonnegative(),
    dependencies: z
      .array(z.strictObject({ ref: sourceRefSchema, qualification: sourceQualificationSchema }))
      .max(256),
  })
  .superRefine((value, ctx) => {
    if (SOURCE_DOMAIN_KINDS[value.product.domain] !== 'derived') {
      ctx.addIssue({
        code: 'custom',
        path: ['product', 'domain'],
        message: 'derived-qualification/derived-domain-required: product 必须是 derived 域',
      });
      return;
    }
    // 产物身份绑定（root 集成发现 2）：expected/observed 一律描述 product 自身，不得混入来源 ref。
    if (value.expected !== undefined && !sameSourceIdentity(value.expected, value.product)) {
      ctx.addIssue({
        code: 'custom',
        path: ['expected'],
        message:
          'derived-qualification/ref-identity-matches-product: expected 必须与 product 同来源身份',
      });
    }
    if (value.observed !== undefined && !sameSourceIdentity(value.observed, value.product)) {
      ctx.addIssue({
        code: 'custom',
        path: ['observed'],
        message:
          'derived-qualification/ref-identity-matches-product: observed 必须与 product 同来源身份',
      });
    }
    // current 闭包闸：current 派生产物不得携带已知非 current 依赖（root 集成发现 2）。
    if (value.status === 'current') {
      const offender = value.dependencies.findIndex(
        (dep) => dep.qualification.status !== 'current',
      );
      if (offender >= 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['dependencies', offender, 'qualification', 'status'],
          message:
            'derived-qualification/current-requires-current-closure: current 产物的依赖闭包内不得含 stale/unverified/unavailable 依赖',
        });
      }
    }
    for (const issue of qualificationShapeIssues(value)) {
      ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message });
    }
  });
export type DerivedQualification = z.infer<typeof derivedQualificationSchema>;

// ── 8. port 结果类型（类型化失败，不裸 throw）──

export const SOURCE_OBSERVE_ERROR_KINDS = [
  'source-not-found',
  'work-unregistered',
  'identity-mismatch',
  'read-failed',
] as const;
export type SourceObserveErrorKind = (typeof SOURCE_OBSERVE_ERROR_KINDS)[number];

/** observeSource 结果：找不到源 ≠ 「current 且无内容」——用类型化错误分开表达。 */
// zod 4.6.7 的 discriminatedUnion 不支持布尔字面量判别（discriminatorMap 崩溃）；此处用
// z.union + ok 布尔字面量（zod4 原语即字面量），与 repo 既有 `{ok:true}|{ok:false,error}` 形态一致。
export const sourceObservationResultSchema = z.union([
  z.strictObject({ ok: z.literal(true), observation: sourceObservationSchema }),
  z.strictObject({
    ok: z.literal(false),
    errorKind: z.enum(SOURCE_OBSERVE_ERROR_KINDS),
    message: z.string().min(1),
  }),
]);
export type SourceObservationResult = z.infer<typeof sourceObservationResultSchema>;

export const SOURCE_VALIDATION_DRIFTS = [
  'revision-changed',
  'source-missing',
  'identity-mismatch',
] as const;
export type SourceValidationDrift = (typeof SOURCE_VALIDATION_DRIFTS)[number];

/** validateExpectedSources 单项结果：发布/导出前在写锁内复核期望基线仍为当前。 */
export const sourceValidationResultSchema = z.union([
  z.strictObject({ ok: z.literal(true), observed: sourceObservationSchema }),
  z.strictObject({
    ok: z.literal(false),
    drift: z.enum(SOURCE_VALIDATION_DRIFTS),
    expected: sourceRefSchema,
    observed: sourceRefSchema.optional(),
    message: z.string().min(1),
  }),
]);
export type SourceValidationResult = z.infer<typeof sourceValidationResultSchema>;

// ── 9. 桥接 port（shell 实现；agent/task3 只消费——注入 seam，不新增执行权威）──

/**
 * 读/资格 port。全部操作只读既有来源/native 证据并回答资格问题，**不签发任何执行授权**；
 * 项目内写入锁由实现方持有（validateExpectedSources 在 withProjectLock 内复核）。
 */
export interface SourceLifecycleReadPort {
  /** 立即重读并和解某来源的当前事实（内容+清单哈希，非仅 mtime）。 */
  observeSource(input: {
    projectPath: string;
    identity: SourceRefIdentity;
  }): Promise<SourceObservationResult>;
  /** 发布/导出前批量复核期望基线（逐项返回，失败不吞）。 */
  validateExpectedSources(input: {
    projectPath: string;
    expected: SourceRef[];
  }): Promise<SourceValidationResult[]>;
  /** 单一来源的当前资格。 */
  qualifySource(input: { projectPath: string; ref: SourceRef }): Promise<SourceQualification>;
  /** 派生产物资格 + 显式依赖闭包。 */
  qualifyDerived(input: {
    projectPath: string;
    product: SourceRefIdentity;
  }): Promise<DerivedQualification>;
}

/**
 * 变更/恢复观察者：managed save、工具写、外改、导入、删除、改名/重排、重开对账、Git 恢复
 * 收敛到同一服务的 intake。Git 恢复 = channel 'git-restore' 的观察，不是独立恢复协调器。
 */
export interface SourceObserverPort {
  reportSourceObservation(observation: SourceObservation): void | Promise<void>;
}

// ── 10. 纯比较 helper（仅等值；禁词法/数值/跨族比较）──

export function sameWorkIdentity(a: SourceWorkIdentity, b: SourceWorkIdentity): boolean {
  if (a.namespace !== b.namespace) return false;
  if (a.namespace === 'project' && b.namespace === 'project') {
    return a.workId === b.workId && a.registryId === b.registryId;
  }
  return true;
}

/** 身份相等 = 命名空间身份 + 域 + sourceId 三元组全等。同 ID 字符串跨域/跨作品不相等。 */
export function sameSourceIdentity(a: SourceRefIdentity, b: SourceRefIdentity): boolean {
  return sameWorkIdentity(a.work, b.work) && a.domain === b.domain && a.sourceId === b.sourceId;
}

/**
 * 修订相等（**仅时钟族 + 值**）：两 ref 都带 clock+revision 且 clock 同族且 revision 全等。
 * ⚠ 本函数**不比较来源身份**——异作品/异源携带相同 revision 字符串时这里返回 true；它只回答
 * 「这两次修订值是否同族等值」。任何「同一来源是否仍 current」判断必须叠加 sameSourceIdentity
 * （见 qualificationShapeIssues 的 current-requires-same-source 身份闸）。跨时钟族永不相等；
 * 缺 revision 不相等。本函数是本契约唯一的修订比较面——等值判断，不排序、不比较先后。
 */
export function sameSourceRevision(a: SourceRef, b: SourceRef): boolean {
  if (a.clock === undefined || b.clock === undefined) return false;
  if (a.clock !== b.clock) return false;
  if (a.revision !== b.revision) return false;
  // 内容证明（root finding 2026-10-21）：版本计数器相等不是「内容未变」的证明——外改可保
  // meta.version 不动。任一侧携带 contentHash 即要求两侧相等：新观察/清单/基线全带 proof，
  // 历史 version-only 引用（无 proof）对 content-proven 观察恒非 current（readable ≠ proof）。
  if (a.globalMaterialOwner !== undefined || b.globalMaterialOwner !== undefined) {
    if (
      a.globalMaterialOwner === undefined ||
      b.globalMaterialOwner === undefined ||
      JSON.stringify(nativeGlobalMaterialBindingSchema.parse(a.globalMaterialOwner)) !==
        JSON.stringify(nativeGlobalMaterialBindingSchema.parse(b.globalMaterialOwner))
    )
      return false;
  }
  if (a.contentHash !== undefined || b.contentHash !== undefined) {
    return a.contentHash === b.contentHash;
  }
  return true;
}

/**
 * ref 的规范化 JSON：**实际 SourceRef 形状**（work 保持嵌套，字段固定序），保证
 * `sourceRefSchema.parse(JSON.parse(canonicalSourceRefJson(ref)))` 恒等回读。用途 = map 键/去重
 * （字段序规范化 ⇒ 键相等 ⇔ ref 相等）。work 内字段序：namespace、workId?、registryId?；
 * 顶层域段与可选段缺席即不出现（非 undefined 占位）。
 */
export function canonicalSourceRefJson(ref: SourceRef): string {
  const work: Record<string, unknown> = { namespace: ref.work.namespace };
  if (ref.work.namespace === 'project') {
    work.workId = ref.work.workId;
    work.registryId = ref.work.registryId;
  }
  const record: Record<string, unknown> = { work, domain: ref.domain, sourceId: ref.sourceId };
  if (ref.clock !== undefined) record.clock = ref.clock;
  if (ref.revision !== undefined) record.revision = ref.revision;
  if (ref.contentHash !== undefined) record.contentHash = ref.contentHash;
  if (ref.globalMaterialOwner !== undefined)
    record.globalMaterialOwner = nativeGlobalMaterialBindingSchema.parse(ref.globalMaterialOwner);
  if (ref.locator !== undefined) record.locator = { kind: ref.locator.kind, key: ref.locator.key };
  return JSON.stringify(record);
}

// ── 11. 恢复清单投影（S8/ACS7；F8 恢复清单分类——不隐含跨文件/SQLite/Git 原子性）──

/**
 * 恢复资产类（F8 五分类）。`present` 是机械在场判定（非零计数/文件存在），不是「备份已做」
 * 断言；每类的恢复边界由资产条目的 note 记录（ACS7「分别记录能恢复范围」）。
 */
export const RECOVERY_ASSET_CLASSES = [
  /** 项目文件 + 项目内 Git 历史（chapters/、project.yaml、materials/ 原件）——权威本体。 */
  'project-files-git',
  /** 机器 DB 人工策展行——重扫文件会铸新身份/丢人工内容，必须随一致 DB 备份。 */
  'manual-curation',
  /** .orison/runtime/runs.sqlite durable 运行账（MR-1 owner）——引用不重建。 */
  'native-runtime',
  /** .orison/ 会话/草稿/artifacts 原史区。 */
  'drafts-sessions',
  /** 可重建派生索引行——由既有重建入口（pathway）按权威源重建。 */
  'rebuildable-derived',
] as const;
export type RecoveryAssetClass = (typeof RECOVERY_ASSET_CLASSES)[number];
export const recoveryAssetClassSchema = z.enum(RECOVERY_ASSET_CLASSES);

/**
 * 派生/受损资产恢复途径（封闭枚举——纯代码 dispatch 的机械型分类，恢复清单 → 既有重建入口）。
 * `not-rebuildable` = 权威/人工/运行账资产：无纯代码重建途径，必须备份。
 */
export const RECOVERY_REBUILD_PATHWAYS = [
  'world-backfill',
  'material-reindex',
  'chapter-chunk-reindex',
  'mention-rebuild',
  'observation-reconcile',
  'not-rebuildable',
] as const;
export type RecoveryRebuildPathway = (typeof RECOVERY_REBUILD_PATHWAYS)[number];
export const recoveryRebuildPathwaySchema = z.enum(RECOVERY_REBUILD_PATHWAYS);

/** 各资产类条目允许的 counts 键语义（checked map；键集按类固定，消费方不猜键）。 */
export const RECOVERY_ASSET_COUNT_KEYS: Record<RecoveryAssetClass, readonly string[]> = {
  'project-files-git': ['chapters'],
  'manual-curation': ['materialRegistryRows', 'deletePendingRows', 'amendmentPatches'],
  'native-runtime': ['runsSqlite'],
  'drafts-sessions': ['orisonDir'],
  'rebuildable-derived': [
    'worldSlices',
    'worldGenerationsPublished',
    'worldGenerationsFailed',
    'chapterSummaries',
    'materialChunks',
    'chapterChunks',
    'mentions',
    'observations',
  ],
};

export const sourceRecoveryAssetSchema = z.strictObject({
  assetClass: recoveryAssetClassSchema,
  present: z.boolean(),
  /** 机械计数（行数/文件数；键集按 assetClass 固定——见 RECOVERY_ASSET_COUNT_KEYS）。 */
  counts: z.record(z.string(), z.number().int().nonnegative()),
  rebuildPathway: recoveryRebuildPathwaySchema,
  /** 恢复边界注记：能恢复什么 / 恢复后失效衔接（重开对账 + 资格判定）的记录面。 */
  note: z.string().min(1),
});
export type SourceRecoveryAsset = z.infer<typeof sourceRecoveryAssetSchema>;

/**
 * 单项目恢复清单（S8/ACS7）。只读投影：登记每类资产的在场事实、恢复途径与边界注记；
 * 不做备份动作、不隐含跨文件/SQLite/Git 原子性。scenarioNotes 记录本次检查实际探测到的
 * 场景边界（如「仅文件迁机形态：机器 DB 无本项目行」）。
 */
export const sourceRecoveryInventorySchema = z.strictObject({
  inspectedAtMs: z.number().int().nonnegative(),
  work: sourceWorkIdentitySchema,
  projectPath: z.string().min(1),
  assets: z.array(sourceRecoveryAssetSchema).min(1),
  scenarioNotes: z.array(z.string().min(1)),
});
export type SourceRecoveryInventory = z.infer<typeof sourceRecoveryInventorySchema>;

// ── 12. 固定来源清单（S9 导出快照 + 向量任务全来源枚举）──

const originalInputPathSchema = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !value.includes('\\') &&
      !value.includes(':') &&
      value.split('/').every((part) => part !== '' && part !== '.' && part !== '..'),
    'original-vector-input/canonical-relative-path',
  );
const originalInputHashSchema = z.string().regex(/^[a-f0-9]{64}$/);

/** Original INPUT observations, deliberately not SourceRefs or source clocks.
 * Constant-size fingerprints do not replace original files/DB backups, confer authority,
 * or establish semantic truth. Writers must resolve/re-read originals before publication.
 * validateExpectedSources qualifies only the SourceRefs actually supplied to it. */
export const workOriginalVectorInputSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('setting-markdown'),
    settingId: z.string().min(1),
    relativePath: originalInputPathSchema,
    sha256: originalInputHashSchema,
  }),
  z.strictObject({
    kind: z.literal('asset-metadata'),
    assetId: z.string().min(1),
    version: z.number().int().nonnegative(),
    fingerprint: originalInputHashSchema,
  }),
]);
export type WorkOriginalVectorInput = z.infer<typeof workOriginalVectorInputSchema>;

export const globalOriginalVectorInputSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('craft-document'),
    craftId: z.string().min(1),
    sourceKind: z.enum(['user', 'bundled']),
    relativePath: originalInputPathSchema,
    sha256: originalInputHashSchema,
  }),
  z.strictObject({
    kind: z.literal('craft-card'),
    cardId: z.string().min(1),
    status: craftCardStatusSchema,
    fingerprint: originalInputHashSchema,
  }),
]);
export type GlobalOriginalVectorInput = z.infer<typeof globalOriginalVectorInputSchema>;

/**
 * 单作品固定来源清单：导出/向量重建消费的**捕获时快照**（capturedAtMs 冻结；后续真伪由
 * validateExpectedSources 复核——快照不因为拍了就永远真）。所有 ref 带版本绑定（域↔时钟族
 * 配对表唯一实现 observeSourceLive）；清单本身不授权任何写入（引用不授写权）。
 */
export const workSourceManifestSchema = z.strictObject({
  capturedAtMs: z.number().int().nonnegative(),
  work: sourceWorkIdentitySchema,
  projectPath: z.string().min(1),
  projectDocument: sourceRefSchema,
  chapters: z.array(sourceRefSchema),
  creativeFields: z.array(sourceRefSchema),
  materials: z.array(sourceRefSchema),
  worldGenerations: z.array(sourceRefSchema),
  /** Omitted by legacy producers: summary sources were not enumerated (unknown).
   * An emitted empty array records no summary rows at capture time only. */
  chapterSummaries: z.array(sourceRefSchema).optional(),
  /** Legacy omission = not enumerated/unknown, never a completeness claim. */
  originalVectorInputs: z.array(workOriginalVectorInputSchema).optional(),
});
export type WorkSourceManifest = z.infer<typeof workSourceManifestSchema>;

/** Collect known native source refs, including summaries. Legacy omitted arrays stay
 * unknown; original INPUT observations are never validation refs or permissions. */
export function collectWorkSourceManifestRefs(manifest: WorkSourceManifest): SourceRef[] {
  return [
    manifest.projectDocument,
    ...manifest.chapters,
    ...manifest.creativeFields,
    ...manifest.materials,
    ...manifest.worldGenerations,
    ...(manifest.chapterSummaries ?? []),
  ];
}

/**
 * 全局车道来源清单（全局材料 + craft）：向量任务全来源枚举的 global 段（S9——materials/
 * global 材料/关闭作品都在清单面上；craft 行缺内容哈希时以无版本绑定 ref 如实列入）。
 */
export const globalLaneSourceManifestSchema = z.strictObject({
  capturedAtMs: z.number().int().nonnegative(),
  materials: z.array(sourceRefSchema),
  crafts: z.array(sourceRefSchema),
  /** Legacy omission = not enumerated/unknown; pending/rejected originals remain inputs only. */
  originalVectorInputs: z.array(globalOriginalVectorInputSchema).optional(),
});
export type GlobalLaneSourceManifest = z.infer<typeof globalLaneSourceManifestSchema>;
