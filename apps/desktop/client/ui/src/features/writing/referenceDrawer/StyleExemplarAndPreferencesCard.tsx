import { useEffect, useRef, useState } from 'react';
import type { StyleExemplarItem } from '@closure/shared-contracts';
import { hasHindsightBridge, hindsightApi } from '../../../shared/api/hindsightApi';
import {
  hasStyleExemplarsBridge,
  loadProjectStyleExemplarLibrary,
} from '../../../shared/api/styleExemplarsApi';
import { InlineNotice } from '../../../shared/components/feedback';
import { Badge, FluentIcon } from '../../../shared/components/fluent';
import { sameProjectPath } from '../../../shared/store/projectRunBusy';
import './directorReferenceCards.css';

interface PreferenceDigestRow {
  id: string;
  content: string;
  isDirective: boolean;
}

export interface StyleExemplarAndPreferencesCardProps {
  projectPath: string | null;
  isSandbox: boolean;
  allowAdult: boolean;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

const MAX_EXEMPLAR_DIGEST = 4;
const MAX_PREF_DIGEST = 5;

function toExcerptPreview(item: StyleExemplarItem): string {
  const note = item.craftNote?.trim();
  if (note) return note;
  const text = item.excerptText.replace(/\s+/g, ' ').trim();
  return text.length > 72 ? `${text.slice(0, 72)}…` : text;
}

export function StyleExemplarAndPreferencesCard({
  projectPath,
  isSandbox,
  allowAdult,
  t,
}: StyleExemplarAndPreferencesCardProps) {
  const [exemplars, setExemplars] = useState<StyleExemplarItem[]>([]);
  const [preferences, setPreferences] = useState<PreferenceDigestRow[]>([]);
  const [sandboxBlocked, setSandboxBlocked] = useState(isSandbox);
  const seqRef = useRef(0);

  useEffect(() => {
    setSandboxBlocked(isSandbox);
    if (isSandbox || !projectPath) {
      seqRef.current += 1;
      setExemplars([]);
      setPreferences([]);
      return;
    }

    let cancelled = false;
    const targetProject = projectPath;

    const loadDigest = async () => {
      const seq = ++seqRef.current;
      const canLoadExemplars = hasStyleExemplarsBridge();
      const canLoadPrefs = hasHindsightBridge();

      const [exRes, prefRes] = await Promise.all([
        canLoadExemplars
          ? loadProjectStyleExemplarLibrary(targetProject).catch(() => null)
          : Promise.resolve(null),
        canLoadPrefs
          ? hindsightApi
              .list({ projectPath: targetProject, status: 'active', includeGlobal: true })
              .catch(() => null)
          : Promise.resolve(null),
      ]);

      if (cancelled || seq !== seqRef.current || !sameProjectPath(projectPath, targetProject)) {
        return;
      }

      if (prefRes?.sandboxShortCircuited) {
        setSandboxBlocked(true);
        setExemplars([]);
        setPreferences([]);
        return;
      }

      const rawExemplars =
        exRes?.ok && !exRes.hiddenByTrack ? (exRes.library?.exemplars ?? []) : [];
      const visibleExemplars = rawExemplars
        .filter((item) => !item.excluded && (allowAdult || item.ratingScope !== 'adult_only'))
        .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.score - a.score)
        .slice(0, MAX_EXEMPLAR_DIGEST);
      setExemplars(visibleExemplars);

      const allowAdultPrefs = Boolean(allowAdult && prefRes?.effectiveAllowAdult);
      const prefRows: PreferenceDigestRow[] = [];
      if (prefRes) {
        for (const d of prefRes.directives) {
          if (d.status !== 'active') continue;
          if (!allowAdultPrefs && d.ratingScope === 'adult_only') continue;
          prefRows.push({ id: `d-${d.directiveId}`, content: d.content, isDirective: true });
        }
        for (const u of prefRes.activeUnits) {
          if (u.status !== 'active') continue;
          if (!allowAdultPrefs && u.ratingScope === 'adult_only') continue;
          prefRows.push({ id: `u-${u.unitId}`, content: u.content, isDirective: false });
        }
      }
      setPreferences(prefRows.slice(0, MAX_PREF_DIGEST));
    };

    void loadDigest();

    const onToolEvent = (evt: Event) => {
      const detail = (evt as CustomEvent<{ type?: string; projectPath?: string }>).detail;
      if (detail?.type !== 'hindsight:changed') return;
      if (detail.projectPath && !sameProjectPath(detail.projectPath, targetProject)) return;
      void loadDigest();
    };
    window.addEventListener('closure:tool-event', onToolEvent);
    return () => {
      cancelled = true;
      window.removeEventListener('closure:tool-event', onToolEvent);
    };
  }, [projectPath, isSandbox, allowAdult]);

  return (
    <section
      className="director-ref-card"
      data-testid="director-style-prefs-card"
      aria-label={t('writingPage.directorRef.stylePrefsTitle')}
    >
      <header className="director-ref-card__head">
        <FluentIcon name="book" width={14} height={14} />
        <h4 className="director-ref-card__title">{t('writingPage.directorRef.stylePrefsTitle')}</h4>
      </header>

      {sandboxBlocked ? (
        <InlineNotice intent="neutral" data-testid="director-style-sandbox-notice">
          {t('writingPage.directorRef.styleSandboxNotice')}
        </InlineNotice>
      ) : exemplars.length === 0 && preferences.length === 0 ? (
        <p className="director-ref-empty" data-testid="director-style-empty">
          {t('writingPage.directorRef.styleEmpty')}
        </p>
      ) : (
        <>
          {exemplars.length > 0 && (
            <div data-testid="director-exemplars-list">
              <p className="director-ref-group-label">
                {t('writingPage.directorRef.styleExemplarsGroup')}
              </p>
              <ul className="director-ref-list">
                {exemplars.map((item) => (
                  <li key={item.id} className="director-ref-item">
                    <div className="director-ref-item__head">
                      <span className="director-ref-item__title">{item.title}</span>
                      {item.pinned && (
                        <Badge size="small" appearance="tint" color="brand">
                          {t('writingPage.directorRef.stylePinnedBadge')}
                        </Badge>
                      )}
                    </div>
                    <span className="director-ref-item__desc">{toExcerptPreview(item)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {preferences.length > 0 && (
            <div data-testid="director-preferences-list">
              <p className="director-ref-group-label">
                {t('writingPage.directorRef.stylePreferencesGroup')}
              </p>
              <ul className="director-ref-list">
                {preferences.map((pref) => (
                  <li key={pref.id} className="director-ref-item">
                    <span className="director-ref-item__desc">{pref.content}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </section>
  );
}
