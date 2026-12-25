import { useEffect, useId, useRef, useState } from 'react';
import {
  resolveSceneTimePlan,
  scenePlanChangeRequestSchema,
  type AuthorCalendar,
  type SceneGraph,
  type SourceRef,
} from '@closure/shared-contracts';
import { useAppStore } from '../../shared/store/appStore';
import { useStructureStore } from '../../shared/store/structureStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { Button, Checkbox, Field, Input, Select, Textarea } from '../../shared/components/fluent';
import { PanelError } from '../../shared/components/panel';
import {
  buildPlanChange,
  calendarEngine,
  calendarKey,
  calendarUnits,
  dateDraft,
  dateLabel,
  defaultAuthorCalendar,
  emptyCarrier,
  newTimeId,
  planCalendar,
  planDraft,
  precisions,
  samePlanSource,
  type DateDraft,
  type EndpointDraft,
  type PlanDraft,
} from './storyTimeModel';
import { commitAuthorTimeEdit } from './useAuthorTimeEdit';
import { FieldError, InlineNotice } from '../../shared/components/feedback';

type Translate = (key: string, vars?: Record<string, string | number>) => string;
type RetainedEditor = {
  graph: SceneGraph;
  source: SourceRef;
  carrier: NonNullable<SceneGraph['narrativeTime']>;
  draft: PlanDraft;
  binding: string;
  bindingGeneration: number;
  bindingAcknowledged: number;
  dirty: boolean;
  feedback: string;
};
export function SceneTimePlanEditor({ sceneId }: { sceneId: string }) {
  const pair = useAppStore((s) => s.sceneGraphCommitted);
  const epoch = useAppStore((s) => s.sceneGraphEpoch);
  const projectPath = useAppStore((s) => s.currentProject?.path);
  const locale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(locale);
  if (!pair?.graph || !projectPath || pair.source.work.namespace !== 'project') {
    return <PanelError message={t('structure.time.qualifiedRead')} />;
  }
  const draftKey = JSON.stringify([projectPath, epoch, sceneId]);
  return (
    <PlanForm
      key={draftKey}
      draftKey={draftKey}
      projectPath={projectPath}
      graph={pair.graph}
      source={pair.source}
      workId={pair.source.work.workId}
      sceneId={sceneId}
      t={t}
    />
  );
}

function PlanForm({
  draftKey,
  projectPath,
  graph,
  source,
  workId,
  sceneId,
  t,
}: {
  draftKey: string;
  projectPath: string;
  graph: SceneGraph;
  source: SourceRef;
  workId: string;
  sceneId: string;
  t: Translate;
}) {
  const id = useId();
  const savedPair = useAppStore((s) => s.sceneGraphCommitted);
  const pending = useAppStore((s) => s.sceneGraphWritePending);
  const saveError = useAppStore((s) => s.sceneGraphSaveError);
  const retained = useAppStore((s) => s.scenePlanDraft);
  const retainedEditor = useStructureStore((s) => s.sceneTimePlanEditorDrafts[draftKey]?.value) as
    | RetainedEditor
    | undefined;
  const [initial] = useState(() => {
    if (retainedEditor)
      return { ...structuredClone(retainedEditor), assistanceCalendar: undefined };
    // A failed command is the recoverable author draft, never canonical chronology.
    const operation = retained?.operation;
    const recoveredBinding =
      operation?.kind === 'replace'
        ? operation.bindings.find((b) => b.sceneId === sceneId)
        : undefined;
    const shown =
      recoveredBinding && operation?.kind === 'replace'
        ? {
            ...graph,
            narrativeTime: operation.next,
            nodes: graph.nodes.map((n) =>
              n.id === sceneId
                ? {
                    ...n,
                    timePlanRef: recoveredBinding.planId
                      ? { planId: recoveredBinding.planId }
                      : undefined,
                  }
                : n,
            ),
          }
        : graph;
    const carrier = structuredClone(shown.narrativeTime ?? emptyCarrier(workId));
    const assistanceCalendar = defaultAuthorCalendar(carrier.workId);
    const calendar = planCalendar(shown, sceneId) ?? assistanceCalendar;
    return {
      carrier,
      draft: planDraft(shown, sceneId, calendar),
      source: recoveredBinding ? retained!.expectedSource : source,
      graph,
      assistanceCalendar,
      binding:
        recoveredBinding !== undefined
          ? (recoveredBinding.planId ?? '')
          : (graph.nodes.find((n) => n.id === sceneId)?.timePlanRef?.planId ?? ''),
      bindingGeneration: 0,
      bindingAcknowledged: 0,
      dirty: false,
      feedback: '',
    };
  });
  const [basis, setBasis] = useState({ graph: initial.graph, source: initial.source });
  const [carrier, setCarrier] = useState(initial.carrier);
  const [draft, setDraft] = useState(initial.draft);
  const [assistanceCalendar] = useState(
    () => initial.assistanceCalendar ?? defaultAuthorCalendar(workId),
  );
  const [binding, setBinding] = useState(initial.binding);
  const [bindingGeneration, setBindingGeneration] = useState(initial.bindingGeneration);
  const [bindingAcknowledged, setBindingAcknowledged] = useState(initial.bindingAcknowledged);
  const bindingGenerationRef = useRef(initial.bindingGeneration);
  const [dirty, setDirty] = useState(initial.dirty);
  const [feedback, setFeedback] = useState(initial.feedback);
  const [error, setError] = useState('');
  const [focused, setFocused] = useState(false);
  const [bindingPending, setBindingPending] = useState(false);
  const generation = useRef(0);
  const current = useRef({ draft, carrier });
  current.current = { draft, carrier };
  const bindingDirty = bindingGeneration !== bindingAcknowledged;
  const calendar =
    carrier.calendars.find((c) => calendarKey(c) === draft.calendar) ?? carrier.calendars[0];
  const endpointCalendar = (endpoint: EndpointDraft) =>
    endpoint.basis
      ? carrier.calendars.find(
          (c) =>
            endpoint.basis!.calendar && calendarKey(c) === calendarKey(endpoint.basis!.calendar),
        )
      : calendar;
  const referenceAnchor =
    draft.kind === 'relative'
      ? carrier.anchors.find((anchor) => anchor.anchorId === draft.relativeAnchor)
      : undefined;
  const referenceCalendar = referenceAnchor?.calendar
    ? carrier.calendars.find((item) => calendarKey(item) === calendarKey(referenceAnchor.calendar!))
    : undefined;
  const existingRelative = resolveSceneTimePlan(
    basis.graph,
    basis.graph.nodes.find((node) => node.id === sceneId)?.timePlanRef,
  )?.plan;
  const existingCombination =
    existingRelative?.kind === 'relative' &&
    existingRelative.relative.relativeTo.anchorId === draft.relativeAnchor &&
    existingRelative.relative.offset.unit === draft.offsetUnit;
  const relativeUnitSupported =
    !!referenceCalendar &&
    (draft.offsetUnit === 'month' ||
      draft.offsetUnit === 'year' ||
      calendarEngine(referenceCalendar).unitTicks(draft.offsetUnit).ok);
  const relativeProblem =
    draft.kind !== 'relative'
      ? ''
      : !referenceAnchor
        ? t('structure.time.referenceMissing')
        : !referenceCalendar
          ? t('structure.time.relativeNeedsCalendar')
          : !relativeUnitSupported
            ? t('structure.time.relativeUnitUnsupported', { unit: draft.offsetUnit })
            : '';
  const relativeInvalid = !!relativeProblem && !existingCombination;
  const durationCalendar = endpointCalendar(draft.start) ?? calendar;
  const referenceBounds = !referenceAnchor
    ? ''
    : referenceAnchor.value.kind === 'exact'
      ? t('structure.time.referenceExact', {
          date: dateLabel(referenceCalendar, referenceAnchor.value.tick, (u) => unitLabel(u, t)),
        })
      : referenceAnchor.value.kind === 'approximate'
        ? t('structure.time.referenceApproximate', {
            lower:
              referenceAnchor.value.lower === undefined
                ? t('structure.time.unbounded')
                : dateLabel(referenceCalendar, referenceAnchor.value.lower, (u) => unitLabel(u, t)),
            upper:
              referenceAnchor.value.upper === undefined
                ? t('structure.time.unbounded')
                : dateLabel(referenceCalendar, referenceAnchor.value.upper, (u) => unitLabel(u, t)),
          })
        : t('structure.time.referenceUnknown', { reason: referenceAnchor.value.reason });
  const referenceContext = referenceCalendar
    ? t('structure.time.calendarVersion', {
        name: referenceCalendar.calendarId,
        revision: referenceCalendar.revision,
        domain: referenceAnchor!.domain.domainId,
        domainRevision: referenceAnchor!.domain.revision,
      })
    : referenceAnchor
      ? t('structure.time.domainOnly', {
          domain: referenceAnchor.domain.domainId,
          revision: referenceAnchor.domain.revision,
        })
      : '';
  const stale = !!savedPair && !samePlanSource(basis.source, savedPair.source);
  const blocked =
    pending || !!saveError || !!retained || useAppStore.getState().hasPendingSceneGraph() || stale;
  const update = (patch: Partial<PlanDraft>) => {
    generation.current++;
    setDirty(true);
    setFeedback('');
    setDraft((d) => ({ ...d, ...patch }));
  };
  const chooseBinding = (next: string) => {
    const generation = bindingGenerationRef.current + 1;
    bindingGenerationRef.current = generation;
    setBindingGeneration(generation);
    setBinding(next);
    setFeedback('');
  };
  const newPlan = () => {
    const blank = planDraft(
      { ...basis.graph, narrativeTime: { ...carrier, plans: [] }, nodes: [] },
      sceneId,
      calendar ?? assistanceCalendar,
    );
    update({ ...blank, planId: newTimeId() });
  };

  useEffect(() => {
    const state = useAppStore.getState();
    if (dirty || bindingDirty) {
      useStructureStore
        .getState()
        .setSceneTimePlanEditorDraft(
          draftKey,
          projectPath,
          useAppStore.getState().sceneGraphEpoch,
          {
            graph: basis.graph,
            source: basis.source,
            carrier,
            draft,
            binding,
            bindingGeneration,
            bindingAcknowledged,
            dirty,
            feedback,
          } satisfies RetainedEditor,
        );
    } else {
      useStructureStore.getState().clearSceneTimePlanEditorDraft(draftKey);
    }
  }, [
    draftKey,
    projectPath,
    basis,
    carrier,
    draft,
    binding,
    bindingGeneration,
    bindingAcknowledged,
    dirty,
    feedback,
    bindingDirty,
  ]);

  useEffect(() => {
    if (
      !savedPair?.graph ||
      !stale ||
      dirty ||
      focused ||
      pending ||
      retained ||
      useAppStore.getState().hasPendingSceneGraph()
    )
      return;
    const next = structuredClone(savedPair.graph.narrativeTime ?? emptyCarrier(workId));
    const c = planCalendar(savedPair.graph, sceneId) ?? assistanceCalendar;
    setCarrier(next);
    setDraft(planDraft(savedPair.graph, sceneId, c));
    setBasis({ graph: savedPair.graph, source: savedPair.source });
    if (!bindingDirty) {
      setBinding(savedPair.graph.nodes.find((n) => n.id === sceneId)?.timePlanRef?.planId ?? '');
      setBindingAcknowledged(bindingGenerationRef.current);
    }
  }, [
    savedPair,
    stale,
    dirty,
    focused,
    pending,
    retained,
    workId,
    sceneId,
    assistanceCalendar,
    bindingDirty,
  ]);

  const save = async (make: () => ReturnType<typeof buildPlanChange>, bindingOnly = false) => {
    setError('');
    setFeedback('');
    if (blocked) {
      setError(t('structure.time.reconcile'));
      return;
    }
    let change;
    try {
      change = make();
    } catch (e) {
      setError(t('structure.time.invalid', { reason: validationMessage(e) }));
      return;
    }
    const sentGeneration = generation.current;
    const sentBindingGeneration = bindingGenerationRef.current;
    const epoch = useAppStore.getState().sceneGraphEpoch;
    if (bindingOnly) setBindingPending(true);
    const success = await commitAuthorTimeEdit(change);
    const now = useAppStore.getState();
    if (epoch !== now.sceneGraphEpoch) return;
    if (bindingOnly) setBindingPending(false);
    if (!success || !now.sceneGraphCommitted?.graph) {
      setError(t('structure.time.notSaved'));
      return;
    }
    setBasis({ graph: now.sceneGraphCommitted.graph, source: now.sceneGraphCommitted.source });
    setCarrier(structuredClone(now.sceneGraphCommitted.graph.narrativeTime!));
    // A late save echo acknowledges exactly the submitted generation. Focus and newer typing survive.
    const newerForm = sentGeneration !== generation.current;
    const newerBinding = sentBindingGeneration !== bindingGenerationRef.current;
    if (!newerBinding) {
      setBinding(
        now.sceneGraphCommitted.graph.nodes.find((n) => n.id === sceneId)?.timePlanRef?.planId ??
          '',
      );
      setBindingAcknowledged(sentBindingGeneration);
    }
    if (bindingOnly && !newerForm) {
      const c = planCalendar(now.sceneGraphCommitted.graph, sceneId) ?? calendar;
      setDraft(planDraft(now.sceneGraphCommitted.graph, sceneId, c));
    }
    setDirty(newerForm);
    setFeedback(
      t(newerForm || newerBinding ? 'structure.time.savedEarlier' : 'structure.time.saved'),
    );
  };
  const reload = () => {
    const pair = useAppStore.getState().sceneGraphCommitted;
    if (!pair?.graph || useAppStore.getState().hasPendingSceneGraph()) return;
    const next = structuredClone(pair.graph.narrativeTime ?? emptyCarrier(workId));
    const c = planCalendar(pair.graph, sceneId) ?? assistanceCalendar;
    setCarrier(next);
    setDraft(planDraft(pair.graph, sceneId, c));
    setBasis({ graph: pair.graph, source: pair.source });
    setBinding(pair.graph.nodes.find((n) => n.id === sceneId)?.timePlanRef?.planId ?? '');
    setBindingGeneration(0);
    bindingGenerationRef.current = 0;
    setBindingAcknowledged(0);
    setDirty(false);
    setError('');
    setFeedback('');
    generation.current++;
    useStructureStore.getState().clearSceneTimePlanEditorDraft(draftKey);
  };
  const rebind = (planId: string | null) =>
    save(
      () =>
        scenePlanChangeRequestSchema.parse({
          expectedSource: basis.source,
          operation: {
            kind: 'replace',
            next: { ...carrier, revision: newTimeId() },
            bindings: [{ sceneId, planId }],
          },
        }),
      true,
    );
  const sharedCount = basis.graph.nodes.filter(
    (n) => n.timePlanRef?.planId === draft.planId,
  ).length;
  return (
    <fieldset
      className="closure-time-editor"
      data-time-plan-editor
      disabled={bindingPending}
      onFocusCapture={() => setFocused(true)}
      onBlurCapture={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false);
      }}
    >
      <p>{t('structure.time.authorOnly')}</p>
      <div className="closure-time-editor__binding">
        <Field label={t('structure.time.binding')}>
          <Select value={binding} onChange={(e) => chooseBinding(e.target.value)} size="small">
            <option value="">{t('structure.time.unbound')}</option>
            {carrier.plans.map((p) => (
              <option key={p.planId} value={p.planId}>
                {p.original.text || t('structure.time.unnamedPlan')}
              </option>
            ))}
          </Select>
        </Field>
        <Button
          size="small"
          disabled={blocked || dirty}
          onClick={() => void rebind(binding || null)}
        >
          {t('structure.time.bind')}
        </Button>
      </div>
      <Button size="small" disabled={blocked} onClick={newPlan}>
        {t('structure.time.newPlan')}
      </Button>
      {sharedCount > 1 && <p role="note">{t('structure.time.shared', { count: sharedCount })}</p>}
      <Field label={t('structure.time.kind')}>
        <Select
          size="small"
          value={draft.kind}
          onChange={(e) => update({ kind: e.target.value as PlanDraft['kind'] })}
        >
          {(['point', 'interval', 'relative'] as const).map((k) => (
            <option key={k} value={k}>
              {t(`structure.time.${k}`)}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={t('structure.time.original')}>
        <Textarea
          id={`${id}-original`}
          size="small"
          value={draft.original}
          onChange={(e) => update({ original: e.target.value })}
        />
      </Field>
      <div className="closure-time-editor__pair">
        <Field label={t('structure.time.precision')}>
          <Select
            size="small"
            value={draft.precision}
            onChange={(e) => update({ precision: e.target.value as PlanDraft['precision'] })}
          >
            {precisions.map((p) => (
              <option key={p} value={p}>
                {t(`structure.time.precisions.${p}`)}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t('structure.time.expressionUnit')}>
          <Input
            size="small"
            value={draft.unit}
            onChange={(e) => update({ unit: e.target.value })}
          />
        </Field>
      </div>
      {draft.kind !== 'relative' && (
        <Field label={t('structure.time.calendar')}>
          <Select
            size="small"
            value={draft.calendar}
            onChange={(e) => {
              const assistanceKey = calendarKey(assistanceCalendar);
              const c =
                carrier.calendars.find((item) => calendarKey(item) === e.target.value) ??
                (e.target.value === assistanceKey ? assistanceCalendar : undefined);
              if (!c) return;
              if (
                e.target.value === assistanceKey &&
                !carrier.calendars.some((item) => calendarKey(item) === assistanceKey)
              ) {
                setCarrier((current) => ({
                  ...current,
                  calendars: [...current.calendars, structuredClone(assistanceCalendar)],
                }));
              }
              // Explicit calendar selection rebases the draft but never translates coordinates.
              // Dates stay blank for author re-entry and all uncertainty metadata is retained.
              update({
                calendar: e.target.value,
                start: reenterEndpoint(draft.start, c),
                end: reenterEndpoint(draft.end, c),
              });
            }}
          >
            {!draft.calendar && (
              <option value="">{t('structure.time.keepEndpointCalendars')}</option>
            )}
            {carrier.calendars.map((c) => (
              <option key={calendarKey(c)} value={calendarKey(c)}>
                {t('structure.time.calendarVersion', {
                  name: c.calendarId,
                  revision: c.revision,
                  domain: c.domain.domainId,
                  domainRevision: c.domain.revision,
                })}
              </option>
            ))}
            {!carrier.calendars.some((c) => calendarKey(c) === calendarKey(assistanceCalendar)) && (
              <option value={calendarKey(assistanceCalendar)}>
                {t('structure.time.createCalendarTemplate')}
              </option>
            )}
          </Select>
        </Field>
      )}
      {draft.kind === 'relative' ? (
        <>
          <Field label={t('structure.time.reference')}>
            <Select
              size="small"
              value={draft.relativeAnchor}
              onChange={(e) => update({ relativeAnchor: e.target.value })}
            >
              <option value="">{t('structure.time.chooseReference')}</option>
              {carrier.anchors.map((a, index) => (
                <option key={a.anchorId} value={a.anchorId}>
                  {t('structure.time.referenceLabel', {
                    index: index + 1,
                    text: a.original.text || t('structure.time.unnamedPlan'),
                  })}
                </option>
              ))}
            </Select>
          </Field>
          {referenceAnchor ? (
            <p role="note">
              {t('structure.time.referenceDetails', {
                certainty: t(`structure.time.${referenceAnchor.value.kind}`),
                precision: t(`structure.time.precisions.${referenceAnchor.original.precision}`),
                bounds: referenceBounds,
                context: referenceContext,
              })}
            </p>
          ) : (
            <FieldError role="alert">{t('structure.time.referenceMissing')}</FieldError>
          )}
          {relativeProblem && existingCombination && (
            <p role="note">
              {t('structure.time.relativeExistingPreserved', {
                reason: relativeProblem,
              })}
            </p>
          )}
          {relativeProblem && !existingCombination && (
            <FieldError role="alert">{relativeProblem}</FieldError>
          )}
          <div className="closure-time-editor__pair">
            <Field label={t('structure.time.offset')}>
              <Input
                size="small"
                value={draft.amount}
                onChange={(e) => update({ amount: e.target.value })}
              />
            </Field>
            <Field label={t('structure.time.unit')}>
              <Select
                size="small"
                value={draft.offsetUnit}
                onChange={(e) => update({ offsetUnit: e.target.value })}
              >
                {(referenceCalendar
                  ? [...calendarUnits(referenceCalendar), 'month', 'year']
                  : []
                ).map((u) => (
                  <option key={u} value={u}>
                    {unitLabel(u, t)}
                  </option>
                ))}
                {!referenceCalendar && (
                  <option value={draft.offsetUnit}>{`${unitLabel(draft.offsetUnit, t)}${
                    existingCombination ? ` · ${t('structure.time.unsupported')}` : ''
                  }`}</option>
                )}
                {referenceCalendar && !relativeUnitSupported && (
                  <option
                    value={draft.offsetUnit}
                  >{`${unitLabel(draft.offsetUnit, t)} · ${t('structure.time.unsupported')}`}</option>
                )}
              </Select>
            </Field>
          </div>
          {existingRelative?.kind === 'relative' && (
            <p>
              {t('structure.time.relativeOriginalRetained', {
                text: existingRelative.relative.original.text || t('structure.time.unnamedPlan'),
                precision: t(
                  `structure.time.precisions.${existingRelative.relative.original.precision}`,
                ),
                unit: unitLabel(existingRelative.relative.original.unit, t),
              })}
            </p>
          )}
        </>
      ) : (
        <>
          <EndpointEditor
            label={t(draft.kind === 'point' ? 'structure.time.at' : 'structure.time.start')}
            value={draft.start}
            calendar={endpointCalendar(draft.start)}
            t={t}
            onChange={(start) => update({ start })}
          />
          {draft.kind === 'interval' && (
            <EndpointEditor
              label={t('structure.time.end')}
              value={draft.end}
              calendar={endpointCalendar(draft.end)}
              t={t}
              onChange={(end) => update({ end })}
            />
          )}
          {draft.kind === 'interval' && (
            <>
              <Checkbox
                checked={draft.hasDuration}
                label={t('structure.time.hasDuration')}
                onChange={(_, d) => update({ hasDuration: d.checked === true })}
              />
              {draft.hasDuration && (
                <div className="closure-time-editor__pair">
                  <Field label={t('structure.time.duration')}>
                    <Input
                      size="small"
                      value={draft.durationAmount}
                      onChange={(e) => update({ durationAmount: e.target.value })}
                    />
                  </Field>
                  <Field label={t('structure.time.unit')}>
                    <Select
                      size="small"
                      value={draft.durationUnit}
                      onChange={(e) => update({ durationUnit: e.target.value })}
                    >
                      {[
                        ...(durationCalendar
                          ? calendarUnits(durationCalendar)
                          : ['tick', 'day', 'week']),
                        'month',
                        'year',
                      ].map((u) => (
                        <option key={u} value={u}>
                          {unitLabel(u, t)}
                        </option>
                      ))}
                    </Select>
                  </Field>
                </div>
              )}
            </>
          )}
        </>
      )}
      {stale && <FieldError role="alert">{t('structure.time.sourceChanged')}</FieldError>}
      {(error || saveError) && (
        <FieldError role="alert">{error || t('structure.time.reconcile')}</FieldError>
      )}
      <InlineNotice intent="neutral" compact animated={false} role="status" aria-live="polite">
        {pending
          ? t('structure.time.saving')
          : feedback || (dirty ? t('structure.time.unsaved') : '')}
      </InlineNotice>
      <div className="closure-time-editor__actions">
        <Button
          appearance="primary"
          size="small"
          disabled={blocked || relativeInvalid}
          onClick={() =>
            void save(() =>
              buildPlanChange(
                basis.graph,
                basis.source,
                current.current.carrier,
                sceneId,
                current.current.draft,
              ),
            )
          }
        >
          {t('structure.time.save')}
        </Button>
        <Button size="small" disabled={pending || !!retained} onClick={reload}>
          {t('structure.time.useSaved')}
        </Button>
      </div>
    </fieldset>
  );
}

export function unitLabel(unit: string, t: Translate): string {
  return ['day', 'week', 'month', 'year', 'tick', 'hour', 'minute', 'second'].includes(unit)
    ? t(`structure.time.units.${unit}`)
    : unit;
}
function validationMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'issues' in error && Array.isArray(error.issues))
    return String(error.issues[0]?.message ?? '');
  return error instanceof Error ? error.message : String(error);
}
function reenterEndpoint(value: EndpointDraft, calendar: AuthorCalendar): EndpointDraft {
  return {
    ...value,
    ...(value.basis
      ? {
          basis: {
            domain: calendar.domain,
            calendar: { calendarId: calendar.calendarId, revision: calendar.revision },
          },
        }
      : {}),
    exact: dateDraft(calendar),
    lower: dateDraft(calendar),
    upper: dateDraft(calendar),
  };
}
function EndpointEditor({
  label,
  value,
  calendar,
  t,
  onChange,
}: {
  label: string;
  value: EndpointDraft;
  calendar: AuthorCalendar | undefined;
  t: Translate;
  onChange: (value: EndpointDraft) => void;
}) {
  const update = (patch: Partial<EndpointDraft>) => onChange({ ...value, ...patch });
  return (
    <fieldset className="closure-time-editor__endpoint">
      <legend>{label}</legend>
      {value.basis && (
        <p>
          {calendar
            ? t('structure.time.calendarVersion', {
                name: calendar.calendarId,
                revision: calendar.revision,
                domain: value.basis.domain.domainId,
                domainRevision: value.basis.domain.revision,
              })
            : t('structure.time.domainOnly', {
                domain: value.basis.domain.domainId,
                revision: value.basis.domain.revision,
              })}
        </p>
      )}
      <Field label={t('structure.time.certainty')}>
        <Select
          size="small"
          value={value.kind}
          onChange={(e) => {
            const kind = e.target.value as EndpointDraft['kind'];
            update({
              kind,
              precision: kind === 'exact' ? 'day' : kind === 'unknown' ? 'unknown' : 'approximate',
            });
          }}
        >
          {(['exact', 'approximate', 'unknown'] as const).map((k) => (
            <option key={k} value={k}>
              {t(`structure.time.${k}`)}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={t('structure.time.endpointOriginal')}>
        <Input
          size="small"
          value={value.original}
          onChange={(e) => update({ original: e.target.value })}
        />
      </Field>
      <Field label={t('structure.time.precision')}>
        <Select
          size="small"
          value={value.precision}
          onChange={(e) => update({ precision: e.target.value as EndpointDraft['precision'] })}
        >
          {precisions.map((p) => (
            <option key={p} value={p}>
              {t(`structure.time.precisions.${p}`)}
            </option>
          ))}
        </Select>
      </Field>
      {value.kind === 'unknown' ? (
        <Field label={t('structure.time.reason')}>
          <Input
            size="small"
            value={value.reason}
            onChange={(e) => update({ reason: e.target.value })}
          />
        </Field>
      ) : (
        <>
          <Field label={t('structure.time.resolution')}>
            <Select
              size="small"
              value={value.resolutionUnit}
              onChange={(e) => {
                const result = calendar
                  ? calendarEngine(calendar).unitTicks(e.target.value)
                  : { ok: true as const, value: 1n };
                if (result.ok)
                  update({ resolutionUnit: e.target.value, quantum: String(result.value) });
              }}
            >
              {value.resolutionUnit === 'stored' && (
                <option value="stored">
                  {t('structure.time.storedResolution', { count: value.quantum })}
                </option>
              )}
              {(calendar ? calendarUnits(calendar) : ['tick']).map((u) => (
                <option key={u} value={u}>
                  {unitLabel(u, t)}
                </option>
              ))}
            </Select>
          </Field>
          {value.kind === 'exact' ? (
            <DateFields
              value={value.exact}
              calendar={calendar}
              t={t}
              onChange={(exact) => update({ exact })}
            />
          ) : (
            <>
              <p>{t('structure.time.rangeHint')}</p>
              <Checkbox
                checked={value.hasLower}
                label={t('structure.time.lower')}
                onChange={(_, d) => update({ hasLower: d.checked === true })}
              />
              {value.hasLower && (
                <DateFields
                  value={value.lower}
                  calendar={calendar}
                  t={t}
                  onChange={(lower) => update({ lower })}
                />
              )}
              <Checkbox
                checked={value.hasUpper}
                label={t('structure.time.upper')}
                onChange={(_, d) => update({ hasUpper: d.checked === true })}
              />
              {value.hasUpper && (
                <DateFields
                  value={value.upper}
                  calendar={calendar}
                  t={t}
                  onChange={(upper) => update({ upper })}
                />
              )}
            </>
          )}
        </>
      )}
    </fieldset>
  );
}
function DateFields({
  value,
  calendar,
  t,
  onChange,
}: {
  value: DateDraft;
  calendar: AuthorCalendar | undefined;
  t: Translate;
  onChange: (v: DateDraft) => void;
}) {
  const update = (patch: Partial<DateDraft>) => onChange({ ...value, ...patch });
  if (!calendar)
    return (
      <Field label={t('structure.time.tickCoordinate')}>
        <Input
          size="small"
          value={value.subday}
          onChange={(e) => update({ subday: e.target.value })}
        />
      </Field>
    );
  return (
    <div className="closure-time-editor__date">
      <Field label={t('structure.time.year')}>
        <Input size="small" value={value.year} onChange={(e) => update({ year: e.target.value })} />
      </Field>
      <Field label={t('structure.time.segment')}>
        <Select
          size="small"
          value={value.segmentId}
          onChange={(e) => update({ segmentId: e.target.value })}
        >
          {calendar.segments.map((s) => (
            <option key={s.segmentId} value={s.segmentId}>
              {s.label}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={t('structure.time.day')}>
        <Input size="small" value={value.day} onChange={(e) => update({ day: e.target.value })} />
      </Field>
      <Field label={t('structure.time.timeOfDay')}>
        <Input
          size="small"
          value={value.subday}
          onChange={(e) => update({ subday: e.target.value })}
        />
      </Field>
      <Field label={t('structure.time.unit')}>
        <Select size="small" value={value.unit} onChange={(e) => update({ unit: e.target.value })}>
          {[...calendar.units.map((u) => u.unitId), 'tick'].map((u) => (
            <option key={u} value={u}>
              {unitLabel(u, t)}
            </option>
          ))}
        </Select>
      </Field>
    </div>
  );
}
