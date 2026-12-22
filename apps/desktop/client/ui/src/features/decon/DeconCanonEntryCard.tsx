import type { ReactNode } from 'react';
import { isDeconCanonPayloadLike } from './deconView';
import { DeconCharacterSoulLensCard } from './DeconCharacterSoulLensCard';
import type { DeconCanonEntryList, DeconTranslateFn } from './DeconCanonBrowserView';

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

export function renderCanonEntryFields(
  domain: string,
  payload: Record<string, unknown>,
  t: DeconTranslateFn,
): ReactNode {
  switch (domain) {
    case 'world': {
      const summary = canonText(payload.summary);
      return summary ? renderCanonField('summary', 'decon.canonCard.summary', summary, t) : null;
    }
    case 'rule': {
      const statement = canonText(payload.statement) ?? canonText(payload.summary);
      return statement
        ? renderCanonField('statement', 'decon.canonCard.statement', statement, t)
        : null;
    }
    case 'tone': {
      const baseline = canonText(payload.baseline) ?? canonText(payload.summary);
      return baseline
        ? renderCanonField('baseline', 'decon.canonCard.baseline', baseline, t)
        : null;
    }
    case 'relationship': {
      const pair = isDeconCanonPayloadLike(payload.pair) ? payload.pair : null;
      if (!pair) return null;
      const from = canonText(pair.from);
      const to = canonText(pair.to);
      const kind = canonText(pair.kind);
      if (!from || !to) return null;
      const nodes: ReactNode[] = [
        renderCanonField(
          'pair',
          'decon.canonCard.pair',
          `${from} → ${to}${kind ? `·${kind}` : ''}`,
          t,
        ),
      ];
      const pairEvidence = isDeconCanonPayloadLike(pair.evidence) ? pair.evidence : null;
      const edgeCount =
        pairEvidence &&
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
      if (consistencyKey) {
        nodes.push(
          renderCanonField('consistency', 'decon.canonCard.consistency', t(consistencyKey), t),
        );
      }
      const conflictNote = canonText(payload.conflictNote);
      if (conflictNote) {
        nodes.push(
          renderCanonField('conflictNote', 'decon.canonCard.conflictNote', conflictNote, t),
        );
      }
      if (Array.isArray(payload.events) && payload.events.length > 0) {
        const rows = payload.events
          .slice(0, 20)
          .map((raw): string | null => {
            if (!raw || typeof raw !== 'object') return null;
            const ev = raw as Record<string, unknown>;
            if (typeof ev.chapterIndex !== 'number' || !Number.isFinite(ev.chapterIndex)) {
              return null;
            }
            const label = canonText(ev.storyTimeLabel);
            return label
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
        if (value) nodes.push(renderCanonField(slug, labelKey, value, t));
      }
      const traits: Array<{ name: string; mutability: string; note: string | null }> = [];
      if (Array.isArray(portrait.traits)) {
        for (const raw of portrait.traits) {
          if (!raw || typeof raw !== 'object') continue;
          const tr = raw as Record<string, unknown>;
          const name = canonText(tr.name);
          if (!name) continue;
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
                  {tr.note && <span className="decon-canontrait-note">{tr.note}</span>}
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
        mentions &&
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

export function DeconCanonEntryCard({
  domain,
  entry,
  canonAiView,
  knownCharNames,
  t,
}: {
  domain: string;
  entry: DeconCanonEntryList[number];
  canonAiView: boolean;
  knownCharNames: readonly string[];
  t: DeconTranslateFn;
}) {
  const payloadOk = isDeconCanonPayloadLike(entry.payload);
  return (
    <div className="decon-canonentry" data-decon-canon-entry={entry.name}>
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
        <pre className="decon-canonentry-payload">{JSON.stringify(entry.payload, null, 2)}</pre>
      ) : (
        payloadOk && renderCanonEntryFields(domain, entry.payload, t)
      )}
      {!canonAiView && domain === 'character' && payloadOk && (
        <DeconCharacterSoulLensCard payload={entry.payload} knownNames={knownCharNames} t={t} />
      )}
      <div className="decon-canonmeta" data-decon-canon-meta="true">
        {t('decon.canonCard.anchorsCount', { count: entry.anchors.length })}
        {entry.provenance.bookTitle !== null
          ? ` · ${t('decon.canonCard.provenance', { book: entry.provenance.bookTitle })}`
          : ''}
      </div>
    </div>
  );
}
