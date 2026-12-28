import {
  resolveSceneEpisodeIds,
  type InfoReleaseMap,
  PublishWorldGenerationRequest,
  SceneGraph,
  SceneNode,
  WorldStateSnapshot,
  WorldSubject,
  WriteWorldStateRequest,
} from '@closure/shared-contracts';
import {
  evaluateEpistemicAdmissionGate,
  normalizeEpistemicFactKey,
  projectBeliefStatus,
  type CharacterAbilityProfile,
  type CharacterBeliefView,
  type CognitionSnapshot,
  type EpistemicGateAudit,
} from '@closure/shared-contracts/agent-tools';
import type { RunSnapshot } from '../contracts/run';
import { logger } from '../logger';
import { resolveEpisodeId } from './nodeArtifactHelpers';
import {
  collectSameChapterActiveSubjects,
  collectVerifiedGroundingPatchKeys,
} from './epistemicGroundingHelper';
import type { MergedWorldWrite } from './world-state-merge';

export type EpistemicGateableWrite = MergedWorldWrite | WriteWorldStateRequest;

export interface ApplyEpistemicAdmissionGateInput<T extends EpistemicGateableWrite> {
  run: RunSnapshot;
  writes: readonly T[];
  episodeId?: string;
}

export interface ApplyEpistemicAdmissionGateResult<T extends EpistemicGateableWrite> {
  gatedWrites: T[];
  audit: EpistemicGateAudit;
  patchIndexMapBySlice: ReadonlyMap<string, ReadonlyMap<number, number>>;
}

type SetMap = Map<string, Set<string>>;
type AnnotationCandidates = NonNullable<
  PublishWorldGenerationRequest['sourceAnnotationCandidates']
>;

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

const sliceIdOf = (w: EpistemicGateableWrite): string => ('sliceId' in w ? w.sliceId : w.slice.id);

const storyTimeOf = (w: EpistemicGateableWrite): number =>
  'sliceId' in w ? w.storyTime : w.slice.storyTime;

function addToSetMap(map: SetMap, key: string, value: string): void {
  const k = key.trim();
  const v = value.trim();
  if (!k || !v) return;
  let set = map.get(k);
  if (!set) map.set(k, (set = new Set()));
  set.add(v);
}

function collectStringValues(value: unknown, out: Set<string>): void {
  if (typeof value === 'string') {
    if (value.trim()) out.add(value.trim());
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStringValues(item, out);
    return;
  }
  const rec = asRecord(value);
  if (!rec) return;
  for (const [k, v] of Object.entries(rec)) {
    if (v === false || v === null || v === 0 || v === undefined) continue;
    if (k.trim()) out.add(k.trim());
    if (typeof v === 'string' || Array.isArray(v)) collectStringValues(v, out);
  }
}

function readProjectArtifact(run: RunSnapshot, key: string): unknown {
  const snapshot = asRecord(run.artifacts['native_chapter_project_snapshot']);
  const basisProject = asRecord(asRecord(run.artifacts['native_chapter_source_basis'])?.project);
  return run.artifacts[key] ?? snapshot?.[key] ?? basisProject?.[key];
}

/** 仅按显式结构绑定（card.id / entityIdentity.subjectId / WorldSubject.sourceCardId）构建精确等价组，严禁按同名模糊合并。 */
function buildSubjectLinkResolver(
  cards: readonly Record<string, unknown>[],
  writes: readonly EpistemicGateableWrite[],
): (id: string) => readonly string[] {
  const adj: SetMap = new Map();
  const link = (a: unknown, b: unknown) => {
    if (typeof a !== 'string' || typeof b !== 'string') return;
    const x = a.trim();
    const y = b.trim();
    if (!x || !y || x === y) return;
    addToSetMap(adj, x, y);
    addToSetMap(adj, y, x);
  };
  for (const card of cards) {
    const identity = asRecord(card.entityIdentity);
    if (typeof card.id === 'string' && typeof identity?.subjectId === 'string') {
      link(card.id, identity.subjectId);
    }
  }
  for (const write of writes) {
    for (const subj of (write.subjects ?? []) as readonly WorldSubject[]) {
      if (subj?.id && subj.sourceCardId) link(subj.id, subj.sourceCardId);
    }
  }
  const cache = new Map<string, readonly string[]>();
  return (rawId: string): readonly string[] => {
    const id = rawId.trim();
    if (!id) return [];
    const hit = cache.get(id);
    if (hit) return hit;
    if (!adj.has(id)) {
      cache.set(id, [id]);
      return [id];
    }
    const visited = new Set<string>([id]);
    const queue = [id];
    while (queue.length > 0) {
      for (const next of adj.get(queue.shift()!) ?? []) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    const group = [...visited];
    for (const member of group) cache.set(member, group);
    return group;
  };
}

function selectEpisodeSceneNodes(
  sceneGraph: SceneGraph | undefined,
  episodeId: string | undefined,
): readonly SceneNode[] {
  if (!sceneGraph || !Array.isArray(sceneGraph.nodes)) return [];
  if (!episodeId) return sceneGraph.nodes;
  return sceneGraph.nodes.filter((n) => resolveSceneEpisodeIds(n).includes(episodeId));
}

function collectAbilityTokensFromCard(card: Record<string, unknown>): {
  tokens: Set<string>;
  hasExplicitAbilities: boolean;
} {
  const explicitTokens = new Set<string>();
  const abilities = card.abilities;
  if (Array.isArray(abilities)) collectStringValues(abilities, explicitTokens);
  else {
    const rec = asRecord(abilities);
    if (rec?.core !== undefined) collectStringValues(rec.core, explicitTokens);
  }
  const tokens = new Set<string>(explicitTokens);
  const basics = asRecord(card.basics);
  if (typeof basics?.occupation === 'string' && basics.occupation.trim())
    tokens.add(basics.occupation.trim());
  if (typeof basics?.faction === 'string' && basics.faction.trim())
    tokens.add(basics.faction.trim());
  const personality = asRecord(card.personality);
  if (personality?.coreTraits !== undefined) collectStringValues(personality.coreTraits, tokens);
  return { tokens, hasExplicitAbilities: explicitTokens.size > 0 };
}

function assembleAbilityProfiles(
  cards: readonly Record<string, unknown>[],
  worldSnapshot: WorldStateSnapshot | undefined,
  sceneNodes: readonly SceneNode[],
  writes: readonly EpistemicGateableWrite[],
  linkedIdsOf: (id: string) => readonly string[],
): Map<string, CharacterAbilityProfile> {
  const tokensBySubj: SetMap = new Map();
  const scenesBySubj: SetMap = new Map();
  const cardSubjects = new Set<string>();
  const explicitCatalogSubjects = new Set<string>();
  const markLinked = (set: Set<string>, id: string) => {
    for (const linked of linkedIdsOf(id)) set.add(linked);
  };
  const addTokens = (id: string, tokens: Iterable<string>) => {
    for (const linked of linkedIdsOf(id)) {
      for (const tok of tokens) addToSetMap(tokensBySubj, linked, tok);
    }
  };
  const addScene = (id: string, sceneId: string) => {
    for (const linked of linkedIdsOf(id)) addToSetMap(scenesBySubj, linked, sceneId);
  };

  for (const card of cards) {
    const cardId = typeof card.id === 'string' ? card.id.trim() : '';
    const type = typeof card.type === 'string' ? card.type : '';
    if (!cardId || (type && type !== 'character')) continue;
    markLinked(cardSubjects, cardId);
    const { tokens, hasExplicitAbilities } = collectAbilityTokensFromCard(card);
    if (hasExplicitAbilities) markLinked(explicitCatalogSubjects, cardId);
    if (tokens.size > 0) addTokens(cardId, tokens);
  }

  for (const subj of worldSnapshot?.subjects ?? []) {
    if (!subj?.subjectId || !asRecord(subj.state)) continue;
    const tokens = new Set<string>();
    collectStringValues(subj.state['abilities'], tokens);
    collectStringValues(subj.state['skills'], tokens);
    if (tokens.size > 0) {
      markLinked(explicitCatalogSubjects, subj.subjectId);
      addTokens(subj.subjectId, tokens);
    }
    const present = new Set<string>();
    collectStringValues(subj.state['presence_scene'], present);
    collectStringValues(subj.state['scenePresence'], present);
    for (const sid of present) addScene(subj.subjectId, sid);
  }

  for (const write of writes) {
    for (const patch of write.patches) {
      if (patch.axis !== 'physical' || patch.op === 'remove') continue;
      if (
        patch.path === '/abilities' ||
        patch.path === '/skills' ||
        patch.path.startsWith('/abilities/') ||
        patch.path.startsWith('/skills/')
      ) {
        const tokens = new Set<string>();
        collectStringValues(patch.value, tokens);
        const segs = patch.path.split('/').filter(Boolean);
        if (
          segs.length >= 2 &&
          patch.value !== false &&
          patch.value !== null &&
          patch.value !== 0
        ) {
          tokens.add(segs[segs.length - 1]!);
        }
        if (tokens.size > 0) {
          markLinked(explicitCatalogSubjects, patch.subjectId);
          addTokens(patch.subjectId, tokens);
        }
      }
    }
  }

  for (const scene of sceneNodes) {
    const sid = typeof scene.id === 'string' ? scene.id.trim() : '';
    if (!sid || !Array.isArray(scene.assetRefs)) continue;
    for (const ref of scene.assetRefs) {
      if (typeof ref === 'string' && ref.trim()) addScene(ref, sid);
    }
  }

  const profiles = new Map<string, CharacterAbilityProfile>();
  for (const subjectId of new Set<string>([
    ...tokensBySubj.keys(),
    ...scenesBySubj.keys(),
    ...cardSubjects,
  ])) {
    const presentSceneIds = [...(scenesBySubj.get(subjectId) ?? [])];
    const softUnstructuredCard =
      cardSubjects.has(subjectId) && !explicitCatalogSubjects.has(subjectId);
    profiles.set(subjectId, {
      subjectId,
      abilityTokens: [...(tokensBySubj.get(subjectId) ?? [])],
      ...(presentSceneIds.length > 0 ? { presentSceneIds } : {}),
      ...(softUnstructuredCard ? { hasStructuredAbilities: false } : {}),
    });
  }
  return profiles;
}

function ingestBeliefViews(
  views: readonly CharacterBeliefView[],
  linkedIdsOf: (id: string) => readonly string[],
  known: SetMap,
  rumors: SetMap,
): void {
  for (const view of views) {
    if (!view || typeof view.characterSubjectId !== 'string' || !Array.isArray(view.facts))
      continue;
    const linked = linkedIdsOf(view.characterSubjectId);
    for (const fact of view.facts) {
      const fk = typeof fact?.path === 'string' ? normalizeEpistemicFactKey(fact.path) : '';
      if (fk) {
        const target =
          fact.status === 'believes_true' && fact.acquisitionTier !== 'RUMOR_FALSE'
            ? known
            : fact.status === 'believes_true' ||
                fact.status === 'suspects' ||
                fact.status === 'believes_false'
              ? rumors
              : undefined;
        if (target) for (const id of linked) addToSetMap(target, id, fk);
      }
      for (const rumor of Array.isArray(fact?.conflictRumors) ? fact.conflictRumors : []) {
        const rk =
          typeof rumor?.factPath === 'string' ? normalizeEpistemicFactKey(rumor.factPath) : '';
        if (rk) for (const id of linked) addToSetMap(rumors, id, rk);
      }
    }
  }
}

function assemblePriorCognition(
  run: RunSnapshot,
  worldSnapshot: WorldStateSnapshot | undefined,
  linkedIdsOf: (id: string) => readonly string[],
): { priorKnownBySubject: SetMap; priorRumorOrBeliefBySubject: SetMap } {
  const priorKnownBySubject: SetMap = new Map();
  const priorRumorOrBeliefBySubject: SetMap = new Map();
  const rawCognition = asRecord(run.artifacts['cognition_snapshot']);
  const characters = Array.isArray(rawCognition?.characters)
    ? (rawCognition as unknown as CognitionSnapshot).characters
    : [];
  if (characters.length > 0) {
    ingestBeliefViews(characters, linkedIdsOf, priorKnownBySubject, priorRumorOrBeliefBySubject);
    return { priorKnownBySubject, priorRumorOrBeliefBySubject };
  }
  const fallbackViews: CharacterBeliefView[] = [];
  for (const subj of worldSnapshot?.subjects ?? []) {
    if (!subj?.subjectId || !asRecord(subj.state)) continue;
    const view = projectBeliefStatus(subj.state, subj.subjectId);
    if (view.facts.length > 0) fallbackViews.push(view);
  }
  if (fallbackViews.length > 0) {
    ingestBeliefViews(fallbackViews, linkedIdsOf, priorKnownBySubject, priorRumorOrBeliefBySubject);
  }
  return { priorKnownBySubject, priorRumorOrBeliefBySubject };
}

function assembleConcealedFactKeys(
  run: RunSnapshot,
  episodeId: string | undefined,
  sceneNodes: readonly SceneNode[],
): Set<string> {
  const concealed = new Set<string>();
  const addNorm = (raw: unknown) => {
    if (typeof raw !== 'string') return;
    const key = normalizeEpistemicFactKey(raw);
    if (key) concealed.add(key);
  };
  const explicit = run.artifacts['concealed_fact_keys'];
  if (Array.isArray(explicit) || explicit instanceof Set) {
    for (const item of explicit) addNorm(item);
  }
  const rawInfo = asRecord(readProjectArtifact(run, 'info_release_map'));
  const infoMap =
    rawInfo && Array.isArray(rawInfo.entries) ? (rawInfo as unknown as InfoReleaseMap) : undefined;
  if (infoMap) {
    const episodeSceneIds = new Set(sceneNodes.map((n) => n.id));
    for (const entry of infoMap.entries) {
      if (!entry || !Array.isArray(entry.withhold) || entry.withhold.length === 0) continue;
      const matches =
        !episodeId ||
        entry.episodeId === episodeId ||
        episodeSceneIds.has(entry.sceneRef) ||
        (!entry.episodeId && episodeSceneIds.size === 0);
      if (matches) for (const item of entry.withhold) addNorm(item);
    }
  }
  return concealed;
}

/** 23 步与 8 步共用的入库前固定点认知门控桥接：装配角色能力、在场与前章认知，过滤拒收项并返回可审计结果。 */
export function applyEpistemicAdmissionGateToWrites<T extends EpistemicGateableWrite>(
  input: ApplyEpistemicAdmissionGateInput<T>,
): ApplyEpistemicAdmissionGateResult<T> {
  const { run, writes } = input;
  const episodeId = input.episodeId ?? resolveEpisodeId(run.artifacts['chapter_brief_input']);
  const rawCards = readProjectArtifact(run, 'asset_cards');
  const cards = Array.isArray(rawCards)
    ? rawCards.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)))
    : [];
  const rawSnap = asRecord(run.artifacts['world_state_snapshot']);
  const worldSnapshot =
    rawSnap && Array.isArray(rawSnap.subjects)
      ? (rawSnap as unknown as WorldStateSnapshot)
      : undefined;
  const rawGraph = asRecord(readProjectArtifact(run, 'scene_graph'));
  const sceneGraph =
    rawGraph && Array.isArray(rawGraph.nodes) ? (rawGraph as unknown as SceneGraph) : undefined;
  const sceneNodes = selectEpisodeSceneNodes(sceneGraph, episodeId);
  const linkedIdsOf = buildSubjectLinkResolver(cards, writes);

  const abilityProfilesBySubject = assembleAbilityProfiles(
    cards,
    worldSnapshot,
    sceneNodes,
    writes,
    linkedIdsOf,
  );
  const { priorKnownBySubject, priorRumorOrBeliefBySubject } = assemblePriorCognition(
    run,
    worldSnapshot,
    linkedIdsOf,
  );
  const concealedFactKeys = assembleConcealedFactKeys(run, episodeId, sceneNodes);
  const verifiedGroundingPatchKeys = collectVerifiedGroundingPatchKeys(run, writes);
  const sameChapterActiveSubjects = collectSameChapterActiveSubjects(writes, linkedIdsOf);

  const { acceptedPatchesBySlice, audit } = evaluateEpistemicAdmissionGate({
    writes: writes.map((w) => ({
      sliceId: sliceIdOf(w),
      storyTime: storyTimeOf(w),
      patches: w.patches,
    })),
    priorKnownBySubject,
    priorRumorOrBeliefBySubject,
    abilityProfilesBySubject,
    ...(concealedFactKeys.size > 0 ? { concealedFactKeys } : {}),
    ...(verifiedGroundingPatchKeys.size > 0 ? { verifiedGroundingPatchKeys } : {}),
    ...(sameChapterActiveSubjects.size > 0 ? { sameChapterActiveSubjects } : {}),
  });

  const gatedWrites: T[] = [];
  const patchIndexMapBySlice = new Map<string, Map<number, number>>();
  for (const write of writes) {
    const sid = sliceIdOf(write);
    const accepted = acceptedPatchesBySlice.get(sid) ?? [];
    const idxMap = new Map<number, number>();
    let nextIdx = 0;
    for (let origIdx = 0; origIdx < write.patches.length; origIdx += 1) {
      if (nextIdx < accepted.length && write.patches[origIdx] === accepted[nextIdx]) {
        idxMap.set(origIdx, nextIdx++);
      }
    }
    patchIndexMapBySlice.set(sid, idxMap);
    if (accepted.length > 0) gatedWrites.push({ ...write, patches: accepted } as T);
  }

  if (audit.rejectedCount > 0) {
    logger.warn(
      {
        episodeId,
        evaluatedCount: audit.evaluatedCount,
        rejectedCount: audit.rejectedCount,
        rejections: audit.rejections.map((r) => `${r.subjectId}:${r.path}:${r.reason}`),
      },
      'epistemic-admission-gate: rejected cognitive patches before persistence',
    );
  }
  return { gatedWrites, audit, patchIndexMapBySlice };
}

/** 门控剔除部分认知补丁后，同步重映射或剔除指向被拒补丁的 sourceAnnotationCandidates 索引，防止索引漂移。 */
export function remapAnnotationCandidatesForGatedWrites(
  candidates: AnnotationCandidates,
  patchIndexMapBySlice: ReadonlyMap<string, ReadonlyMap<number, number>>,
  rejectedCount: number,
): AnnotationCandidates {
  if (rejectedCount === 0 || candidates.length === 0) return candidates;
  const remapped: AnnotationCandidates = [];
  for (const item of candidates) {
    const idxMap = patchIndexMapBySlice.get(item.sliceId);
    const wp = item.annotation.worldPatch;
    const wpt = item.annotation.worldPatchTime;
    const mappedWp = wp ? idxMap?.get(wp.patchIndex) : undefined;
    const mappedWpt = wpt ? idxMap?.get(wpt.patchIndex) : undefined;
    if ((wp && mappedWp === undefined) || (wpt && mappedWpt === undefined)) continue;
    remapped.push({
      ...item,
      annotation: {
        ...item.annotation,
        ...(wp && mappedWp !== undefined ? { worldPatch: { ...wp, patchIndex: mappedWp } } : {}),
        ...(wpt && mappedWpt !== undefined
          ? { worldPatchTime: { ...wpt, patchIndex: mappedWpt } }
          : {}),
      },
    });
  }
  return remapped;
}
