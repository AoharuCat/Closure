import { useMemo, useState, type ReactElement } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { AuthorPulse } from '@closure/shared-contracts/contracts/author-taste-constants';
import {
  extractAuthorPulseFromPoint,
  resolveEmotionCurveMixed,
  resolvePacingCurveMixed,
  resolveSceneChapterIndices,
  type EmotionPoint,
  type PacingPoint,
  type SceneGraph,
} from '@closure/shared-contracts/renderer';
import { Button, FluentIcon, Switch } from '../../../shared/components/fluent';
import { EmptyState } from '../../../shared/components/shells';
import { useI18n } from '../../../shared/i18n/useI18n';
import { useAppStore } from '../../../shared/store/appStore';
import { useMacroReviewStore } from '../../../shared/store/macroReviewStore';
import { resolveUiAllowAdult } from '../../craft/craftHubNavigation';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../../tour/sandboxGuard';
import { isRecordAllowedForScope } from '../stream/streamModelHelpers';
import {
  asEmotionCurve,
  asEpisodes,
  asPacingCurve,
  computeEmotionWorkbenchStats,
  effectiveVad,
  EmotionBookMetaStrip,
  EmotionRowEditor,
  filterEmotionPointCharacters,
  upsertByRef,
  type EpisodeRowLite,
} from './EmotionRowEditor';

export interface EmotionPacingWorkbenchProps {
  onSelectScene: (sceneId: string) => void;
  onJumpToStreamChapter?: (chapterIndex: number) => void;
}

export function EmotionPacingWorkbench({
  onSelectScene,
  onJumpToStreamChapter,
}: EmotionPacingWorkbenchProps): ReactElement {
  const {
    rawEmotion,
    rawPacing,
    rawEpisodes,
    rawOutline,
    rawSceneGraph,
    rawBrief,
    rawAssetCards,
    projectWritingRulesByPath,
    locale,
    project,
    updateField,
  } = useAppStore(
    useShallow((s) => ({
      rawEmotion: s.creativeFields.emotion_curve,
      rawPacing: s.creativeFields.pacing_curve,
      rawEpisodes: s.creativeFields.episode_outlines,
      rawOutline: s.creativeFields.outline,
      rawSceneGraph: s.creativeFields.scene_graph,
      rawBrief: s.creativeFields.creative_brief,
      rawAssetCards: s.creativeFields.asset_cards,
      projectWritingRulesByPath: s.projectWritingRulesByPath,
      locale: s.resolvedLocale,
      project: s.currentProject,
      updateField: s.updateField,
    })),
  );
  const macroItems = useMacroReviewStore((s) => s.items);
  const pulsePreview = useMacroReviewStore((s) => s.pulsePreview);
  const { t, tOr } = useI18n(locale);
  const isSandbox = isSandboxShowcaseMeta(project);
  const allowAdult = useMemo(
    () => resolveUiAllowAdult(project, projectWritingRulesByPath),
    [project, projectWritingRulesByPath],
  );

  const restrictedCharRefs = useMemo(() => {
    const blocked = new Set<string>();
    if (allowAdult || !Array.isArray(rawAssetCards)) return blocked;
    for (const item of rawAssetCards) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (rec.type !== 'character') continue;
      if (isRecordAllowedForScope(rec, false)) continue;
      if (typeof rec.id === 'string' && rec.id.trim()) blocked.add(rec.id.trim());
      if (typeof rec.name === 'string' && rec.name.trim()) blocked.add(rec.name.trim());
    }
    return blocked;
  }, [rawAssetCards, allowAdult]);

  const [showRuler, setShowRuler] = useState(true);
  const [showL2, setShowL2] = useState(true);
  const [expandedEpId, setExpandedEpId] = useState<string | null>(null);

  const emotionCurve = useMemo(() => asEmotionCurve(rawEmotion), [rawEmotion]);
  const pacingCurve = useMemo(() => asPacingCurve(rawPacing), [rawPacing]);
  const episodes = useMemo(() => asEpisodes(rawEpisodes), [rawEpisodes]);
  const sceneGraph = useMemo(
    () =>
      rawSceneGraph && typeof rawSceneGraph === 'object'
        ? (rawSceneGraph as SceneGraph)
        : undefined,
    [rawSceneGraph],
  );
  const phases = useMemo(() => {
    const raw = (rawOutline as { phases?: unknown } | null)?.phases;
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((p): p is { id: string } => Boolean(p && typeof p === 'object' && 'id' in p))
      .map((p) => ({ id: String(p.id) }));
  }, [rawOutline]);

  const mixedEmotion = useMemo(
    () => resolveEmotionCurveMixed(emotionCurve, sceneGraph, episodes, phases),
    [emotionCurve, sceneGraph, episodes, phases],
  );
  const mixedPacing = useMemo(
    () => resolvePacingCurveMixed(pacingCurve, sceneGraph, episodes, phases),
    [pacingCurve, sceneGraph, episodes, phases],
  );

  const firstSceneByChapter = useMemo(() => {
    const map = new Map<number, string>();
    for (const node of sceneGraph?.nodes ?? []) {
      for (const idx of resolveSceneChapterIndices(node, episodes)) {
        if (!map.has(idx)) map.set(idx, node.id);
      }
    }
    return map;
  }, [sceneGraph, episodes]);

  const l2PullByChapter = useMemo(() => {
    const map = new Map<string, { score: number; note?: string }>();
    const add = (pulses: Array<{ chapterId: string; pullScore: number; note?: string }>) => {
      for (const p of pulses) {
        if (!map.has(p.chapterId)) map.set(p.chapterId, { score: p.pullScore, note: p.note });
      }
    };
    if (pulsePreview?.report.layer2?.chapterPulses) add(pulsePreview.report.layer2.chapterPulses);
    for (const item of macroItems) {
      if (item.report.layer2?.chapterPulses) add(item.report.layer2.chapterPulses);
    }
    return map;
  }, [macroItems, pulsePreview]);

  const stats = useMemo(
    () =>
      computeEmotionWorkbenchStats(
        episodes,
        mixedEmotion.byChapter,
        rawBrief,
        allowAdult,
        restrictedCharRefs,
      ),
    [episodes, mixedEmotion, rawBrief, allowAdult, restrictedCharRefs],
  );

  const labelForPulse = (p: AuthorPulse): string => {
    const key = `outlinePage.screenwriting.episodeBudget.pulse_${p}`;
    const res = t(key);
    if (res !== key) return res;
    if (p === 'skip') return tOr('structure.v3.pulseSkip', '略过过门');
    if (p === 'fond') return tOr('structure.v3.pulseFond', '顺手偏爱');
    if (p === 'obsessed') return tOr('structure.v3.pulseObsessed', '倾注执念');
    return tOr('structure.v3.pulseCraft', '稳妥主干');
  };

  const guardWrite = (): boolean => {
    if (!isSandbox) return true;
    notifySandboxReadonly(locale);
    return false;
  };

  const patchEmotion = (ep: EpisodeRowLite, patch: Partial<EmotionPoint>) => {
    if (!guardWrite()) return;
    const existing = mixedEmotion.byChapter.get(ep.index);
    const refId = existing?.refId ?? ep.id;
    const base: EmotionPoint = existing ? { ...existing, refId } : { refId, characters: [] };
    updateField('emotion_curve', {
      ...emotionCurve,
      points: upsertByRef(emotionCurve.points, { ...base, ...patch }),
    });
  };

  const patchPacing = (ep: EpisodeRowLite, patch: Partial<PacingPoint>) => {
    if (!guardWrite()) return;
    const existing = mixedPacing.byChapter.get(ep.index);
    const refId = existing?.refId ?? ep.id;
    const base: PacingPoint = existing ? { ...existing, refId } : { refId, intensity: 5 };
    updateField('pacing_curve', {
      ...pacingCurve,
      points: upsertByRef(pacingCurve.points, { ...base, ...patch }),
    });
  };

  const updateList = (
    key: 'emotional_promises' | 'catharsis_points',
    add?: string,
    del?: string,
  ) => {
    if (!guardWrite()) return;
    const prev = emotionCurve[key] ?? [];
    if (del !== undefined) {
      updateField('emotion_curve', { ...emotionCurve, [key]: prev.filter((x) => x !== del) });
      return;
    }
    const val = add?.trim();
    if (!val || prev.includes(val)) return;
    updateField('emotion_curve', { ...emotionCurve, [key]: [...prev, val] });
  };

  if (episodes.length === 0) {
    return (
      <div className="flow-wb-body">
        <EmptyState
          icon={<FluentIcon name="dataUsage" width={24} height={24} />}
          title={tOr('structure.v3.emotionEmptyTitle', '暂无可编排的章节')}
          description={tOr(
            'structure.v3.emotionEmptyDesc',
            '先在大纲或叙事流建立章节后，即可在此维护双极情绪蓄水池、四维节奏与作者热力。',
          )}
        />
      </div>
    );
  }

  return (
    <div className="flow-wb-body" data-testid="emotion-pacing-workbench">
      <div className="flow-wb-banner">
        <div className="flow-wb-banner__left">
          <FluentIcon name="dataUsage" width={14} height={14} />
          <span className="flow-wb-tabular">
            {tOr(
              'structure.v3.emotionSummary',
              '共 {count} 章 · 压爽比 1:{ratio} · 执念高光 {obsessed} 章',
              { count: episodes.length, ratio: stats.ratio, obsessed: stats.obsessedCount },
            )}
          </span>
          {stats.coldStreak !== null && (
            <span className="flow-wb-alert-chip" data-testid="cold-craft-alert">
              <FluentIcon name="warning" width={12} height={12} />
              {tOr(
                'structure.v3.coldCraftWarning',
                '连续 {count} 章常规工期，建议穿插偏爱或执念高光',
                { count: stats.coldStreak },
              )}
            </span>
          )}
        </div>
        <div className="flow-wb-banner__legend">
          <span className="flow-wb-legend-item">
            <span className="flow-wb-swatch flow-wb-swatch--compress" />
            {tOr('structure.v3.legendCompress', '压抑蓄压')}
          </span>
          <span className="flow-wb-legend-item">
            <span className="flow-wb-swatch flow-wb-swatch--rebound" />
            {tOr('structure.v3.legendRebound', '释放爽点')}
          </span>
          {showRuler && (
            <span className="flow-wb-legend-item">
              <span className="flow-wb-swatch flow-wb-swatch--ruler" />
              {tOr('structure.v3.legendRuler', '商业标尺安全带')}
            </span>
          )}
          <Switch
            checked={showRuler}
            onChange={(_, d) => setShowRuler(d.checked)}
            label={tOr('structure.v3.toggleRuler', '标尺带')}
          />
          <Switch
            checked={showL2}
            onChange={(_, d) => setShowL2(d.checked)}
            label={tOr('structure.v3.toggleL2Pulse', '追读脉冲')}
          />
        </div>
      </div>

      <EmotionBookMetaStrip
        emotionCurve={emotionCurve}
        episodes={episodes}
        tOr={tOr}
        onUpdateList={updateList}
      />

      <div
        className="ep-table"
        role="region"
        aria-label={tOr('structure.v3.subTabEmotion', '情绪与节奏')}
      >
        <div className="ep-thead">
          <div>{tOr('structure.v3.colChapter', '章节')}</div>
          <div>{tOr('structure.v3.colReaderTrack', '读者情绪蓄水池与四维节奏')}</div>
          <div>{tOr('structure.v3.colAuthorTrack', '作者情绪流与追读脉冲')}</div>
        </div>
        {episodes.map((ep) => {
          const ePt = filterEmotionPointCharacters(
            mixedEmotion.byChapter.get(ep.index),
            allowAdult,
            restrictedCharRefs,
          );
          const pPt = mixedPacing.byChapter.get(ep.index);
          const vad = effectiveVad(ePt);
          const valence = vad?.v ?? null;
          const pct = valence !== null ? Math.min(50, Math.round(Math.abs(valence) * 50)) : 0;
          const pulseMeta = extractAuthorPulseFromPoint(ePt);
          const pulse = pulseMeta.authorPulse;
          const isDual =
            (pulseMeta.plotSignificance === 'turning_point' ||
              ep.dramaticBudget === 'heavy_dramatize') &&
            (pulse === 'fond' || pulse === 'obsessed');
          const l2 = l2PullByChapter.get(ep.id);
          const linkedSceneId = firstSceneByChapter.get(ep.index);
          const isExpanded = expandedEpId === ep.id;

          return (
            <div className="ep-row-wrap" key={ep.id} data-emotion-episode={ep.id}>
              <div className={`ep-row${isExpanded ? ' is-selected' : ''}`}>
                <div className="ep-ch-col">
                  <div className="ep-ch-head">
                    <Button
                      appearance="subtle"
                      size="small"
                      onClick={() => {
                        if (onJumpToStreamChapter) onJumpToStreamChapter(ep.index);
                        else if (linkedSceneId) onSelectScene(linkedSceneId);
                      }}
                    >
                      <span className="flow-wb-tabular">
                        {tOr('structure.v3.chapterNo', '第 {num} 章', { num: ep.index + 1 })}
                      </span>
                    </Button>
                    <Button
                      appearance="subtle"
                      size="small"
                      aria-expanded={isExpanded}
                      data-testid={`emotion-edit-${ep.id}`}
                      icon={<FluentIcon name="edit" width={14} height={14} />}
                      aria-label={tOr('structure.v3.editEmotionRow', '编辑本章情绪与节奏')}
                      onClick={() => setExpandedEpId(isExpanded ? null : ep.id)}
                    />
                  </div>
                  <span className="ep-ch-title" title={ep.title}>
                    {ep.title || tOr('structure.v3.untitledChapter', '未命名章节')}
                  </span>
                </div>
                <div className="ep-reservoir-col">
                  <div className="ep-bar-row">
                    <div className="ep-bar-outer">
                      {showRuler && <span className="ep-ruler-band" aria-hidden="true" />}
                      <span className="ep-zero-axis" aria-hidden="true" />
                      {valence !== null && valence < 0 && (
                        <span className="ep-bar-neg" style={{ width: `${pct}%` }} />
                      )}
                      {valence !== null && valence > 0 && (
                        <span className="ep-bar-pos" style={{ width: `${pct}%` }} />
                      )}
                      {valence === null && ePt?.sceneMood && (
                        <span className="ep-bar-semantic" aria-hidden="true" />
                      )}
                    </div>
                    <span className="ep-bar-val flow-wb-tabular">
                      {valence !== null
                        ? valence > 0
                          ? `+${valence.toFixed(2)}`
                          : valence.toFixed(2)
                        : '—'}
                    </span>
                  </div>
                  {ePt?.sceneMood || ePt?.characters?.length ? (
                    <div className="ep-meta-row flow-wb-tabular">
                      {ePt?.sceneMood && (
                        <span className="ep-tag ep-tag--mood">{ePt.sceneMood}</span>
                      )}
                      {ePt?.characters?.length ? (
                        <span className="ep-tag">
                          {tOr('structure.v3.charMoodCount', '{count} 角色情绪', {
                            count: ePt.characters.length,
                          })}
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                  <div className="ep-pacing-line flow-wb-tabular">
                    {pPt
                      ? tOr(
                          'structure.v3.pacing4Dim',
                          '强 {intensity} · 密 {info} · 动 {action} · 缓 {recovery}',
                          {
                            intensity: pPt.intensity,
                            info: pPt.informationDensity ?? '—',
                            action: pPt.actionLevel ?? '—',
                            recovery: pPt.recoveryLevel ?? '—',
                          },
                        )
                      : tOr('structure.v3.noPacingPoint', '尚未设置节奏点')}
                  </div>
                </div>
                <div className="ep-author-col">
                  <div className="ep-author-badges">
                    <span className={`ep-tag ep-tag--${pulse}`}>{labelForPulse(pulse)}</span>
                    {pulseMeta.expandWordBudget && (
                      <span className="ep-tag">
                        {tOr('structure.v3.expandBudgetChip', '1.5×扩容')}
                      </span>
                    )}
                    {isDual && (
                      <span className="ep-tag ep-tag--fond">
                        {tOr('structure.v3.dualClimaxChip', '双高潮')}
                      </span>
                    )}
                    {showL2 && l2 && (
                      <span className="ep-tag ep-tag--l2 flow-wb-tabular" title={l2.note}>
                        {tOr('structure.v3.l2PullChip', '追读 {score}', {
                          score: l2.score.toFixed(1),
                        })}
                      </span>
                    )}
                    {linkedSceneId && (
                      <Button
                        appearance="outline"
                        size="small"
                        className="ep-locate-btn"
                        onClick={() => onSelectScene(linkedSceneId)}
                      >
                        {tOr('structure.v3.locateScene', '看场景')}
                      </Button>
                    )}
                  </div>
                  <span className="ep-author-note" title={pulseMeta.authorImpulseNote}>
                    {pulseMeta.authorImpulseNote ||
                      tOr('structure.v3.noImpulseNote', '暂无执笔注记')}
                  </span>
                </div>
              </div>
              {isExpanded && (
                <EmotionRowEditor
                  ep={ep}
                  ePt={ePt}
                  pPt={pPt}
                  vad={vad}
                  pulse={pulse}
                  isDual={isDual}
                  labelForPulse={labelForPulse}
                  tOr={tOr}
                  onPatchEmotion={patchEmotion}
                  onPatchPacing={patchPacing}
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
