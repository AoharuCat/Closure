import { useEffect, useId, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  createAuthorGregorianCalendar,
  parseScenePlanTimeQuery,
  queryScenePlanTime,
  sceneNarrativeTimeSchema,
  type AuthorCalendar,
  type ScenePlanChangeRequest,
  type ScenePlanChangeResult,
} from '@closure/shared-contracts';
import {
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Field,
  Input,
  Select,
} from '../../shared/components/fluent';
import { Collapsible } from '../../shared/components/Collapsible';
import { useDialogMotion } from '../../shared/components/settings/useDialogMotion';
import { useRetainedOpenValue } from '../../shared/hooks/useDialogExitLifecycle';
import { useModalStackRegistration } from '../../shared/store/modalStackStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { previewScenePlanChange } from '../../shared/api/scenePlans';
import {
  affectedCalendarAnchors,
  buildCalendarRulesChange,
  calendarRulesCandidate,
  calendarRulesDraft,
  type CalendarMigrationMode,
  type CalendarRulesDraft,
} from './calendarRulesModel';
import { FieldError, InlineNotice } from '../../shared/components/feedback';
type Props = { open: boolean; onOpenChange: (open: boolean) => void };
type Snapshot = NonNullable<ReturnType<typeof useAppStore.getState>['sceneGraphCommitted']>;
type Editor = {
  draft: CalendarRulesDraft;
  previous?: AuthorCalendar;
  snapshot: Snapshot;
  path: string;
  epoch: number;
};
type Preview = {
  change: ScenePlanChangeRequest;
  result: Extract<ScenePlanChangeResult, { ok: true }>;
};
const revision = () => `ui-${crypto.randomUUID()}`;
const calendarKey = (c: AuthorCalendar) => JSON.stringify([c.calendarId, c.revision]);
function TextField({
  label,
  value,
  onChange,
  disabled = false,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <Field label={label}>
      <Input value={value} disabled={disabled} onChange={(_, data) => onChange(data.value)} />
    </Field>
  );
}
export function CalendarRulesDialog({ open, onOpenChange }: Props) {
  const path = useAppStore((state) => state.currentProject?.path);
  const epoch = useAppStore((state) => state.sceneGraphEpoch);
  const session = useRef({ open: false, id: 0 });
  if (open && !session.current.open) session.current.id += 1;
  session.current.open = open;
  const retained = useRetainedOpenValue(open ? `${path}:${epoch}:${session.current.id}` : null);
  return retained.mounted && retained.value ? (
    <CalendarRulesEditor key={retained.value} open={retained.open} onOpenChange={onOpenChange} />
  ) : null;
}
function CalendarRulesEditor({ open, onOpenChange }: Props) {
  const { snapshot, path, epoch, locale, pending, saveError } = useAppStore(
    useShallow((state) => ({
      snapshot: state.sceneGraphCommitted,
      path: state.currentProject?.path,
      epoch: state.sceneGraphEpoch,
      locale: state.resolvedLocale,
      pending: state.sceneGraphWritePending || state.hasPendingSceneGraph(),
      saveError: state.sceneGraphSaveError,
    })),
  );
  const { t } = useI18n(locale);
  const title = useId();
  const motion = useDialogMotion(open);
  useModalStackRegistration('calendar-rules-dialog', open, 'dialog', () => onOpenChange(false));
  const [editor, setEditor] = useState<Editor | null>(null);
  const [choices, setChoices] = useState<Record<string, CalendarMigrationMode>>({});
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const request = useRef(0);
  const [year, setYear] = useState('1');
  const [day, setDay] = useState('1');
  const [dateAnswer, setDateAnswer] = useState<string | null>(null);
  useEffect(() => {
    if (!open) request.current += 1;
    return () => {
      request.current += 1;
    };
  }, [open]);
  const calendars = snapshot?.graph?.narrativeTime?.calendars ?? [];
  const stale =
    !!editor &&
    (!snapshot ||
      editor.path !== path ||
      editor.epoch !== epoch ||
      editor.snapshot.source.contentHash !== snapshot.source.contentHash ||
      editor.snapshot.source.revision !== snapshot.source.revision);
  const affected = affectedCalendarAnchors(editor?.snapshot.graph?.narrativeTime, editor?.previous);
  const firstChoice = affected.length ? choices[affected[0].anchorId] : undefined;
  const uniformChoice =
    firstChoice && affected.every((anchor) => choices[anchor.anchorId] === firstChoice)
      ? firstChoice
      : '';
  const disabled = busy || pending || stale;
  function start(previous?: AuthorCalendar) {
    if (!snapshot || !path || snapshot.source.work.namespace !== 'project') return;
    request.current += 1;
    const calendar =
      previous ??
      createAuthorGregorianCalendar({
        workId: snapshot.source.work.workId,
        domainId: 'story',
        revision: '1',
      });
    setEditor({ draft: calendarRulesDraft(calendar), previous, snapshot, path, epoch });
    setChoices({});
    setPreview(null);
    setError(null);
    setSaved(false);
    setDateAnswer(null);
  }
  function update(change: (value: CalendarRulesDraft) => CalendarRulesDraft) {
    request.current += 1;
    setEditor((current) => (current ? { ...current, draft: change(current.draft) } : current));
    setPreview(null);
    setDateAnswer(null);
    setError(null);
    setSaved(false);
  }
  function patch(values: Partial<CalendarRulesDraft>) {
    update((draft) => ({ ...draft, ...values }));
  }
  function segment(index: number, values: Partial<CalendarRulesDraft['segments'][number]>) {
    update((draft) => ({
      ...draft,
      segments: draft.segments.map((item, at) => (at === index ? { ...item, ...values } : item)),
    }));
  }
  function candidate() {
    if (!editor || editor.snapshot.source.work.namespace !== 'project')
      throw new Error(t('authorCalendar.notReady'));
    const domain = editor.previous?.domain ?? {
      workId: editor.snapshot.source.work.workId,
      domainId: editor.draft.domainId,
      revision: '1',
    };
    return calendarRulesCandidate(editor.draft, domain, revision());
  }
  async function makePreview() {
    if (!editor || disabled) return;
    const token = ++request.current;
    setBusy(true);
    setError(null);
    setPreview(null);
    try {
      const change = buildCalendarRulesChange({
        source: editor.snapshot.source,
        carrier: editor.snapshot.graph?.narrativeTime,
        calendar: candidate(),
        previous: editor.previous,
        choices,
        nextId: revision,
      });
      const result = await previewScenePlanChange({ projectDir: editor.path, change });
      if (request.current !== token) return;
      if (!result.ok) throw new Error(result.message);
      if (result.status !== 'preview') throw new Error(t('authorCalendar.previewRequired'));
      setPreview({ change, result });
    } catch (failure) {
      if (request.current === token)
        setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (request.current === token) setBusy(false);
    }
  }
  async function apply() {
    if (!preview || !editor || disabled) return;
    const token = ++request.current;
    setBusy(true);
    setError(null);
    try {
      const state = useAppStore.getState();
      if (state.currentProject?.path !== editor.path || state.sceneGraphEpoch !== editor.epoch)
        return;
      const ok = await state.commitAuthorScenePlan(preview.change);
      if (request.current !== token) return;
      if (!ok)
        throw new Error(
          useAppStore.getState().sceneGraphSaveError ?? t('authorCalendar.saveFailed'),
        );
      setSaved(true);
      setEditor(null);
      setPreview(null);
    } catch (failure) {
      if (request.current === token)
        setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (request.current === token) setBusy(false);
    }
  }
  function inspectDate() {
    try {
      if (!editor) return;
      const calendar = candidate();
      const sourceCarrier = editor.snapshot.graph?.narrativeTime;
      const carrier = {
        ...(sourceCarrier ?? {
          workId: calendar.domain.workId,
          revision: revision(),
          anchors: [],
          plans: [],
        }),
        calendars: [...(sourceCarrier?.calendars ?? []), calendar],
      };
      if (!/^[0-9]+$/.test(day)) throw new Error(t('authorCalendar.invalidDate'));
      const query = parseScenePlanTimeQuery({
        workId: carrier.workId,
        query: {
          kind: 'calendar-date',
          calendar: { calendarId: calendar.calendarId, revision: calendar.revision },
          date: { year, segmentId: calendar.segments[0].segmentId, day: Number(day), subday: '0' },
        },
      });
      if (!query.ok) throw new Error(t('authorCalendar.invalidDate'));
      const result = queryScenePlanTime(
        { nodes: [], narrativeTime: sceneNarrativeTimeSchema.parse(carrier) },
        query.value,
      );
      if (!result.ok) throw new Error(result.message);
      setDateAnswer(
        result.value.status === 'calendar'
          ? t('authorCalendar.validDate')
          : t('authorCalendar.invalidDate'),
      );
      setError(null);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      setDateAnswer(null);
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(_, data) => {
        if (!busy) onOpenChange(data.open);
      }}
      {...motion.dialog}
    >
      <DialogSurface
        aria-labelledby={title}
        className="closure-global-dialog closure-global-dialog--lg calendar-rules-dialog"
        {...motion.surface}
      >
        <DialogBody>
          <DialogTitle id={title}>{t('authorCalendar.title')}</DialogTitle>
          <DialogContent className="calendar-rules-content">
            <p className="closure-dialog-description">{t('authorCalendar.description')}</p>
            {!snapshot && (
              <InlineNotice intent="neutral" compact animated={false} role="status">
                {t('authorCalendar.notReady')}
              </InlineNotice>
            )}
            <div className="calendar-rules-actions">
              <Button disabled={!snapshot || busy || pending || !!editor} onClick={() => start()}>
                {t('authorCalendar.create')}
              </Button>
              <Field label={t('authorCalendar.existing')}>
                <Select
                  value={editor?.previous ? calendarKey(editor.previous) : ''}
                  disabled={!!editor || busy || pending}
                  onChange={(_, data) => {
                    const selected = calendars.find((item) => calendarKey(item) === data.value);
                    if (selected) start(selected);
                  }}
                >
                  <option value="">{t('authorCalendar.choose')}</option>
                  {calendars.map((calendar) => (
                    <option
                      key={calendarKey(calendar)}
                      value={calendarKey(calendar)}
                    >{`${calendar.calendarId} · ${calendar.revision}`}</option>
                  ))}
                </Select>
              </Field>
            </div>
            {saved && (
              <InlineNotice intent="neutral" compact animated={false} role="status">
                {t('authorCalendar.saved')}
              </InlineNotice>
            )}
            {editor && (
              <fieldset disabled={busy || pending} className="calendar-rules-fields">
                <legend>
                  {t(editor.previous ? 'authorCalendar.newRevision' : 'authorCalendar.create')}
                </legend>
                <div className="calendar-rules-grid">
                  <TextField
                    label={t('authorCalendar.name')}
                    value={editor.draft.calendarId}
                    disabled={!!editor.previous}
                    onChange={(calendarId) => patch({ calendarId })}
                  />
                  <TextField
                    label={t('authorCalendar.domain')}
                    value={editor.draft.domainId}
                    disabled={!!editor.previous}
                    onChange={(domainId) => patch({ domainId })}
                  />
                  <TextField
                    label={t('authorCalendar.weekLength')}
                    value={editor.draft.weekLength}
                    onChange={(weekLength) => patch({ weekLength })}
                  />
                  <TextField
                    label={t('authorCalendar.weekStart')}
                    value={editor.draft.dayZeroWeekday}
                    onChange={(dayZeroWeekday) => patch({ dayZeroWeekday })}
                  />
                </div>
                <h3>{t('authorCalendar.months')}</h3>
                {editor.draft.segments.map((item, index) => (
                  <div key={item.segmentId} className="calendar-rules-segment">
                    <div className="calendar-rules-grid">
                      <TextField
                        label={t('authorCalendar.segmentName')}
                        value={item.label}
                        onChange={(label) => segment(index, { label })}
                      />
                      <TextField
                        label={t('authorCalendar.days')}
                        value={item.days}
                        onChange={(days) => segment(index, { days })}
                      />
                      <Field label={t('authorCalendar.segmentKind')}>
                        <Select
                          value={item.kind}
                          onChange={(_, data) =>
                            segment(index, { kind: data.value as 'month' | 'festival' })
                          }
                        >
                          <option value="month">{t('authorCalendar.month')}</option>
                          <option value="festival">{t('authorCalendar.festival')}</option>
                        </Select>
                      </Field>
                      <Checkbox
                        label={t('authorCalendar.outsideWeek')}
                        checked={item.outsideWeek}
                        onChange={(_, data) =>
                          segment(index, { outsideWeek: data.checked === true })
                        }
                      />
                    </div>
                    <Collapsible
                      className="closure-disclosure"
                      headerClassName="closure-disclosure__trigger"
                      bodyClassName="closure-disclosure__body"
                      chevron="start"
                      chevronIcons={{ closed: 'chevron_right', open: 'expand_more' }}
                      header={t('authorCalendar.leapRules')}
                    >
                      <div className="calendar-rules-grid">
                        <TextField
                          label={t('authorCalendar.occurrencePeriod')}
                          value={item.occurrence.period}
                          onChange={(period) =>
                            segment(index, { occurrence: { ...item.occurrence, period } })
                          }
                        />
                        <TextField
                          label={t('authorCalendar.residues')}
                          value={item.occurrence.residues}
                          onChange={(residues) =>
                            segment(index, { occurrence: { ...item.occurrence, residues } })
                          }
                        />
                      </div>
                      {item.leapDays.map((leap, at) => (
                        <div key={at} className="calendar-rules-grid">
                          {(['days', 'period', 'residues'] as const).map((key) => (
                            <TextField
                              key={key}
                              label={t(`authorCalendar.${key}`)}
                              value={leap[key]}
                              onChange={(value) =>
                                segment(index, {
                                  leapDays: item.leapDays.map((old, i) =>
                                    i === at ? { ...old, [key]: value } : old,
                                  ),
                                })
                              }
                            />
                          ))}
                          <Button
                            onClick={() =>
                              segment(index, { leapDays: item.leapDays.filter((_, i) => i !== at) })
                            }
                          >
                            {t('authorCalendar.removeLeap')}
                          </Button>
                        </div>
                      ))}
                      <Button
                        onClick={() =>
                          segment(index, {
                            leapDays: [...item.leapDays, { days: '1', period: '', residues: '' }],
                          })
                        }
                      >
                        {t('authorCalendar.addLeap')}
                      </Button>
                    </Collapsible>
                    <Button
                      onClick={() =>
                        patch({ segments: editor.draft.segments.filter((_, i) => i !== index) })
                      }
                    >
                      {t('authorCalendar.removeSegment')}
                    </Button>
                  </div>
                ))}
                <Button
                  onClick={() =>
                    patch({
                      segments: [
                        ...editor.draft.segments,
                        {
                          segmentId: revision(),
                          label: '',
                          kind: 'month',
                          days: '30',
                          outsideWeek: false,
                          occurrence: { period: '', residues: '' },
                          leapDays: [],
                        },
                      ],
                    })
                  }
                >
                  {t('authorCalendar.addSegment')}
                </Button>
                <Collapsible
                  className="closure-disclosure"
                  headerClassName="closure-disclosure__trigger"
                  bodyClassName="closure-disclosure__body"
                  chevron="start"
                  chevronIcons={{ closed: 'chevron_right', open: 'expand_more' }}
                  header={t('authorCalendar.unitsAndEras')}
                >
                  <div className="calendar-rules-grid">
                    <TextField
                      label={t('authorCalendar.cycleYears')}
                      value={editor.draft.cycleYears}
                      onChange={(cycleYears) => patch({ cycleYears })}
                    />
                    <TextField
                      label={t('authorCalendar.ticksPerDay')}
                      value={editor.draft.ticksPerDay}
                      onChange={(ticksPerDay) => patch({ ticksPerDay })}
                    />
                  </div>
                  {editor.draft.units.map((unit, at) => (
                    <div key={at} className="calendar-rules-grid">
                      <TextField
                        label={t('authorCalendar.unitName')}
                        value={unit.unitId}
                        onChange={(unitId) =>
                          patch({
                            units: editor.draft.units.map((old, i) =>
                              i === at ? { ...old, unitId } : old,
                            ),
                          })
                        }
                      />
                      <TextField
                        label={t('authorCalendar.unitSize')}
                        value={unit.ticks}
                        onChange={(ticks) =>
                          patch({
                            units: editor.draft.units.map((old, i) =>
                              i === at ? { ...old, ticks } : old,
                            ),
                          })
                        }
                      />
                      <Button
                        onClick={() =>
                          patch({ units: editor.draft.units.filter((_, i) => i !== at) })
                        }
                      >
                        {t('authorCalendar.removeUnit')}
                      </Button>
                    </div>
                  ))}
                  <Button
                    onClick={() =>
                      patch({ units: [...editor.draft.units, { unitId: '', ticks: '1' }] })
                    }
                  >
                    {t('authorCalendar.addUnit')}
                  </Button>
                  {editor.draft.eras.map((era, at) => (
                    <div key={at} className="calendar-rules-grid">
                      {(['label', 'startYear', 'endYear', 'firstLabel'] as const).map((key) => (
                        <TextField
                          key={key}
                          label={t(`authorCalendar.${key}`)}
                          value={era[key]}
                          onChange={(value) =>
                            patch({
                              eras: editor.draft.eras.map((old, i) =>
                                i === at ? { ...old, [key]: value } : old,
                              ),
                            })
                          }
                        />
                      ))}
                      <Field label={t('authorCalendar.direction')}>
                        <Select
                          value={era.direction}
                          onChange={(_, data) =>
                            patch({
                              eras: editor.draft.eras.map((old, i) =>
                                i === at
                                  ? { ...old, direction: data.value as 'forward' | 'backward' }
                                  : old,
                              ),
                            })
                          }
                        >
                          <option value="forward">{t('authorCalendar.forward')}</option>
                          <option value="backward">{t('authorCalendar.backward')}</option>
                        </Select>
                      </Field>
                      <Button
                        onClick={() =>
                          patch({ eras: editor.draft.eras.filter((_, i) => i !== at) })
                        }
                      >
                        {t('authorCalendar.removeEra')}
                      </Button>
                    </div>
                  ))}
                  <Button
                    onClick={() =>
                      patch({
                        eras: [
                          ...editor.draft.eras,
                          {
                            eraId: revision(),
                            label: '',
                            startYear: '1',
                            endYear: '100',
                            firstLabel: '1',
                            direction: 'forward',
                          },
                        ],
                      })
                    }
                  >
                    {t('authorCalendar.addEra')}
                  </Button>
                </Collapsible>
                {!!affected.length && (
                  <section>
                    <h3>{t('authorCalendar.affected', { count: affected.length })}</h3>
                    <Field label={t('authorCalendar.applyAll')}>
                      <Select
                        value={uniformChoice}
                        onChange={(_, data) => {
                          if (data.value) {
                            setChoices(
                              Object.fromEntries(
                                affected.map((anchor) => [
                                  anchor.anchorId,
                                  data.value as CalendarMigrationMode,
                                ]),
                              ),
                            );
                            setPreview(null);
                          }
                        }}
                      >
                        <option value="">{t('authorCalendar.choose')}</option>
                        {(['keep-old', 'preserve-date', 'preserve-coordinate'] as const).map(
                          (mode) => (
                            <option key={mode} value={mode}>
                              {t(`authorCalendar.mode.${mode}`)}
                            </option>
                          ),
                        )}
                      </Select>
                    </Field>
                    <Collapsible
                      className="closure-disclosure"
                      headerClassName="closure-disclosure__trigger"
                      bodyClassName="closure-disclosure__body"
                      chevron="start"
                      chevronIcons={{ closed: 'chevron_right', open: 'expand_more' }}
                      header={t('authorCalendar.perAnchor')}
                    >
                      {affected.map((anchor) => (
                        <Field
                          key={anchor.anchorId}
                          label={anchor.original.text || anchor.anchorId}
                        >
                          <Select
                            value={choices[anchor.anchorId] ?? ''}
                            onChange={(_, data) => {
                              setChoices((current) => ({
                                ...current,
                                [anchor.anchorId]: data.value as CalendarMigrationMode,
                              }));
                              setPreview(null);
                            }}
                          >
                            <option value="">{t('authorCalendar.choose')}</option>
                            {(['keep-old', 'preserve-date', 'preserve-coordinate'] as const).map(
                              (mode) => (
                                <option key={mode} value={mode}>
                                  {t(`authorCalendar.mode.${mode}`)}
                                </option>
                              ),
                            )}
                          </Select>
                        </Field>
                      ))}
                    </Collapsible>
                  </section>
                )}
                <Collapsible
                  className="closure-disclosure"
                  headerClassName="closure-disclosure__trigger"
                  bodyClassName="closure-disclosure__body"
                  chevron="start"
                  chevronIcons={{ closed: 'chevron_right', open: 'expand_more' }}
                  header={t('authorCalendar.checkDate')}
                >
                  <p>{t('authorCalendar.firstSegment')}</p>
                  <div className="calendar-rules-grid">
                    <TextField
                      label={t('authorCalendar.year')}
                      value={year}
                      onChange={(value) => {
                        setYear(value);
                        setDateAnswer(null);
                      }}
                    />
                    <TextField
                      label={t('authorCalendar.day')}
                      value={day}
                      onChange={(value) => {
                        setDay(value);
                        setDateAnswer(null);
                      }}
                    />
                  </div>
                  <Button onClick={inspectDate}>{t('authorCalendar.checkDate')}</Button>
                  {dateAnswer && (
                    <InlineNotice intent="neutral" compact animated={false} role="status">
                      {dateAnswer}
                    </InlineNotice>
                  )}
                </Collapsible>
                {stale && <FieldError role="alert">{t('authorCalendar.stale')}</FieldError>}
                <Button
                  disabled={busy || pending}
                  onClick={() => {
                    setEditor(null);
                    setPreview(null);
                    setError(null);
                  }}
                >
                  {t('authorCalendar.discard')}
                </Button>
              </fieldset>
            )}
            {preview && (
              <InlineNotice intent="neutral" compact animated={false} role="status">
                {t('authorCalendar.previewSummary', {
                  anchors: preview.result.graph.narrativeTime?.anchors.length ?? 0,
                  plans: preview.result.graph.narrativeTime?.plans.length ?? 0,
                  calendars: preview.result.graph.narrativeTime?.calendars.length ?? 0,
                })}
              </InlineNotice>
            )}
            {(error || saveError) && <FieldError role="alert">{error ?? saveError}</FieldError>}
          </DialogContent>
          <DialogActions>
            <Button disabled={busy} onClick={() => onOpenChange(false)}>
              {t('authorCalendar.close')}
            </Button>
            <Button disabled={!editor || disabled} onClick={() => void makePreview()}>
              {t('authorCalendar.preview')}
            </Button>
            <Button
              appearance="primary"
              disabled={!preview || disabled}
              onClick={() => void apply()}
            >
              {t('authorCalendar.apply')}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
