import YAML from 'yaml';
import type {
  BranchDomainChangeSummary,
  BranchFileDiffSummary,
  BranchMergeResolutionEntry,
  BranchMergeSelection,
  StructuredMergeConflict,
  StructuredMergeConflictMinimalWindow,
  StructuredMergeConflictReason,
} from '@closure/shared-contracts';
import {
  mergeLockedSettingsMarkdown,
  mergeTextClusterWithCharWindow,
  tryMergeLongStringFieldWithCharWindow,
} from './branchTextMergeAdapter';
import {
  CANON_LAYOUT_VERSION,
  CANON_SHARD_FILES,
  CANON_SHARD_NAMES,
  assembleLogicalProjectFromFileMap,
  getCanonShardNameForPath,
  hasShardedProjectFileMap,
  isCanonShardFilePath,
  serializeYamlObjectDeterministic,
  splitProjectDocumentIntoShards,
  type CanonShardName,
} from '@closure/storage-engine/sync/projectCanonShards';

export { isCanonShardFilePath as isCanonShardPath };

// ── Pure Utilities ──

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const cloneDeep = <T>(value: T): T => (value === undefined ? value : structuredClone(value));

export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a == null || b == null || typeof a !== typeof b) return false;
  if (Array.isArray(a))
    return Array.isArray(b) && a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a).filter((k) => a[k] !== undefined);
    const kb = Object.keys(b).filter((k) => b[k] !== undefined);
    return (
      ka.length === kb.length &&
      ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]))
    );
  }
  return false;
}

function summarizeValue(value: unknown, maxLen = 120): string {
  if (value === undefined) return '(absent)';
  if (value === null) return 'null';
  if (typeof value === 'string') {
    const compact = value.replace(/\s+/g, ' ').trim();
    return compact.length <= maxLen ? compact : `${compact.slice(0, maxLen - 1)}…`;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `[${value.length} items]`;
  if (!isPlainObject(value)) return String(value).slice(0, maxLen);
  const label = [value.title, value.name, value.id]
    .find((v): v is string => typeof v === 'string' && v.trim().length > 0)
    ?.trim();
  const json = JSON.stringify(value);
  const raw = label ? `${label} (${json.length}B)` : json;
  return raw.length <= maxLen ? raw : `${raw.slice(0, maxLen - 1)}…`;
}

export function buildMergeConflictId(
  filePath: string,
  domain: string,
  entityId?: string,
  fieldPath?: string,
): string {
  return ['conflict', filePath, domain, entityId, fieldPath].filter(Boolean).join('::');
}

const SHARD_DEFAULT_DOMAIN: Readonly<Record<CanonShardName, string>> = {
  outline: 'outline',
  scenes: 'scene_graph',
  cards: 'asset_cards',
  promises: 'promise_registry',
};

export function inferFileDomain(filePath: string): string {
  const norm = filePath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (norm === 'project.yaml') return 'project';
  const shard = getCanonShardNameForPath(norm);
  if (shard) return SHARD_DEFAULT_DOMAIN[shard];
  if (norm.startsWith('canon/')) return 'project';
  if (norm === 'maps/atlas.json' || norm.startsWith('maps/')) return 'atlas';
  if (norm.startsWith('chapters/')) return 'chapters';
  if (norm === 'settings/writing-rules.json') return 'writing_rules';
  if (norm.startsWith('settings/')) return 'settings';
  if (norm.startsWith('research/')) return 'research';
  if (norm === 'story-memory.yaml') return 'story_memory';
  return norm.split('/')[0] || 'other';
}

function isDomainSelected(
  domain: string,
  selection?: BranchMergeSelection,
  opts?: { isProjectYamlSubdomain?: boolean },
): boolean {
  if (!selection) return true;
  const aliases = DOMAIN_LOCK_ALIASES[domain] ?? [domain];
  if (selection.excludeDomains?.length) {
    if (opts?.isProjectYamlSubdomain && selection.excludeDomains.includes('project')) return false;
    if (aliases.some((a) => selection.excludeDomains!.includes(a))) return false;
  }
  if (selection.includeDomains?.length) {
    if (opts?.isProjectYamlSubdomain && selection.includeDomains.includes('project')) return true;
    return aliases.some((a) => selection.includeDomains!.includes(a));
  }
  return true;
}

const buildResolutionMap = (selection?: BranchMergeSelection) =>
  new Map((selection?.resolutions ?? []).map((e) => [e.conflictId, e]));

// ── Structured 3-Way Engine (Project YAML & Atlas JSON) ──

const DOMAIN_LOCK_ALIASES: Record<string, readonly string[]> = {
  outline: ['outline', 'outline_v2'],
  outline_v2: ['outline_v2', 'outline'],
  arc_ledger: ['arc_ledger', 'arc_registry'],
  arc_registry: ['arc_registry', 'arc_ledger'],
};

const ENTITY_ID_KEYS = [
  'id',
  'objectId',
  'connectionId',
  'domainId',
  'frameId',
  'floorId',
  'mapId',
  'layerId',
  'featureId',
  'bindingId',
  'assetId',
  'characterId',
  'refId',
] as const;

const KNOWN_ID_ARRAY_PATHS = new Set([
  'asset_cards',
  'episode_outlines',
  'promise_registry',
  'promise_registry.promises',
  'promise_registry.beats',
  'promise_registry.arrangements',
  'promise_registry.occurrences',
  'info_release_map.entries',
  'story_decisions',
  'arc_ledger',
  'arc_registry',
  'arc_registry.beats',
  'growth_curve',
  'scene_graph.nodes',
  'scene_graph.edges',
  'scene_graph.lines',
  'outline_v2.phases',
  'outline_v2.story_units',
  'outline.phases',
  'outline.story_units',
  'relationship_graph.nodes',
  'relationship_graph.edges',
  'novel.chapters',
  'emotion_curve.points',
  'pacing_curve.points',
  'creative_brief.commitment_revisions',
]);

function extractEntityId(item: unknown, pathKey: string): string | null {
  if (!isPlainObject(item)) return null;
  for (const key of ENTITY_ID_KEYS) {
    const v = item[key];
    if (typeof v === 'string' && v.trim().length > 0) return v.trim();
  }
  if (pathKey.endsWith('.edges') && typeof item.from === 'string' && typeof item.to === 'string')
    return `${item.from}->${item.to}`;
  if (pathKey.endsWith('.major_turning_points') && typeof item.label === 'string')
    return item.label.trim() || null;
  return null;
}

function isIdKeyedArray(
  pathKey: string,
  baseArr: unknown,
  mainArr: unknown,
  branchArr: unknown,
): boolean {
  const arrays = [baseArr, mainArr, branchArr].filter(Array.isArray) as unknown[][];
  if (arrays.length === 0) return false;
  const nonEmpty = arrays.filter((a) => a.length > 0);
  if (nonEmpty.length === 0) return KNOWN_ID_ARRAY_PATHS.has(pathKey);
  if (KNOWN_ID_ARRAY_PATHS.has(pathKey))
    return nonEmpty.every((arr) => arr.every((item) => extractEntityId(item, pathKey) !== null));
  return nonEmpty.every((arr) =>
    arr.every((it) => isPlainObject(it) && typeof it.id === 'string' && it.id.trim().length > 0),
  );
}

function isLockedInFieldMetadata(
  meta: Record<string, unknown> | undefined,
  domain: string,
  entityId?: string,
  fieldPath?: string,
): boolean {
  if (!meta) return false;
  const isLocked = (k: string) => isPlainObject(meta[k]) && meta[k].locked === true;
  const aliases = DOMAIN_LOCK_ALIASES[domain] ?? [domain];
  if (aliases.some(isLocked) || (entityId && aliases.some((a) => isLocked(`${a}.${entityId}`))))
    return true;
  if (!fieldPath) return false;
  if (isLocked(fieldPath)) return true;
  const segs = fieldPath.split('.').filter(Boolean);
  for (const alias of aliases) {
    let [acc, eAcc] = [alias, entityId ? `${alias}.${entityId}` : ''];
    for (const seg of segs) {
      acc = `${acc}.${seg}`;
      if (isLocked(acc)) return true;
      if (eAcc) {
        eAcc = `${eAcc}.${seg}`;
        if (isLocked(eAcc)) return true;
      }
    }
  }
  return false;
}

function isEntityLockedInMain(entity: unknown): boolean {
  if (!isPlainObject(entity)) return false;
  return (
    entity.locked === true ||
    entity.lockedByAuthor === true ||
    entity.lockLevel === 'full_card' ||
    entity.lockLevel === 'core_identity' ||
    (Array.isArray(entity.locks) && entity.locks.length > 0)
  );
}

interface DomainStat {
  added: number;
  modified: number;
  deleted: number;
  entityIds: Set<string>;
}
interface MergeContext {
  readonly filePath: string;
  readonly mainFieldMetadata?: Record<string, unknown>;
  readonly resolutions: Map<string, BranchMergeResolutionEntry>;
  readonly allowLockedOverride: boolean;
  readonly conflicts: StructuredMergeConflict[];
  readonly resolvedConflicts: StructuredMergeConflict[];
  readonly domainStats: Map<string, DomainStat>;
}

function recordStat(
  ctx: MergeContext,
  domain: string,
  kind: 'added' | 'modified' | 'deleted',
  entityId?: string,
): void {
  let stat = ctx.domainStats.get(domain);
  if (!stat)
    ctx.domainStats.set(
      domain,
      (stat = { added: 0, modified: 0, deleted: 0, entityIds: new Set() }),
    );
  stat[kind] += 1;
  if (entityId) stat.entityIds.add(entityId);
}

const toDomainChanges = (stats: Map<string, DomainStat>): BranchDomainChangeSummary[] =>
  [...stats.entries()].map(([domain, s]) => ({
    domain,
    added: s.added,
    modified: s.modified,
    deleted: s.deleted,
    ...(s.entityIds.size > 0 ? { entityIds: [...s.entityIds] } : {}),
  }));

function resolveConflictValue(
  ctx: MergeContext,
  p: {
    domain: string;
    entityId?: string;
    fieldPath?: string;
    reason: StructuredMergeConflictReason;
    baseVal: unknown;
    mainVal: unknown;
    branchVal: unknown;
    locked?: boolean;
    minimalWindow?: StructuredMergeConflictMinimalWindow;
    resolvedCustomValue?: unknown;
  },
): { value: unknown; tookBranchOrCustom: boolean } {
  const id = buildMergeConflictId(ctx.filePath, p.domain, p.entityId, p.fieldPath);
  const conflict: StructuredMergeConflict = {
    id,
    filePath: ctx.filePath,
    domain: p.domain,
    ...(p.entityId ? { entityId: p.entityId } : {}),
    ...(p.fieldPath ? { fieldPath: p.fieldPath } : {}),
    reason: p.reason,
    baseSummary: summarizeValue(p.baseVal),
    mainSummary: summarizeValue(p.mainVal),
    branchSummary: summarizeValue(p.branchVal),
    recommendedResolution: 'keep_main',
    ...(p.locked ? { locked: true } : {}),
    ...(p.minimalWindow ? { minimalWindow: p.minimalWindow } : {}),
  };
  const resolution = ctx.resolutions.get(id);
  if (!resolution) {
    ctx.conflicts.push(conflict);
    return { value: cloneDeep(p.mainVal), tookBranchOrCustom: false };
  }
  ctx.resolvedConflicts.push(conflict);
  if (resolution.action === 'keep_main')
    return { value: cloneDeep(p.mainVal), tookBranchOrCustom: false };
  const val =
    resolution.action === 'take_branch'
      ? cloneDeep(p.branchVal)
      : p.resolvedCustomValue !== undefined
        ? p.resolvedCustomValue
        : cloneDeep(resolution.customValue);
  return { value: val, tookBranchOrCustom: true };
}

function mergeNodeThreeWay(
  ctx: MergeContext,
  domain: string,
  pathKey: string,
  baseVal: unknown,
  mainVal: unknown,
  branchVal: unknown,
  entityId?: string,
  fieldPath?: string,
  inheritedLocked = false,
): unknown {
  if (deepEqual(baseVal, branchVal) || deepEqual(mainVal, branchVal)) return cloneDeep(mainVal);
  const locked =
    inheritedLocked ||
    isLockedInFieldMetadata(ctx.mainFieldMetadata, domain, entityId, fieldPath) ||
    isEntityLockedInMain(mainVal);
  const mainChanged = !deepEqual(baseVal, mainVal);
  // Always descend into ID-keyed arrays & plain objects BEFORE `!mainChanged` fast-forward so nested locks are NEVER bypassed.
  if (isIdKeyedArray(pathKey, baseVal, mainVal, branchVal))
    return mergeIdArrayThreeWay(ctx, domain, pathKey, baseVal, mainVal, branchVal, locked);
  if (
    isPlainObject(mainVal) &&
    isPlainObject(branchVal) &&
    (baseVal === undefined || isPlainObject(baseVal))
  ) {
    return mergeObjectThreeWay(
      ctx,
      domain,
      pathKey,
      baseVal,
      mainVal,
      branchVal,
      entityId,
      fieldPath,
      locked,
    );
  }
  if (locked && !ctx.allowLockedOverride) {
    const res = resolveConflictValue(ctx, {
      domain,
      entityId,
      fieldPath,
      reason: 'locked_field_protected',
      baseVal,
      mainVal,
      branchVal,
      locked: true,
    });
    if (res.tookBranchOrCustom)
      recordStat(
        ctx,
        domain,
        mainVal === undefined ? 'added' : res.value === undefined ? 'deleted' : 'modified',
        entityId,
      );
    return res.value;
  }
  if (!mainChanged) {
    recordStat(
      ctx,
      domain,
      baseVal === undefined ? 'added' : branchVal === undefined ? 'deleted' : 'modified',
      entityId,
    );
    return cloneDeep(branchVal);
  }
  if (
    Array.isArray(mainVal) &&
    Array.isArray(branchVal) &&
    (baseVal === undefined || Array.isArray(baseVal)) &&
    [...(baseVal ?? []), ...mainVal, ...branchVal].every((v) => typeof v === 'string')
  ) {
    const [bSet, mSet, brSet] = [
      new Set(baseVal as string[] | undefined),
      new Set(mainVal as string[]),
      new Set(branchVal as string[]),
    ];
    const added = (branchVal as string[]).filter((item) => !bSet.has(item) && !mSet.has(item));
    const filtered = [...(mainVal as string[]), ...added].filter(
      (item) => !(bSet.has(item) && !brSet.has(item)),
    );
    if (added.length > 0 || filtered.length !== mainVal.length)
      recordStat(ctx, domain, 'modified', entityId);
    return filtered;
  }
  const reason: StructuredMergeConflictReason =
    mainVal === undefined || branchVal === undefined ? 'deleted_vs_modified' : 'both_modified';
  const sm =
    reason === 'both_modified' && !locked
      ? tryMergeLongStringFieldWithCharWindow(
          baseVal,
          mainVal,
          branchVal,
          ctx.resolutions.get(buildMergeConflictId(ctx.filePath, domain, entityId, fieldPath)),
        )
      : { kind: 'not_applicable' as const };
  if (sm.kind === 'auto_merged') {
    if (sm.changed) recordStat(ctx, domain, 'modified', entityId);
    return sm.value;
  }
  const res = resolveConflictValue(ctx, {
    domain,
    entityId,
    fieldPath,
    reason,
    baseVal,
    mainVal,
    branchVal,
    locked: locked || undefined,
    ...(sm.kind === 'conflict'
      ? { minimalWindow: sm.minimalWindow, resolvedCustomValue: sm.resolvedCustomValue }
      : {}),
  });
  if (res.tookBranchOrCustom)
    recordStat(ctx, domain, res.value === undefined ? 'deleted' : 'modified', entityId);
  return res.value;
}

function mergeObjectThreeWay(
  ctx: MergeContext,
  domain: string,
  pathKey: string,
  baseObj: Record<string, unknown> | undefined,
  mainObj: Record<string, unknown> | undefined,
  branchObj: Record<string, unknown> | undefined,
  entityId?: string,
  parentFieldPath?: string,
  inheritedLocked = false,
): Record<string, unknown> {
  const [b, m, br] = [baseObj ?? {}, mainObj ?? {}, branchObj ?? {}];
  const ltLocked = isPlainObject(m.literaryTime) && m.literaryTime.lockedByAuthor === true;
  const out: Record<string, unknown> = {};
  for (const key of new Set([...Object.keys(m), ...Object.keys(br), ...Object.keys(b)])) {
    if (
      (domain === 'relationship_graph' || domain === 'atlas') &&
      (key === 'version' || key === 'updatedBy')
    ) {
      if (key === 'version')
        out.version =
          Math.max(
            typeof m.version === 'number' ? m.version : 0,
            typeof br.version === 'number' ? br.version : 0,
          ) + (!deepEqual(b, br) ? 1 : 0);
      else if (m[key] !== undefined || br[key] !== undefined)
        out[key] = cloneDeep(m[key] ?? br[key]);
      continue;
    }
    const val = mergeNodeThreeWay(
      ctx,
      domain,
      pathKey ? `${pathKey}.${key}` : key,
      b[key],
      m[key],
      br[key],
      entityId,
      parentFieldPath ? `${parentFieldPath}.${key}` : key,
      inheritedLocked ||
        (ltLocked && (key === 'storyTime' || key === 'storyTimeLabel' || key === 'timePlanRef')),
    );
    if (val !== undefined) out[key] = val;
  }
  return out;
}

function mergeIdArrayThreeWay(
  ctx: MergeContext,
  domain: string,
  pathKey: string,
  baseVal: unknown,
  mainVal: unknown,
  branchVal: unknown,
  inheritedLocked = false,
): unknown[] {
  const toMap = (arr: unknown, ordered?: string[]) => {
    const map = new Map<string, unknown>();
    if (!Array.isArray(arr)) return map;
    for (const item of arr) {
      const id = extractEntityId(item, pathKey);
      if (id) {
        map.set(id, item);
        if (ordered && !ordered.includes(id)) ordered.push(id);
      }
    }
    return map;
  };
  const orderedIds: string[] = [];
  const [baseMap, mainMap, branchMap] = [
    toMap(baseVal),
    toMap(mainVal, orderedIds),
    toMap(branchVal, orderedIds),
  ];
  const out: unknown[] = [];
  for (const id of orderedIds) {
    const mItem = mainMap.get(id);
    const merged = mergeNodeThreeWay(
      ctx,
      domain,
      pathKey,
      baseMap.get(id),
      mItem,
      branchMap.get(id),
      id,
      undefined,
      inheritedLocked || isEntityLockedInMain(mItem),
    );
    if (merged !== undefined) out.push(merged);
  }
  return out;
}

// ── Public API 1: mergeProjectYamlThreeWay ──

export interface ProjectYamlThreeWayInput {
  baseYaml: string;
  mainYaml: string;
  branchYaml: string;
  selection?: BranchMergeSelection;
}
export interface ProjectYamlThreeWayResult {
  mergedYaml: string;
  mergedDoc: Record<string, unknown>;
  conflicts: StructuredMergeConflict[];
  resolvedConflicts: StructuredMergeConflict[];
  domainChanges: BranchDomainChangeSummary[];
  changed: boolean;
}

function parseYamlRecord(raw: string): Record<string, unknown> {
  const parsed: unknown = raw?.trim() ? YAML.parse(raw) : {};
  return isPlainObject(parsed) ? parsed : {};
}

export function mergeProjectYamlThreeWay(
  input: ProjectYamlThreeWayInput,
): ProjectYamlThreeWayResult {
  const baseDoc = parseYamlRecord(input.baseYaml);
  const mainDoc = parseYamlRecord(input.mainYaml);
  const branchDoc = parseYamlRecord(input.branchYaml);
  if (input.selection?.excludeDomains?.includes('project')) {
    return {
      mergedYaml: input.mainYaml,
      mergedDoc: mainDoc,
      conflicts: [],
      resolvedConflicts: [],
      domainChanges: [],
      changed: false,
    };
  }
  const mainFieldMeta = isPlainObject(mainDoc.field_metadata)
    ? (mainDoc.field_metadata as Record<string, unknown>)
    : undefined;
  const ctx: MergeContext = {
    filePath: 'project.yaml',
    mainFieldMetadata: mainFieldMeta,
    resolutions: buildResolutionMap(input.selection),
    allowLockedOverride: input.selection?.allowLockedOverride === true,
    conflicts: [],
    resolvedConflicts: [],
    domainStats: new Map(),
  };

  const topLevelKeyOrder = [
    ...new Set([...Object.keys(mainDoc), ...Object.keys(branchDoc), ...Object.keys(baseDoc)]),
  ];
  const mergedTopLevelValues = new Map<string, unknown>();
  for (const key of topLevelKeyOrder) {
    if (key === 'meta' || key === 'field_metadata') continue;
    if (key === 'canon_layout_version') {
      const v = Math.max(Number(mainDoc[key] ?? 0), Number(branchDoc[key] ?? 0));
      if (v > 0) mergedTopLevelValues.set(key, v);
      continue;
    }
    if (key === 'canon_shards') {
      const [bS, mS, brS] = [baseDoc[key], mainDoc[key], branchDoc[key]].map((x) =>
        isPlainObject(x) ? x : {},
      );
      const mergedShards: Record<string, unknown> = {};
      for (const sn of new Set([...Object.keys(mS), ...Object.keys(brS), ...Object.keys(bS)])) {
        const val = deepEqual(bS[sn], mS[sn]) ? (brS[sn] ?? mS[sn]) : mS[sn];
        if (val !== undefined) mergedShards[sn] = val;
      }
      if (Object.keys(mergedShards).length > 0) mergedTopLevelValues.set(key, mergedShards);
      continue;
    }
    if (!isDomainSelected(key, input.selection, { isProjectYamlSubdomain: true })) {
      if (mainDoc[key] !== undefined) mergedTopLevelValues.set(key, cloneDeep(mainDoc[key]));
      continue;
    }
    const mergedVal = mergeNodeThreeWay(ctx, key, key, baseDoc[key], mainDoc[key], branchDoc[key]);
    if (mergedVal !== undefined) mergedTopLevelValues.set(key, mergedVal);
  }

  const nowIso = new Date().toISOString();
  const baseMeta = isPlainObject(baseDoc.meta) ? baseDoc.meta : {};
  const mainMeta = isPlainObject(mainDoc.meta) ? mainDoc.meta : {};
  const branchMeta = isPlainObject(branchDoc.meta) ? branchDoc.meta : {};
  const metaKeyOrder = [
    ...new Set([
      ...Object.keys(mainMeta),
      ...Object.keys(branchMeta),
      ...Object.keys(baseMeta),
      'version',
      'updated_at',
    ]),
  ];
  const mergedMetaNonVersion: Record<string, unknown> = {};
  for (const mk of metaKeyOrder) {
    if (mk === 'version' || mk === 'updated_at') continue;
    const mv = isDomainSelected('meta', input.selection, { isProjectYamlSubdomain: true })
      ? mergeNodeThreeWay(
          ctx,
          'meta',
          `meta.${mk}`,
          baseMeta[mk],
          mainMeta[mk],
          branchMeta[mk],
          undefined,
          mk,
        )
      : cloneDeep(mainMeta[mk]);
    if (mv !== undefined) mergedMetaNonVersion[mk] = mv;
  }

  const mergedNonMetaDoc = Object.fromEntries(mergedTopLevelValues);
  const changedFromMain =
    !deepEqual(
      { ...mainDoc, meta: undefined, field_metadata: undefined },
      { ...mergedNonMetaDoc, meta: undefined, field_metadata: undefined },
    ) ||
    !deepEqual(
      { ...mainMeta, version: undefined, updated_at: undefined },
      { ...mergedMetaNonVersion, version: undefined, updated_at: undefined },
    );
  const mainVer =
    typeof mainMeta.version === 'number' && Number.isFinite(mainMeta.version)
      ? mainMeta.version
      : 0;
  const branchVer =
    typeof branchMeta.version === 'number' && Number.isFinite(branchMeta.version)
      ? branchMeta.version
      : 0;
  const hasVersion =
    mainMeta.version !== undefined || branchMeta.version !== undefined || changedFromMain;
  const nextVersion = changedFromMain ? Math.max(mainVer, branchVer) + 1 : mainVer;
  const nextUpdatedAt = changedFromMain ? nowIso : mainMeta.updated_at;

  const mergedMeta: Record<string, unknown> = {};
  for (const mk of metaKeyOrder) {
    if (mk === 'version') {
      if (hasVersion) mergedMeta.version = nextVersion;
    } else if (mk === 'updated_at') {
      if (nextUpdatedAt !== undefined) mergedMeta.updated_at = nextUpdatedAt;
    } else if (mergedMetaNonVersion[mk] !== undefined) {
      mergedMeta[mk] = mergedMetaNonVersion[mk];
    }
  }

  const branchFieldMeta = isPlainObject(branchDoc.field_metadata)
    ? (branchDoc.field_metadata as Record<string, unknown>)
    : undefined;
  let mergedFieldMeta: Record<string, unknown> | undefined;
  if (mainFieldMeta || branchFieldMeta) {
    mergedFieldMeta = {};
    for (const fk of new Set([
      ...Object.keys(mainFieldMeta ?? {}),
      ...Object.keys(branchFieldMeta ?? {}),
    ])) {
      const mE = isPlainObject(mainFieldMeta?.[fk])
        ? (mainFieldMeta![fk] as Record<string, unknown>)
        : undefined;
      const bE = isPlainObject(branchFieldMeta?.[fk])
        ? (branchFieldMeta![fk] as Record<string, unknown>)
        : undefined;
      const entry = mE ? cloneDeep(mE) : bE ? cloneDeep(bE) : {};
      const mV = typeof mE?.version === 'number' ? mE.version : 0;
      const bV = typeof bE?.version === 'number' ? bE.version : 0;
      if (ctx.domainStats.has(fk) || (fk === 'outline' && ctx.domainStats.has('outline_v2'))) {
        entry.version = Math.max(mV, bV) + 1;
        entry.lastSyncedAt = nowIso;
      } else if (mE?.version !== undefined) entry.version = mV;
      if (mE?.locked === true) entry.locked = true;
      mergedFieldMeta[fk] = entry;
    }
  }

  // Preserve original top-level key order from `mainDoc` (keeping `meta` & `field_metadata` in place)
  // so unchanged `meta.content_rating` lines never churn in `previewUnifiedDiff`.
  const mergedDoc: Record<string, unknown> = {};
  for (const key of new Set([...topLevelKeyOrder, 'meta', 'field_metadata'])) {
    if (key === 'meta') {
      if (Object.keys(mergedMeta).length > 0) mergedDoc.meta = mergedMeta;
    } else if (key === 'field_metadata') {
      if (mergedFieldMeta !== undefined) mergedDoc.field_metadata = mergedFieldMeta;
    } else if (mergedTopLevelValues.has(key)) {
      mergedDoc[key] = mergedTopLevelValues.get(key);
    }
  }

  return {
    mergedYaml:
      changedFromMain || !input.mainYaml.trim() ? YAML.stringify(mergedDoc) : input.mainYaml,
    mergedDoc,
    conflicts: ctx.conflicts,
    resolvedConflicts: ctx.resolvedConflicts,
    domainChanges: toDomainChanges(ctx.domainStats),
    changed: changedFromMain,
  };
}

// ── Public API 1B: Sharded Canon YAML 3-Way Merge (Option A+) ──

export interface CanonShardThreeWayInput {
  filePath: string;
  baseYaml: string;
  mainYaml: string;
  branchYaml: string;
  mainFieldMetadata?: Record<string, unknown>;
  selection?: BranchMergeSelection;
}
export interface ShardedProjectThreeWayInput {
  baseFiles: Readonly<Record<string, string | undefined>>;
  mainFiles: Readonly<Record<string, string | undefined>>;
  branchFiles: Readonly<Record<string, string | undefined>>;
  selection?: BranchMergeSelection;
}
export interface ShardedProjectThreeWayResult {
  layout: 'sharded' | 'monolithic';
  files: Record<string, string>;
  changedFiles: string[];
  conflicts: StructuredMergeConflict[];
  resolvedConflicts: StructuredMergeConflict[];
  domainChanges: BranchDomainChangeSummary[];
  changed: boolean;
}

export function mergeCanonShardYamlThreeWay(
  input: CanonShardThreeWayInput,
): ProjectYamlThreeWayResult {
  const normPath = input.filePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const [baseDoc, mainDoc, branchDoc] = [
    parseYamlRecord(input.baseYaml),
    parseYamlRecord(input.mainYaml),
    parseYamlRecord(input.branchYaml),
  ];
  if (input.selection?.excludeDomains?.includes('project')) {
    return {
      mergedYaml: input.mainYaml,
      mergedDoc: mainDoc,
      conflicts: [],
      resolvedConflicts: [],
      domainChanges: [],
      changed: false,
    };
  }
  const ctx: MergeContext = {
    filePath: normPath,
    mainFieldMetadata: input.mainFieldMetadata,
    resolutions: buildResolutionMap(input.selection),
    allowLockedOverride: input.selection?.allowLockedOverride === true,
    conflicts: [],
    resolvedConflicts: [],
    domainStats: new Map(),
  };
  const mergedDoc: Record<string, unknown> = {};
  for (const key of new Set([
    ...Object.keys(mainDoc),
    ...Object.keys(branchDoc),
    ...Object.keys(baseDoc),
  ])) {
    if (!isDomainSelected(key, input.selection, { isProjectYamlSubdomain: true })) {
      if (mainDoc[key] !== undefined) mergedDoc[key] = cloneDeep(mainDoc[key]);
      continue;
    }
    const mergedVal = mergeNodeThreeWay(ctx, key, key, baseDoc[key], mainDoc[key], branchDoc[key]);
    if (mergedVal !== undefined) mergedDoc[key] = mergedVal;
  }
  const changed = !deepEqual(mainDoc, mergedDoc);
  const mergedYaml =
    changed || !input.mainYaml.trim()
      ? serializeYamlObjectDeterministic(mergedDoc).yaml
      : input.mainYaml;
  return {
    mergedYaml,
    mergedDoc,
    conflicts: ctx.conflicts,
    resolvedConflicts: ctx.resolvedConflicts,
    domainChanges: toDomainChanges(ctx.domainStats),
    changed,
  };
}

export function mergeShardedProjectThreeWay(
  input: ShardedProjectThreeWayInput,
): ShardedProjectThreeWayResult {
  const [baseRoot, mainRoot, branchRoot] = [
    input.baseFiles['project.yaml'],
    input.mainFiles['project.yaml'],
    input.branchFiles['project.yaml'],
  ].map((y) => parseYamlRecord(y ?? ''));
  const [baseS, mainS, branchS] = [
    hasShardedProjectFileMap(input.baseFiles, baseRoot),
    hasShardedProjectFileMap(input.mainFiles, mainRoot),
    hasShardedProjectFileMap(input.branchFiles, branchRoot),
  ];
  if (!mainS && !branchS) {
    const mono = mergeProjectYamlThreeWay({
      baseYaml: input.baseFiles['project.yaml'] ?? '',
      mainYaml: input.mainFiles['project.yaml'] ?? '',
      branchYaml: input.branchFiles['project.yaml'] ?? '',
      selection: input.selection,
    });
    return {
      layout: 'monolithic',
      files: { 'project.yaml': mono.mergedYaml },
      changedFiles: mono.changed ? ['project.yaml'] : [],
      conflicts: mono.conflicts,
      resolvedConflicts: mono.resolvedConflicts,
      domainChanges: mono.domainChanges,
      changed: mono.changed,
    };
  }
  if (!baseS || !mainS || !branchS) {
    const unified = mergeProjectYamlThreeWay({
      baseYaml: YAML.stringify(assembleLogicalProjectFromFileMap(input.baseFiles)),
      mainYaml: YAML.stringify(assembleLogicalProjectFromFileMap(input.mainFiles)),
      branchYaml: YAML.stringify(assembleLogicalProjectFromFileMap(input.branchFiles)),
      selection: input.selection,
    });
    const split = splitProjectDocumentIntoShards(unified.mergedDoc);
    const files: Record<string, string> = { 'project.yaml': split.rootYaml };
    const changedFiles: string[] =
      input.mainFiles['project.yaml'] !== split.rootYaml ? ['project.yaml'] : [];
    for (const n of CANON_SHARD_NAMES) {
      const fp = CANON_SHARD_FILES[n];
      files[fp] = split.shards[n].yaml;
      if (input.mainFiles[fp] !== split.shards[n].yaml) changedFiles.push(fp);
    }
    return {
      layout: 'sharded',
      files,
      changedFiles,
      conflicts: unified.conflicts,
      resolvedConflicts: unified.resolvedConflicts,
      domainChanges: unified.domainChanges,
      changed: unified.changed || changedFiles.length > 0,
    };
  }
  const mainFieldMeta = isPlainObject(mainRoot.field_metadata)
    ? (mainRoot.field_metadata as Record<string, unknown>)
    : undefined;
  const conflicts: StructuredMergeConflict[] = [],
    resolvedConflicts: StructuredMergeConflict[] = [],
    domainChanges: BranchDomainChangeSummary[] = [],
    changedFiles: string[] = [];
  const files: Record<string, string> = {},
    recomputedShas: Record<string, string> = {};
  for (const n of CANON_SHARD_NAMES) {
    const fp = CANON_SHARD_FILES[n];
    const r = mergeCanonShardYamlThreeWay({
      filePath: fp,
      baseYaml: input.baseFiles[fp] ?? '',
      mainYaml: input.mainFiles[fp] ?? '',
      branchYaml: input.branchFiles[fp] ?? '',
      mainFieldMetadata: mainFieldMeta,
      selection: input.selection,
    });
    conflicts.push(...r.conflicts);
    resolvedConflicts.push(...r.resolvedConflicts);
    domainChanges.push(...r.domainChanges);
    files[fp] = r.mergedYaml;
    recomputedShas[n] = serializeYamlObjectDeterministic(r.mergedDoc).sha256;
    if (r.changed) changedFiles.push(fp);
  }
  const rootRes = mergeProjectYamlThreeWay({
    baseYaml: input.baseFiles['project.yaml'] ?? '',
    mainYaml: input.mainFiles['project.yaml'] ?? '',
    branchYaml: input.branchFiles['project.yaml'] ?? '',
    selection: input.selection,
  });
  conflicts.push(...rootRes.conflicts);
  resolvedConflicts.push(...rootRes.resolvedConflicts);
  domainChanges.push(...rootRes.domainChanges);
  const anyShardChanged = changedFiles.length > 0;
  const finalRoot: Record<string, unknown> = {
    ...rootRes.mergedDoc,
    canon_layout_version: CANON_LAYOUT_VERSION,
    canon_shards: recomputedShas,
  };
  if (anyShardChanged && !rootRes.changed && isPlainObject(finalRoot.meta)) {
    const m = { ...(finalRoot.meta as Record<string, unknown>) };
    const mainVer = typeof m.version === 'number' && Number.isFinite(m.version) ? m.version : 0;
    const brVer =
      isPlainObject(branchRoot.meta) && typeof branchRoot.meta.version === 'number'
        ? branchRoot.meta.version
        : 0;
    m.version = Math.max(mainVer, brVer) + 1;
    m.updated_at = new Date().toISOString();
    finalRoot.meta = m;
  }
  const rootChanged = rootRes.changed || anyShardChanged;
  files['project.yaml'] = rootChanged
    ? YAML.stringify(finalRoot)
    : (input.mainFiles['project.yaml'] ?? YAML.stringify(finalRoot));
  if (rootChanged) changedFiles.unshift('project.yaml');
  return {
    layout: 'sharded',
    files,
    changedFiles,
    conflicts,
    resolvedConflicts,
    domainChanges,
    changed: rootChanged,
  };
}

// ── Public API 2: mergeAtlasJsonThreeWay ──

export interface AtlasJsonThreeWayInput {
  baseJson: string;
  mainJson: string;
  branchJson: string;
  selection?: BranchMergeSelection;
}
export interface AtlasJsonThreeWayResult {
  mergedJson: string;
  mergedDoc: Record<string, unknown>;
  conflicts: StructuredMergeConflict[];
  resolvedConflicts: StructuredMergeConflict[];
  domainChanges: BranchDomainChangeSummary[];
  changed: boolean;
}

const ATLAS_RECORD_COLLECTIONS = new Set([
  'domains',
  'frames',
  'floors',
  'objects',
  'connections',
  'maps',
  'layers',
  'features',
  'bindings',
  'assets',
]);
const ATLAS_ARRAY_COLLECTIONS = new Set([
  'nodes',
  'locations',
  'edges',
  'routes',
  'regions',
  'layers',
]);

function parseJsonRecord(raw: string): Record<string, unknown> {
  const parsed: unknown = raw?.trim() ? JSON.parse(raw) : {};
  return isPlainObject(parsed) ? parsed : {};
}

export function mergeAtlasJsonThreeWay(input: AtlasJsonThreeWayInput): AtlasJsonThreeWayResult {
  const baseDoc = parseJsonRecord(input.baseJson);
  const mainDoc = parseJsonRecord(input.mainJson);
  const branchDoc = parseJsonRecord(input.branchJson);
  if (!isDomainSelected('atlas', input.selection)) {
    return {
      mergedJson: input.mainJson,
      mergedDoc: mainDoc,
      conflicts: [],
      resolvedConflicts: [],
      domainChanges: [],
      changed: false,
    };
  }
  const ctx: MergeContext = {
    filePath: 'maps/atlas.json',
    resolutions: buildResolutionMap(input.selection),
    allowLockedOverride: input.selection?.allowLockedOverride === true,
    conflicts: [],
    resolvedConflicts: [],
    domainStats: new Map(),
  };

  const mergedDoc: Record<string, unknown> = {};
  for (const key of new Set([
    ...Object.keys(mainDoc),
    ...Object.keys(branchDoc),
    ...Object.keys(baseDoc),
  ])) {
    if (key === 'revision') continue;
    if (key === 'history' && Array.isArray(mainDoc[key]) && Array.isArray(branchDoc[key])) {
      const mergedHist = [...(mainDoc[key] as unknown[])];
      const seenOps = new Set(
        mergedHist
          .map((h) => (isPlainObject(h) && typeof h.operationId === 'string' ? h.operationId : ''))
          .filter(Boolean),
      );
      for (const h of branchDoc[key] as unknown[]) {
        const opId = isPlainObject(h) && typeof h.operationId === 'string' ? h.operationId : '';
        if (!opId || !seenOps.has(opId)) {
          if (opId) seenOps.add(opId);
          mergedHist.push(cloneDeep(h));
        }
      }
      mergedDoc[key] = mergedHist;
      continue;
    }
    if (key === 'receipts' && isPlainObject(mainDoc[key]) && isPlainObject(branchDoc[key])) {
      mergedDoc[key] = {
        ...cloneDeep(branchDoc[key] as Record<string, unknown>),
        ...cloneDeep(mainDoc[key] as Record<string, unknown>),
      };
      continue;
    }
    const [bVal, mVal, brVal] = [baseDoc[key], mainDoc[key], branchDoc[key]];
    if (
      ATLAS_RECORD_COLLECTIONS.has(key) &&
      (bVal === undefined || isPlainObject(bVal)) &&
      (mVal === undefined || isPlainObject(mVal)) &&
      (brVal === undefined || isPlainObject(brVal))
    ) {
      const [bCol, mCol, brCol] = [
        (bVal as Record<string, unknown>) ?? {},
        (mVal as Record<string, unknown>) ?? {},
        (brVal as Record<string, unknown>) ?? {},
      ];
      const colOut: Record<string, unknown> = {};
      for (const eid of new Set([
        ...Object.keys(mCol),
        ...Object.keys(brCol),
        ...Object.keys(bCol),
      ])) {
        const mv = mergeNodeThreeWay(
          ctx,
          'atlas',
          `atlas.${key}`,
          bCol[eid],
          mCol[eid],
          brCol[eid],
          `${key}:${eid}`,
          undefined,
          isEntityLockedInMain(mCol[eid]),
        );
        if (mv !== undefined) colOut[eid] = mv;
      }
      mergedDoc[key] = colOut;
      continue;
    }
    if (
      ATLAS_ARRAY_COLLECTIONS.has(key) &&
      (Array.isArray(bVal) || Array.isArray(mVal) || Array.isArray(brVal))
    ) {
      mergedDoc[key] = mergeIdArrayThreeWay(ctx, 'atlas', `atlas.${key}`, bVal, mVal, brVal, false);
      continue;
    }
    const mergedVal = mergeNodeThreeWay(
      ctx,
      'atlas',
      `atlas.${key}`,
      bVal,
      mVal,
      brVal,
      undefined,
      key,
    );
    if (mergedVal !== undefined) mergedDoc[key] = mergedVal;
  }

  const changed = !deepEqual(
    { ...mainDoc, revision: undefined },
    { ...mergedDoc, revision: undefined },
  );
  if (typeof mainDoc.revision === 'number' || typeof branchDoc.revision === 'number') {
    const mRev = typeof mainDoc.revision === 'number' ? mainDoc.revision : 0;
    const brRev = typeof branchDoc.revision === 'number' ? branchDoc.revision : 0;
    mergedDoc.revision = changed ? Math.max(mRev, brRev) + 1 : mRev;
  }
  return {
    mergedJson:
      changed || !input.mainJson.trim()
        ? `${JSON.stringify(mergedDoc, null, 2)}\n`
        : input.mainJson,
    mergedDoc,
    conflicts: ctx.conflicts,
    resolvedConflicts: ctx.resolvedConflicts,
    domainChanges: toDomainChanges(ctx.domainStats),
    changed,
  };
}

// ── Public API 3: Pure-JS Deterministic LCS 3-Way Line Merge ──

interface DiffHunk {
  baseStart: number;
  baseEnd: number;
  lines: string[];
}

function splitLinesPreservingEol(text: string): {
  lines: string[];
  eol: string;
  trailingNewline: boolean;
} {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  if (text.length === 0) return { lines: [], eol, trailingNewline: false };
  const trailingNewline = text.endsWith('\n');
  const norm = text.replace(/\r\n/g, '\n');
  const raw = trailingNewline ? norm.slice(0, -1) : norm;
  return {
    lines: raw.length === 0 && !trailingNewline ? [] : raw.split('\n'),
    eol,
    trailingNewline,
  };
}

function joinLinesWithEol(lines: readonly string[], eol: string, trailingNewline: boolean): string {
  return lines.length === 0 ? '' : lines.join(eol) + (trailingNewline ? eol : '');
}

const MAX_LCS_CELLS = 4_000_000;

function computeDiffHunks(
  baseLines: readonly string[],
  targetLines: readonly string[],
): DiffHunk[] {
  let prefix = 0;
  while (
    prefix < baseLines.length &&
    prefix < targetLines.length &&
    baseLines[prefix] === targetLines[prefix]
  )
    prefix++;
  let suffix = 0;
  while (
    suffix < baseLines.length - prefix &&
    suffix < targetLines.length - prefix &&
    baseLines[baseLines.length - 1 - suffix] === targetLines[targetLines.length - 1 - suffix]
  )
    suffix++;
  const a = baseLines.slice(prefix, baseLines.length - suffix);
  const b = targetLines.slice(prefix, targetLines.length - suffix);
  if (a.length === 0 && b.length === 0) return [];
  if (a.length * b.length > MAX_LCS_CELLS)
    return [{ baseStart: prefix, baseEnd: prefix + a.length, lines: [...b] }];

  const [m, n, stride] = [a.length, b.length, b.length + 1];
  const dp = new Int32Array((m + 1) * stride);
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i * stride + j] =
        a[i] === b[j]
          ? dp[(i + 1) * stride + (j + 1)]! + 1
          : Math.max(dp[(i + 1) * stride + j]!, dp[i * stride + (j + 1)]!);
    }
  }
  const hunks: DiffHunk[] = [];
  for (let i = 0, j = 0; i < m || j < n; ) {
    if (i < m && j < n && a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    const start = prefix + i;
    const inserted: string[] = [];
    while (i < m || j < n) {
      if (i < m && j < n && a[i] === b[j]) break;
      if (i < m && (j === n || dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!)) i++;
      else if (j < n) {
        inserted.push(b[j]!);
        j++;
      }
    }
    hunks.push({ baseStart: start, baseEnd: prefix + i, lines: inserted });
  }
  return hunks;
}

function applyHunksToRange(
  baseLines: readonly string[],
  hunks: readonly DiffHunk[],
  start: number,
  end: number,
): string[] {
  const out: string[] = [];
  let cursor = start;
  for (const h of hunks) {
    if (h.baseStart > cursor) out.push(...baseLines.slice(cursor, h.baseStart));
    out.push(...h.lines);
    cursor = h.baseEnd;
  }
  if (cursor < end) out.push(...baseLines.slice(cursor, end));
  return out;
}

export interface TextThreeWayInput {
  baseText: string;
  mainText: string;
  branchText: string;
  filePath: string;
  domain?: string;
  selection?: BranchMergeSelection;
}
export interface TextThreeWayResult {
  mergedText: string;
  conflicts: StructuredMergeConflict[];
  resolvedConflicts: StructuredMergeConflict[];
  changed: boolean;
}

export function mergeTextThreeWay(input: TextThreeWayInput): TextThreeWayResult {
  const domain = input.domain ?? inferFileDomain(input.filePath);
  if (
    !isDomainSelected(domain, input.selection) ||
    input.branchText === input.baseText ||
    input.mainText === input.branchText
  ) {
    return { mergedText: input.mainText, conflicts: [], resolvedConflicts: [], changed: false };
  }
  const resolutions = buildResolutionMap(input.selection);
  const lockedMd = mergeLockedSettingsMarkdown(input, domain, resolutions, buildMergeConflictId);
  if (lockedMd) return lockedMd;
  if (input.mainText === input.baseText) {
    return {
      mergedText: input.branchText,
      conflicts: [],
      resolvedConflicts: [],
      changed: input.branchText !== input.mainText,
    };
  }

  const [baseSplit, mainSplit, branchSplit] = [
    splitLinesPreservingEol(input.baseText),
    splitLinesPreservingEol(input.mainText),
    splitLinesPreservingEol(input.branchText),
  ];
  const mainHunks = computeDiffHunks(baseSplit.lines, mainSplit.lines);
  const branchHunks = computeDiffHunks(baseSplit.lines, branchSplit.lines);
  const conflicts: StructuredMergeConflict[] = [];
  const resolvedConflicts: StructuredMergeConflict[] = [];
  const mergedLines: string[] = [];
  let [baseCursor, mi, bi] = [0, 0, 0];

  while (mi < mainHunks.length || bi < branchHunks.length) {
    const nextStart = Math.min(
      mainHunks[mi]?.baseStart ?? Infinity,
      branchHunks[bi]?.baseStart ?? Infinity,
    );
    if (nextStart > baseCursor) {
      mergedLines.push(...baseSplit.lines.slice(baseCursor, nextStart));
      baseCursor = nextStart;
    }
    let clusterEnd = nextStart;
    const [cMain, cBranch]: [DiffHunk[], DiffHunk[]] = [[], []];
    const pull = (src: DiffHunk[], idx: number, dst: DiffHunk[]): number => {
      while (idx < src.length) {
        const h = src[idx]!;
        const ov =
          !cMain.length && !cBranch.length
            ? h.baseStart === nextStart
            : h.baseStart < clusterEnd ||
              (h.baseStart === clusterEnd && h.baseStart === h.baseEnd && clusterEnd === nextStart);
        if (!ov) break;
        dst.push(h);
        if (h.baseEnd > clusterEnd) clusterEnd = h.baseEnd;
        idx++;
      }
      return idx;
    };
    for (;;) {
      const [pm, pb] = [mi, bi];
      mi = pull(mainHunks, mi, cMain);
      bi = pull(branchHunks, bi, cBranch);
      if (mi === pm && bi === pb) break;
    }

    if (cMain.length && !cBranch.length) {
      mergedLines.push(...applyHunksToRange(baseSplit.lines, cMain, nextStart, clusterEnd));
    } else if (cBranch.length && !cMain.length) {
      mergedLines.push(...applyHunksToRange(baseSplit.lines, cBranch, nextStart, clusterEnd));
    } else {
      const mainSlice = applyHunksToRange(baseSplit.lines, cMain, nextStart, clusterEnd);
      const branchSlice = applyHunksToRange(baseSplit.lines, cBranch, nextStart, clusterEnd);
      if (deepEqual(mainSlice, branchSlice)) mergedLines.push(...mainSlice);
      else {
        const cr = mergeTextClusterWithCharWindow(
          input.filePath,
          domain,
          baseSplit.lines,
          nextStart,
          clusterEnd,
          mainSlice,
          branchSlice,
          resolutions,
          buildMergeConflictId,
        );
        mergedLines.push(...cr.lines);
        conflicts.push(...cr.conflicts);
        resolvedConflicts.push(...cr.resolvedConflicts);
      }
    }
    baseCursor = clusterEnd;
  }

  if (baseCursor < baseSplit.lines.length) mergedLines.push(...baseSplit.lines.slice(baseCursor));
  const mergedText = joinLinesWithEol(
    mergedLines,
    mainSplit.eol,
    mainSplit.trailingNewline || branchSplit.trailingNewline || baseSplit.trailingNewline,
  );
  return { mergedText, conflicts, resolvedConflicts, changed: mergedText !== input.mainText };
}

// ── Public API 4: Unified Diff Preview Helper ──

export function buildFileDiffSummary(params: {
  filePath: string;
  beforeText: string | null;
  afterText: string | null;
  domain?: string;
  maxPreviewLines?: number;
}): BranchFileDiffSummary {
  const maxLines = params.maxPreviewLines ?? 60;
  const domain = params.domain ?? inferFileDomain(params.filePath);
  const status: BranchFileDiffSummary['status'] =
    params.beforeText === null ? 'added' : params.afterText === null ? 'deleted' : 'modified';
  const beforeLines =
    params.beforeText !== null ? splitLinesPreservingEol(params.beforeText).lines : [];
  const afterLines =
    params.afterText !== null ? splitLinesPreservingEol(params.afterText).lines : [];
  const hunks = computeDiffHunks(beforeLines, afterLines);
  let addedLines = 0;
  let removedLines = 0;
  const preview: string[] = [`--- a/${params.filePath}`, `+++ b/${params.filePath}`];
  for (const h of hunks) {
    const delCount = h.baseEnd - h.baseStart;
    removedLines += delCount;
    addedLines += h.lines.length;
    if (preview.length < maxLines) {
      preview.push(`@@ -${h.baseStart + 1},${delCount} +${h.baseStart + 1},${h.lines.length} @@`);
      for (let i = h.baseStart; i < h.baseEnd && preview.length < maxLines; i++)
        preview.push(`-${beforeLines[i] ?? ''}`);
      for (let i = 0; i < h.lines.length && preview.length < maxLines; i++)
        preview.push(`+${h.lines[i] ?? ''}`);
    }
  }
  return {
    filePath: params.filePath,
    status,
    domain,
    addedLines,
    removedLines,
    ...(preview.length > 2 ? { previewUnifiedDiff: preview.slice(0, maxLines).join('\n') } : {}),
  };
}
