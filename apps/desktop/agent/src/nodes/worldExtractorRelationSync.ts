import type { AssetCard, RelationshipGraph } from '@closure/shared-contracts';
import type { RunSnapshot } from '../contracts/run';
import { executeChainToolCall } from '../gateway';
import { logger } from '../logger';
import { currentChainNodeScope } from '../runtime/chainNodeScope';
import { registry } from '../tool/registry';
import { currentNativeChapterOperation } from './native-chapter-operation';
import {
  resolvePostWriteDualTrackPolicy,
  sanitizeRelationActionsForFactsOnly,
} from './postWriteDualTrackPolicy';
import type { MergedWorldWrite } from './world-state-merge';

type RelationshipEdge = RelationshipGraph['edges'][number];

export type RelationshipGraphApplyAction =
  | {
      op: 'add_edge';
      edge: {
        from?: string;
        to?: string;
        fromCardId?: string;
        toCardId?: string;
        relationType: RelationshipEdge['relationType'];
        label?: string;
        polarity?: RelationshipEdge['polarity'];
        visibility?: RelationshipEdge['visibility'];
        emotionalOpenness?: RelationshipEdge['emotionalOpenness'];
        originalRelationType?: string;
        sourceRefs?: string[];
      };
    }
  | {
      op: 'update_edge';
      edgeId: string;
      patch: {
        relationType?: RelationshipEdge['relationType'];
        label?: string | null;
        polarity?: RelationshipEdge['polarity'] | null;
        visibility?: RelationshipEdge['visibility'] | null;
        emotionalOpenness?: RelationshipEdge['emotionalOpenness'] | null;
        originalRelationType?: string | null;
        sourceRefs?: string[];
      };
    }
  | {
      op: 'remove_edge';
      edgeId: string;
    };

export type RelationshipGraphApplier = (req: {
  actions: RelationshipGraphApplyAction[];
  reason?: string;
}) => Promise<void> | void;

export interface RelationshipGraphSyncSummary {
  actionsAttempted: number;
  applied: boolean;
  skippedReason?: string;
  error?: string;
}

function stripSubjectRefPrefix(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.startsWith('subject://') ? trimmed.slice('subject://'.length).trim() : trimmed;
}

function inferRelationTypeAndPolarity(rawText: string): {
  relationType: RelationshipEdge['relationType'];
  polarity: RelationshipEdge['polarity'];
} {
  const text = rawText.trim().toLowerCase();
  if (/(夫妻|父子|母女|父女|母子|兄妹|姐弟|兄弟|姐妹|亲属|家人|血缘|家族|family)/u.test(text)) {
    return { relationType: 'family', polarity: 'positive' };
  }
  if (/(恋|爱人|情侣|暗恋|暧昧|道侣|婚约|未婚|romance|lover)/u.test(text)) {
    return { relationType: 'romance', polarity: 'positive' };
  }
  if (/(师徒|师父|徒弟|弟子|导师|门徒|mentor|master|apprentice)/u.test(text)) {
    return { relationType: 'mentor', polarity: 'positive' };
  }
  if (/(敌|仇|死敌|对手|宿敌|反目|背叛|决裂|追杀|敌对|rivalry|enemy|hostile)/u.test(text)) {
    return { relationType: 'rivalry', polarity: 'negative' };
  }
  if (/(盟友|同盟|结盟|合作|伙伴|战友|挚友|好友|信任|和解|alliance|ally)/u.test(text)) {
    return { relationType: 'alliance', polarity: 'positive' };
  }
  if (/(债务|欠|恩情|人情|交易|契约|debt|owe)/u.test(text)) {
    return { relationType: 'debt', polarity: 'ambivalent' };
  }
  if (/(卧底|秘密|密谋|暗中|潜伏|内线|secret)/u.test(text)) {
    return { relationType: 'secret', polarity: 'ambivalent' };
  }
  if (/(从属|部下|下属|主仆|宗门|势力|组织|派系|帮派|organization|subordinate)/u.test(text)) {
    return { relationType: 'organization', polarity: 'neutral' };
  }
  return { relationType: 'custom', polarity: 'neutral' };
}

function parseEmotionalOpennessVal(v: unknown): RelationshipEdge['emotionalOpenness'] | undefined {
  if (typeof v !== 'string') return undefined;
  const norm = v.trim().toLowerCase();
  return norm === 'open' || norm === 'guarded' || norm === 'ajar' || norm === 'closed'
    ? norm
    : undefined;
}

function inferEmotionalOpennessFromText(
  text: string,
): RelationshipEdge['emotionalOpenness'] | undefined {
  if (!text) return undefined;
  if (/彻底疏离|心门紧闭|拒绝交心|冷绝|闭门不见/u.test(text)) return 'closed';
  if (/戒备|防备|提防|猜忌|留有余地/u.test(text)) return 'guarded';
  if (/半掩|留缝|松动一线|有所缓和|试探接纳/u.test(text)) return 'ajar';
  if (/敞开心扉|卸下心防|完全信任|推心置腹/u.test(text)) return 'open';
  return undefined;
}

/**
 * 从 E1/E2 合并后的世界状态写入集中提取关系轴增量，翻译为原生 `relationship_graph_apply` 动作。
 * 遵守节点/边 locked 作者锁定保护。
 */
export function extractRelationalGraphActionsFromWrites(
  writes: readonly MergedWorldWrite[],
  episodeId: string,
  options?: {
    existingGraph?: RelationshipGraph;
    assetCards?: readonly AssetCard[];
  },
): RelationshipGraphApplyAction[] {
  const subjectCardMap = new Map<string, string>();
  const knownCardIds = new Set<string>();
  for (const card of options?.assetCards ?? []) {
    if (card && typeof card.id === 'string' && card.id.trim()) {
      knownCardIds.add(card.id.trim());
    }
  }
  for (const write of writes) {
    for (const subj of write.subjects) {
      if (subj.sourceCardId && subj.sourceCardId.trim()) {
        subjectCardMap.set(subj.id, subj.sourceCardId.trim());
      }
    }
  }

  const resolveEndpoint = (rawId: string): { cardId?: string; nodeRef: string } => {
    const clean = stripSubjectRefPrefix(rawId);
    const mapped = subjectCardMap.get(clean) ?? subjectCardMap.get(rawId);
    if (mapped) return { cardId: mapped, nodeRef: mapped };
    if (knownCardIds.has(clean)) return { cardId: clean, nodeRef: clean };
    return { nodeRef: clean };
  };

  const graph = options?.existingGraph;
  const nodeToCard = new Map<string, string>();
  for (const node of graph?.nodes ?? []) {
    nodeToCard.set(node.id, node.assetCardId);
    nodeToCard.set(node.assetCardId, node.assetCardId);
  }
  const existingEdges = graph?.edges ?? [];
  const findExistingEdge = (fromRef: string, toRef: string): RelationshipEdge | undefined => {
    const fromCard = nodeToCard.get(fromRef) ?? fromRef;
    const toCard = nodeToCard.get(toRef) ?? toRef;
    return existingEdges.find((edge) => {
      const eFrom = nodeToCard.get(edge.from) ?? edge.from;
      const eTo = nodeToCard.get(edge.to) ?? edge.to;
      return (eFrom === fromCard && eTo === toCard) || (eFrom === toCard && eTo === fromCard);
    });
  };

  const actions: RelationshipGraphApplyAction[] = [];
  const dedupeKeys = new Set<string>();
  const pendingAddByPair = new Map<
    string,
    Extract<RelationshipGraphApplyAction, { op: 'add_edge' }>
  >();

  for (const write of writes) {
    for (const patch of write.patches) {
      if (patch.axis !== 'relational') continue;
      const patchPath = patch.path.trim();
      let targetRaw = '';
      let semanticLabel = '';
      let visibility: RelationshipEdge['visibility'] = 'public';
      let emotionalOpenness: RelationshipEdge['emotionalOpenness'];

      if (patchPath.startsWith('/relationship/')) {
        const sub = patchPath.slice('/relationship/'.length).trim();
        const unescapePtr = (seg: string) => seg.replace(/~1/g, '/').replace(/~0/g, '~');
        if (sub.endsWith('/emotionalOpenness') || sub.endsWith('/emotional_openness')) {
          targetRaw = unescapePtr(
            sub.replace(/\/(?:emotionalOpenness|emotional_openness)$/, '').trim(),
          );
          emotionalOpenness = parseEmotionalOpennessVal(patch.value);
          semanticLabel = patch.summary?.trim() ?? '';
        } else {
          targetRaw = unescapePtr(sub);
          if (typeof patch.value === 'string') {
            semanticLabel = patch.value.trim();
            emotionalOpenness =
              parseEmotionalOpennessVal(patch.value) ??
              inferEmotionalOpennessFromText(semanticLabel);
          } else if (
            patch.value &&
            typeof patch.value === 'object' &&
            !Array.isArray(patch.value)
          ) {
            const obj = patch.value as Record<string, unknown>;
            const objective = typeof obj.objective === 'string' ? obj.objective.trim() : '';
            const perceived =
              typeof obj.reader_perceived === 'string' ? obj.reader_perceived.trim() : '';
            semanticLabel = objective || perceived || (patch.summary?.trim() ?? '');
            emotionalOpenness =
              parseEmotionalOpennessVal(obj.emotionalOpenness ?? obj.emotional_openness) ??
              inferEmotionalOpennessFromText(semanticLabel);
            if (objective && perceived && objective !== perceived) {
              visibility = 'secret';
            }
          }
        }
      } else if (
        patchPath === '/allies' ||
        patchPath === '/enemies' ||
        patchPath === '/subordinates'
      ) {
        const valStr = typeof patch.value === 'string' ? patch.value.trim() : '';
        if (!valStr) continue;
        targetRaw = stripSubjectRefPrefix(valStr);
        semanticLabel =
          patchPath === '/allies' ? '盟友' : patchPath === '/enemies' ? '敌对' : '从属';
      } else {
        continue;
      }

      if (!targetRaw || !patch.subjectId) continue;
      const fromEp = resolveEndpoint(patch.subjectId);
      const toEp = resolveEndpoint(targetRaw);
      if (!fromEp.nodeRef || !toEp.nodeRef || fromEp.nodeRef === toEp.nodeRef) continue;

      const isOpennessPath =
        patchPath.endsWith('/emotionalOpenness') || patchPath.endsWith('/emotional_openness');
      const canonicalPair = [fromEp.nodeRef, toEp.nodeRef].sort().join('::');
      const pairKey = `${canonicalPair}::${patch.op}${isOpennessPath ? '::openness' : ''}`;
      if (dedupeKeys.has(pairKey)) continue;
      dedupeKeys.add(pairKey);

      const existing = findExistingEdge(fromEp.nodeRef, toEp.nodeRef);
      if (existing?.locked === true) continue;

      const sourceRefs = episodeId ? [episodeId] : [];

      if (patch.op === 'remove') {
        if (existing) {
          if (isOpennessPath) {
            const mergedSourceRefs = Array.from(
              new Set([...(existing.sourceRefs ?? []), ...sourceRefs]),
            );
            actions.push({
              op: 'update_edge',
              edgeId: existing.id,
              patch: { emotionalOpenness: null, sourceRefs: mergedSourceRefs },
            });
          } else {
            actions.push({ op: 'remove_edge', edgeId: existing.id });
          }
        } else if (isOpennessPath) {
          const pendingAdd = pendingAddByPair.get(canonicalPair);
          if (pendingAdd) {
            delete pendingAdd.edge.emotionalOpenness;
          }
        }
        continue;
      }

      if (isOpennessPath && !emotionalOpenness) {
        continue;
      }

      const labelText = semanticLabel || patch.summary?.trim() || '关系变更';
      const { relationType, polarity } = inferRelationTypeAndPolarity(labelText);
      const isOpennessOnlyPatch = isOpennessPath && Boolean(emotionalOpenness);

      if (existing) {
        const mergedSourceRefs = Array.from(
          new Set([...(existing.sourceRefs ?? []), ...sourceRefs]),
        );
        actions.push({
          op: 'update_edge',
          edgeId: existing.id,
          patch: isOpennessOnlyPatch
            ? { emotionalOpenness, sourceRefs: mergedSourceRefs }
            : {
                relationType,
                label: labelText,
                polarity,
                visibility,
                ...(emotionalOpenness ? { emotionalOpenness } : {}),
                originalRelationType: labelText,
                sourceRefs: mergedSourceRefs,
              },
        });
      } else {
        const pendingAdd = pendingAddByPair.get(canonicalPair);
        if (pendingAdd) {
          const mergedRefs = Array.from(
            new Set([...(pendingAdd.edge.sourceRefs ?? []), ...sourceRefs]),
          );
          if (isOpennessOnlyPatch) {
            pendingAdd.edge.emotionalOpenness = emotionalOpenness;
            pendingAdd.edge.sourceRefs = mergedRefs;
          } else {
            pendingAdd.edge.relationType = relationType;
            pendingAdd.edge.label = labelText;
            pendingAdd.edge.polarity = polarity;
            pendingAdd.edge.visibility = visibility;
            pendingAdd.edge.originalRelationType = labelText;
            pendingAdd.edge.sourceRefs = mergedRefs;
            if (emotionalOpenness) {
              pendingAdd.edge.emotionalOpenness = emotionalOpenness;
            }
          }
        } else {
          const addAction: Extract<RelationshipGraphApplyAction, { op: 'add_edge' }> = {
            op: 'add_edge',
            edge: {
              ...(fromEp.cardId ? { fromCardId: fromEp.cardId } : { from: fromEp.nodeRef }),
              ...(toEp.cardId ? { toCardId: toEp.cardId } : { to: toEp.nodeRef }),
              relationType,
              label: labelText,
              polarity,
              visibility,
              ...(emotionalOpenness ? { emotionalOpenness } : {}),
              originalRelationType: labelText,
              sourceRefs,
            },
          };
          pendingAddByPair.set(canonicalPair, addAction);
          actions.push(addAction);
        }
      }

      if (actions.length >= 64) break;
    }
    if (actions.length >= 64) break;
  }

  return actions;
}

export async function applyRelationalGraphDeltaAfterMerge(params: {
  run: RunSnapshot;
  episodeId: string;
  writes: readonly MergedWorldWrite[];
  applier?: RelationshipGraphApplier;
}): Promise<RelationshipGraphSyncSummary | undefined> {
  const { run, episodeId, writes, applier } = params;
  const dualTrackPolicy = resolvePostWriteDualTrackPolicy({
    projectPath: run.projectPath,
    artifacts: run.artifacts,
    episodeId,
  });
  if (dualTrackPolicy.shouldSkipPublicPostWrite) {
    return {
      actionsAttempted: 0,
      applied: false,
      skippedReason: dualTrackPolicy.canonMemoryPolicy,
    };
  }
  const existingGraph = run.artifacts['relationship_graph'] as RelationshipGraph | undefined;
  const rawCards = run.artifacts['asset_cards'];
  const assetCards = Array.isArray(rawCards) ? (rawCards as AssetCard[]) : undefined;
  const rawActions = extractRelationalGraphActionsFromWrites(writes, episodeId, {
    ...(existingGraph ? { existingGraph } : {}),
    ...(assetCards ? { assetCards } : {}),
  });
  const actions = dualTrackPolicy.shouldSanitizePublicPostWrite
    ? sanitizeRelationActionsForFactsOnly(rawActions)
    : rawActions;
  if (actions.length === 0) return undefined;

  const reason = episodeId
    ? `E1/E2 章节（${episodeId}）正文关系增量自动同步`
    : 'E1/E2 章节正文关系增量自动同步';

  if (applier) {
    try {
      await applier({ actions, reason });
      return { actionsAttempted: actions.length, applied: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn(
        { episodeId, err: msg },
        'world-merge-node: custom applyRelationshipGraph failed (continuing)',
      );
      return { actionsAttempted: actions.length, applied: false, error: msg };
    }
  }

  const tool = registry.get('relationship_graph_apply');
  if (!tool) {
    return {
      actionsAttempted: actions.length,
      applied: false,
      skippedReason: 'relationship_graph_apply tool not registered',
    };
  }

  try {
    const operation = currentNativeChapterOperation();
    const toolCtx =
      operation && operation.projectPath === run.projectPath
        ? operation.derivativeToolContext()
        : {
            projectPath: run.projectPath,
            sessionId: currentChainNodeScope()?.parentSessionId ?? '',
            abort: new AbortController().signal,
          };
    await executeChainToolCall({
      tool,
      toolId: 'relationship_graph_apply',
      params: { actions, reason },
      ctx: toolCtx,
      grant: { workflowId: 'chapter-chain', stage: 'relationship-graph-apply' },
    });
    return { actionsAttempted: actions.length, applied: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn(
      { episodeId, err: msg },
      'world-merge-node: relationship_graph_apply failed (continuing without blocking chapter chain)',
    );
    return { actionsAttempted: actions.length, applied: false, error: msg };
  }
}
