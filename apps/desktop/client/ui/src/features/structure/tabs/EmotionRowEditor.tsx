import { useEffect, useState, type ReactElement } from 'react';
import type {
  AuthorPulse,
  DualClimaxInChapterMode,
} from '@closure/shared-contracts/contracts/author-taste-constants';
import type {
  EmotionCharacter,
  EmotionCurve,
  EmotionPoint,
  PacingPoint,
  VadTriple,
} from '@closure/shared-contracts/renderer';
import {
  Badge,
  Button,
  Field,
  FluentIcon,
  Input,
  Switch,
  ToggleButton,
} from '../../../shared/components/fluent';
import { formatEmotionChipLabel, type EpisodeRowLite } from './emotionPacingModel';

export {
  asEmotionCurve,
  asEpisodes,
  asPacingCurve,
  COLD_STREAK_MIN,
  computeEmotionWorkbenchStats,
  effectiveVad,
  filterEmotionPointCharacters,
  formatEmotionChipLabel,
  upsertByRef,
  type EpisodeRowLite,
} from './emotionPacingModel';

export const AUTHOR_PULSE_KEYS: readonly AuthorPulse[] = ['skip', 'craft', 'fond', 'obsessed'];
const DUAL_MODES: readonly DualClimaxInChapterMode[] = ['split_beats', 'intertwined'];

export interface EmotionBookMetaStripProps {
  emotionCurve: EmotionCurve;
  episodes: readonly EpisodeRowLite[];
  tOr: (k: string, f: string, v?: Record<string, string | number>) => string;
  onUpdateList: (
    key: 'emotional_promises' | 'catharsis_points',
    add?: string,
    del?: string,
  ) => void;
}

export function EmotionBookMetaStrip({
  emotionCurve,
  episodes,
  tOr,
  onUpdateList,
}: EmotionBookMetaStripProps): ReactElement {
  const [newPromise, setNewPromise] = useState('');
  const [newCatharsis, setNewCatharsis] = useState('');

  const sections = [
    [
      'emotional_promises',
      'structure.v3.emotionalPromisesLabel',
      '全书情绪承诺',
      newPromise,
      setNewPromise,
      'structure.v3.addEmotionalPromise',
      '输入情绪承诺后回车',
    ],
    [
      'catharsis_points',
      'structure.v3.catharsisPointsLabel',
      '宣泄与爆点锚点',
      newCatharsis,
      setNewCatharsis,
      'structure.v3.addCatharsisPoint',
      '输入爆点锚点后回车',
    ],
  ] as const;

  return (
    <div className="ep-book-meta">
      {sections.map(([key, lblK, lblF, draft, setDraft, phK, phF]) => (
        <Field key={key} label={tOr(lblK, lblF)}>
          <div className="ep-chip-list">
            {(emotionCurve[key] ?? []).map((item) => (
              <Badge key={item} appearance="outline" size="small">
                {formatEmotionChipLabel(item, episodes, tOr)}
                <Button
                  appearance="subtle"
                  size="small"
                  aria-label={tOr('structure.v3.removeItem', '移除')}
                  icon={<FluentIcon name="close" width={12} height={12} />}
                  onClick={() => onUpdateList(key, undefined, item)}
                />
              </Badge>
            ))}
            <Input
              size="small"
              value={draft}
              placeholder={tOr(phK, phF)}
              onChange={(_, d) => setDraft(d.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && draft.trim()) {
                  onUpdateList(key, draft);
                  setDraft('');
                }
              }}
            />
          </div>
        </Field>
      ))}
    </div>
  );
}

const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));
const parseNum = (raw: string, fallback: number, min: number, max: number): number => {
  const v = Number(raw);
  return Number.isFinite(v) ? clamp(v, min, max) : fallback;
};

export interface EmotionRowEditorProps {
  ep: EpisodeRowLite;
  ePt?: EmotionPoint;
  pPt?: PacingPoint;
  vad: VadTriple | null;
  pulse: AuthorPulse;
  isDual: boolean;
  labelForPulse: (p: AuthorPulse) => string;
  tOr: (k: string, f: string, v?: Record<string, string | number>) => string;
  onPatchEmotion: (ep: EpisodeRowLite, patch: Partial<EmotionPoint>) => void;
  onPatchPacing: (ep: EpisodeRowLite, patch: Partial<PacingPoint>) => void;
}

export function EmotionRowEditor({
  ep,
  ePt,
  pPt,
  vad,
  pulse,
  isDual,
  labelForPulse,
  tOr,
  onPatchEmotion,
  onPatchPacing,
}: EmotionRowEditorProps): ReactElement {
  const [moodDraft, setMoodDraft] = useState(ePt?.sceneMood ?? '');
  const [newCharId, setNewCharId] = useState('');
  const [newCharMood, setNewCharMood] = useState('');
  const [newCharEnd, setNewCharEnd] = useState('');

  useEffect(() => {
    setMoodDraft(ePt?.sceneMood ?? '');
  }, [ep.id, ePt?.sceneMood]);

  const commitMood = () => {
    const trimmed = moodDraft.trim();
    if (trimmed !== (ePt?.sceneMood ?? '')) {
      onPatchEmotion(ep, { sceneMood: trimmed || undefined });
    }
  };

  const addCharMood = () => {
    if (!newCharId.trim() || !newCharMood.trim()) return;
    const entry: EmotionCharacter = {
      characterId: newCharId.trim(),
      emotion: newCharMood.trim(),
      ...(newCharEnd.trim() ? { emotionEnd: newCharEnd.trim() } : {}),
    };
    onPatchEmotion(ep, { characters: [...(ePt?.characters ?? []), entry] });
    setNewCharId('');
    setNewCharMood('');
    setNewCharEnd('');
  };

  return (
    <div className="ep-inline-editor" data-testid={`emotion-editor-${ep.id}`}>
      <Field label={tOr('structure.v3.sceneMoodLabel', '读者氛围词')}>
        <Input
          size="small"
          value={moodDraft}
          data-testid={`emotion-mood-${ep.id}`}
          placeholder={tOr('structure.v3.sceneMoodPlaceholder', '例如：冷峻蓄压 / 绝地反杀')}
          onChange={(_, d) => setMoodDraft(d.value)}
          onBlur={commitMood}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              commitMood();
            }
          }}
        />
      </Field>
      <Field label={tOr('structure.v3.vadVLabel', '效价 (-1 ~ 1)')}>
        <Input
          size="small"
          type="number"
          step="0.1"
          min="-1"
          max="1"
          value={vad ? String(vad.v) : ''}
          onChange={(_, d) =>
            onPatchEmotion(ep, {
              sceneVad: {
                v: parseNum(d.value, 0, -1, 1),
                a: vad?.a ?? 0,
                d: vad?.d ?? 0,
              },
            })
          }
        />
      </Field>
      <Field label={tOr('structure.v3.vadALabel', '唤醒 (-1 ~ 1)')}>
        <Input
          size="small"
          type="number"
          step="0.1"
          min="-1"
          max="1"
          value={vad ? String(vad.a) : ''}
          onChange={(_, d) =>
            onPatchEmotion(ep, {
              sceneVad: {
                v: vad?.v ?? 0,
                a: parseNum(d.value, 0, -1, 1),
                d: vad?.d ?? 0,
              },
            })
          }
        />
      </Field>
      <Field label={tOr('structure.v3.pacingIntensity', '冲突强度 (0-10)')}>
        <Input
          size="small"
          type="number"
          min="0"
          max="10"
          value={pPt ? String(pPt.intensity) : ''}
          onChange={(_, d) => onPatchPacing(ep, { intensity: parseNum(d.value, 5, 0, 10) })}
        />
      </Field>
      <Field label={tOr('structure.v3.pacingInfo', '信息密度 (0-10)')}>
        <Input
          size="small"
          type="number"
          min="0"
          max="10"
          value={pPt?.informationDensity !== undefined ? String(pPt.informationDensity) : ''}
          onChange={(_, d) =>
            onPatchPacing(ep, { informationDensity: parseNum(d.value, 5, 0, 10) })
          }
        />
      </Field>
      <Field label={tOr('structure.v3.pacingAction', '动作密度 (0-10)')}>
        <Input
          size="small"
          type="number"
          min="0"
          max="10"
          value={pPt?.actionLevel !== undefined ? String(pPt.actionLevel) : ''}
          onChange={(_, d) => onPatchPacing(ep, { actionLevel: parseNum(d.value, 5, 0, 10) })}
        />
      </Field>
      <Field label={tOr('structure.v3.pacingRecovery', '舒缓留白 (0-10)')}>
        <Input
          size="small"
          type="number"
          min="0"
          max="10"
          value={pPt?.recoveryLevel !== undefined ? String(pPt.recoveryLevel) : ''}
          onChange={(_, d) => onPatchPacing(ep, { recoveryLevel: parseNum(d.value, 5, 0, 10) })}
        />
      </Field>
      <div className="ep-inline-editor__full">
        <span>{tOr('structure.v3.authorPulseLabel', '作者热力')}</span>
        {AUTHOR_PULSE_KEYS.map((p) => (
          <ToggleButton
            key={p}
            size="small"
            checked={pulse === p}
            appearance={pulse === p ? 'primary' : 'outline'}
            data-testid={`emotion-pulse-${ep.id}-${p}`}
            onClick={() => onPatchEmotion(ep, { authorPulse: p })}
          >
            {labelForPulse(p)}
          </ToggleButton>
        ))}
        <Input
          size="small"
          value={ePt?.authorImpulseNote ?? ''}
          placeholder={tOr('structure.v3.impulseNotePlaceholder', '记下这一章最想写透的一笔')}
          onChange={(_, d) =>
            onPatchEmotion(ep, {
              authorImpulseNote: d.value.slice(0, 400) || undefined,
            })
          }
        />
      </div>
      {isDual && (
        <div className="ep-inline-editor__full">
          <span>{tOr('structure.v3.dualClimaxMode', '双高潮安排')}</span>
          {DUAL_MODES.map((m) => (
            <ToggleButton
              key={m}
              size="small"
              checked={(ePt?.dualClimaxInChapterMode ?? 'split_beats') === m}
              onClick={() => onPatchEmotion(ep, { dualClimaxInChapterMode: m })}
            >
              {m === 'split_beats'
                ? tOr('structure.v3.dualSplitBeats', '分拍递进')
                : tOr('structure.v3.dualIntertwined', '交织并进')}
            </ToggleButton>
          ))}
          <Switch
            checked={ePt?.expandWordBudget === true}
            label={tOr('structure.v3.expandWordBudget', '放宽字数预算')}
            onChange={(_, d) => onPatchEmotion(ep, { expandWordBudget: d.checked || undefined })}
          />
        </div>
      )}
      <div className="ep-inline-editor__full">
        <span>{tOr('structure.v3.charEmotionArcs', '分角色情绪起止')}</span>
        {(ePt?.characters ?? []).map((ch, idx) => (
          <Badge key={`${ch.characterId}-${idx}`} appearance="outline" size="small">
            {`${ch.characterId}: ${ch.emotion}${ch.emotionEnd ? ` → ${ch.emotionEnd}` : ''}`}
            <Button
              appearance="subtle"
              size="small"
              aria-label={tOr('structure.v3.removeItem', '移除')}
              icon={<FluentIcon name="close" width={12} height={12} />}
              onClick={() =>
                onPatchEmotion(ep, {
                  characters: (ePt?.characters ?? []).filter((_, i) => i !== idx),
                })
              }
            />
          </Badge>
        ))}
        <Input
          size="small"
          value={newCharId}
          placeholder={tOr('structure.v3.charIdPlaceholder', '角色ID/名')}
          onChange={(_, d) => setNewCharId(d.value)}
        />
        <Input
          size="small"
          value={newCharMood}
          placeholder={tOr('structure.v3.charStartMood', '起始情绪')}
          onChange={(_, d) => setNewCharMood(d.value)}
        />
        <Input
          size="small"
          value={newCharEnd}
          placeholder={tOr('structure.v3.charEndMood', '转折情绪(可选)')}
          onChange={(_, d) => setNewCharEnd(d.value)}
        />
        <Button size="small" onClick={addCharMood}>
          {tOr('structure.v3.addCharMood', '添加')}
        </Button>
      </div>
    </div>
  );
}
