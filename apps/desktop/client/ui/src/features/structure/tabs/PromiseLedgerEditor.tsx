import { useState } from 'react';
import type {
  EpisodeOutline,
  PromiseCategoryKey,
  PromiseEntry,
  PromiseMilestone,
  PromiseMilestoneBeat,
  PromiseMilestoneTrack,
} from '@closure/shared-contracts/renderer';
import {
  Badge,
  Button,
  Field,
  FluentIcon,
  Input,
  Select,
  Textarea,
} from '../../../shared/components/fluent';
import { useI18n } from '../../../shared/i18n/useI18n';
import {
  CAT_KEYS,
  CAT_META,
  formatChapterLabel,
  formatPromiseBeatLabel,
  type ParsedPromiseRow,
} from './promiseLedgerModel';

export interface PromiseCreateDraft {
  title: string;
  summary: string;
  cat: PromiseCategoryKey;
  tag: string;
  vol: string;
  cadence: string;
  scope: 'general' | 'adult_only';
}

export interface PromiseCreateCardProps {
  allowAdult: boolean;
  resolvedLocale: string;
  onCreate: (draft: PromiseCreateDraft) => void;
  onClose: () => void;
}

export function PromiseCreateCard({
  allowAdult,
  resolvedLocale,
  onCreate,
  onClose,
}: PromiseCreateCardProps) {
  const { tOr } = useI18n(resolvedLocale);
  const [draft, setDraft] = useState<PromiseCreateDraft>({
    title: '',
    summary: '',
    cat: 'plot_hook',
    tag: '',
    vol: '',
    cadence: '10',
    scope: 'general',
  });

  return (
    <div className="pa-editor-card" data-testid="promise-create-form">
      <div className="pa-editor-head">
        <strong>{tOr('structure.v3.promise.createTitle', '新建伏笔条目')}</strong>
        <Button
          appearance="subtle"
          size="small"
          icon={<FluentIcon name="close" />}
          onClick={onClose}
        />
      </div>
      <div className="pa-form-grid">
        <Field label={tOr('structure.v3.promise.fieldTitle', '标题')} required>
          <Input
            size="small"
            value={draft.title}
            onChange={(_, d) => setDraft({ ...draft, title: d.value })}
          />
        </Field>
        <Field label={tOr('structure.v3.promise.fieldCategory', '分类')}>
          <Select
            size="small"
            value={draft.cat}
            onChange={(_, d) => setDraft({ ...draft, cat: d.value as PromiseCategoryKey })}
          >
            {CAT_KEYS.map((k) => (
              <option key={k} value={k}>
                {tOr(`structure.v3.promise.cat.${k}`, CAT_META[k].label)}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={tOr('structure.v3.promise.fieldCustomTag', '自定义标签')}>
          <Input
            size="small"
            value={draft.tag}
            onChange={(_, d) => setDraft({ ...draft, tag: d.value })}
          />
        </Field>
        <Field label={tOr('structure.v3.promise.fieldVolume', '所属卷')}>
          <Input
            size="small"
            value={draft.vol}
            onChange={(_, d) => setDraft({ ...draft, vol: d.value })}
          />
        </Field>
        <Field label={tOr('structure.v3.promise.fieldCadence', '提醒间隔（章）')}>
          <Input
            size="small"
            type="number"
            value={draft.cadence}
            onChange={(_, d) => setDraft({ ...draft, cadence: d.value })}
          />
        </Field>
        {allowAdult && (
          <Field label={tOr('structure.v3.promise.fieldRatingScope', '内容轨')}>
            <Select
              size="small"
              value={draft.scope}
              onChange={(_, d) =>
                setDraft({ ...draft, scope: d.value === 'adult_only' ? 'adult_only' : 'general' })
              }
              data-testid="promise-rating-scope-select"
            >
              <option value="general">
                {tOr('structure.v3.promise.scopeGeneral', '公开常规')}
              </option>
              <option value="adult_only">
                {tOr('structure.v3.promise.scopeAdultOnly', '仅限成人轨')}
              </option>
            </Select>
          </Field>
        )}
      </div>
      <Field label={tOr('structure.v3.promise.fieldSummary', '伏笔概要')}>
        <Textarea
          size="small"
          value={draft.summary}
          onChange={(_, d) => setDraft({ ...draft, summary: d.value })}
          rows={2}
        />
      </Field>
      <div className="pa-editor-actions">
        <Button size="small" appearance="subtle" onClick={onClose}>
          {tOr('structure.v3.common.cancel', '取消')}
        </Button>
        <Button
          size="small"
          appearance="primary"
          disabled={!draft.title.trim()}
          onClick={() => onCreate(draft)}
        >
          {tOr('structure.v3.common.create', '创建')}
        </Button>
      </div>
    </div>
  );
}

export interface PromiseDetailCardProps {
  row: ParsedPromiseRow;
  allowAdult: boolean;
  resolvedLocale: string;
  episodes: readonly EpisodeOutline[];
  firstSceneByEp: ReadonlyMap<string, string>;
  onClose: () => void;
  onPatch: (id: string, patch: Partial<PromiseEntry>) => void;
  onToggleLock: (entry: PromiseEntry, field: string) => void;
  onAddMilestone: (
    entry: PromiseEntry,
    form: {
      track: PromiseMilestoneTrack;
      beat: PromiseMilestoneBeat;
      epId: string;
      summary: string;
    },
  ) => void;
  onVerifyMilestone: (entry: PromiseEntry, target: PromiseMilestone) => void;
  onJump: (ms: PromiseMilestone) => void;
}

export function PromiseDetailCard({
  row,
  allowAdult,
  resolvedLocale,
  episodes,
  firstSceneByEp,
  onClose,
  onPatch,
  onToggleLock,
  onAddMilestone,
  onVerifyMilestone,
  onJump,
}: PromiseDetailCardProps) {
  const { tOr } = useI18n(resolvedLocale);
  const [msForm, setMsForm] = useState({
    track: 'planned' as PromiseMilestoneTrack,
    beat: 'advance' as PromiseMilestoneBeat,
    epId: '',
    summary: '',
  });
  const titleLocked = row.locked.includes('title');
  const trackLabel = (tr: PromiseMilestoneTrack) =>
    tr === 'manuscript_verified'
      ? tOr('structure.v3.promise.trackVerified', '已验兑现')
      : tr === 'manuscript_claimed'
        ? tOr('structure.v3.promise.trackClaimed', '正文提及')
        : tOr('structure.v3.promise.trackPlanned', '计划');

  return (
    <div className="pa-editor-card" data-testid="promise-detail-editor">
      <div className="pa-editor-head">
        <strong>{row.entry.title}</strong>
        <div className="pa-toolbar-group">
          <Button
            size="small"
            appearance={titleLocked ? 'primary' : 'outline'}
            icon={<FluentIcon name="shield" />}
            onClick={() => onToggleLock(row.entry, 'title')}
          >
            {titleLocked
              ? tOr('structure.v3.promise.unlockTitle', '已锁标题')
              : tOr('structure.v3.promise.lockTitle', '锁标题')}
          </Button>
          <Select
            size="small"
            value={row.entry.status}
            onChange={(_, d) =>
              onPatch(row.entry.id, {
                status: d.value as PromiseEntry['status'],
                statusOrigin: 'author',
              })
            }
            aria-label={tOr('structure.v3.promise.statusEditAria', '更新伏笔状态')}
          >
            <option value="open">{tOr('structure.v3.promise.stOpen', '进行中')}</option>
            <option value="fulfilled">{tOr('structure.v3.promise.stFulfilled', '已兑现')}</option>
            <option value="abandoned">{tOr('structure.v3.promise.stAbandoned', '已放弃')}</option>
          </Select>
          {allowAdult && (
            <Select
              size="small"
              value={row.scope}
              onChange={(_, d) =>
                onPatch(row.entry.id, {
                  ratingScope: d.value === 'adult_only' ? 'adult_only' : 'general',
                })
              }
              aria-label={tOr('structure.v3.promise.fieldRatingScope', '内容轨')}
            >
              <option value="general">
                {tOr('structure.v3.promise.scopeGeneral', '公开常规')}
              </option>
              <option value="adult_only">
                {tOr('structure.v3.promise.scopeAdultOnly', '仅限成人轨')}
              </option>
            </Select>
          )}
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="close" />}
            onClick={onClose}
          />
        </div>
      </div>

      <div className="pa-milestone-list">
        {row.milestones.map((m) => (
          <div key={m.id} className="pa-milestone-item">
            <div className="pa-toolbar-group">
              <Badge
                appearance="tint"
                size="small"
                className="pa-badge-sm"
                color={
                  m.track === 'manuscript_verified'
                    ? 'success'
                    : m.track === 'manuscript_claimed'
                      ? 'informative'
                      : 'subtle'
                }
              >
                {trackLabel(m.track)}
              </Badge>
              <span className="pa-tabular">
                {`${formatChapterLabel(m.chapterIndex ?? 0, tOr)} · ${formatPromiseBeatLabel(m.beat, tOr)}`}
              </span>
              {m.summary && <span className="pa-section-meta">{m.summary}</span>}
            </div>
            <div className="pa-toolbar-group">
              {(m.sceneId || (m.episodeId && firstSceneByEp.has(m.episodeId))) && (
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<FluentIcon name="openInNew" />}
                  onClick={() => onJump(m)}
                >
                  {tOr('structure.v3.promise.jumpScene', '定位场次')}
                </Button>
              )}
              {m.track !== 'manuscript_verified' && (
                <Button
                  size="small"
                  appearance="outline"
                  icon={<FluentIcon name="check" />}
                  onClick={() => onVerifyMilestone(row.entry, m)}
                >
                  {tOr('structure.v3.promise.verifyMilestone', '核验兑现')}
                </Button>
              )}
            </div>
          </div>
        ))}
        <div className="pa-form-grid">
          <Select
            size="small"
            value={msForm.track}
            onChange={(_, d) => setMsForm({ ...msForm, track: d.value as PromiseMilestoneTrack })}
            aria-label={tOr('structure.v3.promise.msTrackAria', '里程碑轨道')}
          >
            <option value="planned">{trackLabel('planned')}</option>
            <option value="manuscript_claimed">{trackLabel('manuscript_claimed')}</option>
            <option value="manuscript_verified">{trackLabel('manuscript_verified')}</option>
          </Select>
          <Select
            size="small"
            value={msForm.beat}
            onChange={(_, d) => setMsForm({ ...msForm, beat: d.value as PromiseMilestoneBeat })}
            aria-label={tOr('structure.v3.promise.msBeatAria', '节拍类型')}
          >
            <option value="plant">{tOr('structure.v3.promise.beatPlant', '埋设')}</option>
            <option value="hint">{tOr('structure.v3.promise.beatHint', '暗示')}</option>
            <option value="advance">{tOr('structure.v3.promise.beatAdvance', '推进')}</option>
            <option value="twist">{tOr('structure.v3.promise.beatTwist', '反转/波折')}</option>
            <option value="payoff">{tOr('structure.v3.promise.beatPayoff', '兑现')}</option>
          </Select>
          <Select
            size="small"
            value={msForm.epId}
            onChange={(_, d) => setMsForm({ ...msForm, epId: d.value })}
            aria-label={tOr('structure.v3.promise.msEpisodeAria', '关联章节')}
          >
            <option value="">{tOr('structure.v3.promise.selectChapter', '选择章节…')}</option>
            {episodes.map((ep) => (
              <option key={ep.id} value={ep.id}>
                {`${formatChapterLabel(ep.index, tOr)} ${ep.title ?? ''}`.trim()}
              </option>
            ))}
          </Select>
          <Input
            size="small"
            value={msForm.summary}
            onChange={(_, d) => setMsForm({ ...msForm, summary: d.value })}
            placeholder={tOr('structure.v3.promise.msSummaryPlaceholder', '里程碑备注…')}
          />
          <Button
            size="small"
            appearance="primary"
            icon={<FluentIcon name="add" />}
            onClick={() => {
              onAddMilestone(row.entry, msForm);
              setMsForm((prev) => ({ ...prev, summary: '' }));
            }}
          >
            {tOr('structure.v3.promise.addMilestone', '添加里程碑')}
          </Button>
        </div>
      </div>
    </div>
  );
}
