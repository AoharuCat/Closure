import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  auditChapterPov,
  CocreationKernelUnavailableError,
  type AuditChapterPovIpcResult,
} from '../../shared/api/cocreationKernel';
import { hasDesktopMethod } from '../../shared/api/callDesktop';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';
import {
  Badge,
  Button,
  Field,
  FluentIcon,
  Input,
  Select,
  Spinner,
} from '../../shared/components/fluent';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { splitFrontmatter } from '../../shared/utils/frontmatter';
import type {
  ChapterAlignedReferenceResult,
  ExtendedNovelChapterMeta,
} from './referenceDrawer/useChapterAlignedReference';

interface ParsedBoundary {
  readonly characterName: string;
  readonly state: 'known' | 'mistaken';
  readonly statement: string;
  readonly belief?: string;
}

const KNOWN_RE = /^-\s+(.+?)\s+\([^()]+\)\s+\[[^\]]+\]:\s*(.+)$/;
const MISTAKEN_RE =
  /^-\s+(.+?)\s+\(mistaken via [^()]+\)\s+\[[^\]]+\]:\s*believes\s+"(.*)"\s*\(truth:\s*(.+)\)$/;

function parseBoundaryContext(raw: string): ParsedBoundary[] {
  if (!raw.trim()) return [];
  const entries: ParsedBoundary[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('- ')) continue;
    const mistaken = MISTAKEN_RE.exec(trimmed);
    if (mistaken) {
      entries.push({
        characterName: mistaken[1].trim(),
        state: 'mistaken',
        belief: mistaken[2].trim(),
        statement: mistaken[3].trim(),
      });
      continue;
    }
    if (trimmed.includes('(mistaken via ')) continue;
    const known = KNOWN_RE.exec(trimmed);
    if (known)
      entries.push({ characterName: known[1].trim(), state: 'known', statement: known[2].trim() });
  }
  return entries;
}

export interface ChapterPovAuditSectionProps {
  chapter: ExtendedNovelChapterMeta | null;
  manuscriptText: string;
  reference: ChapterAlignedReferenceResult;
}

export function ChapterPovAuditSection({
  chapter,
  manuscriptText,
  reference,
}: ChapterPovAuditSectionProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const currentProject = useAppStore((s) => s.currentProject);
  const novelChapters = useAppStore((s) => s.novelChapters) as ExtendedNovelChapterMeta[];
  const { t } = useI18n(resolvedLocale);
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<AuditChapterPovIpcResult | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [spotOpen, setSpotOpen] = useState(false);
  const [charId, setCharId] = useState('');
  const [factKey, setFactKey] = useState('');
  const [quote, setQuote] = useState('');
  const [spotHint, setSpotHint] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    reqSeqRef.current += 1;
    setChecking(false);
    setResult(null);
    setErrorText(null);
    setSpotHint(null);
    setUnavailable(false);
    setCharId('');
    setQuote('');
    setFactKey('');
  }, [chapter?.id]);

  const chapterOrder = useMemo(
    () => [...novelChapters].sort((a, b) => a.sortOrder - b.sortOrder).map((c) => c.id),
    [novelChapters],
  );
  const charOptions = useMemo(
    () => reference.alignedCharacters.map((c) => ({ id: c.id, name: c.name })),
    [reference.alignedCharacters],
  );
  const boundaries = useMemo(
    () => (result ? parseBoundaryContext(result.boundaryContext) : []),
    [result],
  );

  const handleRun = useCallback(async () => {
    if (!chapter || !currentProject?.path || checking) return;
    if (!hasDesktopMethod('world', 'auditChapterPov')) {
      setUnavailable(true);
      setResult(null);
      return setErrorText(null);
    }
    const q = quote.trim();
    const k = factKey.trim();
    const selectedChar = charOptions.find((c) => c.id === charId);
    if (spotOpen && (q || k || selectedChar) && !(q && k && selectedChar)) {
      return setSpotHint(t('writing.chapterReview.povAudit.spotCheckIncomplete'));
    }
    const claims =
      spotOpen && selectedChar && k && q
        ? [
            {
              characterId: selectedChar.id,
              characterName: selectedChar.name,
              knowledgeKey: k,
              quote: q,
            },
          ]
        : [];
    const reqSeq = ++reqSeqRef.current;
    setChecking(true);
    setErrorText(null);
    setSpotHint(null);
    setUnavailable(false);
    try {
      const response = await auditChapterPov({
        projectPath: currentProject.path,
        projectId: currentProject.projectId,
        chapterOrder: chapterOrder.length > 0 ? chapterOrder : [chapter.id],
        atChapterId: chapter.id,
        includeHorizonChapter: false,
        chapterText: splitFrontmatter(manuscriptText).body,
        claims,
        targetChapterId: chapter.id,
      });
      if (!mountedRef.current || reqSeqRef.current !== reqSeq) return;
      setResult(response);
    } catch (err) {
      if (!mountedRef.current || reqSeqRef.current !== reqSeq) return;
      if (err instanceof CocreationKernelUnavailableError) setUnavailable(true);
      else setErrorText(t('writing.chapterReview.povAudit.loadFailed'));
      setResult(null);
    } finally {
      if (mountedRef.current && reqSeqRef.current === reqSeq) setChecking(false);
    }
  }, [
    chapter,
    chapterOrder,
    charId,
    charOptions,
    checking,
    currentProject?.path,
    currentProject?.projectId,
    factKey,
    manuscriptText,
    quote,
    spotOpen,
    t,
  ]);

  const canRun = Boolean(chapter && currentProject?.path && !checking);
  return (
    <section className="writing-ref-card chapter-pov-audit" data-testid="chapter-pov-audit-section">
      <header className="writing-ref-card-head">
        <FluentIcon name="eye" width={14} height={14} />
        <h4 className="writing-ref-card-title">{t('writing.chapterReview.povAudit.title')}</h4>
      </header>
      <p className="chapter-pov-audit__subtitle">{t('writing.chapterReview.povAudit.subtitle')}</p>
      <div className="chapter-pov-audit__controls">
        <Button
          appearance="secondary"
          size="small"
          disabled={!canRun}
          aria-label={t(
            checking
              ? 'writing.chapterReview.povAudit.runningBtn'
              : 'writing.chapterReview.povAudit.runBtn',
          )}
          icon={
            checking ? <Spinner size="tiny" /> : <FluentIcon name="eye" width={14} height={14} />
          }
          data-testid="chapter-pov-audit-run-btn"
          onClick={() => void handleRun()}
        >
          {t(
            checking
              ? 'writing.chapterReview.povAudit.runningBtn'
              : 'writing.chapterReview.povAudit.runBtn',
          )}
        </Button>
        <Button
          appearance="subtle"
          size="small"
          disabled={!chapter}
          aria-expanded={spotOpen}
          icon={<FluentIcon name={spotOpen ? 'chevronUp' : 'chevronDown'} width={12} height={12} />}
          data-testid="chapter-pov-audit-spot-toggle"
          onClick={() => {
            setSpotOpen((prev) => !prev);
            setSpotHint(null);
          }}
        >
          {t('writing.chapterReview.povAudit.spotCheckToggle')}
        </Button>
      </div>
      {spotOpen && (
        <div className="chapter-pov-audit__spot-form">
          <p className="chapter-pov-audit__hint">
            {t('writing.chapterReview.povAudit.spotCheckHint')}
          </p>
          <Field label={t('writing.chapterReview.povAudit.characterLabel')} size="small">
            <Select
              size="small"
              value={charId}
              disabled={!chapter || charOptions.length === 0}
              onChange={(_, d) => setCharId(d.value)}
            >
              <option value="">{t('writing.chapterReview.povAudit.characterPlaceholder')}</option>
              {charOptions.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t('writing.chapterReview.povAudit.knowledgeKeyLabel')} size="small">
            <Input
              size="small"
              value={factKey}
              placeholder={t('writing.chapterReview.povAudit.knowledgeKeyPlaceholder')}
              onChange={(_, d) => setFactKey(d.value)}
            />
          </Field>
          <Field label={t('writing.chapterReview.povAudit.spotQuoteLabel')} size="small">
            <Input
              size="small"
              value={quote}
              placeholder={t('writing.chapterReview.povAudit.spotQuotePlaceholder')}
              onChange={(_, d) => setQuote(d.value)}
            />
          </Field>
          {spotHint && (
            <InlineNotice intent="warning" compact>
              {spotHint}
            </InlineNotice>
          )}
        </div>
      )}
      {!chapter && (
        <InlineNotice intent="neutral" compact>
          {t('writing.chapterReview.povAudit.noChapter')}
        </InlineNotice>
      )}
      {unavailable && (
        <InlineNotice intent="warning" compact>
          {t('writing.chapterReview.povAudit.unavailable')}
        </InlineNotice>
      )}
      {errorText && (
        <AlertBanner intent="error" compact>
          {errorText}
        </AlertBanner>
      )}
      {result && (
        <div className="chapter-pov-audit__results" data-testid="chapter-pov-audit-results">
          {result.ok && result.findings.length === 0 ? (
            <InlineNotice intent="success" compact>
              {result.checkedClaims > 0
                ? t('writing.chapterReview.povAudit.okWithClaims', { count: result.checkedClaims })
                : boundaries.length > 0
                  ? t('writing.chapterReview.povAudit.okWithBoundaries', {
                      count: boundaries.length,
                    })
                  : t('writing.chapterReview.povAudit.okNoBoundaries')}
            </InlineNotice>
          ) : (
            <div className="chapter-pov-audit__findings">
              <InlineNotice intent="warning" compact>
                {t('writing.chapterReview.povAudit.findingsSummary', {
                  count: result.findings.length,
                })}
              </InlineNotice>
              {result.findings.map((finding, idx) => {
                const isMistaken = finding.leakType === 'mistaken-belief-violation';
                return (
                  <article
                    key={`${finding.characterId}-${finding.knowledgeKey}-${idx}`}
                    className="chapter-pov-audit__finding-card"
                  >
                    <div className="chapter-pov-audit__finding-head">
                      <Badge
                        appearance="tint"
                        color={isMistaken ? 'warning' : 'danger'}
                        size="small"
                      >
                        {t(
                          isMistaken
                            ? 'writing.chapterReview.povAudit.leakTypes.mistakenBelief'
                            : 'writing.chapterReview.povAudit.leakTypes.unacquired',
                        )}
                      </Badge>
                      <span className="chapter-pov-audit__finding-name">
                        {finding.characterName ||
                          t('writing.chapterReview.povAudit.characterUnknown')}
                      </span>
                    </div>
                    <blockquote className="chapter-pov-audit__quote">
                      {t('writing.chapterReview.povAudit.quoteLabel', { quote: finding.quote })}
                    </blockquote>
                    <p className="chapter-pov-audit__advice">
                      {t(
                        isMistaken
                          ? 'writing.chapterReview.povAudit.advice.mistakenBelief'
                          : 'writing.chapterReview.povAudit.advice.unacquired',
                      )}
                    </p>
                  </article>
                );
              })}
            </div>
          )}
          {result.skippedUnverifiedQuotes > 0 && (
            <InlineNotice intent="info" compact>
              {t('writing.chapterReview.povAudit.skippedQuotesNotice', {
                count: result.skippedUnverifiedQuotes,
              })}
            </InlineNotice>
          )}
          {boundaries.length > 0 && (
            <div className="chapter-pov-audit__boundaries">
              <div className="chapter-pov-audit__boundaries-head">
                <span>{t('writing.chapterReview.povAudit.boundariesTitle')}</span>
                <span className="writing-ref-card-count">
                  {t('writing.chapterReview.povAudit.boundariesCount', {
                    count: boundaries.length,
                  })}
                </span>
              </div>
              <ul className="chapter-pov-audit__boundary-list">
                {boundaries.slice(0, 8).map((entry, idx) => (
                  <li
                    key={`${entry.characterName}-${idx}`}
                    className="chapter-pov-audit__boundary-item"
                  >
                    <div className="chapter-pov-audit__finding-head">
                      <span className="chapter-pov-audit__finding-name">{entry.characterName}</span>
                      <Badge
                        appearance="outline"
                        color={entry.state === 'mistaken' ? 'warning' : 'success'}
                        size="small"
                      >
                        {t(
                          entry.state === 'mistaken'
                            ? 'writing.chapterReview.povAudit.statusMistaken'
                            : 'writing.chapterReview.povAudit.statusKnown',
                        )}
                      </Badge>
                    </div>
                    <p className="chapter-pov-audit__boundary-text">
                      {entry.state === 'mistaken' && entry.belief
                        ? t('writing.chapterReview.povAudit.mistakenDetail', {
                            belief: entry.belief,
                            actual: entry.statement,
                          })
                        : entry.statement}
                    </p>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
