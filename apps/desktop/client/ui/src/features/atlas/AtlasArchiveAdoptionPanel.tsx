import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Diagnostic } from '@closure/shared-contracts/atlas';
import type {
  AtlasArchiveAdoptionRequest,
  AtlasArchiveMappingItem,
  AtlasArchiveMappingPage,
} from '@closure/shared-contracts/contracts/atlas-workspace';
import { Button, Field, Select } from '../../shared/components/fluent';
import {
  PanelBody,
  PanelEmpty,
  PanelError,
  PanelHeader,
  PanelLoading,
  PanelSection,
  PanelShell,
} from '../../shared/components/panel';
import type { AtlasEditorPort } from './ports';
import type { AtlasMessages } from './messages';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';

type Slot = Exclude<AtlasArchiveMappingItem, { kind: 'option' }>;
type Option = Extract<AtlasArchiveMappingItem, { kind: 'option' }>;
type CopyMapping = Extract<AtlasArchiveAdoptionRequest['mapping'], { kind: 'copy-spatial' }>;
interface Review {
  basis: AtlasArchiveMappingPage;
  slots: Slot[];
  options: Option[];
  slotsComplete: boolean;
  slotCursor?: string;
  optionsLoaded: boolean;
  optionCursor?: string;
}
const ROWS = 20;
const OPTION_ROWS = 256;
const sameBasis = (a: AtlasArchiveMappingPage, b: AtlasArchiveMappingPage) =>
  a.previewId === b.previewId &&
  a.zipSha256 === b.zipSha256 &&
  a.sourceProjectId === b.sourceProjectId &&
  a.sourceRevision === b.sourceRevision &&
  a.baseRevision === b.baseRevision &&
  a.mappingRevision === b.mappingRevision;

/** Main discovery locators only. This panel never reads a ZIP or produces commands/proofs. */
export function AtlasArchiveAdoptionPanel({
  projectId,
  baseRevision,
  previewId,
  invalidationToken,
  port,
  disabled,
  messages: m,
  preparation,
  submit,
}: {
  projectId: string;
  baseRevision: number;
  previewId: string;
  invalidationToken: number;
  port: AtlasEditorPort;
  disabled: boolean;
  messages: AtlasMessages;
  preparation?: {
    previewId: string;
    status: 'needs-mapping' | 'rejected';
    diagnostics: Diagnostic[];
  };
  submit(request: Omit<AtlasArchiveAdoptionRequest, 'operationId'>): Promise<void>;
}) {
  const a = m.archive,
    titleId = useId();
  const scope = useMemo(
    () => ({ projectId, baseRevision, previewId, invalidationToken, port }),
    [projectId, baseRevision, previewId, invalidationToken, port],
  );
  const active = useRef<typeof scope | undefined>(undefined);
  const pending = useRef<AbortController | undefined>(undefined);
  const [read, setRead] = useState<{ scope: typeof scope; review: Review }>();
  const [draft, setDraft] = useState<{
    scope: typeof scope;
    mode: '' | 'same-project' | 'copy-spatial';
    choices: Record<string, string>;
  }>();
  const [feedback, setFeedback] = useState<{
    scope: typeof scope;
    loading?: boolean;
    error?: string;
  }>();
  const [page, setPage] = useState(0);
  const [optionPage, setOptionPage] = useState<{ scope: typeof scope; index: number }>();
  useLayoutEffect(() => {
    active.current = scope;
    return () => {
      active.current = undefined;
      pending.current?.abort();
      pending.current = undefined;
    };
  }, [scope]);
  const review = read?.scope === scope ? read.review : undefined;
  const selection = draft?.scope === scope ? draft : undefined;
  const currentFeedback = feedback?.scope === scope ? feedback : undefined;
  const load = async (section: 'slots' | 'options', more = false) => {
    if (disabled || pending.current || !port.archiveMapping) return;
    const previous = review;
    const cursor = more
      ? section === 'slots'
        ? previous?.slotCursor
        : previous?.optionCursor
      : undefined;
    if (more && !cursor) return;
    const controller = new AbortController();
    pending.current = controller;
    setFeedback({ scope, loading: true });
    if (section === 'slots' && !more) {
      setRead(undefined);
      setDraft(undefined);
      setPage(0);
      setOptionPage(undefined);
    }
    try {
      const next = await port.archiveMapping(
        { previewId, baseRevision, section, ...(cursor ? { cursor } : {}) },
        controller.signal,
      );
      if (controller.signal.aborted || active.current !== scope) return;
      if (
        next.previewId !== previewId ||
        next.baseRevision !== baseRevision ||
        next.items.length > 256 ||
        (next.completeness === 'incomplete' && (!next.nextCursor || next.nextCursor === cursor)) ||
        ((more || section === 'options') && previous && !sameBasis(previous.basis, next))
      )
        throw new Error(a.stale);
      const slots: Slot[] = [],
        options: Option[] = [];
      for (const item of next.items) {
        if (item.kind === 'option' && section === 'options') options.push(item);
        else if (item.kind !== 'option' && section === 'slots') slots.push(item);
        else throw new Error(a.stale);
      }
      const old = section === 'slots' && !more ? undefined : previous;
      const nextSlots =
        section === 'slots' ? [...(more ? (old?.slots ?? []) : []), ...slots] : (old?.slots ?? []);
      const nextOptions =
        section === 'options'
          ? [...(more ? (old?.options ?? []) : []), ...options]
          : (old?.options ?? []);
      if (
        nextSlots.length > 30_000 ||
        nextOptions.length > 30_000 ||
        new Set(nextSlots.map((item) => item.slotId)).size !== nextSlots.length ||
        new Set(nextOptions.map((item) => item.choiceId)).size !== nextOptions.length
      )
        throw new Error(a.stale);
      setRead({
        scope,
        review: {
          basis: next,
          slots: nextSlots,
          options: nextOptions,
          slotsComplete:
            section === 'slots' ? next.completeness === 'complete' : (old?.slotsComplete ?? false),
          slotCursor: section === 'slots' ? next.nextCursor : old?.slotCursor,
          optionsLoaded: section === 'options' || Boolean(old?.optionsLoaded),
          optionCursor: section === 'options' ? next.nextCursor : old?.optionCursor,
        },
      });
      if (section === 'options')
        setOptionPage({
          scope,
          index: more ? Math.floor((old?.options.length ?? 0) / OPTION_ROWS) : 0,
        });
      setFeedback(undefined);
    } catch (failure) {
      if (!controller.signal.aborted && active.current === scope) {
        setRead(undefined);
        setDraft(undefined);
        setFeedback({ scope, error: failure instanceof Error ? failure.message : String(failure) });
      }
    } finally {
      if (pending.current === controller) pending.current = undefined;
    }
  };
  const setChoice = (slotId: string, value: string) =>
    setDraft((old) => ({
      scope,
      mode: old?.scope === scope ? old.mode : '',
      choices: { ...(old?.scope === scope ? old.choices : {}), [slotId]: value },
    }));
  const request = (): Omit<AtlasArchiveAdoptionRequest, 'operationId'> | undefined => {
    if (
      !review?.slotsComplete ||
      !selection?.mode ||
      (selection.mode === 'same-project') !== (review.basis.sourceProjectId === projectId)
    )
      return;
    const namespaces: NonNullable<AtlasArchiveAdoptionRequest['namespaces']> = [];
    const locations: CopyMapping['locations'] = [],
      bindings: CopyMapping['bindings'] = [],
      authorities: NonNullable<CopyMapping['authorities']> = [];
    for (const slot of review.slots) {
      const choice = selection.choices[slot.slotId];
      if (!choice) return;
      if (slot.kind === 'namespace') {
        if ((choice !== 'source' && choice !== 'target') || !slot.choices.includes(choice)) return;
        namespaces.push({ namespace: slot.namespace, schemaVersion: slot.schemaVersion, choice });
      } else if (selection.mode !== 'copy-spatial') return;
      else if (slot.kind === 'authority') {
        if (choice !== 'unbound' || !slot.choices.includes(choice)) return;
        authorities.push({ slotId: slot.slotId, choiceId: 'unbound' });
      } else if (choice === 'unbound') {
        if (!slot.choices.includes(choice)) return;
        if (slot.kind === 'location') locations.push({ sourceId: slot.sourceId, targetId: null });
        else bindings.push({ sourceId: slot.sourceId, unbound: true });
      } else {
        const target = review.options.find((option) => option.choiceId === choice);
        if (
          !target ||
          !slot.choices.some((kind) => kind === target.targetKind) ||
          (slot.kind === 'location'
            ? target.targetKind !== 'location'
            : target.targetKind !== slot.targetKind)
        )
          return;
        if (slot.kind === 'location')
          locations.push({ sourceId: slot.sourceId, targetId: target.targetId });
        else
          bindings.push({
            sourceId: slot.sourceId,
            targetKind: target.targetKind,
            targetId: target.targetId,
          });
      }
    }
    return {
      previewId,
      baseRevision,
      ...(namespaces.length ? { namespaces } : {}),
      mapping:
        selection.mode === 'same-project'
          ? { kind: 'same-project', sourceRevision: review.basis.sourceRevision }
          : {
              kind: 'copy-spatial',
              sourceRevision: review.basis.sourceRevision,
              locations,
              bindings,
              ...(authorities.length ? { authorities } : {}),
            },
    };
  };
  const prepared = request();
  const lastPage = Math.max(0, Math.ceil((review?.slots.length ?? 0) / ROWS) - 1),
    currentPage = Math.min(page, lastPage);
  const visibleSlots = review?.slots.slice(currentPage * ROWS, (currentPage + 1) * ROWS) ?? [];
  const lastOptionPage = Math.max(0, Math.ceil((review?.options.length ?? 0) / OPTION_ROWS) - 1);
  const currentOptionPage = Math.min(
    optionPage?.scope === scope ? optionPage.index : 0,
    lastOptionPage,
  );
  const visibleOptions =
    review?.options.slice(currentOptionPage * OPTION_ROWS, (currentOptionPage + 1) * OPTION_ROWS) ??
    [];
  const currentPreparation = preparation?.previewId === previewId ? preparation : undefined;
  const locked = disabled || Boolean(currentFeedback?.loading);
  return (
    <PanelShell surface="layer" fill={false} aria-labelledby={titleId}>
      <PanelHeader title={a.title} titleId={titleId} />
      <PanelBody>
        <p>{a.help}</p>
        <Button disabled={locked || !port.archiveMapping} onClick={() => void load('slots')}>
          {review ? a.reload : a.review}
        </Button>
        {!port.archiveMapping && <p>{m.sourceHistory.hostUnavailable}</p>}
        {currentFeedback?.loading && <PanelLoading label={a.loading} />}
        {currentFeedback?.error && <PanelError title={a.title} message={currentFeedback.error} />}
        {review && (
          <>
            <p>{m.archiveSourceLabel(review.basis.sourceProjectId, review.basis.sourceRevision)}</p>
            <p>
              {m.archiveBasisLabel(
                review.basis.baseRevision,
                review.basis.zipSha256,
                review.basis.mappingRevision,
              )}
            </p>
            <Field label={a.mode}>
              <Select
                value={selection?.mode ?? ''}
                disabled={locked}
                onChange={(_, data) => {
                  const mode = data.value;
                  if (
                    mode === '' ||
                    (mode === 'same-project' && review.basis.sourceProjectId === projectId) ||
                    (mode === 'copy-spatial' && review.basis.sourceProjectId !== projectId)
                  )
                    setDraft((old) => ({
                      scope,
                      mode,
                      choices: old?.scope === scope ? old.choices : {},
                    }));
                }}
              >
                <option value="">{a.chooseMode}</option>
                <option value="same-project" disabled={review.basis.sourceProjectId !== projectId}>
                  {a.sameProject}
                </option>
                <option value="copy-spatial" disabled={review.basis.sourceProjectId === projectId}>
                  {a.copySpatial}
                </option>
              </Select>
            </Field>
            <PanelSection title={a.slots}>
              {!review.slotsComplete && (
                <InlineNotice intent="neutral" compact animated={false} role="status">
                  {a.incomplete}
                </InlineNotice>
              )}
              {visibleSlots.map((slot) => {
                const value = selection?.choices[slot.slotId] ?? '';
                const selectedOption = review.options.find((option) => option.choiceId === value);
                const options =
                  selectedOption && !visibleOptions.some((option) => option.choiceId === value)
                    ? [selectedOption, ...visibleOptions]
                    : visibleOptions;
                const label =
                  slot.kind === 'namespace'
                    ? m.archiveNamespaceLabel(slot.namespace, slot.schemaVersion)
                    : m.archiveSlotLabel(a[slot.kind], slot.sourceId);
                return (
                  <section key={slot.slotId}>
                    {slot.kind === 'namespace' && slot.collision && <p>{a.collision}</p>}
                    {slot.kind === 'authority' && (
                      <p>{m.historyFieldLabel(a.pointer, slot.slot)}</p>
                    )}
                    <Field label={label}>
                      <Select
                        value={value}
                        disabled={locked}
                        onChange={(_, data) => setChoice(slot.slotId, data.value)}
                      >
                        <option value="">{a.choose}</option>
                        {slot.kind === 'namespace' ? (
                          slot.choices.map((choice) => (
                            <option key={choice} value={choice}>
                              {a[choice]}
                            </option>
                          ))
                        ) : (
                          <>
                            {slot.choices.includes('unbound') && (
                              <option value="unbound">{a.unbound}</option>
                            )}
                            {slot.kind !== 'authority' &&
                              options
                                .filter(
                                  (option) =>
                                    slot.choices.some((kind) => kind === option.targetKind) &&
                                    (slot.kind === 'location'
                                      ? option.targetKind === 'location'
                                      : option.targetKind === slot.targetKind),
                                )
                                .map((option) => (
                                  <option key={option.choiceId} value={option.choiceId}>
                                    {m.archiveSlotLabel(a[option.targetKind], option.targetId)}
                                  </option>
                                ))}
                          </>
                        )}
                      </Select>
                    </Field>
                  </section>
                );
              })}
              {!review.slots.length && <PanelEmpty title={a.empty} decorated={false} />}
              <p>{m.historyCountLabel(visibleSlots.length, review.slots.length)}</p>
              <Button
                disabled={locked || currentPage === 0}
                onClick={() => setPage(currentPage - 1)}
              >
                {m.sourceHistory.previousChanges}
              </Button>
              <Button
                disabled={locked || currentPage === lastPage}
                onClick={() => setPage(currentPage + 1)}
              >
                {m.sourceHistory.nextChanges}
              </Button>
              <Button
                disabled={locked || !review.slotCursor}
                onClick={() => void load('slots', true)}
              >
                {a.moreSlots}
              </Button>
            </PanelSection>
            <PanelSection title={a.options}>
              <p>{a.optionsHelp}</p>
              <p>{m.historyCountLabel(visibleOptions.length, review.options.length)}</p>
              <Button
                disabled={locked || currentOptionPage === 0}
                onClick={() => setOptionPage({ scope, index: currentOptionPage - 1 })}
              >
                {m.sourceHistory.previousChanges}
              </Button>
              <Button
                disabled={locked || currentOptionPage === lastOptionPage}
                onClick={() => setOptionPage({ scope, index: currentOptionPage + 1 })}
              >
                {m.sourceHistory.nextChanges}
              </Button>
              <Button
                disabled={locked || review.optionsLoaded}
                onClick={() => void load('options')}
              >
                {a.loadOptions}
              </Button>
              <Button
                disabled={locked || !review.optionCursor}
                onClick={() => void load('options', true)}
              >
                {a.moreOptions}
              </Button>
              {review.optionCursor && (
                <InlineNotice intent="neutral" compact animated={false} role="status">
                  {a.incompleteOptions}
                </InlineNotice>
              )}
            </PanelSection>
            {review.basis.diagnostics.length > 0 && (
              <ul aria-label={m.query.diagnostics}>
                {review.basis.diagnostics.map((item, index) => (
                  <li key={`${item.code}:${index}`}>
                    {m.historyFieldLabel(item.code, item.message)}
                  </li>
                ))}
              </ul>
            )}
            <Button
              appearance="primary"
              disabled={locked || !prepared || !port.adoptArchive}
              onClick={() => {
                if (!locked && prepared) void submit(prepared);
              }}
            >
              {a.apply}
            </Button>
          </>
        )}
        {currentPreparation && (
          <AlertBanner intent="warning">
            <p>
              {currentPreparation.status === 'needs-mapping' ? m.files.needsMapping : m.rejected}
            </p>
            {currentPreparation.diagnostics.map((item, index) => (
              <p key={`${item.code}:${index}`}>{m.historyFieldLabel(item.code, item.message)}</p>
            ))}
          </AlertBanner>
        )}
      </PanelBody>
    </PanelShell>
  );
}
