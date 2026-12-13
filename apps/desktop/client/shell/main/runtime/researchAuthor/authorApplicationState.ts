// ── MR-6 R5（MR-3 唯一集成 owner）：exact author application 纯函数状态 ──
//
// 冻结源：.trellis/tasks/10-02-mr-pi-agent-runtime/research/m6-r5-author-application/
// interface-contract.md（2026-10-06）§2/§3/§4/§6。
//
// 本模块零 I/O、零 DB：manifest/applyParams/occurrenceKey 计算、提案结构校验、
// 基线描述符比较、stale 判定与聚合 outcome 投影。DB/文件读写都在
// authorApplicationLane.ts（lane 服务）。

import { createHash } from 'node:crypto';
import type {
  AuthorApplyTarget,
  AuthorApplyTargetOutcome,
  AuthorProposalSourceRef,
  CreativeFieldKey,
  Json,
} from '@closure/shared-contracts';
import {
  creativeFieldKeys,
  sceneGraphSchema,
  validateSceneGraph,
  settingMdActionSchema,
} from '@closure/shared-contracts';
import { canonicalJsonHash } from '../storeRuntimeCore';

// ── §3 常量：安全桥身份词表 ──

/** R5 通用作者应用工具 id（closure_pi_tool_manifest / closure_pi_decisions 锚）。 */
export const AUTHOR_APPLY_TOOL_ID = 'closure.author-apply';
/** 宿主 manifest revision（v1 冻结；换版 = 旧决策 stale-decision 拒）。 */
export const AUTHOR_APPLY_MANIFEST_REVISION = 'v1';
/** leaf occurrence origin（逐目标真值行的命名空间）。 */
export const AUTHOR_APPLY_ORIGIN = 'closure.researchAuthor';
/** confirmed evidence 的 kind 硬门值（gatewayServices settle 契约）。 */
export const AUTHOR_APPLY_EVIDENCE_KIND = 'author-apply-target-v1';
/** unknown claim 的 kind 值（post-dispatch 例外；claims 保留不释放）。 */
export const AUTHOR_APPLY_UNCERTAIN_CLAIM_KIND = 'author-apply-uncertain';

export const sha256Hex = (data: string): string =>
  createHash('sha256').update(data, 'utf8').digest('hex');

/** 8 位十六进制短 hash（scopeId / occurrenceKey 命名空间用；非安全边界）。 */
export const sha8 = (data: string): string => sha256Hex(data).slice(0, 8);

/** A real approval of the displayed graph preserves the existing accept-with-error contract. */
export function graphWithAuthorOverrides(data: unknown): unknown {
  const graph = sceneGraphSchema.parse(data);
  const overrides = [...(graph.art_overrides ?? [])];
  const existing = new Set(
    overrides.map((override) => `${override.check}:${override.scope ?? '*'}`),
  );
  for (const issue of validateSceneGraph(graph)) {
    if (issue.severity !== 'error') continue;
    const scope = [...new Set(issue.targets.map((target) => target.id))].sort().join(',');
    const key = `${issue.code}:${scope || '*'}`;
    if (existing.has(key)) continue;
    existing.add(key);
    overrides.push({ check: issue.code, ...(scope ? { scope } : {}), reason: 'accept-with-error' });
  }
  return overrides.length ? { ...graph, art_overrides: overrides } : graph;
}

/**
 * 稳定 author session scopeId（§3）：派生自 realpath(projectPath)，跨进程稳定
 * ——fresh-process 恢复用同一 scope（非进程状态）。
 */
export const authorSessionScopeId = (realProjectPath: string): string =>
  `author-apply:${sha8(realProjectPath)}`;

// ── §2.3 manifest payload / hash ──

export interface ManifestPayloadParts {
  readonly proposalId: string;
  readonly version: number;
  readonly proposalKind: string;
  readonly activityId?: string;
  readonly sourceRefs: readonly AuthorProposalSourceRef[];
  readonly targets: readonly AuthorApplyTarget[];
  readonly draftChoices?: import('@closure/shared-contracts').AuthorDraftChoices;
  readonly parent?: import('@closure/shared-contracts').AuthorProposalParent;
}

/**
 * manifest 载荷（display 字段 summaryText/generatedBy 不进 hash；undefined 键
 * 省略——canonicalJsonHash 将 undefined 归一为 null，显式省略保持载荷最小确定）。
 */
export const manifestPayloadOf = (parts: ManifestPayloadParts): Record<string, unknown> => ({
  proposalId: parts.proposalId,
  version: parts.version,
  proposalKind: parts.proposalKind,
  ...(parts.activityId !== undefined ? { activityId: parts.activityId } : {}),
  sourceRefs: parts.sourceRefs,
  targets: parts.targets,
  ...(parts.draftChoices === undefined ? {} : { draftChoices: parts.draftChoices }),
  ...(parts.parent === undefined ? {} : { parent: parts.parent }),
});

export const manifestHashOf = (parts: ManifestPayloadParts): string =>
  canonicalJsonHash(manifestPayloadOf(parts) as unknown as Json);

// ── §3 applyParams（= occurrence params；同一决策载荷跨全部选定目标一致）──

export interface ApplyParams {
  readonly kind: 'author-apply-v1';
  readonly proposalId: string;
  readonly proposalVersion: number;
  readonly manifestHash: string;
  readonly actionKey: string;
  readonly selectedTargetIds: readonly string[];
  readonly profileAcceptedAtMs?: number;
}

/** selectedTargetIds 排序去重（冻结进决策 payloadHash 的规范形态）。 */
export const normalizeSelectedTargetIds = (ids: readonly string[]): string[] =>
  [...new Set(ids.filter((id) => typeof id === 'string' && id.length > 0))].sort();

export const applyParamsOf = (input: {
  readonly proposalId: string;
  readonly proposalVersion: number;
  readonly manifestHash: string;
  readonly actionKey: string;
  readonly selectedTargetIds: readonly string[];
  readonly profileAcceptedAtMs?: number;
}): ApplyParams => ({
  kind: 'author-apply-v1',
  proposalId: input.proposalId,
  proposalVersion: input.proposalVersion,
  manifestHash: input.manifestHash,
  actionKey: input.actionKey,
  selectedTargetIds: normalizeSelectedTargetIds(input.selectedTargetIds),
  ...(input.profileAcceptedAtMs === undefined
    ? {}
    : { profileAcceptedAtMs: input.profileAcceptedAtMs }),
});

// ── §3 occurrenceKey（逐目标稳定身份）──

/**
 * `author-apply:<sha8(projectPath)>:<proposalId>:v<version>:<sha8(actionKey)>:<targetId>`
 * ——不同 actionKey = 不同命名空间（拒绝后重新 decide/apply 是合法新动作）；同
 * actionKey 跨进程恒定（fresh-process 恢复读同一行）。
 */
export const occurrenceKeyOf = (input: {
  readonly projectPath: string;
  readonly proposalId: string;
  readonly proposalVersion: number;
  readonly actionKey: string;
  readonly targetId: string;
}): string =>
  `author-apply:${sha8(input.projectPath)}:${input.proposalId}:v${input.proposalVersion}:${sha8(
    input.actionKey,
  )}:${input.targetId}`;

/** occurrenceKey 前缀（6 段定长前缀 + targetId 余段——targetId 含 ':' 也安全）。 */
const OCCURRENCE_KEY_SEGMENTS = 6;

/** 从 occurrenceKey 解析 targetId（末段之后全部归 targetId）；非本命名空间 = undefined。 */
export const targetIdOfOccurrenceKey = (occurrenceKey: string): string | undefined => {
  const segments = occurrenceKey.split(':');
  if (segments.length < OCCURRENCE_KEY_SEGMENTS || segments[0] !== 'author-apply') return undefined;
  return segments.slice(OCCURRENCE_KEY_SEGMENTS - 1).join(':');
};

/** occurrenceKey 是否属于给定 projectPath 命名空间（sha8 段比对）。 */
export const occurrenceKeyInProject = (occurrenceKey: string, projectPath: string): boolean => {
  const segments = occurrenceKey.split(':');
  return segments.length >= OCCURRENCE_KEY_SEGMENTS && segments[1] === sha8(projectPath);
};

// ── §2 提案结构校验（JSON-safe；schema 面在 lane 入口前置）──

const SOURCE_REF_KINDS = new Set(['report', 'domain-artifact', 'source', 'claim', 'native-tool']);
const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

const validateSourceRef = (ref: unknown): string | undefined => {
  if (typeof ref !== 'object' || ref === null) return 'sourceRef must be an object';
  const r = ref as Record<string, unknown>;
  if (typeof r.kind !== 'string' || !SOURCE_REF_KINDS.has(r.kind)) {
    return `sourceRef.kind must be one of ${[...SOURCE_REF_KINDS].join('|')}`;
  }
  if (r.kind === 'native-tool') {
    for (const key of [
      'projectPath',
      'ownerSessionId',
      'producerSessionId',
      'conversationId',
      'originalRequestId',
      'originalBindingHash',
      'paramsHash',
      'callArgumentsHash',
      'resultHash',
    ]) {
      if (!isNonEmptyString(r[key])) return `native-tool requires ${key}`;
    }
    for (const key of ['submissionId', 'inputEntryId', 'taskId', 'toolTaskId']) {
      if (!Number.isSafeInteger(r[key]) || (r[key] as number) < 1)
        return `native-tool requires positive ${key}`;
    }
    const o = r.occurrence as Record<string, unknown> | undefined;
    if (
      !o ||
      o.kind !== 'live-tool' ||
      !/^pi@[1-9][0-9]*$/.test(String(o.sourceMessageId)) ||
      !isNonEmptyString(o.callId) ||
      !isNonEmptyString(o.toolName) ||
      !Number.isSafeInteger(o.callIndex) ||
      (o.callIndex as number) < 0
    )
      return 'native-tool occurrence invalid';
    const memo = r.preparedOrigin as Record<string, unknown> | undefined;
    if (
      !memo ||
      Object.keys(memo).length !== 6 ||
      memo.version !== 1 ||
      memo.conversationId !== Number(r.conversationId) ||
      memo.taskId !== r.taskId ||
      memo.submissionId !== r.submissionId ||
      memo.inputEntryId !== r.inputEntryId ||
      memo.requestId !== r.originalRequestId
    )
      return 'native-tool prepared origin invalid';
    return undefined;
  }
  if (!isNonEmptyString(r.activityId)) return 'sourceRef.activityId must be a non-empty string';
  switch (r.kind) {
    case 'report':
      if (!isNonEmptyString(r.reportId)) return 'report ref requires reportId';
      if (!isNonEmptyString(r.reportVersionRef)) return 'report ref requires reportVersionRef';
      if (!isNonEmptyString(r.manifestInputSnapshotHash)) {
        return 'report ref requires manifestInputSnapshotHash';
      }
      return undefined;
    case 'domain-artifact':
      if (!isNonEmptyString(r.artifactKey)) return 'domain-artifact ref requires artifactKey';
      if (!isNonEmptyString(r.sha256)) return 'domain-artifact ref requires sha256';
      return undefined;
    case 'source':
      if (!isNonEmptyString(r.sourceKey)) return 'source ref requires sourceKey';
      if (!isNonEmptyString(r.revision)) return 'source ref requires revision';
      return undefined;
    default:
      if (!isNonEmptyString(r.claimRef)) return 'claim ref requires claimRef';
      return undefined;
  }
};

const isFieldBaseline = (b: unknown): b is Record<string, unknown> => {
  if (typeof b !== 'object' || b === null) return false;
  const r = b as Record<string, unknown>;
  return (
    typeof r.fieldVersion === 'number' &&
    Number.isInteger(r.fieldVersion) &&
    r.fieldVersion >= 0 &&
    isNonEmptyString(r.valueSha256) &&
    typeof r.locked === 'boolean'
  );
};

const validateTarget = (target: unknown): string | undefined => {
  if (typeof target !== 'object' || target === null) return 'target must be an object';
  const t = target as Record<string, unknown>;
  if (!isNonEmptyString(t.targetKind)) return 'target.targetKind must be a non-empty string';
  if (!isNonEmptyString(t.targetId)) return 'target.targetId must be a non-empty string';
  // These declarative targets have their own payloads; operation targets still require nonempty ops.
  if (
    t.targetKind !== 'overview' &&
    t.targetKind !== 'author-profile-note' &&
    t.targetKind !== 'chapter-candidate'
  ) {
    if (!Array.isArray(t.ops)) return 'target.ops must be an array';
    if (t.ops.length === 0) return 'target.ops must not be empty';
  }
  switch (t.targetKind) {
    case 'creative-field': {
      if (!(creativeFieldKeys as readonly string[]).includes(t.targetId as string)) {
        // R5 v1 不含 'overview'（interface-contract §8：无 bounded exact-baseline writer）。
        return `creative-field targetId must be a CreativeFieldKey (got "${String(t.targetId)}"; 'overview' is not an R5 canon target)`;
      }
      if (!Number.isInteger(t.outputFieldVersion) || (t.outputFieldVersion as number) < 0) {
        return 'creative-field target requires integer outputFieldVersion >= 0';
      }
      if (!isFieldBaseline(t.baseline)) {
        return 'creative-field target requires baseline {fieldVersion, valueSha256, locked}';
      }
      if (!Array.isArray(t.ops)) return 'creative-field target requires ops array';
      for (const op of t.ops) {
        const o = op as Record<string, unknown>;
        if (o.action !== 'set' && o.action !== 'merge' && o.action !== 'delete') {
          return 'creative-field op.action must be set|merge|delete';
        }
      }
      return undefined;
    }
    case 'asset-cards': {
      if (t.targetId !== 'asset_cards') return 'asset-cards targetId must be "asset_cards"';
      if (!Number.isInteger(t.outputFieldVersion) || (t.outputFieldVersion as number) < 0) {
        return 'asset-cards target requires integer outputFieldVersion >= 0';
      }
      if (!isFieldBaseline(t.baseline)) {
        return 'asset-cards target requires baseline {fieldVersion, valueSha256, locked}';
      }
      return undefined;
    }
    case 'author-profile-note': {
      const b = t.baseline as Record<string, unknown> | undefined;
      if (
        t.targetId !== 'author_profile' ||
        typeof t.note !== 'string' ||
        !t.note.trim() ||
        t.note.length > 4000 ||
        !b ||
        Object.keys(b).length !== 6 ||
        [
          'homePath',
          'profilePath',
          'registryPath',
          'realHomePath',
          'realOrisonPath',
          'realRegistryPath',
        ].some((key) => !isNonEmptyString(b[key]))
      )
        return 'author-profile-note requires bounded note and exact HOME witness';
      return undefined;
    }
    case 'setting-md': {
      if (
        (t.ops as unknown[]).length > 128 ||
        (t.ops as unknown[]).some((op) => !settingMdActionSchema.safeParse(op).success)
      )
        return 'setting-md requires bounded valid actions';
      const b = t.baseline;
      if (typeof b !== 'object' || b === null) return 'setting-md target requires baseline';
      const bb = b as Record<string, unknown>;
      if (
        bb.byteSha256 !== undefined &&
        (typeof bb.byteSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(bb.byteSha256))
      )
        return 'setting-md byte baseline invalid';
      if (bb.absent === true) return undefined;
      if (bb.absent === false && isNonEmptyString(bb.fileSha256)) return undefined;
      return 'setting-md baseline must be {absent:true} or {absent:false, fileSha256}';
    }
    case 'chapter-candidate': {
      if (!isNonEmptyString(t.runId)) return 'chapter-candidate target requires runId';
      const c = t.candidate;
      if (
        typeof c !== 'object' ||
        c === null ||
        !isNonEmptyString((c as Record<string, unknown>).content)
      ) {
        return 'chapter-candidate target requires candidate.content';
      }
      const b = t.baseline;
      if (typeof b !== 'object' || b === null) return 'chapter-candidate target requires baseline';
      const bb = b as Record<string, unknown>;
      if (!Number.isInteger(bb.yamlMetaVersion)) {
        return 'chapter-candidate baseline requires integer yamlMetaVersion';
      }
      if (bb.mdAbsent === true) return undefined;
      if (bb.mdAbsent === false && isNonEmptyString(bb.mdFileSha256)) return undefined;
      return 'chapter-candidate baseline must be {mdAbsent:true, yamlMetaVersion} or {mdAbsent:false, mdFileSha256, yamlMetaVersion}';
    }
    case 'story-decision': {
      if (t.targetId !== 'story_decisions')
        return 'story-decision targetId must be "story_decisions"';
      const b = t.baseline;
      if (
        typeof b !== 'object' ||
        b === null ||
        !Number.isInteger((b as Record<string, unknown>).yamlMetaVersion) ||
        !isNonEmptyString((b as Record<string, unknown>).decisionsSha256)
      ) {
        return 'story-decision target requires baseline {yamlMetaVersion, decisionsSha256}';
      }
      return undefined;
    }
    case 'overview': {
      if (t.targetId !== 'overview') return 'overview targetId must be "overview"';
      if (!Number.isInteger(t.outputMetaVersion) || (t.outputMetaVersion as number) < 0) {
        return 'overview target requires integer outputMetaVersion >= 0';
      }
      const s = t.subset;
      if (typeof s !== 'object' || s === null) return 'overview target requires subset object';
      const entries = Object.entries(s as Record<string, unknown>);
      if (entries.length === 0) return 'overview subset must declare at least one key';
      for (const [key, value] of entries) {
        if (!(OVERVIEW_META_KEYS as readonly string[]).includes(key)) {
          return `overview subset key "${key}" is outside the bounded set`;
        }
        if (typeof value !== 'string') return `overview subset "${key}" must be a string`;
      }
      const b = t.baseline;
      if (
        typeof b !== 'object' ||
        b === null ||
        !Number.isInteger((b as Record<string, unknown>).metaVersion) ||
        !isNonEmptyString((b as Record<string, unknown>).subsetSha256)
      ) {
        return 'overview target requires baseline {metaVersion, subsetSha256}';
      }
      return undefined;
    }
    default:
      return `unknown targetKind "${String(t.targetKind)}"`;
  }
};

/** 提案 payload 结构校验（§2；拒绝原因直接回 stage rejected.reason）。 */
export const validateProposalPayload = (
  payload: unknown,
):
  | {
      ok: true;
      value: {
        readonly proposalId?: string;
        readonly activityId?: string;
        readonly proposalKind: string;
        readonly sourceRefs: readonly AuthorProposalSourceRef[];
        readonly targets: readonly AuthorApplyTarget[];
        readonly summaryText: string;
        readonly generatedBy: string;
      };
    }
  | { ok: false; reason: string } => {
  if (typeof payload !== 'object' || payload === null)
    return { ok: false, reason: 'payload must be an object' };
  const p = payload as Record<string, unknown>;
  if (p.proposalId !== undefined && !/^p[1-9][0-9]*$/.test(String(p.proposalId))) {
    return { ok: false, reason: 'payload.proposalId must match p<counter> when provided' };
  }
  if (p.activityId !== undefined && !isNonEmptyString(p.activityId)) {
    return { ok: false, reason: 'payload.activityId must be a non-empty string when provided' };
  }
  if (!isNonEmptyString(p.proposalKind))
    return { ok: false, reason: 'payload.proposalKind must be a non-empty string' };
  if (!Array.isArray(p.sourceRefs))
    return { ok: false, reason: 'payload.sourceRefs must be an array' };
  for (const ref of p.sourceRefs) {
    const err = validateSourceRef(ref);
    if (err !== undefined) return { ok: false, reason: err };
  }
  if (!Array.isArray(p.targets) || p.targets.length === 0) {
    return { ok: false, reason: 'payload.targets must be a non-empty array' };
  }
  const seenTargetIds = new Set<string>();
  for (const target of p.targets) {
    const err = validateTarget(target);
    if (err !== undefined) return { ok: false, reason: err };
    const id = (target as Record<string, unknown>).targetId;
    if (seenTargetIds.has(id as string)) {
      return { ok: false, reason: `duplicate targetId "${String(id)}" in proposal targets` };
    }
    seenTargetIds.add(id as string);
  }
  if (typeof p.summaryText !== 'string')
    return { ok: false, reason: 'payload.summaryText must be a string' };
  if (!isNonEmptyString(p.generatedBy))
    return { ok: false, reason: 'payload.generatedBy must be a non-empty string' };
  return {
    ok: true,
    value: {
      ...(p.proposalId !== undefined ? { proposalId: String(p.proposalId) } : {}),
      ...(p.activityId !== undefined ? { activityId: p.activityId as string } : {}),
      proposalKind: p.proposalKind as string,
      sourceRefs: p.sourceRefs as AuthorProposalSourceRef[],
      targets: p.targets as AuthorApplyTarget[],
      summaryText: p.summaryText as string,
      generatedBy: p.generatedBy as string,
    },
  };
};

// ── §4 基线读取辅助（fresh-read 结果比较；I/O 在 lane）──

/**
 * creative field → project 文档键镜像（localProjectRepository FIELD_TO_KEY 的
 * 只读镜像——该映射是 module-private，本模块不复制生产写路径，仅用于 fresh-read
 * 定位；映射漂移由 baseline equality 本身兜底：错键读 undefined → hash 不匹配拒）。
 */
export const CREATIVE_FIELD_DOC_KEY: Readonly<Record<CreativeFieldKey, string>> = {
  creative_brief: 'creative_brief',
  world_setting: 'world_setting',
  outline: 'outline_v2',
  episode_outlines: 'episode_outlines',
  growth_curve: 'growth_curve',
  pacing_curve: 'pacing_curve',
  emotion_curve: 'emotion_curve',
  asset_cards: 'asset_cards',
  relationship_graph: 'relationship_graph',
  promise_registry: 'promise_registry',
  info_release_map: 'info_release_map',
  scene_graph: 'scene_graph',
  arc_registry: 'arc_registry',
  creative_preferences: 'creative_preferences',
};

export interface CreativeFieldBaselineObserved {
  readonly fieldVersion: number;
  readonly valueSha256: string;
  readonly locked: boolean;
}

/**
 * 从 fresh-loaded 文档观察 creative field 基线（field_metadata 缺省 =
 * fieldSyncBridge 同款 {version:0, locked:false} 缺省；值 hash 用 canonicalJson）。
 */
export const observeCreativeFieldBaseline = (
  doc: Record<string, unknown>,
  field: string,
): CreativeFieldBaselineObserved | undefined => {
  const docKey = (CREATIVE_FIELD_DOC_KEY as Record<string, string | undefined>)[field];
  if (docKey === undefined) return undefined;
  const meta = (doc.field_metadata as Record<string, Record<string, unknown>> | undefined)?.[field];
  const value = doc[docKey] ?? null;
  return {
    fieldVersion: typeof meta?.version === 'number' ? meta.version : 0,
    valueSha256: canonicalJsonHash(value as unknown as Json),
    locked: meta?.locked === true,
  };
};

/** 章节 md 相对路径（section[0].content_file；章/节缺失 = undefined）。 */
export const chapterMdPathOf = (
  doc: Record<string, unknown>,
  chapterId: string,
): string | undefined => {
  const chapters = (doc.novel as Record<string, unknown> | undefined)?.chapters;
  if (!Array.isArray(chapters)) return undefined;
  const chapter = chapters.find((ch) => (ch as Record<string, unknown>).id === chapterId) as
    | Record<string, unknown>
    | undefined;
  const sections = chapter?.sections;
  if (!Array.isArray(sections) || sections.length === 0) return undefined;
  const contentFile = (sections[0] as Record<string, unknown>).content_file;
  return typeof contentFile === 'string' ? contentFile : undefined;
};

// ── overview 目标观察（MR-6 R6 bounded exact-baseline；project meta 子集）──

/** project.yaml meta 的 overview 有界子集键（project:sync-meta META_KEY_MAP 同名词表）。 */
export const OVERVIEW_META_KEYS = [
  'name',
  'logline',
  'synopsis',
  'genre',
  'theme',
  'tone',
] as const;

export interface OverviewBaselineObserved {
  readonly metaVersion: number;
  readonly subsetSha256: string;
  /** 当前观测到的非空子集键（披露/诊断用）。 */
  readonly presentKeys: readonly string[];
}

/** 观测 doc.meta 的 overview 子集基线：subsetSha256 = canonicalJsonHash(现值子集)。 */
export const observeOverviewBaseline = (
  doc: Record<string, unknown>,
): OverviewBaselineObserved | undefined => {
  const meta = doc.meta as Record<string, unknown> | undefined;
  if (meta === null || typeof meta !== 'object') return undefined;
  const subset: Record<string, unknown> = {};
  const presentKeys: string[] = [];
  for (const key of OVERVIEW_META_KEYS) {
    const value = meta[key];
    if (value === undefined || value === null) continue;
    subset[key] = value;
    presentKeys.push(key);
  }
  return {
    metaVersion: typeof meta.version === 'number' ? meta.version : 0,
    subsetSha256: canonicalJsonHash(subset as unknown as Json),
    presentKeys,
  };
};

// ── §6 stale 判定（纯比较；行读取在 lane）──

/** `report:v<n>` → n（非匹配 = undefined）。 */
export const reportVersionNumberOf = (reportId: string): number | undefined => {
  const m = /^report:v([1-9][0-9]*)$/.exec(reportId);
  return m === null ? undefined : Number(m[1]);
};

/** `r<counter>-<sha8>` → counter（host 签发词表；非匹配 = undefined）。 */
export const sourceRevisionCounterOf = (revision: string): number | undefined => {
  const m = /^r([1-9][0-9]*)-[0-9a-f]{8}$/.exec(revision);
  return m === null ? undefined : Number(m[1]);
};

export interface StaleSourceFinding {
  readonly ref: string;
  readonly reason: string;
}

/**
 * source ref stale 判定：pinned_inputs 披露的 newer_revision 或 version_refs 中
 * 更高 r-counter 即为「已披露更新」（显式 pinning 不抹披露——报告仍如实披露）。
 */
export const sourceRefStaleFindings = (
  ref: Extract<AuthorProposalSourceRef, { kind: 'source' }>,
  pinnedNewer: string | undefined,
  observedMaxCounter: number | undefined,
): StaleSourceFinding[] => {
  const findings: StaleSourceFinding[] = [];
  const pinnedCounter = sourceRevisionCounterOf(ref.revision);
  if (pinnedNewer !== undefined && pinnedNewer !== ref.revision) {
    findings.push({
      ref: `source:${ref.sourceKey}@${ref.revision}`,
      reason: `newer source revision disclosed: ${pinnedNewer}`,
    });
  } else if (
    pinnedCounter !== undefined &&
    observedMaxCounter !== undefined &&
    observedMaxCounter > pinnedCounter
  ) {
    findings.push({
      ref: `source:${ref.sourceKey}@${ref.revision}`,
      reason: `newer source revision observed: r${observedMaxCounter}`,
    });
  }
  return findings;
};

/** report ref stale 判定：同 activity 存在更高 report 版本即披露。 */
export const reportRefStaleFindings = (
  ref: Extract<AuthorProposalSourceRef, { kind: 'report' }>,
  observedMaxReportVersion: number | undefined,
): StaleSourceFinding[] => {
  const pinned = reportVersionNumberOf(ref.reportVersionRef);
  if (
    ref.reportId === ref.reportVersionRef &&
    pinned !== undefined &&
    observedMaxReportVersion !== undefined &&
    observedMaxReportVersion > pinned
  ) {
    return [
      {
        ref: `report:${ref.activityId}:${ref.reportId}`,
        reason: `newer report version observed: report:v${observedMaxReportVersion}`,
      },
    ];
  }
  return [];
};

// ── §2.4 聚合 outcome 投影 ──

/** 聚合结果（显式 union——Omit<union> 会坍缩成公共键单形态，丢 reason 判别）。 */
export type AggregateApplyStatus =
  | { readonly status: 'applied' }
  | { readonly status: 'partially_applied' }
  | { readonly status: 'reconciliation-waiting'; readonly reason: string }
  | { readonly status: 'rejected'; readonly reason: string };

/**
 * 聚合规则（冻结）：全部 applied → applied；≥1 applied 且 ≥1 非终态/冲突 →
 * partially_applied；无 applied 且 ≥1 waiting → reconciliation-waiting；
 * 全部 pre-effect 拒 → rejected。
 */
export const aggregateApplyStatus = (
  outcomes: readonly AuthorApplyTargetOutcome[],
): AggregateApplyStatus => {
  if (outcomes.length === 0) return { status: 'rejected', reason: 'no-selected-targets' };
  const applied = outcomes.filter((o) => o.status === 'applied').length;
  const waiting = outcomes.filter((o) => o.status === 'reconciliation-waiting').length;
  if (applied === outcomes.length) return { status: 'applied' };
  if (applied > 0) return { status: 'partially_applied' };
  if (waiting > 0) {
    return {
      status: 'reconciliation-waiting',
      reason: 'target-reconciliation-waiting',
    };
  }
  return { status: 'rejected', reason: 'baseline-conflict' };
};
