import type { CharacterNpcAutonomy } from './creativeFields/assetCardDomainFields';
import type { GoldenFingerSuppressionArc } from './creativeFields/assetCardUnionSchema';

export interface StageResolutionContextInput {
  targetOrdinal?: number;
  targetChapterId?: string;
  targetEpisodeId?: string;
  targetPhaseId?: string;
  targetVolumeIndex?: number;
  activeTurningPointRefs?: readonly string[];
  activeSceneIds?: readonly string[];
}

export function formatNpcAutonomyLine(
  npcAutonomy: CharacterNpcAutonomy | null | undefined,
  hideAuthorSecrets = false,
): string | null {
  if (!npcAutonomy) return null;
  const parts: string[] = [];
  if (npcAutonomy.independentAgenda?.trim()) {
    parts.push(`独立目标：${npcAutonomy.independentAgenda.trim()}`);
  }
  if (npcAutonomy.localSuperiority?.trim()) {
    parts.push(`局部专长：${npcAutonomy.localSuperiority.trim()}`);
  }
  if (npcAutonomy.resourceCeiling?.trim()) {
    parts.push(`资源上限：${npcAutonomy.resourceCeiling.trim()}`);
  }
  if (!hideAuthorSecrets && npcAutonomy.flipPrerequisites?.trim()) {
    parts.push(`反转条件：${npcAutonomy.flipPrerequisites.trim()}`);
  }
  return parts.length > 0 ? `配角自主性与防降智：${parts.join('；')}` : null;
}

const SUPPRESSION_MODE_LABELS: Record<GoldenFingerSuppressionArc['suppressionMode'], string> = {
  full_seal: '完全休眠封禁',
  downgraded_subaccount: '大号封禁留低配',
  backlash_inverted: '强调反噬',
  stolen_contested: '被夺争夺中',
};

export function formatSuppressionArcsLine(
  arcs: readonly GoldenFingerSuppressionArc[] | undefined,
  hideAuthorSecrets = false,
): string | null {
  if (!arcs || arcs.length === 0) return null;
  const visibleArcs = hideAuthorSecrets
    ? arcs.filter((arc) => Boolean(arc.currentlyActive || arc.active))
    : arcs;
  if (visibleArcs.length === 0) return null;
  const segments = visibleArcs.map((arc) => {
    const isNowActive = Boolean(arc.currentlyActive || arc.active);
    const scopeParts: string[] = [];
    if (!hideAuthorSecrets) {
      if (arc.volumeIndex !== undefined) scopeParts.push(`第${arc.volumeIndex}卷`);
      if (arc.phaseRef?.trim()) scopeParts.push(`卷=${arc.phaseRef.trim()}`);
      if (arc.fromEpisodeId || arc.toEpisodeId) {
        scopeParts.push(`${arc.fromEpisodeId ?? '?'}~${arc.toEpisodeId ?? '?'}`);
      }
    }
    const statusTag = isNowActive
      ? '当前生效'
      : scopeParts.length > 0
        ? `规划区间(${scopeParts.join('/')})`
        : '待触发';
    const details: string[] = [
      `${arc.title}[${statusTag}·${SUPPRESSION_MODE_LABELS[arc.suppressionMode]}]`,
    ];
    if (!hideAuthorSecrets && arc.triggerCondition?.trim()) {
      details.push(`诱因=${arc.triggerCondition.trim()}`);
    }
    if (arc.forbiddenCapabilities.length > 0) {
      details.push(`禁用=${arc.forbiddenCapabilities.join('、')}`);
    }
    if (arc.protagonistFallbackMeans?.trim()) {
      details.push(`无挂依靠=${arc.protagonistFallbackMeans.trim()}`);
    }
    if (!hideAuthorSecrets && arc.postEvolutionNote?.trim()) {
      details.push(`解封进化=${arc.postEvolutionNote.trim()}`);
    }
    return details.join('，');
  });
  return `外挂封禁与低谷破局：${segments.join(' ｜ ')}`;
}

export function hasStageResolutionContext(options?: StageResolutionContextInput): boolean {
  if (!options) return false;
  return Boolean(
    options.targetOrdinal !== undefined ||
      options.targetChapterId ||
      options.targetEpisodeId ||
      options.targetPhaseId ||
      options.targetVolumeIndex !== undefined ||
      (options.activeTurningPointRefs && options.activeTurningPointRefs.length > 0) ||
      (options.activeSceneIds && options.activeSceneIds.length > 0),
  );
}

export function shouldSkipDeltaViewField(
  cardType: string,
  deltaViewEnabled: boolean | undefined,
  fieldPath: string,
): boolean {
  return (
    cardType === 'character' && Boolean(deltaViewEnabled) && fieldPath === 'personality.coreTraits'
  );
}

export function buildCompressedLocationBridgeLine(
  name: string,
  region: string | null,
  tone: string | null,
): string {
  return `空间定位锚：${[name, region ? `方位=${region}` : '', tone ? `基调=${tone}` : ''].filter(Boolean).join(' · ')}`;
}
