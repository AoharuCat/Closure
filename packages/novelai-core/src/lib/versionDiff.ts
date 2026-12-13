/**
 * Structured Version Diff & Single-Line Diff Summary.
 *
 * Synced with LBEILC/NovelAIPromptStudio main `src/lib/versionDiff.ts` (GPL-3.0-only)
 * and extended with a full structured diff contract covering:
 * - Base positive / base negative / multi-character tag additions, removals, and weight changes
 * - Character slot additions/removals/position changes
 * - Parameter changes: resolution, steps, CFG scale, rescale, sampler, seed, model, effort, noise,
 *   quality/UC presets, V5 Precise Reference changes, Vibe changes, and operation kind changes
 * - Concise single-line `summarizeVersionDiff`
 *
 * Zero React/DOM dependencies.
 */

import { createPromptDocument } from './promptDocument';
import { normalizePromptStructure } from './promptStructure.js';
import type { ImageProject } from '../shared/types';
import type { ImageOperation } from '../shared/generation';
import {
  MODEL_CAPS,
  SAMPLERS,
  keepsOutfit,
  preciseKind,
  type GenerationSettings,
  type ModelId,
  type PreciseReference,
} from '../shared/params';

export interface VersionChange {
  kind: 'add' | 'rem' | 'w';
  en: string;
  pre: string;
  label: string;
  from?: string;
  to?: string;
}

export interface VersionDiff {
  items: VersionChange[];
  paras: { label: string; old: string; now: string }[];
  size: { from: [number, number]; to: [number, number] } | null;
  /** 第二层参数和参考图的改动，每一项是一句"步数 28→29" */
  params: string[];
  order: boolean;
  empty: boolean;
}

export interface StructuredTagChange {
  readonly scope: string;
  readonly polarity: 'positive' | 'negative';
  readonly characterId?: string;
  readonly characterLabel?: string;
  readonly kind: 'added' | 'removed' | 'weight_changed';
  readonly tag: string;
  readonly fromWeight?: number;
  readonly toWeight?: number;
}

export interface CharacterSlotChange {
  readonly characterId: string;
  readonly label: string;
  readonly kind: 'added' | 'removed' | 'modified';
  readonly positionFrom?: string | null;
  readonly positionTo?: string | null;
  readonly tagChanges: StructuredTagChange[];
}

export interface ParameterFieldChange {
  readonly field:
    | 'resolution'
    | 'model'
    | 'effort'
    | 'steps'
    | 'cfg'
    | 'rescale'
    | 'sampler'
    | 'noise'
    | 'seed'
    | 'quality'
    | 'uc'
    | 'aiPositions'
    | 'vibes'
    | 'preciseReferences'
    | 'operationKind';
  readonly label: string;
  readonly from: string;
  readonly to: string;
}

export interface StructuredVersionDiff {
  readonly basePositiveChanges: StructuredTagChange[];
  readonly baseNegativeChanges: StructuredTagChange[];
  readonly characterSlotChanges: CharacterSlotChange[];
  readonly parameterChanges: ParameterFieldChange[];
  readonly paragraphChanges: Array<{ label: string; old: string; now: string }>;
  readonly preciseReferenceSummary: {
    readonly fromCount: number;
    readonly toCount: number;
    readonly changed: boolean;
    readonly details: string[];
  };
  readonly operationChange: { readonly from: string; readonly to: string } | null;
  readonly resolutionChange: {
    readonly from: readonly [number, number];
    readonly to: readonly [number, number];
  } | null;
  readonly orderOnlyChanged: boolean;
  readonly empty: boolean;
  /** Upstream-compatible flat diff projection. */
  readonly legacy: VersionDiff;
}

export interface VersionDiffSnapshot {
  readonly project?: ImageProject;
  readonly prompt?: string;
  readonly negativePrompt?: string;
  readonly characters?: readonly {
    readonly id: string;
    readonly label?: string;
    readonly prompt?: string;
    readonly negativePrompt?: string;
    readonly position?: string | null;
  }[];
  readonly width?: number;
  readonly height?: number;
  readonly steps?: number | null;
  readonly cfgScale?: number | null;
  readonly rescale?: number | null;
  readonly sampler?: string | null;
  readonly noise?: string | null;
  readonly model?: string | null;
  readonly effort?: string | null;
  readonly seed?: string | number | null;
  readonly quality?: string | null;
  readonly uc?: string | null;
  readonly preciseReferences?: readonly Pick<
    PreciseReference,
    'id' | 'type' | 'strength' | 'fidelity' | 'keepOriginalOutfit'
  >[];
  readonly vibeCount?: number;
  readonly operationKind?: ImageOperation['kind'] | 'generate' | string | null;
}

const PARAM_LABELS: Partial<Record<keyof GenerationSettings, string>> = {
  model: '模型',
  effort: 'Effort',
  steps: '步数',
  scale: '引导强度',
  rescale: 'Rescale',
  sampler: '采样器',
  noise: '噪声计划',
  quality: '质量 Tag',
  uc: '负面预设',
};

const paramValue = (k: keyof GenerationSettings, v: unknown): string =>
  v == null
    ? '—'
    : k === 'model'
      ? MODEL_CAPS[v as ModelId]?.name || String(v)
      : k === 'sampler'
        ? SAMPLERS.find((x) => x.id === v)?.name || String(v)
        : k === 'rescale'
          ? Number(v).toFixed(2)
          : String(v);

function paramChanges(before: ImageProject, after: ImageProject): string[] {
  const a = before.params;
  const b = after.params;
  const out: string[] = [];
  if (a && b) {
    for (const k of Object.keys(PARAM_LABELS) as (keyof GenerationSettings)[]) {
      if (JSON.stringify(a[k] ?? null) !== JSON.stringify(b[k] ?? null)) {
        out.push(`${PARAM_LABELS[k]} ${paramValue(k, a[k])}→${paramValue(k, b[k])}`);
      }
    }
    if (
      a.aiPositions !== b.aiPositions ||
      (!b.aiPositions && JSON.stringify(a.positions) !== JSON.stringify(b.positions))
    ) {
      out.push(b.aiPositions ? '角色位置改由 AI 选择' : '调整了角色位置');
    }
  }
  const ra = before.references;
  const rb = after.references;
  if (ra && rb) {
    const count = (n: number, m: number, name: string) => n !== m && out.push(`${name} ${n}→${m}`);
    count(ra.vibes.length, rb.vibes.length, 'Vibe');
    count(ra.precise.length, rb.precise.length, '精确参考');
    const tuned = (x: { id: string }[], y: { id: string }[]) =>
      y.some((r) => {
        const o = x.find((z) => z.id === r.id);
        return o && JSON.stringify(o) !== JSON.stringify(r);
      });
    if (
      ra.vibes.length === rb.vibes.length &&
      ra.precise.length === rb.precise.length &&
      (tuned(ra.vibes, rb.vibes) ||
        tuned(ra.precise, rb.precise) ||
        JSON.stringify(ra.base ?? null) !== JSON.stringify(rb.base ?? null))
    ) {
      out.push('调整了参考图');
    }
  }
  return out;
}

/**
 * Upstream `versionDiff(before, after)` (synced with NovelAIPromptStudio v2.0.10).
 */
export function versionDiff(before: ImageProject, after: ImageProject): VersionDiff {
  const shown = normalizePromptStructure(
    before.prompt_structure,
    before.metadata,
  ).block_annotations;
  const a = createPromptDocument(before);
  const b = createPromptDocument({
    ...after,
    prompt_structure: {
      ...normalizePromptStructure(after.prompt_structure, after.metadata),
      block_annotations: shown,
    },
  });
  const items: VersionChange[] = [];
  const paras: VersionDiff['paras'] = [];

  const scopes = (doc: typeof a) =>
    doc.scopes.map((section) => ({
      id: section.scope.key,
      pre:
        section.scope.kind === 'character'
          ? `${section.scope.character.label}${section.scope.polarity === 'undesired' ? ' 负面' : ''} `
          : section.scope.polarity === 'undesired'
            ? '负面 '
            : '',
      tags: section.blocks
        .filter((x) => x.type === 'tags')
        .flatMap((block) =>
          block.tags.map((tag) => ({ tag, label: block.label || section.scope.label })),
        ),
      paragraphs: section.blocks.filter((x) => x.type === 'paragraph'),
      randoms: section.blocks.filter((x) => x.type === 'random'),
    }));

  const A = scopes(a);
  const B = scopes(b);
  const keyed = <T extends { tag: { tag: string } }>(tags: T[]) => {
    const seen = new Map<string, number>();
    return tags.map((x) => {
      const n = seen.get(x.tag.tag) || 0;
      seen.set(x.tag.tag, n + 1);
      return [`${x.tag.tag}\0${n}`, x] as const;
    });
  };

  for (const sb of B) {
    const sa = A.find((x) => x.id === sb.id);
    const beforeList = keyed(sa?.tags || []);
    const afterList = keyed(sb.tags);
    const old = new Map(beforeList);
    const now = new Map(afterList);
    const randomCount = Math.max(sa?.randoms.length || 0, sb.randoms.length);
    const randomOptions = (block: (typeof sb.randoms)[number]) =>
      block.random
        ? `×${block.random.count}${block.random.repeat ? 'r' : ''}${block.random.weight ? ` ~${block.random.weight.min}-${block.random.weight.max}/${block.random.weight.step}` : ''}`
        : block.content;
    for (let i = 0; i < randomCount; i++) {
      const oldRand = sa?.randoms[i];
      const nextRand = sb.randoms[i];
      if (oldRand?.content === nextRand?.content) continue;
      items.push({
        kind: !oldRand ? 'add' : !nextRand ? 'rem' : 'w',
        en: `随机块 ${(nextRand || oldRand)!.random?.pool || (nextRand || oldRand)!.content}`,
        pre: sb.pre,
        label: (nextRand || oldRand)!.label,
        ...(oldRand ? { from: randomOptions(oldRand) } : {}),
        ...(nextRand ? { to: randomOptions(nextRand) } : {}),
      });
    }
    for (const [k, x] of beforeList) {
      if (!now.has(k)) items.push({ kind: 'rem', en: x.tag.tag, pre: sb.pre, label: x.label });
    }
    for (const [k, x] of afterList) {
      const o = old.get(k);
      if (!o) items.push({ kind: 'add', en: x.tag.tag, pre: sb.pre, label: x.label });
      else if (o.tag.weight !== x.tag.weight) {
        items.push({
          kind: 'w',
          en: x.tag.tag,
          pre: sb.pre,
          label: x.label,
          from: Number(o.tag.weight || 1).toFixed(1),
          to: String(x.tag.weight),
        });
      }
    }
    const count = Math.max(sa?.paragraphs.length || 0, sb.paragraphs.length);
    for (let i = 0; i < count; i++) {
      const oldPara = sa?.paragraphs[i];
      const nowPara = sb.paragraphs[i];
      if (oldPara?.content !== nowPara?.content) {
        paras.push({
          label: (nowPara?.label || oldPara?.label || '').replace(/[:：]$/, ''),
          old: oldPara?.content || '',
          now: nowPara?.content || '',
        });
      }
    }
  }

  for (const sa of A) {
    if (!B.some((x) => x.id === sa.id)) {
      for (const x of sa.tags) {
        items.push({ kind: 'rem', en: x.tag.tag, pre: sa.pre, label: x.label });
      }
      for (const oldPara of sa.paragraphs) {
        if (oldPara.content) {
          paras.push({
            label: (oldPara.label || '').replace(/[:：]$/, ''),
            old: oldPara.content,
            now: '',
          });
        }
      }
    }
  }

  const size =
    before.metadata.width &&
    after.metadata.width &&
    (before.metadata.width !== after.metadata.width ||
      before.metadata.height !== after.metadata.height)
      ? {
          from: [before.metadata.width, before.metadata.height] as [number, number],
          to: [after.metadata.width, after.metadata.height] as [number, number],
        }
      : null;

  const sequence = (p: ImageProject) =>
    JSON.stringify([
      p.metadata.prompt_raw,
      p.metadata.negative_prompt,
      (p.prompt_structure?.characters ?? []).map((c) => [c.prompt_raw, c.undesired_raw]),
    ]);
  const params = paramChanges(before, after);
  const order =
    !items.length &&
    !paras.length &&
    !size &&
    !params.length &&
    sequence(before) !== sequence(after);

  return {
    items,
    paras,
    size,
    params,
    order,
    empty: !items.length && !paras.length && !size && !params.length && !order,
  };
}

function snapshotToProject(input: ImageProject | VersionDiffSnapshot): ImageProject {
  if ('prompt_structure' in input && 'metadata' in input && 'tags' in input) {
    return input as ImageProject;
  }
  const snap = input as VersionDiffSnapshot;
  if (snap.project) return snap.project;
  const now = new Date(0).toISOString();
  const basePrompt = snap.prompt ?? '';
  const baseNegative = snap.negativePrompt ?? '';
  const chars = (snap.characters ?? []).map((c, idx) => ({
    id: c.id || `char-${idx + 1}`,
    label: c.label || `角色 ${idx + 1}`,
    prompt_raw: c.prompt ?? '',
    undesired_raw: c.negativePrompt ?? '',
    center: { x: 0.5, y: 0.5 },
    prompt_tags: [],
    undesired_tags: [],
  }));
  const positions = Object.fromEntries(
    (snap.characters ?? [])
      .filter((c) => typeof c.position === 'string' && /^[A-E][1-5]$/.test(c.position))
      .map((c, idx) => [
        c.id || `char-${idx + 1}`,
        c.position as GenerationSettings['positions'][string],
      ]),
  );
  const project: ImageProject = {
    id: 'snapshot',
    name: 'snapshot',
    image_path: '',
    thumbnail_path: '',
    created_at: now,
    updated_at: now,
    nsfw: { flag: false, rating: 'safe', sources: [] } as unknown as ImageProject['nsfw'],
    metadata: {
      prompt_raw: basePrompt,
      negative_prompt: baseNegative,
      model: snap.model ?? '',
      seed: snap.seed !== undefined && snap.seed !== null ? String(snap.seed) : '',
      steps: snap.steps ?? null,
      sampler: snap.sampler ?? '',
      guidance: snap.cfgScale ?? null,
      width: snap.width ?? 0,
      height: snap.height ?? 0,
      generation_mode: 'text_to_image',
    },
    tags: [],
    prompt_structure: normalizePromptStructure(
      {
        base_prompt_raw: basePrompt,
        base_undesired_raw: baseNegative,
        use_coords: Object.keys(positions).length > 0,
        use_order: true,
        characters: chars,
      },
      { prompt_raw: basePrompt, negative_prompt: baseNegative },
    ),
    ...(snap.model || snap.steps != null || snap.cfgScale != null || snap.sampler
      ? {
          params: {
            model: (snap.model as ModelId) || 'nai-diffusion-5-full',
            effort: (snap.effort as GenerationSettings['effort']) ?? null,
            steps: snap.steps ?? 28,
            scale: snap.cfgScale ?? 5,
            rescale: snap.rescale ?? null,
            sampler: (snap.sampler as GenerationSettings['sampler']) || 'k_euler_ancestral',
            noise: (snap.noise as GenerationSettings['noise']) ?? null,
            quality: (snap.quality as GenerationSettings['quality']) || 'Standard',
            uc: (snap.uc as GenerationSettings['uc']) || 'Heavy',
            aiPositions: Object.keys(positions).length === 0,
            positions,
          },
        }
      : {}),
    ...(snap.preciseReferences || snap.vibeCount !== undefined
      ? {
          references: {
            vibes: Array.from({ length: snap.vibeCount ?? 0 }, (_, i) => ({
              id: `vibe-${i}`,
              name: `Vibe ${i + 1}`,
              thumbnail: null,
              file: null,
              strength: 0.6,
              information: 1,
              encode: null,
            })),
            precise: (snap.preciseReferences ?? []).map((r, i) => ({
              id: r.id || `precise-${i}`,
              name: `参考 ${i + 1}`,
              thumbnail: null,
              type: r.type,
              strength: r.strength,
              fidelity: r.fidelity,
              keepOriginalOutfit: r.keepOriginalOutfit ?? keepsOutfit(r.type),
            })),
          },
        }
      : {}),
  };
  return project;
}

function readSnapshotMeta(input: ImageProject | VersionDiffSnapshot) {
  const proj = snapshotToProject(input);
  const snap = ('prompt_structure' in input ? {} : input) as VersionDiffSnapshot;
  const seed =
    snap.seed !== undefined && snap.seed !== null
      ? String(snap.seed)
      : proj.metadata.seed
        ? String(proj.metadata.seed)
        : '';
  const opKind =
    snap.operationKind ??
    (proj.metadata.generation_mode && proj.metadata.generation_mode !== 'unknown'
      ? proj.metadata.generation_mode
      : 'generate');
  return {
    project: proj,
    seed,
    operationKind: String(opKind),
    width: snap.width ?? proj.metadata.width ?? 0,
    height: snap.height ?? proj.metadata.height ?? 0,
    steps:
      snap.steps ??
      (typeof proj.params?.steps === 'number' ? proj.params.steps : proj.metadata.steps),
    cfg:
      snap.cfgScale ??
      (typeof proj.params?.scale === 'number' ? proj.params.scale : proj.metadata.guidance),
    rescale: snap.rescale ?? proj.params?.rescale ?? null,
    sampler: snap.sampler ?? proj.params?.sampler ?? proj.metadata.sampler ?? '',
    noise: snap.noise ?? proj.params?.noise ?? null,
    model: snap.model ?? proj.params?.model ?? proj.metadata.model ?? '',
    effort: snap.effort ?? proj.params?.effort ?? null,
    quality: snap.quality ?? proj.params?.quality ?? null,
    uc: snap.uc ?? proj.params?.uc ?? null,
    precise: snap.preciseReferences ?? proj.references?.precise ?? [],
    vibeCount: snap.vibeCount ?? proj.references?.vibes.length ?? 0,
  };
}

/**
 * Full structured diff between any two versions or asset metadata snapshots.
 */
export function computeStructuredVersionDiff(
  beforeInput: ImageProject | VersionDiffSnapshot,
  afterInput: ImageProject | VersionDiffSnapshot,
): StructuredVersionDiff {
  const beforeMeta = readSnapshotMeta(beforeInput);
  const afterMeta = readSnapshotMeta(afterInput);
  const legacy = versionDiff(beforeMeta.project, afterMeta.project);

  const docA = createPromptDocument(beforeMeta.project);
  const docB = createPromptDocument(afterMeta.project);

  const basePositiveChanges: StructuredTagChange[] = [];
  const baseNegativeChanges: StructuredTagChange[] = [];
  const charTagMap = new Map<string, StructuredTagChange[]>();

  const extractScopeTags = (doc: ReturnType<typeof createPromptDocument>) => {
    const map = new Map<
      string,
      {
        polarity: 'positive' | 'negative';
        characterId?: string;
        characterLabel?: string;
        tags: Array<{ tag: string; weight: number }>;
      }
    >();
    for (const s of doc.scopes) {
      const tags = s.blocks
        .filter((b) => b.type === 'tags')
        .flatMap((b) => b.tags.map((t) => ({ tag: t.tag, weight: Number(t.weight || 1) })));
      map.set(s.scope.key, {
        polarity: s.scope.polarity === 'undesired' ? 'negative' : 'positive',
        ...(s.scope.kind === 'character'
          ? { characterId: s.scope.characterId, characterLabel: s.scope.character.label }
          : {}),
        tags,
      });
    }
    return map;
  };

  const scopesA = extractScopeTags(docA);
  const scopesB = extractScopeTags(docB);
  const allScopeKeys = new Set([...scopesA.keys(), ...scopesB.keys()]);

  const pushScopedChange = (change: StructuredTagChange) => {
    if (change.characterId) {
      const list = charTagMap.get(change.characterId) ?? [];
      list.push(change);
      charTagMap.set(change.characterId, list);
    } else if (change.polarity === 'negative') {
      baseNegativeChanges.push(change);
    } else {
      basePositiveChanges.push(change);
    }
  };

  for (const key of allScopeKeys) {
    const sa = scopesA.get(key);
    const sb = scopesB.get(key);
    const meta = sb ?? sa!;
    const keyTags = (arr: readonly { tag: string; weight: number }[]) => {
      const counts = new Map<string, number>();
      return arr.map((t) => {
        const norm = t.tag.toLowerCase().replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
        const idx = counts.get(norm) ?? 0;
        counts.set(norm, idx + 1);
        return [`${norm}\0${idx}`, t] as const;
      });
    };
    const listA = keyTags(sa?.tags ?? []);
    const listB = keyTags(sb?.tags ?? []);
    const mapA = new Map(listA);
    const mapB = new Map(listB);

    for (const [k, item] of listA)
      if (!mapB.has(k))
        pushScopedChange({
          scope: key,
          polarity: meta.polarity,
          ...(meta.characterId
            ? { characterId: meta.characterId, characterLabel: meta.characterLabel }
            : {}),
          kind: 'removed',
          tag: item.tag,
          fromWeight: item.weight,
        });
    for (const [k, item] of listB) {
      const prev = mapA.get(k);
      if (!prev)
        pushScopedChange({
          scope: key,
          polarity: meta.polarity,
          ...(meta.characterId
            ? { characterId: meta.characterId, characterLabel: meta.characterLabel }
            : {}),
          kind: 'added',
          tag: item.tag,
          toWeight: item.weight,
        });
      else if (prev.weight !== item.weight)
        pushScopedChange({
          scope: key,
          polarity: meta.polarity,
          ...(meta.characterId
            ? { characterId: meta.characterId, characterLabel: meta.characterLabel }
            : {}),
          kind: 'weight_changed',
          tag: item.tag,
          fromWeight: prev.weight,
          toWeight: item.weight,
        });
    }
  }

  const charsA = new Map(
    (beforeMeta.project.prompt_structure?.characters ?? []).map((c) => [c.id, c]),
  );
  const charsB = new Map(
    (afterMeta.project.prompt_structure?.characters ?? []).map((c) => [c.id, c]),
  );
  const posA = beforeMeta.project.params?.positions ?? {};
  const posB = afterMeta.project.params?.positions ?? {};
  const characterSlotChanges: CharacterSlotChange[] = [];
  for (const cid of new Set([...charsA.keys(), ...charsB.keys()])) {
    const ca = charsA.get(cid),
      cb = charsB.get(cid),
      tagChanges = charTagMap.get(cid) ?? [];
    const pFrom = posA[cid] ?? null,
      pTo = posB[cid] ?? null;
    if (!ca && cb)
      characterSlotChanges.push({
        characterId: cid,
        label: cb.label || cid,
        kind: 'added',
        positionFrom: null,
        positionTo: pTo,
        tagChanges,
      });
    else if (ca && !cb)
      characterSlotChanges.push({
        characterId: cid,
        label: ca.label || cid,
        kind: 'removed',
        positionFrom: pFrom,
        positionTo: null,
        tagChanges,
      });
    else if (ca && cb && (tagChanges.length > 0 || pFrom !== pTo))
      characterSlotChanges.push({
        characterId: cid,
        label: cb.label || ca.label || cid,
        kind: 'modified',
        positionFrom: pFrom,
        positionTo: pTo,
        tagChanges,
      });
  }

  // Parameter diffs
  const parameterChanges: ParameterFieldChange[] = [];
  const addParam = (
    field: ParameterFieldChange['field'],
    label: string,
    fromVal: unknown,
    toVal: unknown,
  ) => {
    const f = fromVal == null || fromVal === '' ? '—' : String(fromVal);
    const t = toVal == null || toVal === '' ? '—' : String(toVal);
    if (f !== t) parameterChanges.push({ field, label, from: f, to: t });
  };

  let resolutionChange: StructuredVersionDiff['resolutionChange'] = null;
  if (
    beforeMeta.width > 0 &&
    afterMeta.width > 0 &&
    (beforeMeta.width !== afterMeta.width || beforeMeta.height !== afterMeta.height)
  ) {
    resolutionChange = {
      from: [beforeMeta.width, beforeMeta.height],
      to: [afterMeta.width, afterMeta.height],
    };
    addParam(
      'resolution',
      '分辨率',
      `${beforeMeta.width}×${beforeMeta.height}`,
      `${afterMeta.width}×${afterMeta.height}`,
    );
  }
  addParam('model', '模型', beforeMeta.model, afterMeta.model);
  addParam('effort', 'Effort', beforeMeta.effort, afterMeta.effort);
  addParam('steps', '步数', beforeMeta.steps, afterMeta.steps);
  addParam('cfg', 'CFG', beforeMeta.cfg, afterMeta.cfg);
  addParam('rescale', 'Rescale', beforeMeta.rescale, afterMeta.rescale);
  addParam('sampler', '采样器', beforeMeta.sampler, afterMeta.sampler);
  addParam('noise', '噪声计划', beforeMeta.noise, afterMeta.noise);
  addParam('seed', '种子', beforeMeta.seed, afterMeta.seed);
  addParam('quality', '质量预设', beforeMeta.quality, afterMeta.quality);
  addParam('uc', '负面预设', beforeMeta.uc, afterMeta.uc);
  if (beforeMeta.vibeCount !== afterMeta.vibeCount) {
    addParam('vibes', 'Vibe', beforeMeta.vibeCount, afterMeta.vibeCount);
  }

  // Precise reference diff
  const pDetails: string[] = [];
  const pFrom = beforeMeta.precise;
  const pTo = afterMeta.precise;
  if (pFrom.length !== pTo.length) {
    pDetails.push(`精确参考 ${pFrom.length}→${pTo.length}`);
  }
  const pToById = new Map(pTo.map((r) => [r.id, r]));
  const pFromById = new Map(pFrom.map((r) => [r.id, r]));
  let pMutated = pFrom.length !== pTo.length;
  for (const [id, nextRef] of pToById) {
    const prevRef = pFromById.get(id);
    if (!prevRef) {
      pMutated = true;
      pDetails.push(`+${preciseKind(nextRef.type)}(${nextRef.strength})`);
    } else if (
      prevRef.type !== nextRef.type ||
      prevRef.strength !== nextRef.strength ||
      prevRef.fidelity !== nextRef.fidelity ||
      Boolean(prevRef.keepOriginalOutfit) !== Boolean(nextRef.keepOriginalOutfit)
    ) {
      pMutated = true;
      pDetails.push(`${preciseKind(nextRef.type)} ${prevRef.strength}→${nextRef.strength}`);
    }
  }
  if (pMutated) {
    addParam('preciseReferences', '精确参考', `${pFrom.length}项`, `${pTo.length}项`);
  }

  const operationChange =
    beforeMeta.operationKind !== afterMeta.operationKind
      ? { from: beforeMeta.operationKind, to: afterMeta.operationKind }
      : null;
  if (operationChange) {
    addParam('operationKind', '操作类型', operationChange.from, operationChange.to);
  }

  const hasAny =
    basePositiveChanges.length > 0 ||
    baseNegativeChanges.length > 0 ||
    characterSlotChanges.length > 0 ||
    parameterChanges.length > 0 ||
    legacy.paras.length > 0 ||
    pMutated ||
    operationChange !== null;

  return {
    basePositiveChanges,
    baseNegativeChanges,
    characterSlotChanges,
    parameterChanges,
    paragraphChanges: legacy.paras,
    preciseReferenceSummary: {
      fromCount: pFrom.length,
      toCount: pTo.length,
      changed: pMutated,
      details: pDetails,
    },
    operationChange,
    resolutionChange,
    orderOnlyChanged: !hasAny && legacy.order,
    empty: !hasAny && !legacy.order,
    legacy,
  };
}

/**
 * Concise single-line human summary for a `StructuredVersionDiff` or legacy `VersionDiff`.
 */
export function summarizeVersionDiff(diff: StructuredVersionDiff | VersionDiff): string {
  if ('legacy' in diff) {
    if (diff.empty) return '没有改动';
    if (diff.orderOnlyChanged) return '调整了提示词顺序';
    const parts: string[] = [];
    if (diff.operationChange) {
      parts.push(`操作 ${diff.operationChange.from}→${diff.operationChange.to}`);
    }
    if (diff.resolutionChange) {
      parts.push(`${diff.resolutionChange.from.join('×')}→${diff.resolutionChange.to.join('×')}`);
    }
    for (const p of diff.parameterChanges) {
      if (p.field === 'resolution' || p.field === 'operationKind') continue;
      if (parts.length < 3) parts.push(`${p.label} ${p.from}→${p.to}`);
    }
    const tagChanges = [
      ...diff.basePositiveChanges,
      ...diff.baseNegativeChanges,
      ...diff.characterSlotChanges.flatMap((c) => c.tagChanges),
    ];
    if (tagChanges.length > 0) {
      const added = tagChanges.filter((t) => t.kind === 'added').length;
      const removed = tagChanges.filter((t) => t.kind === 'removed').length;
      const weighted = tagChanges.filter((t) => t.kind === 'weight_changed').length;
      const tagBits: string[] = [];
      if (added) tagBits.push(`+${added}`);
      if (removed) tagBits.push(`−${removed}`);
      if (weighted) tagBits.push(`权重×${weighted}`);
      const sample = tagChanges
        .slice(0, 2)
        .map((t) =>
          t.kind === 'added'
            ? `+${t.tag}`
            : t.kind === 'removed'
              ? `−${t.tag}`
              : `${t.tag} ${t.fromWeight}→${t.toWeight}`,
        )
        .join(' ');
      parts.push(tagChanges.length <= 2 ? sample : `${sample}（共 ${tagBits.join('/')}）`);
    }
    if (diff.characterSlotChanges.some((c) => c.kind !== 'modified')) {
      const cAdd = diff.characterSlotChanges.filter((c) => c.kind === 'added').length;
      const cRem = diff.characterSlotChanges.filter((c) => c.kind === 'removed').length;
      parts.push(`角色槽 ${cAdd ? `+${cAdd}` : ''}${cRem ? `−${cRem}` : ''}`);
    }
    if (diff.paragraphChanges.length > 0 && parts.length < 4) {
      parts.push(`改写 ${diff.paragraphChanges.length} 个段落`);
    }
    return parts.slice(0, 4).join(' · ') || '参数微调';
  }
  return oneLine(diff);
}

export const changeText = (x: VersionChange): string =>
  x.kind === 'w'
    ? `${x.pre}${x.en} ${x.from}→${x.to}`
    : `${x.pre}${x.kind === 'add' ? '+' : '−'}${x.en}`;

const charDisplayWidth = (text: string): number =>
  [...text].reduce((n, c) => n + (c.charCodeAt(0) > 0x2e80 ? 2 : 1), 0);

function fitCount(items: VersionChange[], lines: number, cols = 27): number {
  const tail = charDisplayWidth(`等 ${items.length} 处`) + 1;
  for (let k = items.length; k > 1; k--) {
    let line = 1;
    let col = 0;
    for (let i = 0; i < k; i++) {
      const w = Math.min(charDisplayWidth(changeText(items[i]!)), cols);
      if (col && col + 1 + w > cols) {
        line++;
        col = w;
      } else {
        col = col ? col + 1 + w : w;
      }
    }
    if (k < items.length && col + tail > cols) line++;
    if (line <= lines) return k;
  }
  return 1;
}

const paragraphText = (d: VersionDiff): string =>
  d.paras.length === 1 && d.paras[0]!.label
    ? `改写了“${d.paras[0]!.label}”段落`
    : `改写了 ${d.paras.length} 个段落`;

const sizeText = (d: VersionDiff): string =>
  [d.size ? `尺寸 ${d.size.from.join('×')}→${d.size.to.join('×')}` : '', ...(d.params || [])]
    .filter(Boolean)
    .join(' · ');

function formatTags(d: VersionDiff, lines: number, cols = 27): string {
  const k = fitCount(d.items, lines, cols);
  return (
    d.items.slice(0, k).map(changeText).join(' ') +
    (k < d.items.length ? ` 等 ${d.items.length} 处` : '')
  );
}

export function diffSummary(d: VersionDiff): string {
  const para = d.paras.length ? paragraphText(d) : '';
  const sz = sizeText(d);
  const head = sz && para && d.items.length ? `${sz} · ${para}` : sz;
  const tail = head.includes(para) ? '' : para;
  if (!d.items.length) {
    return [head, tail].filter(Boolean).join('\n') || (d.order ? '调整了顺序' : '');
  }
  return [head, formatTags(d, 2 - (head ? 1 : 0) - (tail ? 1 : 0) || 1), tail]
    .filter(Boolean)
    .join('\n');
}

export function oneLine(d: VersionDiff): string {
  return (
    sizeText(d) ||
    (d.items.length
      ? formatTags(d, 1, 23)
      : d.paras.length
        ? paragraphText(d)
        : d.order
          ? '调整了顺序'
          : '没有改动')
  );
}
