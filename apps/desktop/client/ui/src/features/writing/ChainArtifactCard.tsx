import { Collapsible } from '../../shared/components/Collapsible';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import type { ChainNodeArtifactSummary } from '../../shared/store/chainStreamBuffer';
import { sanitizeEscalateTextForAuthor } from '../agent-panel/questionDisplayFormat';
import { findingToneOf, severityLabel, type Translator } from './chainTimelineView';

const VERDICT_I18N_KEYS: Readonly<Record<string, string>> = {
  escalate: 'writing.review.escalate.routeValues.escalate',
  escalate_user: 'writing.review.escalate.routeValues.escalate_user',
  'plan-review': 'writing.review.escalate.routeValues.plan-review',
  auto_revise: 'writing.review.escalate.routeValues.auto_revise',
  revise: 'writing.review.escalate.routeValues.revise',
  rewrite: 'writing.review.escalate.routeValues.rewrite',
  block: 'writing.review.escalate.routeValues.block',
  warn: 'writing.review.escalate.routeValues.warn',
  pass: 'writing.review.escalate.routeValues.pass',
  approve: 'writing.review.escalate.routeValues.pass',
  accept: 'writing.review.escalate.routeValues.accept',
  accept_as_truth: 'writing.review.escalate.routeValues.accept_as_truth',
};

const BRIEF_FIELD_I18N_KEYS: Readonly<Record<string, string>> = {
  goal: 'chain.artifact.briefFields.goal',
  pov: 'chain.artifact.briefFields.pov',
  tone: 'chain.artifact.briefFields.tone',
  plotPoints: 'chain.artifact.briefFields.plotPoints',
  doNotWrite: 'chain.artifact.briefFields.doNotWrite',
  mustHide: 'chain.artifact.briefFields.mustHide',
  authorDirectives: 'chain.artifact.briefFields.authorDirectives',
  characters: 'chain.artifact.briefFields.characters',
  scenes: 'chain.artifact.briefFields.scenes',
  truncated: 'chain.artifact.briefFields.truncated',
  setting: 'chain.artifact.briefFields.setting',
  constraints: 'chain.artifact.briefFields.constraints',
  hooks: 'chain.artifact.briefFields.hooks',
  pacing: 'chain.artifact.briefFields.pacing',
  style: 'chain.artifact.briefFields.style',
  chapterId: 'chain.artifact.briefFields.chapterId',
  episodeId: 'chain.artifact.briefFields.episodeId',
  title: 'chain.artifact.briefFields.title',
  summary: 'chain.artifact.briefFields.summary',
  conflicts: 'chain.artifact.briefFields.conflicts',
  timeline: 'chain.artifact.briefFields.timeline',
  wordCountTarget: 'chain.artifact.briefFields.wordCountTarget',
  foreshadowing: 'chain.artifact.briefFields.foreshadowing',
  keyBeats: 'chain.artifact.briefFields.keyBeats',
  mustInclude: 'chain.artifact.briefFields.mustInclude',
  mustAvoid: 'chain.artifact.briefFields.mustAvoid',
  emotionalArc: 'chain.artifact.briefFields.emotionalArc',
  infoControl: 'chain.artifact.briefFields.infoControl',
  characterProgressions: 'chain.artifact.briefFields.characterProgressions',
  continuityNotes: 'chain.artifact.briefFields.continuityNotes',
  endingHook: 'chain.artifact.briefFields.endingHook',
  hintOnly: 'chain.artifact.briefFields.hintOnly',
  opening: 'chain.artifact.briefFields.opening',
  ending: 'chain.artifact.briefFields.ending',
  nextHook: 'chain.artifact.briefFields.nextHook',
  promiseTasks: 'chain.artifact.briefFields.promiseTasks',
  readiness: 'chain.artifact.briefFields.readiness',
  originalCharCount: 'chain.artifact.briefFields.originalCharCount',
};

const DIMENSION_I18N_KEYS: Readonly<Record<string, string>> = {
  'drama-quality': 'writing.review.planEscalate.dimensions.drama-quality',
  'info-gap-control': 'writing.review.planEscalate.dimensions.info-gap-control',
  writability: 'writing.review.planEscalate.dimensions.writability',
  'book-fit': 'writing.review.planEscalate.dimensions.book-fit',
  pacing: 'writing.review.planEscalate.dimensions.pacing',
  'pacing-budget': 'writing.review.planEscalate.dimensions.pacing',
  'red-line': 'writing.review.planEscalate.dimensions.red-line',
  continuity: 'writing.review.planEscalate.dimensions.continuity',
  voice: 'writing.review.planEscalate.dimensions.voice',
  'character-voice': 'writing.review.planEscalate.dimensions.voice',
  character: 'writing.review.planEscalate.dimensions.character',
  plot: 'writing.review.planEscalate.dimensions.plot',
  worldbuilding: 'writing.review.planEscalate.dimensions.worldbuilding',
  tone: 'writing.review.planEscalate.dimensions.tone',
  structure: 'writing.review.planEscalate.dimensions.structure',
  foreshadow: 'writing.review.planEscalate.dimensions.foreshadow',
  setting: 'writing.review.planEscalate.dimensions.setting',
};

const INTERNAL_PATH_ROOT_RE =
  /\b(?:chapterBrief|episodes|sceneGraph|characterProgressions|worldState|storyState|promiseRegistry|beatSheet|sceneGoals|mustInclude|mustAvoid|povCharacter|dramaticBudget|foreshadowRefs|outlineNode|continuityFacts)\s*(?:\.|\[)/;
const JSON_PATH_INDEXED_RE =
  /(?:^|[\s,;、，；/（(])[a-z][a-zA-Z0-9_]*\[\d+\](?:\.[a-zA-Z_][a-zA-Z0-9_]*|\[\d+\])*/;
const CAMEL_DOT_PATH_RE =
  /(?:^|[\s,;、，；/（(])[a-z][a-zA-Z0-9]*[A-Z][a-zA-Z0-9_]*\.[a-zA-Z_][a-zA-Z0-9_]*/;
const WHOLE_DOTTED_PATH_RE =
  /^[a-z][a-zA-Z0-9_]*(?:\[\d+\])?(?:\.[a-zA-Z_][a-zA-Z0-9_]*(?:\[\d+\])?)+$/;

function translateOrFallback(t: Translator, key: string, fallback: string): string {
  const translated = t(key);
  return translated === key ? fallback : translated;
}

function ownLookup(map: Readonly<Record<string, string>>, key: string): string | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

/** Localize review verdict tokens via the shared `writing.review.escalate.routeValues.*` keys. */
export function localizeFindingVerdict(verdict: string, t: Translator): string {
  const key =
    ownLookup(VERDICT_I18N_KEYS, verdict) ??
    ownLookup(VERDICT_I18N_KEYS, verdict.trim().toLowerCase());
  return key ? translateOrFallback(t, key, verdict) : verdict;
}

/** Localize structured `brief-card` field keys so raw English identifiers never leak into UI. */
export function localizeBriefFieldLabel(field: string, t: Translator): string {
  const key = ownLookup(BRIEF_FIELD_I18N_KEYS, field);
  return key ? translateOrFallback(t, key, field) : field;
}

/** Localize finding dimension labels (including `dim/subClass` compounds) via `planEscalate.dimensions.*`. */
export function localizeFindingLabel(label: string, t: Translator): string {
  const exactKey =
    ownLookup(DIMENSION_I18N_KEYS, label) ??
    ownLookup(DIMENSION_I18N_KEYS, label.trim().toLowerCase());
  if (exactKey) return translateOrFallback(t, exactKey, label);
  const slashIdx = label.indexOf('/');
  if (slashIdx > 0) {
    const dim = label.slice(0, slashIdx);
    const dimKey =
      ownLookup(DIMENSION_I18N_KEYS, dim) ??
      ownLookup(DIMENSION_I18N_KEYS, dim.trim().toLowerCase());
    if (dimKey) return `${translateOrFallback(t, dimKey, dim)}${label.slice(slashIdx)}`;
  }
  return label;
}

/** Detect internal JSON/schema field-path references that should not be quoted as prose. */
export function isInternalJsonPathQuote(quote: string): boolean {
  const trimmed = quote.trim();
  if (!trimmed) return false;
  return (
    INTERNAL_PATH_ROOT_RE.test(trimmed) ||
    JSON_PATH_INDEXED_RE.test(trimmed) ||
    CAMEL_DOT_PATH_RE.test(trimmed) ||
    WHOLE_DOTTED_PATH_RE.test(trimmed)
  );
}

function formatArtifactValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    const s = JSON.stringify(value);
    return s.length > 200 ? `${s.slice(0, 200)}…` : s;
  } catch {
    return String(value);
  }
}

export function ArtifactCard({ summary }: { summary: ChainNodeArtifactSummary }) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);

  if (summary.kind === 'brief-card') {
    const rows = Object.entries(summary.brief).slice(0, 30); // agent 侧超限已降级 line——防御截断
    return (
      <div className="writing-artifact closure-card" data-artifact-kind="brief-card">
        <div className="writing-artifact-title">{t('chain.artifact.briefTitle')}</div>
        {rows.length > 0 ? (
          <dl className="writing-kv">
            {rows.map(([k, v]) => (
              <div className="writing-kv-row" key={k}>
                <dt className="writing-kv-k">{localizeBriefFieldLabel(k, t)}</dt>
                <dd className="writing-kv-v">
                  {k === 'truncated' && v === true
                    ? t('chain.artifact.briefTruncatedValue')
                    : k === 'originalCharCount' && typeof v === 'number' && Number.isFinite(v)
                      ? t('chain.artifact.briefOriginalCharCount', { count: v.toLocaleString() })
                      : formatArtifactValue(v)}
                </dd>
              </div>
            ))}
          </dl>
        ) : (
          <p className="writing-artifact-note">{t('chain.artifact.empty')}</p>
        )}
      </div>
    );
  }

  if (summary.kind === 'items') {
    const truncated = summary.total > summary.items.length;
    return (
      <div className="writing-artifact closure-card" data-artifact-kind="items">
        <div className="writing-artifact-title">
          {summary.label || t('chain.artifact.lineTitle')}
          <span className="writing-artifact-count">
            {truncated
              ? t('chain.artifact.count', { n: `${summary.items.length}/${summary.total}` })
              : t('chain.artifact.count', { n: summary.total })}
          </span>
        </div>
        {summary.items.length > 0 ? (
          <ul className="writing-artifact-items">
            {summary.items.map((item, i) => (
              <li className="writing-itemline" key={`${i}-${item.slice(0, 24)}`}>
                {item}
              </li>
            ))}
          </ul>
        ) : null}
        {truncated ? (
          <div className="writing-artifact-truncated">
            {t('chain.artifact.truncated', { total: summary.total })}
          </div>
        ) : null}
      </div>
    );
  }

  if (summary.kind === 'findings') {
    return (
      <div className="writing-artifact closure-card" data-artifact-kind="findings">
        <div className="writing-artifact-title">
          {t('chain.artifact.findingsTitle')}
          {summary.findings.length > 0 ? (
            <span className="writing-artifact-count">
              {t('chain.artifact.count', { n: summary.total })}
            </span>
          ) : null}
        </div>
        {summary.verdict ? (
          <div className="writing-artifact-verdict">
            {localizeFindingVerdict(summary.verdict, t)}
          </div>
        ) : null}
        {summary.summary ? (
          <p className="writing-artifact-note">{sanitizeEscalateTextForAuthor(summary.summary)}</p>
        ) : null}
        {summary.findings.map((f, i) => {
          const tone = findingToneOf(f.severity);
          const localizedLabel = f.label ? localizeFindingLabel(f.label, t) : '';
          const cleanNote = f.note ? sanitizeEscalateTextForAuthor(f.note) : '';
          const isPathQuote = f.quote ? isInternalJsonPathQuote(f.quote) : false;
          return (
            <div className="writing-finding" key={`${i}-${f.label}`}>
              <span className={`writing-finding-sev writing-finding-sev--${tone}`}>
                {severityLabel(f.severity, t)}
              </span>
              <span className="writing-finding-fx">
                {localizedLabel ? <b>{localizedLabel}</b> : null}
                {localizedLabel && cleanNote ? ' —— ' : ''}
                {cleanNote}
                {f.quote ? (
                  isPathQuote ? (
                    <Collapsible
                      className="writing-escalate-grounding"
                      headerClassName="writing-escalate-grounding-summary"
                      header={t('writing.review.planEscalate.groundingToggle')}
                    >
                      <span className="writing-escalate-loc">
                        {t('writing.review.planEscalate.grounding', { grounding: f.quote })}
                      </span>
                    </Collapsible>
                  ) : (
                    <span className="writing-finding-quote">「{f.quote}」</span>
                  )
                ) : null}
              </span>
            </div>
          );
        })}
      </div>
    );
  }

  if (summary.kind === 'route-decision') {
    return (
      <div className="writing-artifact closure-card" data-artifact-kind="route-decision">
        <div className="writing-route">
          <span className="writing-route-d">{localizeFindingVerdict(summary.decision, t)}</span>
        </div>
        {summary.reason ? (
          <div className="writing-route-why">{sanitizeEscalateTextForAuthor(summary.reason)}</div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="writing-artifact closure-card" data-artifact-kind="line">
      <p className="writing-artifact-line">{sanitizeEscalateTextForAuthor(summary.line)}</p>
    </div>
  );
}
