import { memo, type ReactNode } from 'react';
import { FluentIcon, ToggleButton } from '../../shared/components/fluent';
import { PanelEmpty } from '../../shared/components/panel';
import type { useAppStore } from '../../shared/store/appStore';
import { isDeconCanonPayloadLike } from './deconView';
import { DeconCharacterSoulLensCard } from './DeconCharacterSoulLensCard';

export type DeconDetailData = NonNullable<ReturnType<typeof useAppStore.getState>['deconDetail']>;
export type DeconCanonEntryList = DeconDetailData['canon'];
export type DeconTranslateFn = (key: string, vars?: Record<string, string | number>) => string;

const CANON_TEXT_FIELDS: ReadonlyArray<readonly [string, string]> = [
  ['identity', 'decon.canonCard.identity'],
  ['speechPattern', 'decon.canonCard.speechPattern'],
  ['abilities', 'decon.canonCard.abilities'],
  ['arc', 'decon.canonCard.arc'],
  ['coreTrauma', 'decon.canonCard.coreTrauma'],
  ['pillars', 'decon.canonCard.pillars'],
  ['voiceAnchors', 'decon.canonCard.voiceAnchors'],
  ['antiVoice', 'decon.canonCard.antiVoice'],
  ['neverDo', 'decon.canonCard.neverDo'],
];

function canonText(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export function renderDeconTruncatedHint(
  total: number,
  shown: number,
  t: DeconTranslateFn,
): ReactNode {
  if (total <= shown) return null;
  return (
    <div className="decon-truncated" data-decon-truncated={total - shown}>
      {t('decon.review.truncatedHint', { count: total - shown })}
    </div>
  );
}

function renderCanonField(
  slug: string,
  labelKey: string,
  value: string,
  t: DeconTranslateFn,
): ReactNode {
  return (
    <div key={slug} className="decon-canonfield" data-decon-canon-field={slug}>
      <span className="decon-canonfield-label">{t(labelKey)}</span>
      <span className="decon-canonfield-value">{value}</span>
    </div>
  );
}

function renderCanonEntryFields(
  domain: string,
  payload: Record<string, unknown>,
  t: DeconTranslateFn,
): ReactNode {
  switch (domain) {
    case 'world': {
      const summary = canonText(payload.summary);
      return summary !== null
        ? renderCanonField('summary', 'decon.canonCard.summary', summary, t)
        : null;
    }
    case 'rule': {
      const statement = canonText(payload.statement) ?? canonText(payload.summary);
      return statement !== null
        ? renderCanonField('statement', 'decon.canonCard.statement', statement, t)
        : null;
    }
    case 'tone': {
      const baseline = canonText(payload.baseline) ?? canonText(payload.summary);
      return baseline !== null
        ? renderCanonField('baseline', 'decon.canonCard.baseline', baseline, t)
        : null;
    }
    case 'relationship': {
      const pair = isDeconCanonPayloadLike(payload.pair) ? payload.pair : null;
      if (pair === null) return null;
      const from = canonText(pair.from);
      const to = canonText(pair.to);
      const kind = canonText(pair.kind);
      if (from === null || to === null) return null;
      const nodes: ReactNode[] = [
        renderCanonField(
          'pair',
          'decon.canonCard.pair',
          `${from} → ${to}${kind !== null ? `·${kind}` : ''}`,
          t,
        ),
      ];
      const pairEvidence = isDeconCanonPayloadLike(pair.evidence) ? pair.evidence : null;
      const edgeCount =
        pairEvidence !== null &&
        typeof pairEvidence.edgeCount === 'number' &&
        Number.isFinite(pairEvidence.edgeCount)
          ? pairEvidence.edgeCount
          : null;
      if (edgeCount !== null) {
        nodes.push(
          renderCanonField(
            'edgeCount',
            'decon.canonCard.edgeCount',
            t('decon.canonCard.edgeCountValue', { count: edgeCount }),
            t,
          ),
        );
      }
      return nodes;
    }
    case 'timeline': {
      const nodes: ReactNode[] = [];
      const consistency = canonText(payload.consistency);
      const consistencyKey =
        consistency === 'exact'
          ? 'decon.canonCard.consistencyExact'
          : consistency === 'intentional_loose'
            ? 'decon.canonCard.consistencyLoose'
            : consistency === 'conflict'
              ? 'decon.canonCard.consistencyConflict'
              : null;
      if (consistencyKey !== null) {
        nodes.push(
          renderCanonField('consistency', 'decon.canonCard.consistency', t(consistencyKey), t),
        );
      }
      const conflictNote = canonText(payload.conflictNote);
      if (conflictNote !== null) {
        nodes.push(
          renderCanonField('conflictNote', 'decon.canonCard.conflictNote', conflictNote, t),
        );
      }
      if (Array.isArray(payload.events) && payload.events.length > 0) {
        const rows = payload.events
          .slice(0, 20)
          .map((raw): string | null => {
            if (raw === null || typeof raw !== 'object') return null;
            const ev = raw as Record<string, unknown>;
            if (typeof ev.chapterIndex !== 'number' || !Number.isFinite(ev.chapterIndex))
              return null;
            const label = canonText(ev.storyTimeLabel);
            return label !== null
              ? t('decon.canonCard.eventRow', { chapter: ev.chapterIndex, label })
              : t('decon.canonCard.eventUnannotated', { chapter: ev.chapterIndex });
          })
          .filter((row): row is string => row !== null);
        nodes.push(
          <div className="decon-canonfield" data-decon-canon-field="events" key="events">
            <span className="decon-canonfield-label">
              {t('decon.canonCard.events', { count: payload.events.length })}
            </span>
            <div className="decon-canonlist">
              {rows.map((row, i) => (
                <div key={i} className="decon-canonlist-row">
                  {row}
                </div>
              ))}
            </div>
          </div>,
        );
        if (payload.events.length > 20) {
          nodes.push(
            <div key="events-truncated">
              {renderDeconTruncatedHint(payload.events.length, 20, t)}
            </div>,
          );
        }
      }
      return nodes;
    }
    case 'character': {
      const nodes: ReactNode[] = [];
      const portrait = isDeconCanonPayloadLike(payload.portrait) ? payload.portrait : payload;
      for (const [slug, labelKey] of CANON_TEXT_FIELDS) {
        const value = canonText(portrait[slug]);
        if (value !== null) nodes.push(renderCanonField(slug, labelKey, value, t));
      }
      const traits: Array<{ name: string; mutability: string; note: string | null }> = [];
      if (Array.isArray(portrait.traits)) {
        for (const raw of portrait.traits) {
          if (raw === null || typeof raw !== 'object') continue;
          const tr = raw as Record<string, unknown>;
          const name = canonText(tr.name);
          if (name === null) continue;
          traits.push({
            name,
            mutability: typeof tr.mutability === 'string' ? tr.mutability : '',
            note: canonText(tr.note),
          });
        }
      }
      if (traits.length > 0) {
        nodes.push(
          <div className="decon-canonfield" data-decon-canon-field="traits" key="traits">
            <span className="decon-canonfield-label">{t('decon.canonCard.traits')}</span>
            <div className="decon-canontraits">
              {traits.map((tr, i) => (
                <div
                  key={`${tr.name}-${i}`}
                  className="decon-canontrait"
                  data-decon-canon-trait={tr.name}
                >
                  <span className="decon-canontrait-name">{tr.name}</span>
                  {(tr.mutability === 'immutable' || tr.mutability === 'evolvable') && (
                    <span className="materials-chip materials-chip--muted">
                      {t(
                        tr.mutability === 'immutable'
                          ? 'decon.canonCard.traitImmutable'
                          : 'decon.canonCard.traitEvolvable',
                      )}
                    </span>
                  )}
                  {tr.note !== null && <span className="decon-canontrait-note">{tr.note}</span>}
                </div>
              ))}
            </div>
          </div>,
        );
      }
      const aliases = Array.isArray(payload.aliases)
        ? payload.aliases.filter((a): a is string => typeof a === 'string' && a.length > 0)
        : [];
      if (aliases.length > 0) {
        nodes.push(renderCanonField('aliases', 'decon.canonCard.aliases', aliases.join('、'), t));
      }
      const mentions = isDeconCanonPayloadLike(payload.mentions) ? payload.mentions : null;
      if (
        mentions !== null &&
        typeof mentions.total === 'number' &&
        Number.isFinite(mentions.total) &&
        mentions.total > 0
      ) {
        nodes.push(
          renderCanonField('mentions', 'decon.canonCard.mentions', String(mentions.total), t),
        );
      }
      if (payload.portraitDegraded === true) {
        nodes.push(
          <div
            className="decon-canonfield"
            data-decon-canon-field="portraitDegraded"
            key="portraitDegraded"
          >
            <span className="decon-canonfield-value decon-canonfield-value--muted">
              {t('decon.canonCard.portraitDegraded')}
            </span>
          </div>,
        );
      }
      return nodes;
    }
    default:
      return null;
  }
}

export interface DeconCanonBrowserViewProps {
  canon: DeconCanonEntryList;
  canonDomainFilter: string;
  onSelectDomainFilter: (domain: string) => void;
  canonAiView: boolean;
  onToggleAiView: () => void;
  t: DeconTranslateFn;
}

export const DeconCanonBrowserView = memo(function DeconCanonBrowserView({
  canon,
  canonDomainFilter,
  onSelectDomainFilter,
  canonAiView,
  onToggleAiView,
  t,
}: DeconCanonBrowserViewProps) {
  const domains = new Map<string, DeconCanonEntryList>();
  const knownCharNames: string[] = [];
  for (const entry of canon) {
    const bucket = domains.get(entry.domain) ?? [];
    bucket.push(entry);
    domains.set(entry.domain, bucket);
    if (entry.domain === 'character') {
      knownCharNames.push(entry.name);
      if (isDeconCanonPayloadLike(entry.payload) && Array.isArray(entry.payload.aliases)) {
        for (const a of entry.payload.aliases) {
          if (typeof a === 'string' && a.trim().length > 0) knownCharNames.push(a);
        }
      }
    }
  }
  if (canon.length === 0) {
    return (
      <PanelEmpty
        className="materials-state"
        data-decon-tab-empty="canon"
        iconName="book"
        decorated={false}
        title={t('decon.output.canonEmpty')}
      />
    );
  }

  const domainEntries = [...domains.entries()];
  const effectiveDomain =
    canonDomainFilter === 'all' || domains.has(canonDomainFilter) ? canonDomainFilter : 'all';
  const filteredDomains =
    effectiveDomain === 'all'
      ? domainEntries
      : domainEntries.filter(([d]) => d === effectiveDomain);

  return (
    <div className="decon-canonbrowse" data-decon-canon-domains={domains.size}>
      <div className="decon-canontoolbar">
        <div className="decon-canonfilters">
          <ToggleButton
            type="button"
            size="small"
            appearance="subtle"
            checked={effectiveDomain === 'all'}
            className={`materials-crafttag decon-dimchip${effectiveDomain === 'all' ? ' is-active' : ''}`}
            onClick={() => onSelectDomainFilter('all')}
          >
            {t('decon.canonCard.allDomains')} · {canon.length}
          </ToggleButton>
          {domainEntries.map(([domain, entries]) => (
            <ToggleButton
              key={domain}
              type="button"
              size="small"
              appearance="subtle"
              checked={effectiveDomain === domain}
              className={`materials-crafttag decon-dimchip${effectiveDomain === domain ? ' is-active' : ''}`}
              onClick={() => onSelectDomainFilter(domain)}
            >
              {t(`decon.canonDomain.${domain}`)} · {entries.length}
            </ToggleButton>
          ))}
        </div>
        <ToggleButton
          type="button"
          size="small"
          appearance="subtle"
          checked={canonAiView}
          icon={<FluentIcon name="code" />}
          className={`materials-crafttag decon-dimchip${canonAiView ? ' is-active' : ''}`}
          onClick={onToggleAiView}
          data-decon-canon-view={canonAiView ? 'ai' : 'human'}
        >
          {t('decon.canonCard.aiView')}
        </ToggleButton>
      </div>
      {filteredDomains.map(([domain, entries]) => (
        <div key={domain} className="decon-gate-domain">
          <div className="craft-grouphead">
            <span className="craft-grouphead-name">
              {t('decon.review.canonEntries', {
                domain: t(`decon.canonDomain.${domain}`),
                count: entries.length,
              })}
            </span>
          </div>
          <div className="decon-canongrid">
            {entries.map((entry) => {
              const payloadOk = isDeconCanonPayloadLike(entry.payload);
              return (
                <div
                  key={`${domain}-${entry.name}`}
                  className="decon-canonentry"
                  data-decon-canon-entry={entry.name}
                >
                  <div className="decon-canonentry-head">
                    <span className="decon-canonentry-name">{entry.name}</span>
                    <span
                      className={`materials-chip${entry.payload.evidence === 'exact' ? ' materials-chip--tier' : ' materials-chip--muted'}`}
                      data-decon-canon-evidence={entry.payload.evidence}
                    >
                      {t(
                        entry.payload.evidence === 'exact'
                          ? 'decon.canonCard.evidenceExact'
                          : 'decon.canonCard.evidenceInferred',
                      )}
                    </span>
                  </div>
                  {canonAiView ? (
                    <pre className="decon-canonentry-payload">
                      {JSON.stringify(entry.payload, null, 2)}
                    </pre>
                  ) : (
                    payloadOk && renderCanonEntryFields(domain, entry.payload, t)
                  )}
                  {!canonAiView && domain === 'character' && payloadOk && (
                    <DeconCharacterSoulLensCard
                      payload={entry.payload}
                      knownNames={knownCharNames}
                      t={t}
                    />
                  )}
                  <div className="decon-canonmeta" data-decon-canon-meta="true">
                    {t('decon.canonCard.anchorsCount', { count: entry.anchors.length })}
                    {entry.provenance.bookTitle !== null
                      ? `·${t('decon.canonCard.provenance', { book: entry.provenance.bookTitle })}`
                      : ''}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
});
