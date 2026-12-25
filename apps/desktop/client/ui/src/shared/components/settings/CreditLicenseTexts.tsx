import { useEffect, useState } from 'react';
import { Button, Spinner } from '../fluent';
import {
  getCachedElectronCreditNotice,
  loadElectronCreditNotice,
  type CreditNotice,
} from '../../api/credits';
import { FieldError } from '../feedback';

type Notice = CreditNotice;
export type CreditProject = {
  id: string;
  name: string;
  version: string;
  license: string;
  sourceUrl: string | null;
  scope: string;
  notices: Notice[];
  noticeBundle?: string;
};

/** Chromium's extensive originals load on demand via main-process streaming IPC when expanded. */
export function CreditLicenseTexts({
  project,
  t,
}: {
  project: CreditProject;
  t: (key: string) => string;
}) {
  const cached =
    project.noticeBundle === 'electron'
      ? (getCachedElectronCreditNotice(project.id) ?? null)
      : null;
  const [loadedEntry, setLoadedEntry] = useState<{ id: string; notices: Notice[] } | null>(
    cached ? { id: project.id, notices: cached } : null,
  );
  const [failedId, setFailedId] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  const loaded =
    project.noticeBundle === 'electron'
      ? loadedEntry?.id === project.id
        ? loadedEntry.notices
        : cached
      : null;
  const failed = failedId === project.id;

  useEffect(() => {
    if (project.noticeBundle !== 'electron') return;
    const hit = getCachedElectronCreditNotice(project.id);
    if (hit) {
      setLoadedEntry({ id: project.id, notices: hit });
      setFailedId(null);
      return;
    }
    let active = true;
    setFailedId(null);
    void loadElectronCreditNotice(project.id)
      .then((notices) => {
        if (!active) return;
        if (!notices?.length) {
          setFailedId(project.id);
        } else {
          setLoadedEntry({ id: project.id, notices });
        }
      })
      .catch(() => {
        if (active) setFailedId(project.id);
      });
    return () => {
      active = false;
    };
  }, [project.id, project.noticeBundle, attempt]);

  if (project.noticeBundle === 'electron' && !loaded) {
    return failed ? (
      <FieldError className="credits-load-error" role="alert">
        <p>{t('settings.creditsLoadError')}</p>
        <Button onClick={() => setAttempt((value) => value + 1)}>
          {t('settings.creditsRetry')}
        </Button>
      </FieldError>
    ) : (
      <Spinner size="small" label={t('settings.creditsLoading')} />
    );
  }
  const notices = loaded ?? project.notices;
  return notices.length ? (
    notices.map((notice, index) => (
      <section key={`${notice.title}:${index}`} className="credits-notice">
        <h5>{notice.title}</h5>
        <pre
          className="font-license-text"
          role="region"
          tabIndex={0}
          aria-label={`${project.name} · ${notice.title}`}
        >
          {notice.text}
        </pre>
      </section>
    ))
  ) : (
    <p className="credits-summary">{t('settings.creditsMissingText')}</p>
  );
}
