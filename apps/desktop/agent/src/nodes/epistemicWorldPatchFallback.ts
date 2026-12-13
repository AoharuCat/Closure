import {
  resolveEffectiveRatingTrack,
  truncateCompactText,
  worldPatchSchema,
  type NativeReadContext,
  type WorldPatch,
  type WorldPatchAxis,
  type WorldPatchOp,
} from '@closure/shared-contracts';
import {
  containsEpistemicAdultSignal,
  epistemicPatchMetaSchema,
} from '@closure/shared-contracts/agent-tools';
import {
  extractChapterRuleOverrides,
  loadProjectWritingRulesSync,
} from '../writing-rules/projectRulesLoader';

type Rec = Record<string, unknown>;
const AXES = new Set<WorldPatchAxis>([
  'physical',
  'cognitive',
  'emotional',
  'relational',
  'factional',
]);
const OPS = new Set<WorldPatchOp>(['replace', 'increment', 'remove', 'append']);
const asStr = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const isObj = (v: unknown): v is Rec => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

export interface WorldPatchesSnapshotArtifact {
  version?: number;
  source?: string;
  allowAdult?: boolean;
  targetOrdinal?: number;
  patches: readonly unknown[];
}

function parseMeta(raw: unknown): WorldPatch['epistemicMeta'] {
  if (!raw) return undefined;
  if (isObj(raw)) {
    const p = epistemicPatchMetaSchema.safeParse(raw);
    return p.success ? p.data : undefined;
  }
  const s = asStr(raw);
  if (!s) return undefined;
  try {
    const p = epistemicPatchMetaSchema.safeParse(JSON.parse(s));
    return p.success ? p.data : undefined;
  } catch {
    return undefined;
  }
}

function buildOrdById(
  orderedChapterIds?: readonly string[],
  orderedEpisodeIds?: readonly string[],
): Map<string, number> {
  const ordById = new Map<string, number>();
  for (const list of [orderedChapterIds ?? [], orderedEpisodeIds ?? []]) {
    list.forEach((id, i) => {
      const clean = id.trim();
      if (clean && !ordById.has(clean)) ordById.set(clean, i);
    });
  }
  return ordById;
}

function exceedsTargetOrdinal(
  rec: Rec,
  targetOrdinal: number | undefined,
  ordById: ReadonlyMap<string, number>,
): boolean {
  if (targetOrdinal === undefined) return false;
  for (const num of [rec.validFromOrdinal, rec.chapterOrdinal, rec.ordinal]) {
    if (typeof num === 'number' && Number.isFinite(num) && num > targetOrdinal) return true;
  }
  const keys = [
    asStr(rec.chapterId),
    asStr(rec.chapter_id),
    asStr(rec.episodeId),
    asStr(rec.episode_id),
    asStr(rec.sliceId).split(':')[0] ?? '',
  ];
  const ord = keys.map((k) => (k ? ordById.get(k) : undefined)).find((v) => v !== undefined);
  return ord !== undefined && ord > targetOrdinal;
}

function isAdultPatchRecord(rec: Rec): boolean {
  if (
    asStr(rec.ratingScope).toLowerCase() === 'adult_only' ||
    asStr(rec.rating_scope).toLowerCase() === 'adult_only' ||
    rec.adultOnly === true ||
    rec.adult_only === true
  ) {
    return true;
  }
  return containsEpistemicAdultSignal([
    rec.subjectId,
    rec.subjectLabel,
    rec.path,
    rec.value,
    rec.summary,
    rec.ratingScope,
    rec.rating_scope,
  ]);
}

function parseAndFilterEntries(
  entries: readonly unknown[],
  allowAdult: boolean,
  targetOrdinal: number | undefined,
  ordById: ReadonlyMap<string, number>,
  ceiling: number | undefined,
): WorldPatch[] {
  const out: WorldPatch[] = [];
  for (const raw of entries) {
    if (!isObj(raw)) continue;
    if (!allowAdult && isAdultPatchRecord(raw)) continue;
    if (exceedsTargetOrdinal(raw, targetOrdinal, ordById)) continue;
    const storyTime =
      typeof raw.storyTime === 'number' && Number.isFinite(raw.storyTime) ? raw.storyTime : 0;
    if (ceiling !== undefined && storyTime > ceiling) continue;
    const direct = worldPatchSchema.safeParse(raw);
    if (direct.success) {
      out.push(direct.data);
      continue;
    }
    const [id, subjectId, patchPath] = [asStr(raw.id), asStr(raw.subjectId), asStr(raw.path)];
    const axis = asStr(raw.axis) as WorldPatchAxis;
    const op = (asStr(raw.op) || 'replace') as WorldPatchOp;
    if (!id || !subjectId || !patchPath || !AXES.has(axis) || !OPS.has(op)) continue;
    const value = raw.value !== undefined ? raw.value : asStr(raw.summary);
    const summary = asStr(raw.summary) || undefined;
    const evidenceSceneId = asStr(raw.evidenceSceneId) || undefined;
    const epistemicMeta = parseMeta(raw.epistemicMeta ?? raw.epistemic_meta_json);
    out.push({
      id,
      sliceId: asStr(raw.sliceId) || 'slice',
      subjectId,
      axis,
      path: patchPath,
      op,
      value,
      storyTime,
      source: asStr(raw.source) === 'amendment' ? 'amendment' : 'derived',
      ...(summary ? { summary } : {}),
      ...(evidenceSceneId ? { evidenceSceneId } : {}),
      ...(epistemicMeta ? { epistemicMeta } : {}),
    });
  }
  return out;
}

function extractRawSnapshotEntries(artifacts?: Readonly<Record<string, unknown>>): {
  present: boolean;
  entries: readonly unknown[];
} {
  const raw = artifacts?.['world_patches_snapshot'] ?? artifacts?.['world_patches'];
  if (Array.isArray(raw)) return { present: true, entries: raw };
  if (isObj(raw) && Array.isArray(raw.patches)) return { present: true, entries: raw.patches };
  return { present: false, entries: [] };
}

const OPEN_PRIV = /^(\s*)<private_cognition\b[^>]*>\s*$/;
const CLOSE_PRIV = /^\s*<\/private_cognition>\s*$/;
const PARTIAL_PRIV = /<\/?private_cognition\b(?![^>]*>)/;

/** 守卫外层字符裁剪后的文本：清除残缺标签并确保 `<private_cognition>` 成对闭合且 `<= maxChars`。 */
export function ensureClosedPrivateCognitionTags(text: string, maxChars?: number): string {
  if (!text || !/<\/?private_cognition/.test(text)) return text;
  const out: string[] = [];
  let openIdx = -1;
  let indent = '';
  const closeOpen = () => {
    if (openIdx < 0) return;
    if (out.length - 1 === openIdx) out.pop();
    else out.push(`${indent}</private_cognition>`);
    openIdx = -1;
  };
  for (const line of text.split('\n')) {
    const m = OPEN_PRIV.exec(line);
    if (m) {
      closeOpen();
      openIdx = out.length;
      indent = m[1] ?? '';
      out.push(line);
    } else if (CLOSE_PRIV.test(line)) {
      if (openIdx >= 0) {
        if (out.length - 1 === openIdx) out.pop();
        else out.push(line);
        openIdx = -1;
      }
    } else if (PARTIAL_PRIV.test(line)) {
      closeOpen();
    } else {
      if (openIdx >= 0 && line.trim().startsWith('【')) closeOpen();
      out.push(line);
    }
  }
  closeOpen();
  while (maxChars && maxChars > 0 && out.join('\n').length > maxChars && out.length > 0) {
    const excess = out.join('\n').length - maxChars;
    const last = out.length - 1;
    const isClose = CLOSE_PRIV.test(out[last]!);
    const body = isClose ? last - 1 : last;
    if (body >= 0 && !OPEN_PRIV.test(out[body]!) && !CLOSE_PRIV.test(out[body]!)) {
      if (out[body]!.length - excess >= 12) {
        out[body] = truncateCompactText(out[body]!, out[body]!.length - excess);
        break;
      }
      out.splice(body, 1);
      if (isClose && body > 0 && OPEN_PRIV.test(out[body - 1]!)) out.splice(body - 1, 2);
    } else out.pop();
  }
  return out.join('\n');
}

export function extractOrderedIdsFromArtifact(raw: unknown): string[] {
  const arr = Array.isArray(raw)
    ? raw
    : isObj(raw) && Array.isArray(raw.episodes)
      ? raw.episodes
      : [];
  return arr.flatMap((x) => (isObj(x) && asStr(x.id) ? [asStr(x.id)] : []));
}

/** 从运行快照与项目规则单源推导运行期 `allowAdult`（严格 Fail-Closed）。 */
export function resolveRunAllowAdult(
  run: { projectPath?: string | null; artifacts: Readonly<Record<string, unknown>> },
  episodeId?: string,
): boolean {
  const art = run.artifacts;
  if (typeof art['allow_adult'] === 'boolean') return art['allow_adult'];
  if (typeof art['allowAdult'] === 'boolean') return art['allowAdult'];
  const rulesConfig = loadProjectWritingRulesSync(run.projectPath, art);
  const briefInput = isObj(art['chapter_brief_input']) ? art['chapter_brief_input'] : undefined;
  const epId = episodeId ?? (asStr(briefInput?.episodeId) || undefined);
  const chId = asStr(briefInput?.chapterId) || undefined;
  const overrides = extractChapterRuleOverrides(art, {
    projectPath: run.projectPath,
    chapterId: chId,
    episodeId: epId,
  });
  const policyArt = isObj(art['chapter_distribution_policy'])
    ? art['chapter_distribution_policy']
    : isObj(art['chapterDistributionPolicy'])
      ? art['chapterDistributionPolicy']
      : undefined;
  const distMode =
    asStr(policyArt?.distributionMode ?? policyArt?.distribution_mode) ||
    overrides?.distributionPolicy?.distributionMode;
  const profile = asStr(art['book_distribution_profile']) || rulesConfig?.bookDistributionProfile;
  return resolveEffectiveRatingTrack({
    bookDistributionProfile: profile || undefined,
    chapterDistributionMode: distMode || undefined,
    inProjectContext: true,
  }).allowAdult;
}

export interface LoadWorldPatchesForFallbackInput {
  worldPatches?: readonly WorldPatch[];
  artifacts?: Readonly<Record<string, unknown>>;
  projectPath?: string;
  allowAdult: boolean;
  targetOrdinal?: number;
  orderedChapterIds?: readonly string[];
  orderedEpisodeIds?: readonly string[];
  storyTimeCeiling?: number;
}

/** 纯只读加载历史 WorldPatch 供时间差 fallback：消费入参或主进程预注入的 `world_patches_snapshot`，并二次守卫全龄与防剧透。 */
export function loadWorldPatchesForEpistemicFallback(
  input: LoadWorldPatchesForFallbackInput,
): WorldPatch[] {
  const ordById = buildOrdById(input.orderedChapterIds, input.orderedEpisodeIds);
  if (Array.isArray(input.worldPatches)) {
    return parseAndFilterEntries(
      input.worldPatches,
      input.allowAdult,
      input.targetOrdinal,
      ordById,
      input.storyTimeCeiling,
    );
  }
  const snap = extractRawSnapshotEntries(input.artifacts);
  if (snap.present) {
    return parseAndFilterEntries(
      snap.entries,
      input.allowAdult,
      input.targetOrdinal,
      ordById,
      input.storyTimeCeiling,
    );
  }
  return [];
}

export function loadDirectorFallbackWorldPatches(
  artifacts: Readonly<Record<string, unknown>>,
  allowAdult: boolean,
  targetOrdinal: number | undefined,
  orderedChapterIds: readonly string[],
  readContext?: NativeReadContext,
): WorldPatch[] {
  if (readContext?.t.kind === 'unknown') return [];
  return loadWorldPatchesForEpistemicFallback({
    artifacts,
    allowAdult,
    targetOrdinal,
    orderedChapterIds,
    orderedEpisodeIds: extractOrderedIdsFromArtifact(artifacts['episode_outlines']),
    storyTimeCeiling: readContext?.t.kind === 'ordinal-bound' ? readContext.t.ceiling : undefined,
  });
}

/** 异步写章主链兜底加载：优先入参/预注入 `world_patches_snapshot`，缺失时回落只读工具查询中心世界库。 */
export async function loadWorldPatchesForEpistemicFallbackAsync(
  input: LoadWorldPatchesForFallbackInput & {
    readContext?: NativeReadContext;
    fetchViaTool?: () => Promise<WorldPatch[] | undefined>;
  },
): Promise<WorldPatch[]> {
  if (input.readContext?.t.kind === 'unknown') return [];
  if (Array.isArray(input.worldPatches) || extractRawSnapshotEntries(input.artifacts).present) {
    return loadWorldPatchesForEpistemicFallback(input);
  }
  if (input.fetchViaTool) {
    try {
      const fromTool = await input.fetchViaTool();
      if (Array.isArray(fromTool) && fromTool.length > 0) {
        return parseAndFilterEntries(
          fromTool,
          input.allowAdult,
          input.targetOrdinal,
          buildOrdById(input.orderedChapterIds, input.orderedEpisodeIds),
          input.storyTimeCeiling,
        );
      }
    } catch {
      // Tool unavailable or degraded -> gracefully return empty list.
    }
  }
  return [];
}
